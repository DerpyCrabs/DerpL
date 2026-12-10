#!/usr/bin/env bash
# Run the closure gates against a built self-hosted compiler.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
export DERP_STD_DIR="$root/std"
derpc=${DERPC:-"$root/bin/derpc"}
mkdir -p target
out=$(mktemp -d "$root/target/v2-g2.XXXXXX")
echo "V2-G2 evidence in $out"
suite=tests/pass/v2_closures.derp
warnings=(-Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function)

ASAN_OPTIONS=detect_leaks=1 "$derpc" test --sanitize "$suite"
PATH="" "$derpc" miri --test "$suite"
"$derpc" emit-c --test "$suite" -o "$out/tests.c"
for cc in clang gcc; do
    "$cc" -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all "${warnings[@]}" "$out/tests.c" -o "$out/$cc"
    "$out/$cc"
done

for source in tests/fail/v2_closure_*.derp; do
    expected=$(sed -n '1s|^// expect-error: ||p' "$source")
    log="$out/$(basename "$source" .derp).log"
    if "$derpc" check "$source" >"$log" 2>&1 || ! grep -Fq "error[$expected]" "$log"; then
        cat "$log" >&2
        echo "Expected $expected for $source" >&2
        exit 1
    fi
done
alias_test=tests/miri_fail/v2_closure_capture_alias.derp
"$derpc" check "$alias_test"
if PATH="" "$derpc" miri "$alias_test" >"$out/miri-alias.log" 2>&1; then
    echo "Expected Miri to detect the conflicting write" >&2
    exit 1
fi
grep -Fq 'MIRI-UB: shared borrow write' "$out/miri-alias.log"

"$derpc" emit-c --freestanding tests/pass/v2_closure_freestanding.derp -o "$out/freestanding.c"
grep -Eq 'void\* env; .*\(\*call\)\(void\*' "$out/freestanding.c"
grep -Eq '&\(struct dl_env_[0-9]+\)' "$out/freestanding.c"
if grep -nE 'malloc|calloc|realloc|alloc_bytes' "$out/freestanding.c"; then
    echo "Unexpected allocator in freestanding closure fixture" >&2
    exit 1
fi
for target in x86_64-unknown-none-elf aarch64-unknown-none-elf; do
    obj="$out/$target.o"
    clang --target="$target" -std=c23 -O2 -ffreestanding -fno-stack-protector -fno-builtin \
        "${warnings[@]}" -c "$out/freestanding.c" -o "$obj"
    nm --defined-only "$obj" | grep -Eq ' T closure_sum$'
    nm -u "$obj" >"$out/$target.undefined"
    test ! -s "$out/$target.undefined"
    llvm-objdump -d --disassemble-symbols=closure_sum "$obj" >"$out/$target.asm"
    if grep -Eq '\b(callq?|jmpq?)[[:space:]]+\*|\b(blr|br)[[:space:]]+x[0-9]+' "$out/$target.asm"; then
        echo "Unexpected indirect branch in optimized closure fixture for $target" >&2
        exit 1
    fi
done
cat >"$out/abi.c" <<'C'
#include <stdint.h>
typedef uint64_t (*plain_fn)(uint64_t);
extern plain_fn closure_plain(void);
extern uint64_t closure_sum(uint64_t, uint64_t);
typedef struct { void* env; uint64_t (*call)(void*, uint64_t); } callback;
extern uint64_t call_scoped(callback, uint64_t);
static uint64_t add(void* env, uint64_t x) { return x + *(const uint64_t*)env; }
int main(void) {
    uint64_t offset = 30;
    if (call_scoped((callback){ &offset, add }, 12) != 42) return 1;
    return closure_plain()(40) != 42 || closure_sum(12, 30) != 42;
}
C
clang -std=c23 -O2 "$out/abi.c" "$out/freestanding.c" -o "$out/abi"
"$out/abi"
"$derpc" emit-rust-ffi tests/pass/v2_closure_freestanding.derp -o "$out/bindings.rs"
rustc --edition 2024 -D warnings --crate-type lib "$out/bindings.rs" -o "$out/bindings.rlib"
echo "V2-G2 passed"
