#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
DERP="${DERP:-$ROOT_DIR/bin/derp}"
CACHE_DIR="/tmp/aluminos_zero_rust_cache"
LIB_OUT="/tmp/aluminos_zero_rust_lib.a"
BOOT_OBJ="/tmp/aluminos_zero_rust_boot.o"
ELF_OUT="/tmp/aluminos_zero_rust.elf"

echo "==> [1/4] Compiling pure DerpL bare-metal aarch64 kernel (0% Rust)..."
(cd "$SCRIPT_DIR" && "$DERP" build kernel_main.derp \
    --freestanding \
    --modular \
    --lib \
    --target aarch64-unknown-none-elf \
    --release \
    --target-dir "$CACHE_DIR" \
    -o "$LIB_OUT")

echo "==> [2/4] Assembling boot.S for aarch64-unknown-none-elf..."
clang --target=aarch64-unknown-none-elf -mgeneral-regs-only -ffreestanding \
    -c "$SCRIPT_DIR/boot.S" -o "$BOOT_OBJ"

echo "==> [3/4] Linking bare-metal aarch64 ELF with ld.lld..."
ld.lld -T "$SCRIPT_DIR/kernel.ld" --gc-sections \
    "$BOOT_OBJ" "$LIB_OUT" -o "$ELF_OUT"

echo "==> ELF summary:"
ls -lh "$ELF_OUT"
llvm-size "$ELF_OUT"
echo "Symbol count: $(llvm-nm "$ELF_OUT" | wc -l)"

if [[ "${1:-}" == "--build-only" ]]; then
    exit 0
fi

QEMU="${QEMU:-qemu-system-aarch64}"
if ! command -v "$QEMU" >/dev/null 2>&1 && [[ -x "$ROOT_DIR/target/qemu/usr/bin/qemu-system-aarch64" ]]; then
    QEMU="$ROOT_DIR/target/qemu/usr/bin/qemu-system-aarch64"
    export QEMU_MODULE_DIR="$ROOT_DIR/target/qemu/usr/lib/qemu"
fi
echo "==> [4/4] Live-booting bare-metal aarch64 kernel locally on $QEMU..."
timeout 15 "$QEMU" -machine virt -cpu cortex-a57 -m 512M -nographic -no-reboot \
    -device nvme,serial=DERP-ZERO-RUST,id=nvme0 \
    -device virtio-gpu-pci,disable-legacy=on,disable-modern=off \
    -kernel "$ELF_OUT"
