#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export DERP_STD_DIR="$ROOT/std"

STAGE2="/tmp/derpc_stage2"
TMP_DIR=$(mktemp -d /tmp/derp_hardening_XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT

echo "=================================================================="
echo "=== DerpLang Hardening Verification Suite (G1, G2, G3, G4) ==="
echo "=================================================================="

echo ""
echo ">>> [Global] Stage 0 -> Stage 1 -> Stage 2 <-> Stage 3 Fixed-Point & Sanitizer Gate"
bash "$ROOT/bootstrap/verify_bootstrap.sh"

echo ""
echo ">>> [G1.1] UB-Free Arithmetic, Traps, Unlimited Generics & Sound restrict"
echo "  1a. Stage 2 derpc test --sanitize (ASan + UBSan + LSan)"
ASAN_OPTIONS=detect_leaks=1 "$STAGE2" test "$ROOT/tests/pass/ub_free_arith_and_generics.derp" --sanitize

echo "  1b. Stage 2 emit-c -> clang -std=c23 -O2 -fsanitize=undefined (no -fwrapv)"
"$STAGE2" emit-c "$ROOT/tests/pass/ub_free_arith_and_generics.derp" --test -o "$TMP_DIR/g1_ub.c"
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g1_ub.c" -o "$TMP_DIR/g1_ub_clang"
"$TMP_DIR/g1_ub_clang"

echo "  1c. Stage 2 emit-c -> gcc -std=c23 -O2 -fsanitize=undefined (no -fwrapv)"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g1_ub.c" -o "$TMP_DIR/g1_ub_gcc"
"$TMP_DIR/g1_ub_gcc"

echo "  1d. Sound restrict audit on emitted C23"
if grep -E 'dl_fn_m0_sum_pair_readonly\(.*restrict' "$TMP_DIR/g1_ub.c"; then
    echo "FAIL: sum_pair_readonly must NOT emit restrict on aliased read-only pointer params"
    exit 1
fi
if grep -E 'dl_fn_m0_read_with_raw_ptr\(.*restrict' "$TMP_DIR/g1_ub.c"; then
    echo "FAIL: read_with_raw_ptr must NOT emit restrict when raw pointer / trust is present"
    exit 1
fi
grep -q 'dl_fn_m0_sum_single_readonly(const dl_ty_m0_BigBlock\* restrict ' "$TMP_DIR/g1_ub.c"
grep -q 'dl_fn_m0_bump_exclusive(dl_ty_m0_BigBlock\* restrict ' "$TMP_DIR/g1_ub.c"
echo "  PASS: sound restrict rules verified (suppressed on dual-const & raw-ptr/trust, emitted on exclusive)"

echo ""
echo ">>> [G1.2] Generic Arity (Param #4 Bounds & Linearity) Negative Compile-Fail Gate"
for f in \
    "$ROOT/tests/fail/generic_param4_iface_bound.derp" \
    "$ROOT/tests/fail/generic_param4_send_bound.derp" \
    "$ROOT/tests/fail/generic_param4_sync_bound.derp" \
    "$ROOT/tests/fail/generic_struct_param4_linear.derp"
do
    exp=$(head -n 1 "$f" | sed -n 's|// expect-error: *||p')
    set +e
    out=$("$STAGE2" check "$f" 2>&1)
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] || ! printf '%s' "$out" | grep -q "$exp"; then
        echo "FAIL: Stage 2 did not reject $f with $exp (rc=$rc):"
        echo "$out"
        exit 1
    fi
    echo "  PASS [$exp] $(basename "$f")"
done

echo ""
echo ">>> [G1.3] Accurate #line Source Mapping (-g + llvm-symbolizer + addr2line + --no-line-directives)"
grep -q '^#line .*ub_free_arith_and_generics\.derp"$' "$TMP_DIR/g1_ub.c"
"$STAGE2" emit-c "$ROOT/tests/pass/ub_free_arith_and_generics.derp" --test --no-line-directives -o "$TMP_DIR/g1_nolines.c"
if grep -q '^#line ' "$TMP_DIR/g1_nolines.c"; then
    echo "FAIL: --no-line-directives still emitted #line directives"
    exit 1
