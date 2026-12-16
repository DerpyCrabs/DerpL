#!/usr/bin/env bash
# Crash only the private test workers, at SQL boundaries observed from a peer.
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
unset PGSERVICE PGHOSTADDR PGOPTIONS DERP_OUTBOX_ROLE DERP_TEST_PG
initdb -D "$temp/data" --no-sync --locale=C --encoding=UTF8 --username="$PGUSER" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$temp/data" -l "$temp/log" -o "-h '' -k $temp -p $PGPORT" -w start || { cat "$temp/log"; exit 1; }
"${DERP:-$root/bin/derp}" test libs/persistence --sanitize --filter outbox_recovery -o "$temp/check"
step() { DERP_OUTBOX_ROLE="$1" "$temp/check" --filter outbox_recovery; }
start_worker() {
    DERP_OUTBOX_ROLE="$1" "$temp/check" --filter outbox_recovery &
    worker=$!
    for ((attempt=0; attempt<1000; attempt++)); do
        if [[ -s "$2" ]]; then return; fi
        if ! kill -0 "$worker" 2>/dev/null; then break; fi
        sleep 0.01
    done
    echo "Missing marker $2" >&2
    exit 1
}
crash_worker() {
    local rc=0
    kill -KILL "$worker"
    wait "$worker" 2>/dev/null || rc=$?
    [[ "$rc" = 137 ]]
}
for driver in sqlite postgres; do
    mkdir "$temp/$driver"
    cd "$temp/$driver"
    if [[ "$driver" = postgres ]]; then export DERP_TEST_PG="dbname=postgres"; fi
    step previous
    DERP_OUTBOX_ROLE=upgrade "$temp/check" --filter outbox_recovery &
    opening=$!
    step upgrade
    wait "$opening"
    step settlements
    step reopen
    echo "PASS $driver concurrent journal upgrade, existing owner and failure diagnostics after restart"
    if [[ "${1-}" = --journal ]]; then continue; fi
    step setup
    start_worker uncommitted inserting
    step hidden
    crash_worker
    step hidden
    DERP_OUTBOX_ROLE=publish "$temp/check" --filter outbox_recovery &
    publisher=$!
    step publish
    wait "$publisher"
    [[ -s inserted && -s duplicate ]]
    start_worker owner held
    step replace
    wait "$worker"
    start_worker settling settling
    step running
    crash_worker
    step running
    step recover
    step verify
    echo "PASS $driver outbox deduplication, lease replacement, producer and consumer SIGKILL recovery"
done
