#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export DERP_STD_DIR="$root/std"
cd "$root"
mkdir -p target
out=$(mktemp -d "$root/target/v2-verify.XXXXXX")
echo "V2 verification output: $out"

case "${1:-all}" in
    all) DERP="${DERP:-$root/bin/derpc}" bash scripts/verify_hardening.sh ;;
    g3) ;;
    *) echo "usage: $0 [all|g3]" >&2; exit 2 ;;
esac

seed="$root/bin/derpc"
"$seed" emit-c bootstrap/main.derp -o "$out/stage2.c"
cflags=(-std=c23 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function)
clang "${cflags[@]}" -O2 -fno-strict-aliasing -fwrapv "$out/stage2.c" -o "$out/derpc"
"$out/derpc" emit-c bootstrap/main.derp -o "$out/stage3.c"
cmp "$out/stage2.c" "$out/stage3.c"
sha256sum "$out/stage2.c" "$out/stage3.c"

testfile=tests/pass/v2_ergonomics_flow_fmt.derp
ASAN_OPTIONS=detect_leaks=1 "$out/derpc" test "$testfile" --sanitize --target-dir "$out/cache"
"$out/derpc" verify "$testfile"
PATH='' "$out/derpc" miri --test "$testfile"
"$out/derpc" emit-c --test "$testfile" -o "$out/test.c"
for cc in clang gcc; do
    "$cc" "${cflags[@]}" -O2 -fsanitize=undefined -fno-sanitize-recover=all "$out/test.c" -o "$out/test-$cc"
    "$out/test-$cc"
done
for arch in x86_64 aarch64; do
    obj="$out/$arch.o"
    "$out/derpc" build "$testfile" --freestanding --release --obj --target "$arch-unknown-none-elf" --target-dir "$out/cache" -o "$obj"
    nm --defined-only "$obj" | grep -w render_first
    nm -u "$obj" > "$out/$arch.undefined"
    test ! -s "$out/$arch.undefined"
done
for fixture in tests/fail/v2_flow_*.derp; do
    expected=$(sed -n '1s|// expect-error: ||p' "$fixture")
    log="$out/$(basename "$fixture").log"
    if "$out/derpc" check "$fixture" > "$log" 2>&1; then
        echo "accepted invalid program: $fixture" >&2
        exit 1
    fi
    grep -F "error[$expected]" "$log"
done
