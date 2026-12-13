#!/usr/bin/env bash
# Boot the board's scheduler + IRQ path independently of unfinished kernel services.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
os="${ALUMINOS_DERP:-}"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
if [[ -n "$os" ]]; then
    board="$os/board/qemu_virt"
    boot="$os/arch/boot_aarch64.S"
    hw="$os/arch/aarch64/hw_aarch64.S"
    linker="$board/kernel_aarch64.ld"
else
    fixture="$root/tests/fixtures/ffi/board"
    boot="$fixture/boot_aarch64.S"
    hw="$fixture/hw_aarch64.S"
    linker="$fixture/kernel_aarch64.ld"
    board="$out/board"
    mkdir "$board"
    cp "$fixture/"*.derp "$root/examples/aluminos_zero_rust/uart_pl011.derp" "$board/"
    cat >"$board/derp.toml" <<TOML
[package]
entry = "gic_timer_hw.derp"
[dependencies]
aluminos_arch = { path = "$(realpath --relative-to="$board" "$root/examples/aluminos_arch")" }
aluminos_scheduler = { path = "$(realpath --relative-to="$board" "$root/examples/aluminos_scheduler")" }
TOML
fi
cat >"$out/derp.toml" <<TOML
[package]
entry = "irq.derp"
[dependencies]
board = { path = "$(realpath --relative-to="$out" "$board")" }
TOML
cat >"$out/irq.derp" <<'DERP'
import board.gic_timer_hw.{run_live_gic_timer_hw};
import board.uart_pl011.{kernel_panic};
@export("C")
pub fn derp_trap(message: *u8, length: usize) can(Mmio, Ffi, RawPtr) {
    kernel_panic(slice_from_raw(message, length));
}
@export("C")
pub fn aluminos_derp_kernel_main() can(Mmio, RawPtr, Ffi) {
    run_live_gic_timer_hw();
}
DERP
target=aarch64-unknown-none-elf
"$derp" build "$out" --freestanding --target "$target" --release --obj -o "$out/irq.o"
for asm in "$boot" "$hw"; do
    clang --target="$target" -mgeneral-regs-only -ffreestanding -c "$asm" -o "$out/${asm##*/}.o"
done
ld.lld -T "$linker" --gc-sections "$out/"*.o -o "$out/irq.elf"
for version in 2 3; do
    timeout 12 qemu-system-aarch64 -machine "virt,gic-version=$version" -cpu cortex-a72 -accel tcg \
        -m 256M -smp 1 -nodefaults -monitor none -display none -no-reboot -nic none \
        -serial "file:$out/log" -kernel "$out/irq.elf" || { cat "$out/log"; exit 1; }
    cat "$out/log"
    grep -Eq "OK .*gic=v$version, .*ppi=30, irqs=3, sched_ticks=3," "$out/log"
done
