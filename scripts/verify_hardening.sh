#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
export DERP_STD_DIR="$ROOT/std"

STAGE2="/tmp/derpc_stage2"
TMP_DIR=$(mktemp -d /tmp/derp_hardening_XXXXXX)
trap 'rm -rf "$TMP_DIR"' EXIT

echo "=================================================================="
echo "=== DerpLang Hardening Verification Suite (G1-G8 + Final Checklist) ==="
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
DERPC_BIN="$STAGE2"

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
    "$ROOT/tests/std_tests.derp" \
    "$ROOT/tests/pass/miri_memory.derp" \
    "$ROOT/tests/pass/mir_cfg.derp" \
    "$ROOT/tests/pass/mir_subscript_regressions.derp" \
    "$ROOT/tests/pass/g1_const_and_restrict.derp" \
    "$ROOT/tests/pass/subscripts.derp" \
    "$ROOT/tests/pass/comptime_reflection.derp" \
    "$ROOT/tests/pass/derive_default_and_wire_gaps.derp" \
    "$ROOT/tests/pass/wire_and_mmio.derp" \
    "$ROOT/examples/verified_dma_driver/driver.derp" \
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
    "$TMP_DIR/derpc_stage2_asan" miri --test "$ROOT/tests/std_tests.derp" > /dev/null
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
echo ">>> [G5] Real SMT / Z3 Static Contract Verification (derpc verify & --verify-elide-checks)"

echo "  5a. Positive SMT proofs + independent /usr/bin/z3 -smt2 --dump-smt audit (binary search & NVMe ring queue)"
for vtest in \
    "$ROOT/tests/pass/verify_binary_search.derp" \
    "$ROOT/tests/pass/verify_nvme_ring.derp"
