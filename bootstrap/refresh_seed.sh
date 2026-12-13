#!/usr/bin/env bash
# Maintainer operation after a language transition. Verify that the new C
# compiler reproduces its own source before replacing the trust root.
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C DERP_STD_DIR="$PWD/std"
mkdir -p target
work=$(mktemp -d "$PWD/target/refresh.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
"${1:-bin/derp}" emit-c --no-line-directives bootstrap/main.derp -o "$work/seed.c"
clang -std=c23 -fwrapv -fno-strict-aliasing "$work/seed.c" -o "$work/seed"
"$work/seed" emit-c --no-line-directives bootstrap/main.derp -o "$work/next.c"
cmp "$work/seed.c" "$work/next.c"
xz -6 --threads=1 "$work/seed.c"
mv -f "$work/seed.c.xz" bootstrap/seed.c.xz
sha256sum bootstrap/seed.c.xz > bootstrap/seed.sha256
