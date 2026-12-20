# Sourced by the database suite and pre-push from the repository root.
# Use a private socket directory even if the caller has a PostgreSQL service.
if ! command -v pg_ctl >/dev/null; then export PATH="$PWD/target/pg/usr/bin:$PATH"; fi
for tool in initdb pg_ctl postgres; do
    if ! command -v "$tool" >/dev/null; then
        echo "Missing $tool. Install PostgreSQL server tools or supply target/pg/usr/bin." >&2
        exit 1
    fi
done
temp="$(mktemp -d /tmp/derpl-pg.XXXXXXXX)"
cleanup() {
    if [[ -f "$temp/data/postmaster.pid" ]]; then
        pg_ctl -D "$temp/data" -m immediate -w stop >/dev/null || {
            echo "Could not stop PostgreSQL. Preserving $temp for inspection." >&2
            exit 1
        }
    fi
    rm -rf -- "$temp"
}
trap cleanup EXIT
export PGHOST="$temp" PGUSER=derp_test PGPORT=5432
unset PGSERVICE PGHOSTADDR PGOPTIONS PGDATABASE PGPASSWORD PGREQUIREAUTH
initdb -D "$temp/data" --no-sync --locale=C --encoding=UTF8 --username="$PGUSER" --auth-local=trust --auth-host=reject >/dev/null
pg_ctl -D "$temp/data" -l "$temp/log" -o "-h '' -k $temp -p $PGPORT" -w start >/dev/null || { cat "$temp/log" >&2; exit 1; }
