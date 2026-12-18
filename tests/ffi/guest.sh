#!/usr/bin/env bash
# Boot generated memory bindings on QEMU. The release gate also compares OS ports.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
os="${ALUMINOS_DERP:-}"
rust="${ALUMINOS_RUST:-}"
out="$(mktemp -d)"
cleanup() {
    if [[ -n ${DERP_TEST_ARTIFACTS:-} ]]; then
        for file in log guest.elf; do
            if [[ -f $out/$file ]]; then cp "$out/$file" "$DERP_TEST_ARTIFACTS/"; fi
        done
    fi
    rm -rf -- "$out"
}
trap cleanup EXIT
arch=${1:-x86_64}
case "$arch" in
    x86_64) board=qemu_q35; triple=x86_64-unknown-linux-gnu ;;
    aarch64) board=qemu_virt; triple=aarch64-unknown-linux-gnu ;;
    *) echo 'expected x86_64 or aarch64' >&2; exit 2 ;;
esac
profile=(--freestanding --target "$arch-unknown-none-elf" --obj --release)
flags=(-C panic=abort -C no-redzone=yes -C relocation-model=static -C opt-level=2)
if [[ $arch == aarch64 ]]; then flags+=(-C target-feature=-outline-atomics,+strict-align); fi
fixture="$root/tests/fixtures/ffi/board"
source_file="$root/examples/aluminos_memory/mem_c_abi.derp"
boot="$fixture/boot_$arch.S"
linker="$fixture/kernel_$arch.ld"
refs=()
objects=()
if [[ -n "$os" || -n "$rust" ]]; then
    : "${os:?Set ALUMINOS_DERP}" "${rust:?Set ALUMINOS_RUST}"
    boot="$os/arch/boot_$arch.S"
    linker="$os/board/$board/kernel_$arch.ld"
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
    cp "$root/tests/ffi/heap_guest.rs" "$out/"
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
    RUSTFLAGS="${flags[*]}" cargo build --target "$triple" --offline --locked --manifest-path "$rust/kernel/memory/Cargo.toml" \
        --target-dir "$out/cargo" --profile dev -p aluminos-memory
    spin="$(find "$out/cargo" -name 'libspin-*.rlib' -print -quit)"
    test -n "$spin"
    memory="$out/cargo/$triple/debug/libaluminos_memory.rlib"
    refs=(--cfg ports -L "dependency=$(dirname "$spin")" --extern "aluminos_memory=$memory")
    objects=(--wrap=realloc --wrap=aligned_alloc "$out/client.o" "$out/provider.o" "$out/leaves.o" "$memory")
fi
cp "$root/tests/ffi/guest.rs" "$out/"
"$derp" emit-rust-ffi "$source_file" -o "$out/mem.rs"
"$derp" build "$source_file" "${profile[@]}" -o "$out/mem.o"
rustc --target "$triple" --edition 2024 "${flags[@]}" --crate-type rlib --crate-name mem_gen_ffi "$out/mem.rs" -o "$out/libmem_gen_ffi.rlib"
rustc --target "$triple" --edition 2024 "${flags[@]}" --crate-type=staticlib "$out/guest.rs" \
    "${refs[@]}" --extern "mem_gen_ffi=$out/libmem_gen_ffi.rlib" -o "$out/guest.a"
clang --target="$arch-unknown-none-elf" -ffreestanding -c "$boot" -o "$out/boot.o"
ld.lld -T "$linker" --gc-sections "$out/boot.o" "$out/guest.a" \
    "${objects[@]}" "$out/mem.o" "$out/libmem_gen_ffi.rlib" -o "$out/guest.elf"
if [[ $arch == aarch64 ]]; then
    timeout 15 qemu-system-aarch64 -machine virt -accel tcg -cpu cortex-a72 -m 128M -nodefaults \
        -monitor none -display none -no-reboot -nic none -serial "file:$out/log" -kernel "$out/guest.elf"
else
    timeout 15 qemu-system-x86_64 -machine q35 -accel tcg -cpu qemu64 -m 128M -nodefaults \
    -monitor none -display none -no-reboot -nic none -debugcon "file:$out/log" -kernel "$out/guest.elf"
fi
cat "$out/log"
grep -Fxq 'PASS memory ABI 30 cases' "$out/log"
if [[ -n "$os" ]]; then
    grep -Fxq 'PASS firmware 119 cases, leases 150 cases' "$out/log"
    grep -Fxq 'PASS heap ABI 13 allocation failures and recovery' "$out/log"
fi
