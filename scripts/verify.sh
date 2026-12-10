#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "==> 1. Running Rust unit tests across all crates"
cargo test

DERP_BIN="$ROOT/target/debug/derp"
cargo build -p derp_cli

echo "==> 2. Running positive tests under Clang C23 + ASan/UBSan"
for f in tests/pass/*.derp tests/os_examples/*.derp; do
    if grep -q "^@test" "$f"; then
        echo "  [TEST] $f"
        "$DERP_BIN" test "$f" --sanitize
    fi
    echo "  [FREESTANDING OBJ] $f"
    "$DERP_BIN" build "$f" --freestanding -o "/tmp/derplang_$(basename "$f").o"
    rm -f "/tmp/derplang_$(basename "$f").o" "/tmp/derplang_$(basename "$f").c"
done

echo "==> 3. Testing freestanding C ABI object linking into C23 host"
"$DERP_BIN" build tests/os_examples/c_abi_bridge.derp --freestanding --obj -o /tmp/derplang_c_abi_bridge.o
clang -std=c23 -Wall -Wextra -Werror -fsanitize=address,undefined \
    tests/os_examples/c_abi_host.c /tmp/derplang_c_abi_bridge.o -o /tmp/derplang_c_abi_host.out
/tmp/derplang_c_abi_host.out
rm -f /tmp/derplang_c_abi_bridge.o /tmp/derplang_c_abi_bridge.c /tmp/derplang_c_abi_host.out

echo "==> 4. Running negative compile-fail soundness tests"
for f in tests/fail/*.derp; do
    expected="$(head -n 1 "$f" | sed -n 's|^// expect-error: *||p')"
    if [[ -z "$expected" ]]; then
        echo "FAIL: $f missing '// expect-error: DLxxxx' header"
        exit 1
    fi
    set +e
    out="$("$DERP_BIN" check "$f" --json 2>&1)"
    status=$?
    set -e
    if [[ $status -eq 0 ]]; then
        echo "FAIL: $f compiled unexpectedly (expected $expected)"
        exit 1
    fi
    if ! grep -q "\"code\":\"$expected\"" <<<"$out"; then
        echo "FAIL: $f expected error $expected, got:"
        echo "$out"
        exit 1
    fi
    echo "  [FAIL-OK] $f -> $expected"
done

echo "==> 5. Running stdlib, DerpEcosystem, & AluminOS (7 crates + Kyber-lite sched) modular tests under ASan/UBSan/LSan"
ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test tests/std_tests.derp --sanitize
ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test tests/std_tests.derp --modular --target-dir /tmp/derplang_verify_std_cache --sanitize
ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test tests/std_eco_tests.derp --modular --target-dir /tmp/derplang_verify_eco_std_cache --sanitize
"$DERP_BIN" build std/crypto.derp --freestanding --obj -o /tmp/derplang_verify_crypto.o
"$DERP_BIN" test examples/aluminos_nvme/nvme_tests.derp --modular --target-dir /tmp/derplang_verify_nvme_cache --sanitize
"$DERP_BIN" test examples/aluminos_virtio/virtio_tests.derp --modular --target-dir /tmp/derplang_verify_virtio_cache --sanitize
"$DERP_BIN" test examples/aluminos_block/block_tests.derp --modular --target-dir /tmp/derplang_verify_block_cache --sanitize
"$DERP_BIN" test examples/aluminos_block/block_sched_tests.derp --modular --target-dir /tmp/derplang_verify_sched_cache --sanitize
"$DERP_BIN" test examples/aluminos_display/display_tests.derp --modular --target-dir /tmp/derplang_verify_display_cache --sanitize
"$DERP_BIN" test examples/aluminos_pci/pci_tests.derp --modular --target-dir /tmp/derplang_verify_pci_cache --sanitize
"$DERP_BIN" test examples/aluminos_memory/mem_tests.derp --modular --target-dir /tmp/derplang_verify_mem_cache --sanitize
"$DERP_BIN" test examples/aluminos_ext4/ext4_tests.derp --modular --target-dir /tmp/derplang_verify_ext4_cache --sanitize
"$DERP_BIN" test examples/aluminos_scheduler/sched_tests.derp --modular --target-dir /tmp/derplang_verify_schedcore_cache --sanitize
"$DERP_BIN" test examples/aluminos_fs/fs_tests.derp --modular --target-dir /tmp/derplang_verify_fs_cache --sanitize
"$DERP_BIN" test examples/aluminos_net/net_tests.derp --modular --target-dir /tmp/derplang_verify_net_cache --sanitize
"$DERP_BIN" test examples/aluminos_acpi_drivers/hw_tests.derp --modular --target-dir /tmp/derplang_verify_hw_cache --sanitize
"$DERP_BIN" test examples/aluminos_ui/ui_tests.derp --modular --target-dir /tmp/derplang_verify_ui_cache --sanitize
"$DERP_BIN" test examples/aluminos_usb/usb_tests.derp --modular --target-dir /tmp/derplang_verify_usb_cache --sanitize
"$DERP_BIN" test examples/aluminos_arch/arch_tests.derp --modular --target-dir /tmp/derplang_verify_arch_cache --sanitize
"$DERP_BIN" test examples/aluminos_iwlwifi/iwl_tests.derp --modular --target-dir /tmp/derplang_verify_iwl_cache --sanitize
"$DERP_BIN" test examples/aluminos_personalities/pers_tests.derp --modular --target-dir /tmp/derplang_verify_pers_cache --sanitize
"$DERP_BIN" test examples/aluminos_gpu/gpu_tests.derp --modular --target-dir /tmp/derplang_verify_gpu_cache --sanitize
"$DERP_BIN" test examples/aluminos_runtime/rt_tests.derp --modular --target-dir /tmp/derplang_verify_rt_cache --sanitize
"$DERP_BIN" test examples/derp_ecosystem/eco_tests.derp --modular --target-dir /tmp/derplang_verify_eco_comp_cache --sanitize
(cd "$ROOT/examples/derp_ecosystem_daemon" && ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test --target-dir /tmp/derplang_verify_eco_daemon_cache --sanitize)
(cd "$ROOT/examples/derp_compositor" && ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test --target-dir /tmp/derplang_verify_compositor_cache --sanitize)
(cd "$ROOT/examples/derp_compositor" && "$DERP_BIN" build --release --target-dir /tmp/derplang_verify_compositor_rel_cache -o /tmp/derplang_verify_compositor_bin)
comp_out="$(/tmp/derplang_verify_compositor_bin --self-test)"
grep -q "ALL LIVE CHECKS PASSED" <<<"$comp_out"
(cd "$ROOT/examples/derp_smithay" && ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test smithay_tests.derp --modular --target-dir /tmp/derplang_verify_smithay_cache --sanitize)
(cd "$ROOT/examples/derp_ecosystem_native" && ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test native_tests.derp --modular --target-dir /tmp/derplang_verify_econative_cache --sanitize)
(cd "$ROOT/examples/derp_ecosystem_session" && ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test session_tests.derp --modular --target-dir /tmp/derplang_verify_ecosess_cache --sanitize)
(cd "$ROOT/examples/derp_ecosystem_session" && "$DERP_BIN" build main.derp --modular --release --target-dir /tmp/derplang_verify_ecosess_rel_cache -o /tmp/derplang_verify_ecosess_bin)
sess_out="$(/tmp/derplang_verify_ecosess_bin --self-test)"
grep -q "ALL LIVE CHECKS PASSED" <<<"$sess_out"
(cd "$ROOT/examples/derp_media_server" && ASAN_OPTIONS=detect_leaks=1 "$DERP_BIN" test media_tests.derp --modular --target-dir /tmp/derplang_verify_media_cache --sanitize)
(cd "$ROOT/examples/derp_media_server" && "$DERP_BIN" build server_main.derp --modular --release --target-dir /tmp/derplang_verify_media_rel_cache -o /tmp/derplang_verify_media_bin)
media_out="$(/tmp/derplang_verify_media_bin --self-test)"
grep -q "ALL CHECKS PASSED" <<<"$media_out"
DERP="$DERP_BIN" bash "$ROOT/examples/aluminos_zero_rust/build_and_boot.sh" --build-only
"$DERP_BIN" build examples/derp_json_cli/main.derp --modular --target-dir /tmp/derplang_verify_cli_cache --sanitize -o /tmp/derplang_verify_json_cli
ASAN_OPTIONS=detect_leaks=1 /tmp/derplang_verify_json_cli "$ROOT/bench/scale_50mod/results.json" >/dev/null
rm -rf /tmp/derplang_verify_* /tmp/aluminos_zero_rust_cache /tmp/aluminos_zero_rust_lib.a /tmp/aluminos_zero_rust_boot.o /tmp/aluminos_zero_rust.elf

echo "==> 6. Verifying derp test --list/--filter, derp bindgen, and derp lsp"
"$DERP_BIN" test tests/pass/ergonomics_w4.derp --list | grep -q "test_slice_range_sugar"
"$DERP_BIN" test tests/pass/ergonomics_w4.derp --filter slice_range --sanitize | grep -q "1 passed, 0 failed"
if [[ -f /usr/include/drm/drm.h ]]; then
    "$DERP_BIN" bindgen /usr/include/drm/drm.h -o /tmp/derplang_verify_drm.derp
    "$DERP_BIN" check /tmp/derplang_verify_drm.derp
    rm -f /tmp/derplang_verify_drm.derp
fi

echo "==> 7. Verifying Stage 0 -> Stage 1 -> Stage 2 -> Stage 3 fixed-point self-hosting bootstrap"
bash "$ROOT/bootstrap/verify_bootstrap.sh"

echo "==> ALL DERPLANG CHECKS PASSED"
