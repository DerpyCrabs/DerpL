#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DERP="${DERP:-/home/crab/Projects/DerpLang/target/release/derp}"
CACHE_DIR="/tmp/aluminos_zero_rust_cache"
LIB_OUT="/tmp/aluminos_zero_rust_lib.a"
BOOT_OBJ="/tmp/aluminos_zero_rust_boot.o"
ELF_OUT="/tmp/aluminos_zero_rust.elf"

echo "==> [1/4] Compiling pure DerpLang bare-metal aarch64 kernel (0% Rust)..."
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

echo "==> [4/4] Copying ELF to spark-1 and live-booting on qemu-system-aarch64..."
scp -q "$ELF_OUT" spark-1:/tmp/aluminos_zero_rust.elf
ssh spark-1 'timeout 15 qemu-system-aarch64 -machine virt -cpu cortex-a57 -m 512M -nographic -no-reboot \
    -device nvme,serial=DERP-ZERO-RUST,id=nvme0 \
    -device virtio-gpu-pci,disable-legacy=on,disable-modern=off \
    -kernel /tmp/aluminos_zero_rust.elf'
