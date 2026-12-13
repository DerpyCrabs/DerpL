#!/usr/bin/env bash
# Isolated PVH / virt integration test using the real AluminOS memory crate,
# DerpLang memory exports, and the port's startup code and linker script.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
os="${ALUMINOS_DERP:?Set ALUMINOS_DERP to the DerpLang OS checkout}"
rust="${ALUMINOS_RUST:?Set ALUMINOS_RUST to the Rust OS checkout}"
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT
arch=${1:-x86_64}
case "$arch" in
    x86_64) board=qemu_q35; triple=x86_64-unknown-linux-gnu ;;
    aarch64) board=qemu_virt; triple=aarch64-unknown-linux-gnu ;;
    *) echo 'expected x86_64 or aarch64' >&2; exit 2 ;;
esac
cp "$root/tests/fixtures/ffi/port_leaves.derp" "$out/"
cat >"$out/derp.toml" <<TOML
[package]
entry = "port_leaves.derp"
[dependencies]
wifi = { path = "$(realpath --relative-to="$out" "$os/drivers/iwl_block_1to1")" }
frames1 = { path = "$(realpath --relative-to="$out" "$os/kernel/memory_1to1")" }
TOML
"$derp" build "$out" --freestanding --target "$arch-unknown-none-elf" --obj --release -o "$out/leaves.o"
cp "$rust/drivers/iwlwifi/src/firmware.rs" "$out/firmware.rs"
cp "$root/tests/ffi/"{guest,heap_guest}.rs "$out/"
profile=(--freestanding --target "$arch-unknown-none-elf" --obj --release)
"$derp" build "$os/kernel/mem_host/heap_abi.derp" "${profile[@]}" --no-alloc -o "$out/provider.o"
"$derp" build "$root/tests/pass/heap_client.derp" "${profile[@]}" -o "$out/client.o"
for part in provider client; do
    allowed='^(memcpy|memmove|memset|derp_trap)$'
    if [[ $part == client ]]; then allowed="$allowed|^(realloc|aligned_alloc|free)$"; fi
    llvm-nm --undefined-only --format=posix "$out/$part.o" > "$out/$part.symbols"
    awk '{print $1}' "$out/$part.symbols" | grep -Ev "$allowed" > "$out/unexpected" || test $? = 1
    if [[ -s "$out/unexpected" ]]; then cat "$out/unexpected" >&2; exit 1; fi
done
source_file="$os/kernel/memory/mem_c_abi.derp"
"$derp" emit-rust-ffi "$source_file" -o "$out/mem.rs"
"$derp" build "$source_file" --freestanding --target "$arch-unknown-none-elf" --obj --release -o "$out/mem.o"
flags=(-C panic=abort -C no-redzone=yes -C relocation-model=static -C opt-level=2)
if [[ $arch == aarch64 ]]; then flags+=(-C target-feature=-outline-atomics,+strict-align); fi
RUSTFLAGS="${flags[*]}" cargo build --target "$triple" --offline --locked --manifest-path "$rust/kernel/memory/Cargo.toml" \
    --target-dir "$out/cargo" --profile dev -p aluminos-memory
rustc --target "$triple" --edition 2024 "${flags[@]}" --crate-type rlib --crate-name mem_gen_ffi "$out/mem.rs" -o "$out/libmem_gen_ffi.rlib"
spin="$(find "$out/cargo" -name 'libspin-*.rlib' -print -quit)"
test -n "$spin"
rustc --target "$triple" --edition 2024 "${flags[@]}" --crate-type=staticlib "$out/guest.rs" \
    -L "dependency=$(dirname "$spin")" --extern "mem_gen_ffi=$out/libmem_gen_ffi.rlib" \
    --extern "aluminos_memory=$out/cargo/$triple/debug/libaluminos_memory.rlib" -o "$out/guest.a"
clang --target="$arch-unknown-none-elf" -ffreestanding -c "$os/arch/boot_$arch.S" -o "$out/boot.o"
ld.lld -T "$os/board/$board/kernel_$arch.ld" --gc-sections "$out/boot.o" "$out/guest.a" \
    --wrap=realloc --wrap=aligned_alloc "$out/client.o" "$out/provider.o" \
    "$out/leaves.o" "$out/mem.o" "$out/libmem_gen_ffi.rlib" "$out/cargo/$triple/debug/libaluminos_memory.rlib" -o "$out/guest.elf"
if [[ $arch == aarch64 ]]; then
    timeout 15 qemu-system-aarch64 -machine virt -accel tcg -cpu cortex-a72 -m 128M -nodefaults \
        -monitor none -display none -no-reboot -nic none -serial "file:$out/log" -kernel "$out/guest.elf"
else
    timeout 15 qemu-system-x86_64 -machine q35 -accel tcg -cpu qemu64 -m 128M -nodefaults \
    -monitor none -display none -no-reboot -nic none -debugcon "file:$out/log" -kernel "$out/guest.elf"
fi
cat "$out/log"
grep -Fxq 'PASS memory ABI 30 cases' "$out/log"
grep -Fxq 'PASS firmware 119 cases, leases 150 cases' "$out/log"
grep -Fxq 'PASS heap ABI 13 allocation failures and recovery' "$out/log"
