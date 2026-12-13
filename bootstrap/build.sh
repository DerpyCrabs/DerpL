#!/usr/bin/env bash
# Build from the repository snapshot in a private directory, without a prior SDK.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C DERP_STD_DIR="$PWD/std"
unset DERP_TARGET_DIR
mkdir -p target bin
work=$(mktemp -d "$PWD/target/bootstrap.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
sha256sum --check bootstrap/seed.sha256
xz -dc bootstrap/seed.c.xz > "$work/seed.c"
clang -std=c23 -fwrapv -fno-strict-aliasing "$work/seed.c" -o "$work/seed"
"$work/seed" build --target-dir "$work/cache1" bootstrap/main.derp -o "$work/stage1"
"$work/stage1" build --release --target-dir "$work/cache2" bootstrap/main.derp -o "$work/derp"
for stage in stage1 derp; do
    "$work/$stage" emit-c --no-line-directives bootstrap/main.derp -o "$work/$stage.c"
done
cmp "$work/stage1.c" "$work/derp.c"
"$work/derp" build --release --target-dir "$work/tools" tools/test_runner.derp -o "$work/derp-test"
"$work/derp" --version
mv -f "$work/derp-test" bin/derp-test
mv -f "$work/derp" bin/derp
