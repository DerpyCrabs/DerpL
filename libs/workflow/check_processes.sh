#!/usr/bin/env bash
# Independent workers share only SQL and the observable idempotency key.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
if ! command -v pg_ctl >/dev/null; then export PATH="$root/target/pg/usr/bin:$PATH"; fi
temp="$(mktemp -d)"
cleanup() {
    local pid
    for pid in $(jobs -pr); do kill "$pid" 2>/dev/null || true; done
    if [[ -f "$temp/data/postmaster.pid" ]]; then pg_ctl -D "$temp/data" -m immediate -w stop; fi
    rm -rf -- "$temp"
}
trap cleanup EXIT
export PGHOST="$temp" PGUSER=derp_test PGPORT=5432
unset PGSERVICE PGHOSTADDR PGOPTIONS DERP_WORKFLOW_ROLE DERP_TEST_PG
initdb -D "$temp/data" --no-sync --locale=C --encoding=UTF8 --username="$PGUSER" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$temp/data" -l "$temp/log" -o "-h '' -k $temp -p $PGPORT" -w start || { cat "$temp/log"; exit 1; }
"${DERP:-$root/bin/derp}" test libs/workflow --sanitize --filter process_lease -o "$temp/check"
wait_marker() {
    for ((i=0; i<500; i++)); do
        if [[ -s "$1" ]]; then return; fi
        if ! kill -0 "$worker" 2>/dev/null; then break; fi
        sleep 0.01
    done
    echo "Missing marker $1" >&2
    exit 1
}
check_jobs() {
    DERP_WORKFLOW_ROLE=jobs-start "$temp/check" --filter process_lease &
    worker=$!
    wait_marker queue-held
    DERP_WORKFLOW_ROLE=jobs-peer "$temp/check" --filter process_lease
    kill -KILL "$worker"
    rc=0
    wait "$worker" 2>/dev/null || rc=$?
    [[ "$rc" = 137 ]]
    DERP_WORKFLOW_ROLE=jobs-recover "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=jobs-finish "$temp/check" --filter process_lease
    echo "PASS $driver durable queue peer, SIGKILL redelivery, typed failure and restarted compensation"
}
for driver in sqlite postgres; do
    mkdir "$temp/$driver"
    cd "$temp/$driver"
    if [[ "$driver" = postgres ]]; then export DERP_TEST_PG="dbname=postgres"; fi
    if [[ "${1:-}" = --queue ]]; then check_jobs; continue; fi
    if [[ "${1:-}" != --cleanup ]]; then
        DERP_WORKFLOW_ROLE=wake-engine "$temp/check" --filter process_lease &
        worker=$!
        wait_marker refund-pending
        DERP_WORKFLOW_ROLE=wake-callback "$temp/check" --filter process_lease
        wait "$worker"
        echo "PASS $driver deferred preemption and automatic compensation replay"
        if [[ "${1:-}" = --wake ]]; then continue; fi
    fi
    DERP_WORKFLOW_ROLE=cleanup-submit "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=cleanup-interrupt "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=cleanup-owner "$temp/check" --filter process_lease &
    worker=$!
    wait_marker refund-committed
    DERP_WORKFLOW_ROLE=cleanup-peer "$temp/check" --filter process_lease
    kill -KILL "$worker"
    rc=0
    wait "$worker" 2>/dev/null || rc=$?
    [[ "$rc" = 137 ]]
    DERP_WORKFLOW_ROLE=cleanup-park "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=cleanup-release "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=cleanup-finish "$temp/check" --filter process_lease
    echo "PASS $driver linked refund after parent exit, SIGKILL, suspended cleanup and restart"
    if [[ "${1:-}" = --cleanup ]]; then continue; fi
    DERP_WORKFLOW_ROLE=child-submit "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=child-clock "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=child-observe "$temp/check" --filter process_lease &
    worker=$!
    wait_marker child-waiting
    DERP_WORKFLOW_ROLE=child-release "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=child-finish "$temp/check" --filter process_lease
    wait "$worker"
    echo "PASS $driver inline workflow tree, timer, deferred and restarted parent"
    DERP_WORKFLOW_ROLE=produce "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=holding "$temp/check" --filter process_lease &
    worker=$!
    wait_marker holding
    PGAPPNAME=derp_callback DERP_WORKFLOW_ROLE=sending "$temp/check" --filter process_lease &
    sender=$!
    wait_marker sending
    if [[ "$driver" = postgres ]]; then
        for ((i=0; i<100; i++)); do
            blocked="$(psql -d postgres -XAtq -c "SELECT count(*) FROM pg_stat_activity WHERE application_name='derp_callback' AND wait_event_type='Lock' AND query LIKE 'INSERT INTO derp_deferreds%'")"
            if [[ "$blocked" = 1 ]]; then break; fi
            sleep 0.02
        done
        [[ "$blocked" = 1 ]] || { echo "Sender never blocked on the uncommitted callback" >&2; exit 1; }
    fi
    kill -KILL "$worker"
    rc=0
    wait "$worker" 2>/dev/null || rc=$?
    [[ "$rc" = 137 ]]
    wait "$sender"
    DERP_WORKFLOW_ROLE=consume "$temp/check" --filter process_lease
    echo "PASS $driver deferred completion before submit, sender death during commit and restart replay"
    check_jobs
    DERP_WORKFLOW_ROLE=start "$temp/check" --filter process_lease &
    worker=$!
    wait_marker renewed
    DERP_WORKFLOW_ROLE=busy "$temp/check" --filter process_lease
    kill -KILL "$worker"
    rc=0
    wait "$worker" 2>/dev/null || rc=$?
    [[ "$rc" = 137 ]]
    DERP_WORKFLOW_ROLE=resume "$temp/check" --filter process_lease
    DERP_WORKFLOW_ROLE=listen "$temp/check" --filter process_lease &
    worker=$!
    wait_marker listening
    DERP_WORKFLOW_ROLE=interrupt "$temp/check" --filter process_lease
    wait "$worker"
    echo "PASS $driver live lease, SIGKILL replay, remote interrupt and compensation"
done
