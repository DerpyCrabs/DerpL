#!/usr/bin/env bash
# Boot the board's scheduler + IRQ path independently of unfinished kernel services.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
derp="${DERP:-$root/bin/derp}"
os="${ALUMINOS_DERP:?Set ALUMINOS_DERP to the DerpLang OS checkout}"
os="$(realpath "$os")"
export DERP_STD_DIR="${DERP_STD_DIR:-$root/std}"
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
cat >"$out/derp.toml" <<TOML
[package]
entry = "irq.derp"
[dependencies]
board = { path = "$(realpath --relative-to="$out" "$os/board/qemu_virt")" }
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
for asm in boot_aarch64 aarch64/hw_aarch64; do
    clang --target="$target" -mgeneral-regs-only -ffreestanding -c "$os/arch/$asm.S" -o "$out/${asm##*/}.o"
done
ld.lld -T "$os/board/qemu_virt/kernel_aarch64.ld" --gc-sections "$out/"*.o -o "$out/irq.elf"
for version in 2 3; do
    timeout 12 qemu-system-aarch64 -machine "virt,gic-version=$version" -cpu cortex-a72 -accel tcg \
        -m 256M -smp 1 -nodefaults -monitor none -display none -no-reboot -nic none \
        -serial "file:$out/log" -kernel "$out/irq.elf" || { cat "$out/log"; exit 1; }
    cat "$out/log"
    grep -Eq "OK .*gic=v$version, .*ppi=30, irqs=3, sched_ticks=3," "$out/log"
done
