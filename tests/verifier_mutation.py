"""Mutation testing for both verified programs and the DerpL verifier compiler itself."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def mutate_once(text, old, new, label):
    count = text.count(old)
    if count != 1:
        raise ValueError(f"mutant {label}: expected 1 match for target, found {count}")
    return text.replace(old, new, 1)


def run_program_mutants(derp, work):
    bsearch_src = (ROOT / "tests/pass/verify_binary_search.derp").read_text()
    theorems_src = (ROOT / "examples/verified_theorems.derp").read_text()
    mutants = [
        (
            "bsearch_return_none",
            bsearch_src,
            """    var lo: usize = 0;
    var hi: usize = arr.len();
    while lo < hi
        invariant(lo <= hi && hi <= arr.len())
        invariant(forall i in 0usize..lo { arr[i] < target })
        invariant(forall j in hi..arr.len() { arr[j] > target })
        decreases(hi - lo)
    {
        let mid = lo + (hi - lo) / 2usize;
        let val = arr[mid];
        if val == target {
            return Some(mid);
        } else if val < target {
            lo = mid + 1usize;
        } else {
            hi = mid;
        }
    }
    return None;""",
            "    return None;",
        ),
        (
            "bsearch_no_progress",
            bsearch_src,
            "lo = mid + 1usize;",
            "lo = mid;",
        ),
        (
            "bsearch_le_oob",
            bsearch_src,
            "while lo < hi",
            "while lo <= hi",
        ),
        (
            "div_missing_zero_guard",
            bsearch_src,
            "requires(b != 0i64 && (a != i64.MIN || b != -1i64))\n{\n    return a / b;",
            "requires(a != i64.MIN || b != -1i64)\n{\n    return a / b;",
        ),
        (
            "div_missing_min_neg1_guard",
            bsearch_src,
            "requires(b != 0i64 && (a != i64.MIN || b != -1i64))\n{\n    return a / b;",
            "requires(b != 0i64)\n{\n    return a / b;",
        ),
        (
            "shift_bound_le_64",
            bsearch_src,
            "requires(sh < 64u32)",
            "requires(sh <= 64u32)",
        ),
        (
            "swap_drop_second_write",
            theorems_src,
            "    arr[i] = arr[j];\n    arr[j] = tmp;",
            "    arr[i] = arr[j];",
        ),
        (
            "ring_push_bad_len",
            theorems_src,
            "    rb.data[tail] = val;\n    rb.len = rb.len + 1usize;",
            "    rb.data[tail] = val;\n    rb.len = rb.len + 2usize;",
        ),
        (
            "slice_min_flipped_cmp",
            theorems_src,
            "if arr[i] < best {",
            "if arr[i] > best {",
        ),
        (
            "gauss_sum_overflow_pre",
            theorems_src,
            "pub fn theorem_gauss_sum(n: u32) -> u32\n    requires(n <= 250u32)",
            "pub fn theorem_gauss_sum(n: u32) -> u32\n    requires(n <= 100000u32)",
        ),
    ]

    killed = 0
    for name, src, old, new in mutants:
        mutated = mutate_once(src, old, new, name)
        path = work / f"prog_{name}.derp"
        path.write_text(mutated)
        res = subprocess.run([derp, "verify", "--no-verify-cache", path],
                             capture_output=True, text=True, timeout=60)
        if res.returncode == 0:
            raise AssertionError(f"SURVIVING program mutant: {name}")
        killed += 1
        print(f"  [KILLED] program mutant: {name}", flush=True)
    return killed, len(mutants)


def check_verifier_mutant(derp, derp_test, work, name, old, new):
    mdir = work / f"mut_{name}"
    shutil.copytree(ROOT / "compiler", mdir / "compiler",
                    ignore=shutil.ignore_patterns("__pycache__", "seed.c.xz"))
    vpath = mdir / "compiler/verify.derp"
    vpath.write_text(mutate_once(vpath.read_text(), old, new, name))
    mutant_bin = mdir / "derp_mutant"
    cache = mdir / "cache"
    env = dict(os.environ, DERP_STD_DIR=str(ROOT / "std"), DERP_NO_VERIFY_CACHE="1")
    subprocess.run([derp, "build", "--target-dir", cache, mdir / "compiler/main.derp", "-o", mutant_bin],
                   check=True, capture_output=True, text=True, env=env, timeout=90)

    # Probe 1: Full native --verify test suite (pass + verify_fail fixtures)
    t1 = subprocess.run([derp_test, "--tag", "verify", "-j", "4", "--derp", mutant_bin, "--std-dir", ROOT / "std"],
                        capture_output=True, text=True, env=env, timeout=90)
    if t1.returncode != 0:
        return name, True, "derp test --tag verify"

    # Probe 2: Vacuous requires rejection check
    vac = mdir / "vacuous.derp"
    vac.write_text("pub fn f(x: u8) -> u8 requires(x == 0u8 && x == 1u8) ensures(result != x) { return x; }\n")
    t2 = subprocess.run([mutant_bin, "verify", "--json", "--no-verify-cache", vac],
                        capture_output=True, text=True, env=env, timeout=30)
    rows = [json.loads(line) for line in t2.stdout.splitlines() if line.strip()]
    if t2.returncode == 0 or not any(r.get("kind") == "entry" and r.get("status") == "infeasible" for r in rows):
        return name, True, "vacuous requires probe"

    # Probe 3: Conditional assume must block check elision
    asm = mdir / "assume_elide.derp"
    asm.write_text("pub fn f(x: u64) -> u64 can(Assume) { assume(x != 0u64); return 1u64 / x; }\n")
    c_out = mdir / "assume_elide.c"
    subprocess.run([mutant_bin, "emit-c", "--verify-elide-checks", asm, "-o", c_out],
                   check=True, capture_output=True, text=True, env=env, timeout=30)
    if "= dl_div_u64(" not in c_out.read_text():
        return name, True, "assume elision guard probe"

    # Probe 4: Signed comparison semantics check (i8 <)
    scmp = mdir / "signed_cmp.derp"
    scmp.write_text("pub fn f(a: i8, b: i8) -> bool requires(a == -1i8 && b == 0i8) ensures(result == true) { return a < b; }\n")
    t4 = subprocess.run([mutant_bin, "verify", "--no-verify-cache", scmp],
                        capture_output=True, text=True, env=env, timeout=30)
    if t4.returncode != 0:
        return name, True, "signed comparison probe"

    return name, False, "SURVIVED"


def run_compiler_mutants(derp, derp_test, work, jobs):
    mutants = [
        (
            "signed_cmp_as_unsigned",
            'else if rv.op == TK_LT { res = smt.mk_binop(if sgn { "bvslt" } else { "bvult" }, a, b, SORT_BOOL); }',
            'else if rv.op == TK_LT { res = smt.mk_binop("bvult", a, b, SORT_BOOL); }',
        ),
        (
            "shift_bound_off_by_one",
            "let lim = smt.mk_bv_lit(b_sort, bits as u64);",
            "let lim = smt.mk_bv_lit(b_sort, (bits + 1) as u64);",
        ),
        (
            "drop_overflow_vc",
            "let no_ovf = smt.mk_no_overflow(rv.op, a, b, rv.ty);",
            "let no_ovf = smt.true_id;",
        ),
        (
            "truncate_ref_alias_at_16",
            """    // Unwind ref_alias chain: chain[0] = outermost place_id, chain[len-1] = root place
    var chain = U32Vec.new();
    defer (move chain).dispose();
    var cur_pid = place_id;
    let max_depth = (ref_alias.len() as u32) + 1;
    var depth: u32 = 0;
    var resolved_root = false;""",
            """    // Unwind ref_alias chain: chain[0] = outermost place_id, chain[len-1] = root place
    var chain = U32Vec.new();
    defer (move chain).dispose();
    var cur_pid = place_id;
    let max_depth = 16u32;
    var depth: u32 = 0;
    var resolved_root = true;""",
        ),
        (
            "drop_nested_index_alias_havoc",
            "havoc_slot_aliases(layout, slot, true, inout state, inout smt);",
            "let _ = slot;",
        ),
        (
            "drop_mut_slice_alias_havoc",
            """            // Invalidate all aliased array/slice views (backing array, parent slice, siblings)
            havoc_slot_aliases(layout, slot, false, inout state, inout smt);""",
            """            // Invalidate all aliased array/slice views (backing array, parent slice, siblings)
            let _ = slot;""",
        ),
        (
            "drop_decreases_backedge",
            """                let decreased = smt.mk_binop("bvult", next.value, prior.value, SORT_BOOL);
                add_measure_vc(ast, lp, valid, decreased, src.term_line, prior.value, next.value,
                    "did not strictly decrease", inout smt);""",
            """                let decreased = smt.true_id;
                add_measure_vc(ast, lp, valid, decreased, src.term_line, prior.value, next.value,
                    "did not strictly decrease", inout smt);""",
        ),
        (
            "drop_entry_feasibility",
            """        // Snapshot the full requires prefix before any body assumptions.
        if body.body_entry_bb > 0 && b == body.body_entry_bb as usize {
            smt.add_vc(reach_b, smt.false_id, ENTRY_FEASIBILITY, 0,
                ast.items.get(body.item_idx as usize).line, "requires feasibility");""",
            """        // Snapshot the full requires prefix before any body assumptions.
        if body.body_entry_bb > 0 && b == body.body_entry_bb as usize {""",
        ),
        (
            "drop_assume_conditional",
            "depends = independent != Z3_UNSAT;",
            "depends = false; let _ = independent;",
        ),
    ]

    killed = 0
    survivors = []
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        futs = [
            pool.submit(check_verifier_mutant, derp, derp_test, work, name, old, new)
            for name, old, new in mutants
        ]
        for fut in as_completed(futs):
            name, was_killed, detector = fut.result()
            if was_killed:
                killed += 1
                print(f"  [KILLED] compiler mutant: {name} (caught by {detector})", flush=True)
            else:
                survivors.append(name)
                print(f"  [SURVIVED] compiler mutant: {name}", flush=True)
    if survivors:
        raise AssertionError(f"SURVIVING verifier compiler mutants: {survivors}")
    return killed, len(mutants)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--derp", type=Path, default=ROOT / "bin/derp")
    parser.add_argument("--derp-test", type=Path, default=ROOT / "bin/derp-test")
    parser.add_argument("-j", "--jobs", type=int, default=6)
    args = parser.parse_args()
    os.environ.setdefault("DERP_STD_DIR", str(ROOT / "std"))
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        pk, pt = run_program_mutants(args.derp, work)
        ck, ct = run_compiler_mutants(args.derp, args.derp_test, work, args.jobs)
    total_k, total_t = pk + ck, pt + ct
    print(f"Program mutants killed: {pk}/{pt} ({100.0 * pk / pt:.1f}%)")
    print(f"Verifier compiler mutants killed: {ck}/{ct} ({100.0 * ck / ct:.1f}%)")
    print(f"Total mutation score: {total_k}/{total_t} ({100.0 * total_k / total_t:.1f}%)")


if __name__ == "__main__":
    main()
