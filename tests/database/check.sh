#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
source tests/database/cluster.sh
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
# Recovery cases launch independent workers and private PostgreSQL clusters.
"${DERP:-$root/bin/derp}" test tests/database/recovery.derp -I libs/testing --sanitize
