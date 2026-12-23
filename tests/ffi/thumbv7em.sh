#!/usr/bin/env bash
# Exercise the driver through the same cross toolchain used by board builds.
set -euo pipefail
export LC_ALL=C
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT
cd "$root"
fixture=tests/fixtures/thumbv7em/abi.derp
target=thumbv7em-none-eabihf
flags=(--target "$target" --freestanding --no-alloc --target-dir "$out/cache")
"$derp" build "$fixture" "${flags[@]}" --obj --release -g -o "$out/abi.o"
"$derp" emit-h "$fixture" "${flags[@]}" -o "$out/abi.h"
"$derp" emit-rust-ffi "$fixture" "${flags[@]}" -o "$out/abi.rs"
grep -Fq 'size_t swap_word(size_t x)' "$out/abi.h"
grep -Fq 'ptrdiff_t swap_signed(ptrdiff_t x)' "$out/abi.h"
grep -Fq 'swap_word(x: usize) -> usize' "$out/abi.rs"
grep -Fq 'swap_signed(x: isize) -> isize' "$out/abi.rs"
llvm-readelf -h -A -S --stack-sizes "$out/abi.o" > "$out/metadata"
for field in ELF32 'Machine:.*ARM' 'ARM v7E-M' 'AAPCS VFP' '\.text.timer' '\.debug_info' '\.stack_sizes' '[0-9]+ +timer_irq'; do
    grep -Eq "$field" "$out/metadata" || { echo "missing $field" >&2; exit 1; }
done
llvm-objdump -d --no-show-raw-insn "$out/abi.o" > "$out/instructions"
for op in dmb dsb isb wfi wfe sev cpsid ldrex strex 'vmul\.f32' str ldr; do
    grep -Eq "[[:space:]]$op([[:space:]]|$)" "$out/instructions" || { echo "missing $op" >&2; exit 1; }
done
test "$(grep -c 'mrs.*primask' "$out/instructions")" -eq 2
test "$(grep -c 'msr.*primask' "$out/instructions")" -eq 2
test "$(grep -c 'rev[[:space:]]' "$out/instructions")" -eq 2
llvm-nm --undefined-only "$out/abi.o" > "$out/undefined"
if grep -Ev ' (derp_trap|__aeabi_mem.*)$' "$out/undefined"; then exit 1; fi

for module in core/effect core/fixed kernel/dma; do
    "$derp" check "std/$module.derp" "${flags[@]}"
done

reject() {
    local expected="$1"
    shift
    if "$derp" "$@" > "$out/diagnostic" 2>&1 || ! grep -Fq "$expected" "$out/diagnostic"; then
        echo "expected rejection with $expected from $*" >&2
        cat "$out/diagnostic" >&2
        exit 1
    fi
}

invalid() {
    printf '%s\n' "$2" > "$out/bad.derp"
    reject "$1" check "$out/bad.derp" "${flags[@]}"
}

invalid 'integer literal does not fit' 'fn big() -> usize { return 4294967296; }'
invalid 'negative integer literal does not fit' 'fn small() -> isize { return -2147483649isize; }'
invalid 'integer pattern does not fit' 'fn pattern(x: usize) -> bool { return match x { 4294967296 => true, _ => false }; }'
invalid 'shift amount out of range' 'const X: usize = 1; const Y: usize = comptime { X << 32u32 };'
invalid 'target object size limit' 'fn big() -> usize { return size_of::[[u32; 1073741824]](); }'
invalid 'target object size limit' 'const N: usize = comptime { size_of::[[u32; 1073741824]]() };'
invalid '64-bit atomic operations' 'fn get() -> u64 { let a = AtomicU64.new(0u64); return a.load(Ordering.Acquire); }'
invalid 'DL2008' 'static_assert(target_os() != "none");'
reject 'requires --freestanding' check "$fixture" --target "$target"
for mode in verify miri; do reject 'require a 64-bit target' "$mode" "$fixture" "${flags[@]}"; done
reject 'require a 64-bit target' build "$fixture" "${flags[@]}" --verify-elide-checks --obj -o "$out/bad.o"
