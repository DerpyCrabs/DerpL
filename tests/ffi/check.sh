#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT
cd "$root"
for module in mem nvme; do
    if [[ "$module" == mem ]]; then
        source_file="${ALUMINOS_DERP:+$ALUMINOS_DERP/kernel/memory/mem_c_abi.derp}"
        source_file="${source_file:-examples/aluminos_memory/mem_c_abi.derp}"
        consumer=tests/ffi/memory_consumer.rs
    else
        source_file="${ALUMINOS_DERP:+$ALUMINOS_DERP/drivers/nvme/nvme_c_abi.derp}"
        source_file="${source_file:-examples/aluminos_nvme/nvme_c_abi.derp}"
        consumer=tests/ffi/nvme_rust_consumer.rs
    fi
    "$derp" emit-rust-ffi "$source_file" -o "$out/$module.rs"
    for arch in aarch64 x86_64; do
        "$derp" build "$source_file" --freestanding --target "$arch-unknown-none-elf" --obj --release \
            --emit-h "$out/$module-$arch.h" -o "$out/$module-$arch.o"
    done
    crate="${module}_gen_ffi"
    rustc --edition 2024 -D warnings --crate-type rlib --crate-name "$crate" "$out/$module.rs" -o "$out/lib$crate.rlib"
    rustc --edition 2024 -D warnings "$consumer" --extern "$crate=$out/lib$crate.rlib" \
        -C link-arg="$out/$module-x86_64.o" -o "$out/$module"
    "$out/$module"
done
"$derp" emit-rust-ffi tests/ffi/ffi_soundness_cases.derp -o "$out/contracts.rs"
grep -Fq 'pub fn update(out: &mut u32) -> i32' "$out/contracts.rs"
grep -Fq 'pub fn produce() -> Result<u32, i32>' "$out/contracts.rs"
grep -Fq 'pub unsafe fn raw_bytes(p: *const u8, n: usize)' "$out/contracts.rs"
rustc --edition 2024 -D warnings --crate-type rlib "$out/contracts.rs" -o "$out/libcontracts.rlib"