fi
"$STAGE2" build "$ROOT/tests/pass/ub_free_arith_and_generics.derp" --test -g -o "$TMP_DIR/g1_dbg_bin"
for fn_name in sum_single_readonly bump_exclusive; do
    exp_line=$(grep -n "^fn ${fn_name}(" "$ROOT/tests/pass/ub_free_arith_and_generics.derp" | cut -d: -f1)
    sym_addr=$(nm "$TMP_DIR/g1_dbg_bin" | awk -v sym="dl_fn_m0_${fn_name}" '$3 == sym { print "0x" $1 }')
    if [ -z "$sym_addr" ]; then
        echo "FAIL: symbol dl_fn_m0_${fn_name} not found in $TMP_DIR/g1_dbg_bin"
        exit 1
    fi
    llvm_loc=$(llvm-symbolizer -e "$TMP_DIR/g1_dbg_bin" "$sym_addr")
    addr_loc=$(addr2line -e "$TMP_DIR/g1_dbg_bin" "$sym_addr")
    if ! printf '%s' "$llvm_loc" | grep -q "ub_free_arith_and_generics.derp:${exp_line}:"; then
        echo "FAIL: llvm-symbolizer mismatch for ${fn_name} (expected line ${exp_line}): $llvm_loc"
        exit 1
    fi
    if ! printf '%s' "$addr_loc" | grep -q "ub_free_arith_and_generics.derp:${exp_line}"; then
        echo "FAIL: addr2line mismatch for ${fn_name} (expected line ${exp_line}): $addr_loc"
        exit 1
    fi
    echo "  PASS [${fn_name}] -> ub_free_arith_and_generics.derp:${exp_line} (llvm-symbolizer & addr2line)"
done

echo ""
echo ">>> [G1.4] Freestanding Dual-Arch Gate (x86_64-unknown-none-elf + aarch64-unknown-none-elf, -Werror, nm -u clean)"
"$STAGE2" emit-c "$ROOT/examples/aluminos_nvme/nvme_c_abi.derp" --freestanding -o "$TMP_DIR/nvme_fs.c"
for triple in x86_64-unknown-none-elf aarch64-unknown-none-elf; do
    extra_flags=()
    if [ "$triple" = "aarch64-unknown-none-elf" ]; then
        extra_flags+=("-mgeneral-regs-only")
    fi
    obj="$TMP_DIR/nvme_${triple}.o"
    clang -std=c23 -O3 -ffreestanding -fno-builtin -fno-stack-protector \
        -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
        --target="$triple" "${extra_flags[@]}" \
        -c "$TMP_DIR/nvme_fs.c" -o "$obj"
    undefs=$(nm -u "$obj" | awk '{print $NF}' | sort -u)
    for sym in $undefs; do
        case "$sym" in
            memcpy|memset|memmove) ;;
            *)
                echo "FAIL: disallowed undefined symbol '$sym' in freestanding $obj"
                exit 1
                ;;
        esac
    done
    echo "  PASS [$triple] $(stat -c%s "$obj") bytes, 0 warnings, nm -u clean (${undefs//$'\n'/, })"
done

echo ""
echo ">>> [G2.1] MIR CFG Positive Test Suite (Stage 2 --sanitize, Clang -O2 UBSan, GCC -O2 UBSan)"
echo "  2a. Stage 2 derpc test tests/pass/mir_cfg.derp --sanitize (ASan + UBSan + LSan)"
ASAN_OPTIONS=detect_leaks=1 "$STAGE2" test "$ROOT/tests/pass/mir_cfg.derp" --sanitize

echo "  2b. Stage 2 emit-c -> clang -std=c23 -O2 -fsanitize=undefined"
"$STAGE2" emit-c "$ROOT/tests/pass/mir_cfg.derp" --test -o "$TMP_DIR/g2_mir.c"
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g2_mir.c" -o "$TMP_DIR/g2_mir_clang"
"$TMP_DIR/g2_mir_clang"

