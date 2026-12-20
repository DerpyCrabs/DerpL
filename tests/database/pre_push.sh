#!/usr/bin/env bash
# Exercise Git's push decision with a tiny real SDK plan and a local remote.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
unset SKIP_CHECKS
git init -q --bare "$work/remote"
git init -q -b main "$work/client"
cd "$work/client"
git config user.name Test
git config user.email test@example.invalid
git config commit.gpgsign false
git config core.hooksPath "$work/client/hooks"
mkdir -p hooks tests/database target
ln -s "$root/.githooks/pre-push" hooks/pre-push
ln -s "$root/bin" bin
ln -s "$root/target/pg" target/pg
cp "$root/tests/database/cluster.sh" tests/database/cluster.sh
cat >>tests/database/cluster.sh <<'CHECK'
printf '%s\n' "$PGHOST" >cluster-path
pg_ctl -D "$PGHOST/data" status >/dev/null
CHECK
cat >tests.toml <<'PLAN'
[tests.probe]
entry = "probe.derp"
tags = ["sdk"]
PLAN
cat >probe.derp <<'TEST'
@test
fn probe() { test_skip("intentional skip"); }
TEST
git add tests.toml probe.derp
git commit -qm probe
if git push "$work/remote" main >"$work/log" 2>&1; then
    echo "pre-push accepted a skipped test" >&2
    exit 1
fi
grep -Fq 'intentional skip' "$work/log" || { cat "$work/log"; exit 1; }
test ! -e "$(cat cluster-path)"
rm cluster-path
test -z "$(git --git-dir="$work/remote" show-ref --heads || true)"
sed -i 's/test_skip("intentional skip");/return;/' probe.derp
git add probe.derp
git commit -qm pass
git push "$work/remote" main
test ! -e "$(cat cluster-path)"
test "$(git --git-dir="$work/remote" rev-parse main)" = "$(git rev-parse HEAD)"
