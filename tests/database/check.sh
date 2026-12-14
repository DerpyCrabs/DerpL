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
"${DERP:-$root/bin/derp}" test tests/database/transactions.derp -I libs/postgres -lpq --sanitize
"${DERP:-$root/bin/derp}" miri --test tests/database/transactions.derp -I libs/postgres -lpq
# Exercise the pool and parameter branches that require a live server.
export DERP_TEST_PG="dbname=postgres"
"${DERP:-$root/bin/derp}" test libs/postgres/derp.toml --sanitize
"${DERP:-$root/bin/derp}" miri --test libs/postgres/derp.toml