echo "  2c. Stage 2 emit-c -> gcc -std=c23 -O2 -fsanitize=undefined"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g2_mir.c" -o "$TMP_DIR/g2_mir_gcc"
"$TMP_DIR/g2_mir_gcc"

echo ""
echo ">>> [G2.2] MIR CFG Negative Adversarial Gate (7 tests/fail/mir_*.derp)"
MIR_FAIL_COUNT=0
for f in "$ROOT"/tests/fail/mir_*.derp; do
    exp=$(head -n 1 "$f" | sed -n 's|// expect-error: *||p')
    set +e
    out=$("$STAGE2" check "$f" 2>&1)
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] || ! printf '%s' "$out" | grep -q "$exp"; then
        echo "FAIL: Stage 2 MIR checker did not reject $f with $exp (rc=$rc):"
        echo "$out"
        exit 1
    fi
    echo "  PASS [$exp] $(basename "$f")"
    MIR_FAIL_COUNT=$((MIR_FAIL_COUNT + 1))
done
if [ "$MIR_FAIL_COUNT" -lt 6 ]; then
    echo "FAIL: expected >= 6 tests/fail/mir_*.derp, found $MIR_FAIL_COUNT"
    exit 1
fi
echo "  PASS: $MIR_FAIL_COUNT/$MIR_FAIL_COUNT adversarial MIR negative tests rejected with exact DLxxxx codes!"

echo ""
echo ">>> [G2.3] derpc dump-mir CFG Inspection Gate"
"$STAGE2" dump-mir "$ROOT/tests/pass/mir_cfg.derp" > "$TMP_DIR/mir_cfg.mir"
grep -q '^    bb0: {$' "$TMP_DIR/mir_cfg.mir"
grep -q 'branch ' "$TMP_DIR/mir_cfg.mir"
grep -q 'goto -> bb' "$TMP_DIR/mir_cfg.mir"
grep -q 'DeferPush(' "$TMP_DIR/mir_cfg.mir"
grep -q 'ErrDeferPush(' "$TMP_DIR/mir_cfg.mir"
grep -q 'DeferExec(' "$TMP_DIR/mir_cfg.mir"
grep -q 'StorageLive(' "$TMP_DIR/mir_cfg.mir"
grep -q 'StorageDead(' "$TMP_DIR/mir_cfg.mir"
grep -q 'BorrowShared' "$TMP_DIR/mir_cfg.mir"
grep -q 'return;' "$TMP_DIR/mir_cfg.mir"
echo "  PASS: derpc dump-mir emitted valid typed CFG ($(wc -l < "$TMP_DIR/mir_cfg.mir") lines, blocks/places/defers/borrows/terminators verified)"

echo ""
echo ">>> [G2.4] Anti-Cheating Single-Truth Architecture Audit"
if grep -qE 'DL3001|DL3002|DL3003|DL3004|DL3101|DL3102|DL3103|DL3104' "$ROOT/bootstrap/check.derp"; then
    echo "FAIL: duplicate AST linear/borrow diagnostics found in bootstrap/check.derp!"
    exit 1
fi
grep -q 'DL3001' "$ROOT/bootstrap/mir.derp"
grep -q 'DL3002' "$ROOT/bootstrap/mir.derp"
grep -q 'DL3003' "$ROOT/bootstrap/mir.derp"
grep -q 'DL3101' "$ROOT/bootstrap/mir.derp"
grep -q 'DL3102' "$ROOT/bootstrap/mir.derp"
grep -q 'DL3103' "$ROOT/bootstrap/mir.derp"
grep -q 'DL3104' "$ROOT/bootstrap/mir.derp"
grep -q 'goto bb_' "$TMP_DIR/g2_mir.c"
grep -q '^bb_[0-9]\+:' "$TMP_DIR/g2_mir.c"
echo "  PASS: bootstrap/check.derp has ZERO duplicate linear/borrow passes; MIR drives both dataflow analyses and C23 basic-block codegen!"

echo ""
echo ">>> [G3] Built-in MIR Reference Interpreter (derpc miri, PATH=\"\" no-C-compiler proof)"
mkdir -p "$ROOT/bin"
cp -f "$STAGE2" "$ROOT/bin/derpc"
DERPC_BIN="$ROOT/bin/derpc"