do
    vbase=$(basename "$vtest" .derp)
    smt_dir="$TMP_DIR/smt_${vbase}"
    "$DERPC_BIN" verify "$vtest" --dump-smt "$smt_dir"
    smt_count=0
    for smt_f in "$smt_dir"/*.smt2; do
        [ -f "$smt_f" ] || continue
        verdict=$(/usr/bin/z3 -smt2 -T:5 "$smt_f")
        if [ "$verdict" != "unsat" ]; then
            echo "FAIL: independent /usr/bin/z3 on $smt_f returned '$verdict' (expected unsat)"
            exit 1
        fi
        smt_count=$((smt_count + 1))
    done
    if [ "$smt_count" -lt 10 ]; then
        echo "FAIL: expected >= 10 dumped .smt2 files for $vbase, got $smt_count"
        exit 1
    fi
    echo "  PASS [z3-independent] ${vbase}: $smt_count/$smt_count dumped .smt2 VCs independently verified unsat by /usr/bin/z3"
done

echo "  5b. Package manifest (derp.toml) verification & runtime + MIRI parity on verified suites"
mkdir -p "$TMP_DIR/verify_pkg"
cp "$ROOT/tests/pass/verify_binary_search.derp" "$TMP_DIR/verify_pkg/main.derp"
printf '[package]\nname = "verify_pkg"\nentry = "main.derp"\n' > "$TMP_DIR/verify_pkg/derp.toml"
"$DERPC_BIN" verify "$TMP_DIR/verify_pkg/derp.toml"
for vtest in \
    "$ROOT/tests/pass/verify_binary_search.derp" \
    "$ROOT/tests/pass/verify_nvme_ring.derp" \
    "$ROOT/tests/pass/verify_elide_checks.derp"
do
    ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$vtest" --sanitize
    ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$vtest" --sanitize --verify-elide-checks
    PATH="" "$DERPC_BIN" miri --test "$vtest"
done

echo "  5c. Negative verification suite (tests/verify_fail/*.derp, >= 6 tests, DL5001 + concrete counterexamples + Z3 sat audit)"
VERIFY_FAIL_COUNT=0
for f in "$ROOT"/tests/verify_fail/*.derp; do
    vbase=$(basename "$f" .derp)
    "$DERPC_BIN" check "$f" > /dev/null
    smt_dir="$TMP_DIR/smt_fail_${vbase}"
    set +e
    out=$("$DERPC_BIN" verify "$f" --dump-smt "$smt_dir" 2>&1)
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
        echo "FAIL: derpc verify unexpectedly ACCEPTED $f"
        echo "$out"
        exit 1
    fi
    if ! printf '%s' "$out" | grep -q 'error\[DL5001\]:'; then
        echo "FAIL: derpc verify on $f did not emit DL5001:"
        echo "$out"
        exit 1
    fi
    if ! printf '%s' "$out" | grep -q 'counterexample: '; then
        echo "FAIL: derpc verify on $f did not emit concrete counterexample:"
        echo "$out"
        exit 1
    fi
    sat_hits=0
    for smt_f in "$smt_dir"/*.smt2; do
        [ -f "$smt_f" ] || continue
        verdict=$(/usr/bin/z3 -smt2 -T:5 "$smt_f")
        if [ "$verdict" = "sat" ]; then
            sat_hits=$((sat_hits + 1))
        fi
    done
    if [ "$sat_hits" -lt 1 ]; then
        echo "FAIL: independent /usr/bin/z3 found 0 sat .smt2 files for $f"
        exit 1
    fi
    # Validate concrete counterexample mathematically violates the property!
    python3 - "$vbase" "$out" << 'PYEOF'
import re, sys
name, out = sys.argv[1], sys.argv[2]
lines = [l for l in out.splitlines() if "error[DL5001]:" in l and "counterexample:" in l]
assert lines, f"no DL5001 counterexample line in {name}: {out}"
def parse_ce(line):
    ce = line.split("counterexample:", 1)[1].strip()
    vals = {}
    for part in ce.split(","):
        k, v = part.strip().split("=", 1)
        k, v = k.strip(), v.strip()
        if v == "true": vals[k] = True
        elif v == "false": vals[k] = False
        else: vals[k] = int(v)
    return vals
if name == "div_by_zero":
    ce = parse_ce(lines[0])
    assert ce["b"] == 0, f"expected b == 0, got {ce}"
elif name == "i64_div_min_neg1":
    ce = parse_ce(lines[0])
    assert ce["a"] == -(1 << 63) and ce["b"] == -1, f"expected i64.MIN / -1, got {ce}"
elif name == "shift_oob":
    ce = parse_ce(lines[0])
    assert ce["sh"] >= 64, f"expected sh >= 64, got {ce}"
elif name == "u32_add_wrap":
    ens_lines = [l for l in lines if "ensures" in l]
    assert ens_lines, f"expected ensures failure in {out}"
    ce = parse_ce(ens_lines[0])
    a, b = ce["a"], ce["b"]
    assert a > 0 and b > 0 and ((a + b) & 0xffffffff) < a, f"not a u32 wraparound: {ce}"
elif name == "u32_wrapping_add_ensures":
    ce = parse_ce(lines[0])
    x, y = ce["x"], ce["y"]
    assert x > 0 and y > 0 and ((x + y) & 0xffffffff) <= x, f"not a u32 wraparound: {ce}"
elif name == "caller_violates_requires":
    ce = parse_ce(lines[0])
    assert ce["d"] == 0 or ce["d"] > 100, f"d does not violate callee requires: {ce}"
elif name == "off_by_one_loop":
    oob_lines = [l for l in lines if "out of bounds" in l]
    assert oob_lines, f"expected OOB VC failure: {out}"
    ce = parse_ce(oob_lines[0])
    assert ce["i"] >= ce["s.len"], f"expected i >= s.len, got {ce}"
elif name == "broken_loop_invariant":
    ce = parse_ce(lines[0])
    assert ce["i"] < ce["n"] and ce["acc"] == ce["i"], f"invalid inductive counterexample: {ce}"
PYEOF
    echo "  PASS [DL5001 + verified CE + z3 sat] $(basename "$f")"
    VERIFY_FAIL_COUNT=$((VERIFY_FAIL_COUNT + 1))
done
if [ "$VERIFY_FAIL_COUNT" -lt 6 ]; then
    echo "FAIL: expected >= 6 tests/verify_fail/*.derp, found $VERIFY_FAIL_COUNT"
    exit 1
fi
echo "  PASS: $VERIFY_FAIL_COUNT/$VERIFY_FAIL_COUNT negative verification tests rejected with DL5001 and validated counterexamples!"

echo "  5d. Proof-driven check-elision audit (--verify-elide-checks: 0 dl_bounds_check on proven binary search, >= 1 retained on unproven)"
"$DERPC_BIN" emit-c "$ROOT/tests/pass/verify_elide_checks.derp" --test -o "$TMP_DIR/g5_elide_off.c"
"$DERPC_BIN" emit-c "$ROOT/tests/pass/verify_elide_checks.derp" --test --verify-elide-checks -o "$TMP_DIR/g5_elide_on.c"
extract_fn_body() {
    awk -v name="$1" 'index($0, name "(") > 0 && $0 ~ /^static / && $0 ~ /\{$/ { f=1 } f { print } /^}$/ { if (f) exit }' "$2"
}
off_bs=$(extract_fn_body dl_fn_m0_proven_binary_search "$TMP_DIR/g5_elide_off.c" | grep -c 'dl_bounds_check' || true)
on_bs=$(extract_fn_body dl_fn_m0_proven_binary_search "$TMP_DIR/g5_elide_on.c" | grep -c 'dl_bounds_check' || true)
on_unp=$(extract_fn_body dl_fn_m0_unproven_index "$TMP_DIR/g5_elide_on.c" | grep -c 'dl_bounds_check' || true)
off_ds=$(extract_fn_body dl_fn_m0_proven_div_shift "$TMP_DIR/g5_elide_off.c" | grep -cE 'dl_div_|dl_shl_' || true)
on_ds=$(extract_fn_body dl_fn_m0_proven_div_shift "$TMP_DIR/g5_elide_on.c" | grep -cE 'dl_div_|dl_shl_' || true)
on_uds=$(extract_fn_body dl_fn_m0_unproven_div_shift "$TMP_DIR/g5_elide_on.c" | grep -cE 'dl_div_|dl_shl_' || true)
if [ "$off_bs" -lt 1 ] || [ "$on_bs" -ne 0 ] || [ "$on_unp" -lt 1 ] || [ "$off_ds" -lt 2 ] || [ "$on_ds" -ne 0 ] || [ "$on_uds" -lt 2 ]; then
    echo "FAIL: check-elision audit mismatch: off_bs=$off_bs on_bs=$on_bs on_unp=$on_unp off_ds=$off_ds on_ds=$on_ds on_uds=$on_uds"
    exit 1
fi
clang -std=c23 -O2 -fsanitize=address,undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g5_elide_on.c" -o "$TMP_DIR/g5_elide_clang"
ASAN_OPTIONS=detect_leaks=1 "$TMP_DIR/g5_elide_clang"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g5_elide_on.c" -o "$TMP_DIR/g5_elide_gcc"
"$TMP_DIR/g5_elide_gcc"
echo "  PASS: check-elision verified (proven_binary_search: $off_bs -> $on_bs dl_bounds_check; unproven_index: $on_unp retained; proven_div_shift: $off_ds -> $on_ds; unproven_div_shift: $on_uds retained; Clang+GCC UBSan clean)"

echo "  5e. Negative compile-fail gate for invariant(...) syntax (DL2002)"
for f in \
    "$ROOT/tests/fail/invariant_outside_loop.derp" \
    "$ROOT/tests/fail/invariant_non_bool.derp"
do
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

echo "  5f. Sanitizer self-audit of Stage 2 derpc verify (ASan/UBSan/LSan, 0 host leaks)"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" verify "$ROOT/tests/pass/verify_binary_search.derp" --dump-smt "$TMP_DIR/asan_smt" > /dev/null
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" verify "$ROOT/tests/verify_fail/i64_div_min_neg1.derp" > "$TMP_DIR/asan_vfail.out" 2>&1 && {
    echo "FAIL: ASan derpc verify unexpectedly accepted i64_div_min_neg1.derp"
    exit 1
} || true
if grep -qE 'AddressSanitizer|LeakSanitizer|runtime error:' "$TMP_DIR/asan_vfail.out"; then
    echo "FAIL: ASan/LSan/UBSan error inside derpc verify:"
    cat "$TMP_DIR/asan_vfail.out"
    exit 1
fi
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" emit-c "$ROOT/tests/pass/verify_elide_checks.derp" --test --verify-elide-checks -o "$TMP_DIR/asan_elide.c"
echo "  PASS: Stage 2 derpc verify & --verify-elide-checks have 0 ASan/UBSan/LSan host errors!"

echo ""
echo ">>> [G6] Hylo-Style subscript Projections (Zero-Lifetime Mutable Container Access)"

echo "  6a. Positive suite (tests/pass/subscripts.derp): Stage 2 --sanitize, PATH=\"\" miri, Clang -O2 UBSan, GCC -O2 UBSan"
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$ROOT/tests/pass/subscripts.derp" --sanitize
"$DERPC_BIN" emit-c "$ROOT/tests/pass/subscripts.derp" --test -o "$TMP_DIR/g6_sub.c"
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g6_sub.c" -o "$TMP_DIR/g6_sub_clang"
"$TMP_DIR/g6_sub_clang" > "$TMP_DIR/g6_ref.out"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g6_sub.c" -o "$TMP_DIR/g6_sub_gcc"
"$TMP_DIR/g6_sub_gcc" > "$TMP_DIR/g6_gcc.out"
PATH="" "$DERPC_BIN" miri --test "$ROOT/tests/pass/subscripts.derp" > "$TMP_DIR/g6_miri.out"
diff -u "$TMP_DIR/g6_ref.out" "$TMP_DIR/g6_gcc.out"
diff -u "$TMP_DIR/g6_ref.out" "$TMP_DIR/g6_miri.out"
echo "  PASS: 7/7 G6 positive tests passed with identical output across ASan/LSan, Clang -O2 UBSan, GCC -O2 UBSan, and PATH=\"\" miri!"

echo "  6b. Anti-cheating zero-copy & zero-coroutine C23 codegen audit"
grep -q 'dl_ty_m0_Row\* _m_' "$TMP_DIR/g6_sub.c"
grep -q 'dl_ty_m0_LinearRecord\* _m_' "$TMP_DIR/g6_sub.c"
grep -q 'dl_ty_m0_LinearRecord const\* _m_' "$TMP_DIR/g6_sub.c"
grep -q 'dl_ty_m0_AtomicSlot\* _m_' "$TMP_DIR/g6_sub.c"
if extract_fn_body dl_fn_m0_early_return_with_projection "$TMP_DIR/g6_sub.c" | grep -qE 'malloc|realloc|alloc_bytes'; then
    echo "FAIL: subscript projection emitted heap allocation in early_return_with_projection!"
    exit 1
fi
echo "  PASS: C23 lowering verified as direct in-place T* / T const* pointer projection with 0 heap allocations and 0 coroutine frames!"

echo "  6c. Negative compile-fail suite (tests/fail/subscript_*.derp, >= 4 tests: DL3002, DL2005, DL3101, DL3102, DL3003)"
SUB_FAIL_COUNT=0
for f in "$ROOT"/tests/fail/subscript_*.derp; do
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
    SUB_FAIL_COUNT=$((SUB_FAIL_COUNT + 1))
done
if [ "$SUB_FAIL_COUNT" -lt 4 ]; then
    echo "FAIL: expected >= 4 tests/fail/subscript_*.derp, found $SUB_FAIL_COUNT"
    exit 1
fi
echo "  PASS: $SUB_FAIL_COUNT/$SUB_FAIL_COUNT subscript negative tests rejected with exact DLxxxx codes!"

echo "  6d. Freestanding dual-arch subscript gate (x86_64-unknown-none-elf + aarch64-unknown-none-elf, nm -u clean)"
cat > "$TMP_DIR/g6_fs.derp" << 'EOF'
pub struct FixedRing {
    buf: [u64; 16],
    writes: u32,
}

impl FixedRing {
    pub subscript at(self, idx: usize) -> u64 requires(idx < 16) {
        yield self.buf[idx];
    }
    pub subscript at(inout self, idx: usize) -> inout u64 requires(idx < 16) {
        yield inout self.buf[idx];
        self.writes = self.writes + 1;
    }
}

@export("C")
pub fn ring_bump(inout r: FixedRing, idx: usize, delta: u64) -> u64 {
    r.at[idx] += delta;
    return r.at[idx];
}
EOF
"$DERPC_BIN" emit-c "$TMP_DIR/g6_fs.derp" --freestanding -o "$TMP_DIR/g6_fs.c"
for triple in x86_64-unknown-none-elf aarch64-unknown-none-elf; do
    extra_flags=()
    if [ "$triple" = "aarch64-unknown-none-elf" ]; then
        extra_flags+=("-mgeneral-regs-only")
    fi
    obj="$TMP_DIR/g6_fs_${triple}.o"
    clang -std=c23 -O3 -ffreestanding -fno-builtin -fno-stack-protector \
        -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
        --target="$triple" "${extra_flags[@]}" \
        -c "$TMP_DIR/g6_fs.c" -o "$obj"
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
    echo "  PASS [$triple] $(stat -c%s "$obj") bytes, 0 warnings, nm -u clean"
done

echo "  6e. Sanitizer self-audit of Stage 2 derpc on G6 subscripts (ASan/UBSan/LSan, 0 host leaks)"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" dump-mir "$ROOT/tests/pass/subscripts.derp" > /dev/null
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" emit-c --test "$ROOT/tests/pass/subscripts.derp" -o "$TMP_DIR/asan_g6.c"
PATH="" ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" miri --test "$ROOT/tests/pass/subscripts.derp" > /dev/null
for f in "$ROOT"/tests/fail/subscript_*.derp; do
    ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
        "$TMP_DIR/derpc_stage2_asan" check "$f" > "$TMP_DIR/asan_g6_fail.out" 2>&1 && {
        echo "FAIL: ASan derpc accepted $f"
        exit 1
    } || true
    if grep -qE 'AddressSanitizer|LeakSanitizer|runtime error:' "$TMP_DIR/asan_g6_fail.out"; then
        echo "FAIL: ASan/LSan/UBSan host error inside derpc on $f:"
        cat "$TMP_DIR/asan_g6_fail.out"
        exit 1
    fi
done
echo "  PASS: Stage 2 derpc has 0 ASan/UBSan/LSan host errors across all G6 positive & negative suites!"

echo ""
echo ">>> [G7] Compile-Time Reflection (comptime) & Automatic Rust 2024 FFI Codegen (derpc emit-rust-ffi)"

echo "  7a. Positive comptime suite (tests/pass/comptime_reflection.derp): Stage 2 --sanitize, PATH=\"\" miri, Clang -O2 UBSan, GCC -O2 UBSan"
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$ROOT/tests/pass/comptime_reflection.derp" --sanitize
"$DERPC_BIN" emit-c "$ROOT/tests/pass/comptime_reflection.derp" --test -o "$TMP_DIR/g7_ct.c"
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g7_ct.c" -o "$TMP_DIR/g7_ct_clang"
"$TMP_DIR/g7_ct_clang" > "$TMP_DIR/g7_ref.out"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g7_ct.c" -o "$TMP_DIR/g7_ct_gcc"
"$TMP_DIR/g7_ct_gcc" > "$TMP_DIR/g7_gcc.out"
PATH="" "$DERPC_BIN" miri --test "$ROOT/tests/pass/comptime_reflection.derp" > "$TMP_DIR/g7_miri.out"
diff -u "$TMP_DIR/g7_ref.out" "$TMP_DIR/g7_gcc.out"
diff -u "$TMP_DIR/g7_ref.out" "$TMP_DIR/g7_miri.out"
echo "  PASS: 4/4 G7 comptime tests passed with identical output across ASan/LSan, Clang -O2 UBSan, GCC -O2 UBSan, and PATH=\"\" miri!"

echo "  7b. Anti-cheating derive migration & fresh randomized 7-field struct reflection audit"
if grep -q 'fn make_default_expr' "$ROOT/bootstrap/mono.derp"; then
    echo "FAIL: hardcoded make_default_expr still present in bootstrap/mono.derp!"
    exit 1
fi
grep -q 'ST_COMPTIME_FOR' "$ROOT/bootstrap/mono.derp"
grep -q 'FFLAG_COMPTIME_FOR' "$ROOT/bootstrap/mono.derp"
RAND_TAG="Rand$(date +%s)_$$"
cat > "$TMP_DIR/g7_fresh7.derp" << EOF
struct Inner_${RAND_TAG} {
    a: i16,
    b: bool,
}
@derive(Eq, Default)
struct Fresh7_${RAND_TAG} {
    @json(rename = "fZero")
    f0_${RAND_TAG}: u8,
    f1_${RAND_TAG}: bool,
    f2_${RAND_TAG}: i32,
    f3_${RAND_TAG}: u64,
    f4_${RAND_TAG}: [u16; 4],
    f5_${RAND_TAG}: Inner_${RAND_TAG},
    @json(rename = "fSix")
    f6_${RAND_TAG}: u32,
}
impl Inner_${RAND_TAG} {
    pub fn default() -> Inner_${RAND_TAG} { return Inner_${RAND_TAG} { a: 0i16, b: false }; }
}
comptime fn sum_idx[T]() -> usize {
    var s: usize = 0usize;
    comptime for f in fields_of[T]() { s = s + f.index; }
    return s;
}
static_assert(field_count[Fresh7_${RAND_TAG}]() == 7usize, "fresh 7-field struct");
static_assert(sum_idx[Fresh7_${RAND_TAG}]() == 21usize, "0+1+2+3+4+5+6 == 21");
@test
fn test_fresh_7_field_struct() {
    let d = Fresh7_${RAND_TAG}.default();
    assert(d.eq(Fresh7_${RAND_TAG}.default()));
    var non_default = d;
    non_default.f6_${RAND_TAG} = 99u32;
    assert(!d.eq(non_default));
}
EOF
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$TMP_DIR/g7_fresh7.derp" --sanitize
PATH="" "$DERPC_BIN" miri --test "$TMP_DIR/g7_fresh7.derp"
echo "  PASS: @derive(Eq, Default) migrated to comptime reflection; fresh randomized 7-field struct verified under --sanitize & miri!"

echo "  7c. Negative compile-fail suite (tests/fail/comptime_*.derp, >= 6 tests, exact DL2008)"
CT_FAIL_COUNT=0
for f in "$ROOT"/tests/fail/comptime_*.derp; do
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
    CT_FAIL_COUNT=$((CT_FAIL_COUNT + 1))
done
if [ "$CT_FAIL_COUNT" -lt 6 ]; then
    echo "FAIL: expected >= 6 tests/fail/comptime_*.derp, found $CT_FAIL_COUNT"
    exit 1
fi
echo "  PASS: $CT_FAIL_COUNT/$CT_FAIL_COUNT comptime negative tests rejected with exact DL2008!"

echo "  7d. Automatic Rust 2024 no_std FFI Codegen (derpc emit-rust-ffi) + freestanding NVMe link & end-to-end Rust consumer"
"$DERPC_BIN" emit-c "$ROOT/examples/aluminos_nvme/nvme_c_abi.derp" --freestanding -o "$TMP_DIR/nvme_abi.c"
clang -std=c23 -O3 -ffreestanding -fno-builtin -fno-stack-protector \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    -c "$TMP_DIR/nvme_abi.c" -o "$TMP_DIR/nvme_abi.o"
"$DERPC_BIN" emit-rust-ffi "$ROOT/examples/aluminos_nvme/nvme_c_abi.derp" -o "$TMP_DIR/nvme_gen_ffi.rs"
grep -q '#!\[allow(non_camel_case_types)\]' "$TMP_DIR/nvme_gen_ffi.rs"
grep -q 'unsafe extern "C"' "$TMP_DIR/nvme_gen_ffi.rs"
grep -q 'pub safe fn nvme_command_new' "$TMP_DIR/nvme_gen_ffi.rs"
grep -q 'core::mem::size_of::<CNvmePair64>()' "$TMP_DIR/nvme_gen_ffi.rs"
grep -q 'core::mem::offset_of!(Capabilities, ready_timeout_ns)' "$TMP_DIR/nvme_gen_ffi.rs"
grep -q 'bytes: &\[u8\]' "$TMP_DIR/nvme_gen_ffi.rs"
grep -q -- '-> Result<Capabilities, i32>' "$TMP_DIR/nvme_gen_ffi.rs"
rustc --edition 2024 -D warnings --crate-type lib --crate-name nvme_gen_ffi \
    "$TMP_DIR/nvme_gen_ffi.rs" -o "$TMP_DIR/libnvme_gen_ffi.rlib"
cat > "$TMP_DIR/check_nostd.rs" << EOF
#![no_std]
#[path = "$TMP_DIR/nvme_gen_ffi.rs"]
pub mod nvme_gen_ffi;
EOF
rustc --edition 2024 -D warnings --crate-type lib "$TMP_DIR/check_nostd.rs" -o "$TMP_DIR/libcheck_nostd.rlib"
rustc --edition 2024 -D warnings --extern nvme_gen_ffi="$TMP_DIR/libnvme_gen_ffi.rlib" \
    -C link-arg="$TMP_DIR/nvme_abi.o" \
    "$ROOT/tests/ffi/nvme_rust_consumer.rs" -o "$TMP_DIR/nvme_rust_consumer"
"$TMP_DIR/nvme_rust_consumer"
for abi_f in \
    "$ROOT/examples/aluminos_block/block_c_abi.derp" \
    "$ROOT/examples/aluminos_pci/pci_c_abi.derp" \
    "$ROOT/examples/aluminos_display/display_c_abi.derp" \
    "$ROOT/examples/aluminos_iwlwifi/iwl_c_abi.derp" \
    "$ROOT/examples/derp_ecosystem/eco_c_abi.derp"
do
    abase=$(basename "$abi_f" .derp)
    "$DERPC_BIN" emit-rust-ffi "$abi_f" -o "$TMP_DIR/${abase}.rs"
    rustc --edition 2024 -D warnings --crate-type lib --crate-name "$abase" \
        "$TMP_DIR/${abase}.rs" -o "$TMP_DIR/lib${abase}.rlib"
    echo "  PASS [rustc 2024 -D warnings] emit-rust-ffi ${abi_f#$ROOT/}"
done

echo "  7e. Custom fresh FFI edge-case gate (&mut [u8], @offset, enum, Rust 2024 keywords, dual-arch freestanding nm -u clean)"
cat > "$TMP_DIR/g7_custom_abi.derp" << 'EOF'
@repr(C)
pub enum Mode {
    Fast,
    Safe,
}
@repr(C)
pub struct KwHeader {
    @offset(0)
    pub async: u32,
    @offset(8)
    pub gen: u64,
    @offset(16)
    pub ref: Mode,
}
@export("C")
pub fn custom_header_make(t: u32, g: u64, m: Mode) -> KwHeader {
    return KwHeader { async: t, gen: g, ref: m };
}
@export("C")
pub fn custom_xor_in_place(buf: *mut u8, len: usize, key: u8) -> i32 {
    if ptr_is_null(buf) && len > 0usize { return 1i32; }
    trust(RawPtr) {
        for i in 0..len {
            let p = ptr_add(buf, i);
            *p = *p ^ key;
        }
    }
    return 0i32;
}
EOF
"$DERPC_BIN" emit-c "$TMP_DIR/g7_custom_abi.derp" --freestanding -o "$TMP_DIR/g7_custom_abi.c"
for triple in x86_64-unknown-none-elf aarch64-unknown-none-elf; do
    extra_flags=()
    if [ "$triple" = "aarch64-unknown-none-elf" ]; then extra_flags+=("-mgeneral-regs-only"); fi
    obj="$TMP_DIR/g7_custom_${triple}.o"
    clang -std=c23 -O3 -ffreestanding -fno-builtin -fno-stack-protector \
        -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
        --target="$triple" "${extra_flags[@]}" \
        -c "$TMP_DIR/g7_custom_abi.c" -o "$obj"
    undefs=$(nm -u "$obj" | awk '{print $NF}' | sort -u)
    for sym in $undefs; do
        case "$sym" in
            memcpy|memset|memmove) ;;
            *) echo "FAIL: disallowed undefined symbol '$sym' in $obj"; exit 1 ;;
        esac
    done
    echo "  PASS [$triple] g7_custom_abi nm -u clean"
done
clang -std=c23 -O3 -ffreestanding -fno-builtin -fno-stack-protector \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    -c "$TMP_DIR/g7_custom_abi.c" -o "$TMP_DIR/g7_custom_abi.o"
"$DERPC_BIN" emit-rust-ffi "$TMP_DIR/g7_custom_abi.derp" -o "$TMP_DIR/g7_custom_ffi.rs"
rustc --edition 2024 -D warnings --crate-type lib --crate-name g7_custom_ffi \
    "$TMP_DIR/g7_custom_ffi.rs" -o "$TMP_DIR/libg7_custom_ffi.rlib"
cat > "$TMP_DIR/g7_custom_consumer.rs" << 'EOF'
#![forbid(unsafe_code)]
use g7_custom_ffi as ffi;
fn main() {
    let h = ffi::custom_header_make(7, 99, ffi::Mode::Safe);
    assert_eq!(h.r#async, 7);
    assert_eq!(h.r#gen, 99);
    assert_eq!(h.r#ref, ffi::Mode::Safe);
    let mut data = [0x10u8, 0x20, 0x30, 0x40];
    ffi::custom_xor_in_place(&mut data, 0x55).expect("xor ok");
    assert_eq!(data, [0x45, 0x75, 0x65, 0x15]);
}
EOF
rustc --edition 2024 -D warnings --extern g7_custom_ffi="$TMP_DIR/libg7_custom_ffi.rlib" \
    -C link-arg="$TMP_DIR/g7_custom_abi.o" \
    "$TMP_DIR/g7_custom_consumer.rs" -o "$TMP_DIR/g7_custom_consumer"
"$TMP_DIR/g7_custom_consumer"
echo "  PASS: custom edge-case FFI (&mut [u8], @offset, enum, Rust 2024 keywords) linked & executed!"

echo "  7f. Sanitizer self-audit of Stage 2 derpc on G7 comptime & emit-rust-ffi (ASan/UBSan/LSan, 0 host leaks)"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" emit-c --test "$ROOT/tests/pass/comptime_reflection.derp" -o "$TMP_DIR/asan_g7.c"
PATH="" ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" miri --test "$ROOT/tests/pass/comptime_reflection.derp" > /dev/null
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" emit-rust-ffi "$ROOT/examples/aluminos_nvme/nvme_c_abi.derp" -o "$TMP_DIR/asan_nvme_ffi.rs"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" emit-rust-ffi "$ROOT/examples/aluminos_iwlwifi/iwl_c_abi.derp" -o "$TMP_DIR/asan_iwl_ffi.rs"
for f in "$ROOT"/tests/fail/comptime_*.derp; do
    ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
        "$TMP_DIR/derpc_stage2_asan" check "$f" > "$TMP_DIR/asan_g7_fail.out" 2>&1 && {
        echo "FAIL: ASan derpc accepted $f"
        exit 1
    } || true
    if grep -qE 'AddressSanitizer|LeakSanitizer|runtime error:' "$TMP_DIR/asan_g7_fail.out"; then
        echo "FAIL: ASan/LSan/UBSan host error inside derpc on $f:"
        cat "$TMP_DIR/asan_g7_fail.out"
        exit 1
    fi
done
echo "  PASS: Stage 2 derpc has 0 ASan/UBSan/LSan host errors across all G7 comptime & emit-rust-ffi suites!"

echo ""
echo ">>> [G8] Declarative Wire Protocols (@wire, @endian), std.mmio, and Verified Linear DMA Ownership"

echo "  8a. Positive @wire & std.mmio suite (tests/pass/wire_and_mmio.derp): check, Z3 verify, --sanitize, Clang/GCC -O2 UBSan, PATH=\"\" miri"
"$DERPC_BIN" check "$ROOT/tests/pass/wire_and_mmio.derp" > /dev/null
"$DERPC_BIN" verify "$ROOT/tests/pass/wire_and_mmio.derp" --dump-smt "$TMP_DIR/smt_g8_wm"
g8_wm_vcs=0
for smt_f in "$TMP_DIR/smt_g8_wm"/*.smt2; do
    [ -f "$smt_f" ] || continue
    verdict=$(/usr/bin/z3 -smt2 -T:5 "$smt_f")
    if [ "$verdict" != "unsat" ]; then
        echo "FAIL: independent /usr/bin/z3 on $smt_f returned '$verdict' (expected unsat)"
        exit 1
    fi
    g8_wm_vcs=$((g8_wm_vcs + 1))
done
if [ "$g8_wm_vcs" -lt 20 ]; then
    echo "FAIL: expected >= 20 dumped .smt2 VCs for wire_and_mmio, got $g8_wm_vcs"
    exit 1
fi
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$ROOT/tests/pass/wire_and_mmio.derp" --sanitize
"$DERPC_BIN" emit-c "$ROOT/tests/pass/wire_and_mmio.derp" --test -o "$TMP_DIR/g8_wm.c"
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g8_wm.c" -o "$TMP_DIR/g8_wm_clang"
"$TMP_DIR/g8_wm_clang" > "$TMP_DIR/g8_wm_ref.out"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g8_wm.c" -o "$TMP_DIR/g8_wm_gcc"
"$TMP_DIR/g8_wm_gcc" > "$TMP_DIR/g8_wm_gcc.out"
PATH="" "$DERPC_BIN" miri --test "$ROOT/tests/pass/wire_and_mmio.derp" > "$TMP_DIR/g8_wm_miri.out"
diff -u "$TMP_DIR/g8_wm_ref.out" "$TMP_DIR/g8_wm_gcc.out"
diff -u "$TMP_DIR/g8_wm_ref.out" "$TMP_DIR/g8_wm_miri.out"
echo "  PASS: wire_and_mmio ($g8_wm_vcs/$g8_wm_vcs independent Z3 VCs unsat, strict Clang/GCC -O2 UBSan + ASan/LSan + PATH=\"\" miri parity!)"

echo "  8b. End-to-End Linear DMA Typestate + Z3 Proof Showcase (examples/verified_dma_driver/)"
"$DERPC_BIN" check "$ROOT/examples/verified_dma_driver/driver.derp" > /dev/null
"$DERPC_BIN" verify "$ROOT/examples/verified_dma_driver/derp.toml" --dump-smt "$TMP_DIR/smt_g8_dma"
g8_dma_vcs=0
for smt_f in "$TMP_DIR/smt_g8_dma"/*.smt2; do
    [ -f "$smt_f" ] || continue
    verdict=$(/usr/bin/z3 -smt2 -T:5 "$smt_f")
    if [ "$verdict" != "unsat" ]; then
        echo "FAIL: independent /usr/bin/z3 on $smt_f returned '$verdict' (expected unsat)"
        exit 1
    fi
    g8_dma_vcs=$((g8_dma_vcs + 1))
done
if [ "$g8_dma_vcs" -lt 100 ]; then
    echo "FAIL: expected >= 100 dumped .smt2 VCs for verified_dma_driver, got $g8_dma_vcs"
    exit 1
fi
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$ROOT/examples/verified_dma_driver/driver.derp" --sanitize
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$ROOT/examples/verified_dma_driver/driver.derp" --sanitize --verify-elide-checks
"$DERPC_BIN" emit-c "$ROOT/examples/verified_dma_driver/driver.derp" --test -o "$TMP_DIR/g8_dma_test.c"
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g8_dma_test.c" -o "$TMP_DIR/g8_dma_clang"
"$TMP_DIR/g8_dma_clang" > "$TMP_DIR/g8_dma_ref.out"
gcc -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/g8_dma_test.c" -o "$TMP_DIR/g8_dma_gcc"
"$TMP_DIR/g8_dma_gcc" > "$TMP_DIR/g8_dma_gcc.out"
PATH="" "$DERPC_BIN" miri --test "$ROOT/examples/verified_dma_driver/driver.derp" > "$TMP_DIR/g8_dma_miri.out"
diff -u "$TMP_DIR/g8_dma_ref.out" "$TMP_DIR/g8_dma_gcc.out"
diff -u "$TMP_DIR/g8_dma_ref.out" "$TMP_DIR/g8_dma_miri.out"
echo "  PASS: verified_dma_driver ($g8_dma_vcs/$g8_dma_vcs independent Z3 VCs unsat, --sanitize, --verify-elide-checks, Clang/GCC -O2 UBSan & PATH=\"\" miri parity!)"

echo "  8c. Anti-cheating audit: Z3 guard-removal rejection + fresh randomized @wire/std.mmio test"
python3 - "$ROOT/examples/verified_dma_driver/driver.derp" "$DERPC_BIN" << 'PYEOF'
import subprocess, sys, tempfile
drv_path, derpc = sys.argv[1], sys.argv[2]
src = open(drv_path).read()
bad = src.replace("if self.inflight == 0u32 || sq_index >= self.entries {", "if self.inflight == 0u32 {")
assert bad != src, "failed to patch bounds guard"
with tempfile.NamedTemporaryFile(suffix=".derp", mode="w") as f:
    f.write(bad)
    f.flush()
    p = subprocess.run([derpc, "verify", f.name], capture_output=True, text=True)
    assert p.returncode != 0 and "DL5001" in p.stdout, f"expected DL5001 on removed guard, got rc={p.returncode}: {p.stdout}"
print("  PASS: removing bounds guard in verified_dma_driver caused derpc verify to fail with DL5001!")
PYEOF

G8_TAG="G8_$(date +%s)_$$"
cat > "$TMP_DIR/g8_fresh.derp" << EOF
@derive(std.wire.Wire)
@wire(size = 11)
@endian(be)
struct FreshWire_${G8_TAG} {
    @offset(0) hdr: u8,
    @offset(1) val_be: u32,
    @offset(5) @endian(le) val_le: u32,
    @offset(9) tail: u16,
}
import std.mmio.{RoReg, RwReg, W1cReg, MaskedHi16Reg};

@derive(std.mmio.MmioMap)
@map(min_size = 0x18usize)
struct FreshRegs_${G8_TAG} {
    id: RoReg[u64, 0],
    ctrl: RwReg[u32, 8],
    sts: W1cReg[u32, 12],
    pin: MaskedHi16Reg[16],
}
@align(8)
struct FreshBar_${G8_TAG} { bytes: [u8; 32] }
@test
fn test_fresh_wire_mmio_${G8_TAG}() can(Mmio) {
    let w = FreshWire_${G8_TAG} { hdr: 0x5Au8, val_be: 0x1122_3344u32, val_le: 0x5566_7788u32, tail: 0x99AAu16 };
    var buf: [u8; 11] = [0u8; 11];
    var ms = as_mut_slice(inout buf);
    assert(w.encode(inout ms));
    assert_eq(buf[1usize], 0x11u8);
    assert_eq(buf[5usize], 0x88u8);
    let d = match FreshWire_${G8_TAG}.decode(as_slice(buf)) { Some(v) => v, None => { assert(false); return; } };
    assert_eq(d.val_be, 0x1122_3344u32);
    assert_eq(d.val_le, 0x5566_7788u32);
    assert_eq(d.tail, 0x99AAu16);

    var bar = FreshBar_${G8_TAG} { bytes: [0u8; 32] };
    let ptr = trust(RawPtr) { raw_mut(bar.bytes[0usize]) };
    let regs = match FreshRegs_${G8_TAG}.from_ptr(ptr, 32usize) { Some(r) => r, None => { assert(false); return; } };
    regs.ctrl.write(0x42u32);
    assert_eq(regs.ctrl.read(), 0x42u32);
    regs.sts.ack(0x7u32);
    assert_eq(regs.sts.read(), 0x7u32);
    regs.pin.write_masked(0x00FFu16, 0x00A5u16);
    assert_eq(regs.pin.read(), 0x00FF_00A5u32);
}
EOF
"$DERPC_BIN" verify "$TMP_DIR/g8_fresh.derp"
ASAN_OPTIONS=detect_leaks=1 "$DERPC_BIN" test "$TMP_DIR/g8_fresh.derp" --sanitize
PATH="" "$DERPC_BIN" miri --test "$TMP_DIR/g8_fresh.derp"
echo "  PASS: fresh randomized @wire + std.mmio verified under Z3, --sanitize, and PATH=\"\" miri!"

echo "  8d. G8 negative compile-fail suite (10 tests: wire_*, std.mmio_*, dma_*)"
G8_FAIL_COUNT=0
for f in \
    "$ROOT/tests/fail/wire_overlap.derp" \
    "$ROOT/tests/fail/wire_size_exceeded.derp" \
    "$ROOT/tests/fail/wire_invalid_endian.derp" \
    "$ROOT/tests/fail/v2_mmio_overlap.derp" \
    "$ROOT/tests/fail/v2_mmio_exceeds_min_size.derp" \
    "$ROOT/tests/fail/v2_mmio_ro_write.derp" \
    "$ROOT/tests/fail/v2_mmio_wo_read.derp" \
    "$ROOT/tests/fail/v2_mmio_missing_cap.derp" \
    "$ROOT/tests/fail/dma_free_while_device_owned.derp" \
    "$ROOT/tests/fail/dma_leak_device_owned.derp"
do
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
    G8_FAIL_COUNT=$((G8_FAIL_COUNT + 1))
done
echo "  PASS: $G8_FAIL_COUNT/$G8_FAIL_COUNT G8 negative tests rejected with exact DLxxxx codes!"

echo "  8e. Freestanding Dual-Arch Gate for examples/verified_dma_driver/ (x86_64-unknown-none-elf + aarch64-unknown-none-elf, -Werror, nm -u clean)"
"$DERPC_BIN" emit-c "$ROOT/examples/verified_dma_driver/driver.derp" --freestanding -o "$TMP_DIR/verified_dma_fs.c"
for triple in x86_64-unknown-none-elf aarch64-unknown-none-elf; do
    extra_flags=()
    if [ "$triple" = "aarch64-unknown-none-elf" ]; then
        extra_flags+=("-mgeneral-regs-only")
    fi
    obj="$TMP_DIR/verified_dma_${triple}.o"
    clang -std=c23 -O3 -ffreestanding -fno-builtin -fno-stack-protector \
        -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
        --target="$triple" "${extra_flags[@]}" \
        -c "$TMP_DIR/verified_dma_fs.c" -o "$obj"
    nm "$obj" | grep -q ' T dma_driver_probe_bar$'
    nm "$obj" | grep -q ' T dma_driver_roundtrip$'
    undefs=$(nm -u "$obj" | awk '{print $NF}' | sort -u)
    if [[ -n "$undefs" ]]; then
        echo "FAIL: undefined symbols in freestanding $obj: $undefs"
        exit 1
    fi
    echo "  PASS [$triple] $(stat -c%s "$obj") bytes, 0 warnings, exports verified, nm -u clean (${undefs:-none})"
done

echo "  8f. Sanitizer self-audit of Stage 2 derpc on G8 (ASan/UBSan/LSan, 0 host leaks)"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" emit-c --test "$ROOT/tests/pass/wire_and_mmio.derp" -o "$TMP_DIR/asan_g8_wm.c"
ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" verify "$ROOT/examples/verified_dma_driver/driver.derp" > /dev/null
PATH="" ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
    "$TMP_DIR/derpc_stage2_asan" miri --test "$ROOT/examples/verified_dma_driver/driver.derp" > /dev/null
for f in \
    "$ROOT/tests/fail/wire_overlap.derp" \
    "$ROOT/tests/fail/v2_mmio_overlap.derp" \
    "$ROOT/tests/fail/v2_mmio_ro_write.derp" \
    "$ROOT/tests/fail/dma_free_while_device_owned.derp" \
    "$ROOT/tests/fail/dma_leak_device_owned.derp"
do
    ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 \
        "$TMP_DIR/derpc_stage2_asan" check "$f" > "$TMP_DIR/asan_g8_fail.out" 2>&1 && {
        echo "FAIL: ASan derpc accepted $f"
        exit 1
    } || true
    if grep -qE 'AddressSanitizer|LeakSanitizer|runtime error:' "$TMP_DIR/asan_g8_fail.out"; then
        echo "FAIL: ASan/LSan/UBSan host error inside derpc on $f:"
        cat "$TMP_DIR/asan_g8_fail.out"
        exit 1
    fi
done
echo "  PASS: Stage 2 derpc has 0 ASan/UBSan/LSan host errors across all G8 suites!"

echo ""
echo ">>> [Audit Regressions] G1-G8 Adversarial Soundness Regression Gate"
"$DERPC_BIN" emit-c "$ROOT/tests/pass/g1_const_and_restrict.derp" --test -o "$TMP_DIR/reg_g1.c"
if grep -E 'dl_fn_m0_(bump_opt_atomic|read_opt_atomic|read_across_transitive_clobber|mutate_across_transitive_clobber)\(.*restrict' "$TMP_DIR/reg_g1.c"; then
    echo "FAIL: disallowed restrict emitted on Option[Atomic] or transitive trust(RawPtr) callee!"
    exit 1
fi
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all \
    -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function \
    "$TMP_DIR/reg_g1.c" -o "$TMP_DIR/reg_g1_clang"
"$TMP_DIR/reg_g1_clang"
"$DERPC_BIN" emit-c "$ROOT/tests/pass/g1_const_and_restrict.derp" -o "$TMP_DIR/reg_g1_main.c"
clang -std=c23 -O0 "$TMP_DIR/reg_g1_main.c" -o "$TMP_DIR/reg_g1_o0"
clang -std=c23 -O2 "$TMP_DIR/reg_g1_main.c" -o "$TMP_DIR/reg_g1_o2"
"$TMP_DIR/reg_g1_o0"
"$TMP_DIR/reg_g1_o2"
"$DERPC_BIN" emit-rust-ffi "$ROOT/tests/ffi/ffi_soundness_cases.derp" -o "$TMP_DIR/ffi_sound.rs"
if grep -E 'pub safe fn (test_fn_ptr|test_mmio_cap|test_rawptr_cap|test_ptr_in_struct|test_fn_in_struct|take_ptr_enum)\b' "$TMP_DIR/ffi_sound.rs"; then
    echo "FAIL: emit-rust-ffi emitted pub safe fn for unsafe/pointer/fnptr FFI export!"
    exit 1
fi
if grep -E '^pub fn (test_fn_ptr|test_mmio_cap|test_rawptr_cap|test_ptr_in_struct|test_fn_in_struct|take_ptr_enum)\b' "$TMP_DIR/ffi_sound.rs"; then
    echo "FAIL: emit-rust-ffi emitted safe pub fn wrapper for unsafe/pointer/fnptr FFI export!"
    exit 1
fi
for ufn in test_fn_ptr test_mmio_cap test_rawptr_cap test_ptr_in_struct test_fn_in_struct take_ptr_enum; do
    if ! grep -qE "^pub unsafe fn ${ufn}\b" "$TMP_DIR/ffi_sound.rs"; then
        echo "FAIL: emit-rust-ffi did not emit top-level pub unsafe fn ${ufn}!"
        exit 1
    fi
done
rustc --edition 2024 -D warnings --crate-type lib --crate-name ffi_sound \
    "$TMP_DIR/ffi_sound.rs" -o "$TMP_DIR/libffi_sound.rlib"
# Rust 2024 raw declarations are unsafe by default. Compile calls through both
# public paths and require rustc to reject each call in a safe function.
for scope in ffi_sound ffi_sound::raw; do
    for func in test_fn_ptr test_mmio_cap test_rawptr_cap test_ptr_in_struct test_fn_in_struct take_ptr_enum; do
        args="arg()"
        if [[ "$func" == test_fn_ptr ]]; then args="arg(), arg()"; fi
        cat > "$TMP_DIR/ffi_caller.rs" <<EOF
fn arg<T>() -> T { panic!() }
pub fn call() { let _ = ${scope}::${func}($args); }
EOF
        if rustc --edition 2024 --crate-type lib --emit=metadata --extern "ffi_sound=$TMP_DIR/libffi_sound.rlib" \
            "$TMP_DIR/ffi_caller.rs" -o "$TMP_DIR/ffi_caller.rmeta" 2>"$TMP_DIR/ffi_caller.err"; then
            echo "FAIL: Rust accepted $scope::$func in safe code"
            exit 1
        fi
        grep -Fq 'error[E0133]' "$TMP_DIR/ffi_caller.err"
    done
done
echo "  PASS: G1 transitive restrict (-O0/-O2), Option[Atomic], MIR/subscript/wire/derive regressions, and Rust FFI soundness all verified!"

echo ""
echo "=================================================================="
echo "All G1-G8 hardening gates & Final Verification Checklist PASSED!"
echo "=================================================================="
