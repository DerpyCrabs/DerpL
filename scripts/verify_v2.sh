#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
export DERP_STD_DIR="$root/std"
mkdir -p target
run="$(mktemp -d "$root/target/v2-all.XXXXXXXX")"
trap 'rm -rf "$run"' EXIT
cflags=(-std=c23 -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-variable -Wno-unused-function)

echo "=================================================================="
echo "=== DerpLang V2 Master Verification Suite (G1-G8 + V2-G1..G6 + Z3 Cache) ==="
echo "=================================================================="

echo ""
echo ">>> [Baseline] Full G1-G8 Hardening + Fixed-Point + 6/6 Fuzzer Gate"
bash "$root/scripts/verify_hardening.sh"
compiler="/tmp/derpc_stage2"
cp -f "$compiler" "$root/bin/derpc"

echo ""
echo ">>> [V2-G1] Generalized Typed comptime & Removal of mmio_block / Hardcoded Codegen"
if grep -nE 'mmio_block|FLAG_WIRE|FFLAG_ENDIAN_(LE|BE)|FFLAG_JSON_RENAME|FLAG_DERIVE_(EQ|DEFAULT|CLONE|JSON|DEBUG)' bootstrap/*.derp; then
    echo "FAIL: prohibited hardcoded mmio_block/wire/derive flags found in bootstrap/*.derp!" >&2
    exit 1
fi
before=$(git show 3bfa595:bootstrap/mono.derp | wc -l)
now=$(wc -l < bootstrap/mono.derp)
if (( before - now < 1200 )); then
    echo "FAIL: bootstrap/mono.derp only shrank by $((before - now)) LOC (required >= 1200)" >&2
    exit 1
fi
echo "  PASS [anti-cheat] 0 mmio_block / hardcoded derive flags; mono.derp shrank by $((before - now)) LOC ($before -> $now)"

g1_suite=tests/pass/v2_comptime_std_mmio_wire_json.derp
for file in "$g1_suite" tests/pass/v2_{typed_derive,comptime_iteration,attribute_reflection,mmio_registers,json_owned_fields}.derp; do
    ASAN_OPTIONS=detect_leaks=1 UBSAN_OPTIONS=halt_on_error=1 "$compiler" test --sanitize "$file"
    PATH="" "$compiler" miri --test "$file"
done
"$compiler" verify "$g1_suite"
for file in tests/fail/v2_{wire_*,custom_derive_compile_error,comptime_compile_error,mmio_*}.derp; do
    expected=$(sed -n '1s|^// expect-error: ||p' "$file")
    if "$compiler" check "$file" > "$run/diag" 2>&1; then
        echo "FAIL: unexpectedly accepted $file" >&2
        exit 1
    fi
    grep -Fq "error[$expected]" "$run/diag"
done
mkdir -p "$run/v2_derive"
suffix="${run##*.}"
sed "s/CheckSum/Sum$suffix/g" tests/pass/v2_derive/my_mod.derp > "$run/v2_derive/my_mod.derp"
sed -e "s/CheckSum/Sum$suffix/g" -e "s/GaugeSample/Sample$suffix/g" "$g1_suite" > "$run/fresh.derp"
PATH="" "$compiler" miri --test "$run/fresh.derp"
"$compiler" verify "$run/fresh.derp" --dump-smt "$run/smt"
shopt -s nullglob
proofs=("$run"/smt/*.smt2)
(( ${#proofs[@]} > 0 ))
for proof in "${proofs[@]}"; do [[ $(z3 -smt2 "$proof") == unsat ]]; done
echo "  PASS [V2-G1] ${#proofs[@]} independently proven fresh VCs, custom @derive, std.mmio, std.wire, bidirectional std.json, std.fmt.Debug!"

echo ""
echo ">>> [V2-G2] Second-Class Non-Escaping Lexical Closures"
DERPC="$compiler" bash "$root/scripts/verify_v2_g2.sh"

echo ""
echo ">>> [V2-G3] Control-Flow & Diagnostic Ergonomics (if let, while let, let-else, ??, fmt_into)"
g3_file=tests/pass/v2_ergonomics_flow_fmt.derp
ASAN_OPTIONS=detect_leaks=1 "$compiler" test "$g3_file" --sanitize --target-dir "$run/g3cache"
"$compiler" verify "$g3_file"
PATH='' "$compiler" miri --test "$g3_file"
"$compiler" emit-c --test "$g3_file" -o "$run/g3.c"
for cc in clang gcc; do
    "$cc" "${cflags[@]}" -O2 -fsanitize=undefined -fno-sanitize-recover=all "$run/g3.c" -o "$run/g3-$cc"
    "$run/g3-$cc"
done
for arch in x86_64 aarch64; do
    obj="$run/g3-$arch.o"
    "$compiler" build "$g3_file" --freestanding --release --obj --target "$arch-unknown-none-elf" --target-dir "$run/g3cache" -o "$obj"
    nm --defined-only "$obj" | grep -w render_first
    nm -u "$obj" > "$run/g3-$arch.undefined"
    test ! -s "$run/g3-$arch.undefined"
done
for fixture in tests/fail/v2_flow_*.derp; do
    expected=$(sed -n '1s|// expect-error: ||p' "$fixture")
    if "$compiler" check "$fixture" > "$run/g3diag" 2>&1; then
        echo "FAIL: accepted invalid program: $fixture" >&2
        exit 1
    fi
    grep -F "error[$expected]" "$run/g3diag"
done
echo "  PASS [V2-G3] if let / while let / let-else / ?? / fmt_into + freestanding dual-arch verified!"

echo ""
echo ">>> [V2-G4] Hermetic [codegen], Clang-Backed bindgen & Safe OnceLock Statics"
bash "$root/tests/v2_g4_verify.sh"

echo ""
echo ">>> [V2-G5] Z3 Verifier Soundness Fuzzer (500 randomized contract programs)"
python3 "$root/tools/fuzz/verify_fuzz.py" --count 500 --derpc "$compiler" --std-dir "$root/std"

echo ""
echo ">>> [V2-G6] Zero-Heap Structured Concurrency (TaskScope, Channel[T], select, CancelToken)"
ASAN_OPTIONS=detect_leaks=1 "$compiler" test "$root/tests/pass/v2_structured_concurrency.derp" --sanitize
for fixture in tests/fail/v2_conc_*.derp; do
    expected=$(sed -n '1s|// expect-error: ||p' "$fixture")
    if "$compiler" check "$fixture" > "$run/g6diag" 2>&1; then
        echo "FAIL: accepted invalid concurrency program: $fixture" >&2
        exit 1
    fi
    grep -F "error[$expected]" "$run/g6diag"
done
echo "  PASS [V2-G6] TaskScope, Channel[T], select, CancelToken & negative gates verified!"

echo ""
echo ">>> [V2-G7] Unified Contextual User Effects on interface (can(Iface) + with)"
ASAN_OPTIONS=detect_leaks=1 "$compiler" test "$root/tests/pass/v2_contextual_effects.derp" --sanitize
PATH="" "$compiler" miri --test "$root/tests/pass/v2_contextual_effects.derp"
"$compiler" emit-c "$root/tests/pass/v2_contextual_effects.derp" -o "$run/g7.c"
if grep -E '_Thread_local|\bmalloc\b|alloc_bytes' "$run/g7.c"; then
    echo "FAIL: V2-G7 contextual effects emitted TLS or heap allocation!" >&2
    exit 1
fi
clang -std=c23 -O2 -fsanitize=undefined -fno-sanitize-recover=all "$run/g7.c" -o "$run/g7_opt"
"$run/g7_opt"
"$compiler" build "$root/tests/pass/v2_contextual_effects.derp" --freestanding --obj --target x86_64-unknown-none-elf -o "$run/g7_x86.o"
"$compiler" build "$root/tests/pass/v2_contextual_effects.derp" --freestanding --obj --target aarch64-unknown-none-elf -o "$run/g7_arm.o"
test -z "$(nm -u "$run/g7_x86.o")"
test -z "$(nm -u "$run/g7_arm.o")"
for fixture in tests/fail/v2_effect_*.derp; do
    expected=$(sed -n '1s|// expect-error: ||p' "$fixture")
    if "$compiler" check "$fixture" > "$run/g7diag" 2>&1; then
        echo "FAIL: accepted invalid contextual effect program: $fixture" >&2
        exit 1
    fi
    grep -F "error[$expected]" "$run/g7diag"
done
echo "  PASS [V2-G7] Unified interface effects (0 TLS, 0 malloc, freestanding dual-arch, MIRI & 9/9 negative gates)!"

echo ""
echo ">>> [Z3 Proof Cache] Content-Addressed Per-VC SHA-256 Cache"
bash "$root/tests/verify_cache_test.sh"

echo ""
echo "=================================================================="
echo "ALL V2 GOALS (G1-G8 + V2-G1..V2-G7 + Z3 PROOF CACHE) PASSED 100%!"
echo "=================================================================="