echo "  3a. UB detection suite (tests/miri_fail/*.derp, >= 8 tests, PATH=\"\")"
miri_failures=("$ROOT"/tests/miri_fail/*.derp)
if [ "${#miri_failures[@]}" -lt 8 ]; then
    echo "FAIL: expected >= 8 tests/miri_fail/*.derp, found ${#miri_failures[@]}"
    exit 1
fi
for f in "${miri_failures[@]}"; do
    expected=$(sed -n '1s|^// expect-error: ||p' "$f")
    if [[ "$expected" != "MIRI-UB: "* ]]; then
        echo "FAIL: missing MIRI-UB expect-error header in $f"
        exit 1
    fi
    "$DERPC_BIN" check "$f" > /dev/null
    if PATH="" "$DERPC_BIN" miri "$f" > "$TMP_DIR/miri.out" 2>&1; then
        echo "FAIL: miri accepted $f"
        exit 1
    fi
    if ! grep -qF "$expected" "$TMP_DIR/miri.out"; then
        echo "FAIL: miri on $f expected '$expected', got:"
        cat "$TMP_DIR/miri.out"
        exit 1
    fi
    echo "  PASS [$expected] $(basename "$f")"
done
echo "  PASS: ${#miri_failures[@]}/${#miri_failures[@]} MIRI-UB tests caught under PATH=\"\""

echo "  3b. Exact C23-vs-MIRI output parity on stdlib, pass suites, and pure OS driver suites (PATH=\"\")"
for f in \
    "$ROOT/std/tests.derp" \
    "$ROOT/tests/pass/miri_memory.derp" \
    "$ROOT/tests/pass/mir_cfg.derp" \
    "$ROOT/tests/pass/ergonomics_w4.derp" \
    "$ROOT/tests/pass/ergonomics_w6.derp" \
    "$ROOT/tests/pass/fuzz_regressions.derp" \
    "$ROOT/tests/pass/linear_defer_errdefer.derp" \
    "$ROOT/tests/pass/multi_mod_app.derp" \
    "$ROOT/tests/pass/trust_expr_and_raw_slice.derp" \
    "$ROOT/tests/pass/systems_features.derp" \
    "$ROOT/tests/pass/v2_ergonomics_ffi_policy.derp" \
    "$ROOT/examples/aluminos_nvme/nvme_tests.derp" \
    "$ROOT/examples/aluminos_block/block_tests.derp" \
    "$ROOT/examples/aluminos_block/block_sched_tests.derp" \
    "$ROOT/examples/aluminos_display/display_tests.derp" \
    "$ROOT/examples/aluminos_fs/fs_tests.derp" \
    "$ROOT/examples/aluminos_pci/pci_tests.derp" \
    "$ROOT/examples/aluminos_personalities/pers_tests.derp" \
    "$ROOT/examples/aluminos_scheduler/sched_tests.derp" \
    "$ROOT/examples/derp_ecosystem/eco_tests.derp"
do
    "$DERPC_BIN" emit-c --test "$f" -o "$TMP_DIR/miri-reference.c"
    clang -std=c23 -fwrapv -fno-strict-aliasing -fsanitize=address,undefined -fno-sanitize-recover=all \
        -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
        "$TMP_DIR/miri-reference.c" -o "$TMP_DIR/miri-reference"
    UBSAN_OPTIONS=halt_on_error=1 ASAN_OPTIONS=detect_leaks=1 "$TMP_DIR/miri-reference" > "$TMP_DIR/reference.out"
    PATH="" "$DERPC_BIN" miri --test "$f" > "$TMP_DIR/miri.out"
    diff -u "$TMP_DIR/reference.out" "$TMP_DIR/miri.out"
    echo "  PASS [parity] ${f#$ROOT/}"
done

echo "  3c. Normal main() entry point + --list / --filter parity (PATH=\"\")"
"$DERPC_BIN" emit-c "$ROOT/tests/pass/miri_memory.derp" -o "$TMP_DIR/miri-main.c"
clang -std=c23 -fwrapv -fno-strict-aliasing -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/miri-main.c" -o "$TMP_DIR/miri-main"
ASAN_OPTIONS=detect_leaks=1 "$TMP_DIR/miri-main" > "$TMP_DIR/reference.out"
PATH="" "$DERPC_BIN" miri "$ROOT/tests/pass/miri_memory.derp" > "$TMP_DIR/miri.out"
diff -u "$TMP_DIR/reference.out" "$TMP_DIR/miri.out"
PATH="" "$DERPC_BIN" miri --test "$ROOT/tests/pass/ub_free_arith_and_generics.derp" --list | grep -q '^test_ub_free_shifts_and_wrapping$'
for flt in shifts generics restrict; do
    PATH="" "$DERPC_BIN" miri --test "$ROOT/tests/pass/ub_free_arith_and_generics.derp" --filter "$flt" | grep -q '1 passed, 0 failed'
done
echo "  PASS: main() and --list/--filter parity verified"

echo "  3d. Sanitizer self-audit of Stage 2 derpc miri (ASan/UBSan/LSan, 0 host leaks)"
"$DERPC_BIN" build "$ROOT/bootstrap/main.derp" --sanitize -o "$TMP_DIR/derpc_stage2_asan"
PATH="" ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" miri --test "$ROOT/std/tests.derp" > /dev/null
PATH="" ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" miri --test "$ROOT/tests/pass/miri_memory.derp" > /dev/null
for f in "${miri_failures[@]}"; do
    PATH="" ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
        "$TMP_DIR/derpc_stage2_asan" miri "$f" > "$TMP_DIR/miri_asan.out" 2>&1 && {
        echo "FAIL: ASan miri accepted $f"
        exit 1
    } || true
    if grep -qE 'AddressSanitizer|LeakSanitizer|runtime error:' "$TMP_DIR/miri_asan.out"; then
        echo "FAIL: ASan/LSan/UBSan error inside miri on $f:"
        cat "$TMP_DIR/miri_asan.out"
        exit 1
    fi
done
echo "  PASS: Stage 2 derpc miri itself has 0 ASan/UBSan/LSan errors across std/tests, miri_memory, and all ${#miri_failures[@]} UB aborts!"

echo ""
echo ">>> [G4] 4-Way Differential Fuzzer & Soundness Mutator (tools/fuzz/)"
echo "  4a. G4 fuzzer-discovered compiler bug regression tests (positive + negative)"
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$ROOT/tests/pass/fuzz_regressions.derp" --sanitize
PATH="" "$DERPC_BIN" miri --test "$ROOT/tests/pass/fuzz_regressions.derp"
for f in "$ROOT"/tests/fail/fuzz_*.derp; do
    exp=$(head -n 1 "$f" | sed -n 's|// expect-error: *||p')
    set +e
    out=$("$DERPC_BIN" check "$f" 2>&1)
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] || ! printf '%s' "$out" | grep -q "$exp"; then
        echo "FAIL: Stage 2 did not reject $f with $exp (rc=$rc):"
        echo "$out"
        exit 1
    fi
    echo "  PASS [$exp] $(basename "$f")"
done

echo "  4b. Mandatory mutation kill-test (verify_fuzzer_effectiveness.py: all injected bugs <= 200 iters)"
python3 "$ROOT/tools/fuzz/verify_fuzzer_effectiveness.py" --derpc "$DERPC_BIN" --std-dir "$ROOT/std" --max-iters 200

echo "  4c. 2,000 consecutive 4-way differential fuzz runs (miri == clang -O0 ASan/UBSan/LSan == clang -O3 == gcc -O2)"
python3 "$ROOT/tools/fuzz/diff_fuzz.py" --count 2000 --derpc "$DERPC_BIN" --std-dir "$ROOT/std"

echo "  4d. 1,000 consecutive adversarial soundness mutations (0 soundness escapes)"
python3 "$ROOT/tools/fuzz/soundness_fuzz.py" --count 1000 --derpc "$DERPC_BIN" --std-dir "$ROOT/std"

echo ""
echo "All G1-G4 hardening gates passed"
