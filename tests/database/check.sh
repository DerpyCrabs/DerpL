#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
if ! command -v pg_ctl >/dev/null; then export PATH="$root/target/pg/usr/bin:$PATH"; fi
temp="$(mktemp -d)"
cleanup() {
    if [[ -f "$temp/data/postmaster.pid" ]]; then pg_ctl -D "$temp/data" -m immediate -w stop; fi
    rm -rf -- "$temp"
}
trap cleanup EXIT
export PGHOST="$temp" PGUSER=derp_test PGPORT=5432
unset PGSERVICE PGHOSTADDR PGOPTIONS
initdb -D "$temp/data" --no-sync --locale=C --encoding=UTF8 --username="$PGUSER" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$temp/data" -l "$temp/log" -o "-h '' -k $temp -p $PGPORT" -w start || { cat "$temp/log"; exit 1; }
# Exercise the installed SQL entry and its transitive native linkage.
(
    export DERP_PKG_HOME="$temp/packages"
    for package in sqlite postgres sql; do
        "${DERP:-$root/bin/derp}" pkg install "libs/$package"
    done
    "${DERP:-$root/bin/derp}" build tests/database/package/derp.toml -o "$temp/sql-consumer"
    "$temp/sql-consumer"
)
"${DERP:-$root/bin/derp}" test tests/database/transactions.derp -I libs/postgres -lpq --sanitize
"${DERP:-$root/bin/derp}" miri --test tests/database/transactions.derp -I libs/postgres -lpq
# Exercise the pool and parameter branches that require a live server.
export DERP_TEST_PG="dbname=postgres"
"${DERP:-$root/bin/derp}" test libs/postgres/derp.toml --sanitize
"${DERP:-$root/bin/derp}" miri --test libs/postgres/derp.toml
# The asynchronous driver uses the native nonblocking libpq and cancellation APIs.
"${DERP:-$root/bin/derp}" test tests/database/async.derp -I libs/postgres -I libs/sqlite -I libs/sql -lpq -lsqlite3 --sanitize
for package in sql persistence workflow; do
    "${DERP:-$root/bin/derp}" test "libs/$package/derp.toml" --sanitize
    "${DERP:-$root/bin/derp}" miri --test "libs/$package/derp.toml"
done
workers=(tests/database/two_workers.derp -I libs/postgres -I libs/sqlite -I libs/sql -I libs/persistence -lpq -lsqlite3)
"${DERP:-$root/bin/derp}" test "${workers[@]}" --sanitize
"${DERP:-$root/bin/derp}" miri --test "${workers[@]}"
if "${DERP:-$root/bin/derp}" check tests/database/forgotten_delivery.derp -I libs/postgres -I libs/sqlite -I libs/sql -I libs/persistence -lpq -lsqlite3 >"$temp/diagnostics" 2>&1; then
    echo "Expected the compiler to reject an unconsumed Delivery" >&2
    exit 1
fi
grep -Fq 'error[DL3101]' "$temp/diagnostics" || { cat "$temp/diagnostics"; exit 1; }
# The agent uses a replay model, a typed SQL tool and a durable handoff.
agent=(tests/database/agent.derp -I libs/ai -I libs/http_client -I libs/websocket -I libs/tls -I libs/compress
       -I libs/sql -I libs/persistence -I libs/workflow -I libs/postgres -I libs/sqlite
       -lpq -lsqlite3 -lcurl -lssl -lcrypto -lz)
"${DERP:-$root/bin/derp}" test "${agent[@]}" --sanitize
"${DERP:-$root/bin/derp}" miri --test "${agent[@]}"
# Separate processes also emit overlapping unit-test output. Keep it out
# of the SDK suite inventory while retaining diagnostics on failure.
for package in persistence workflow; do
    if ! bash "libs/$package/check_processes.sh" >"$temp/$package-processes.log" 2>&1; then
        cat "$temp/$package-processes.log" >&2
        exit 1
    fi
    echo "$package process recovery passed"
done
