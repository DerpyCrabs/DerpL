#!/usr/bin/env python3
"""Mandatory Mutation Kill-Test for V2-G5 Fuzzer Effectiveness (6/6).

Temporarily copies `bootstrap/` into an isolated temp directory (never touching
tracked compiler sources), injects 6 real synthetic compiler bugs, builds a
temporary `derpc` binary for each bug, and verifies the fuzzers catch ALL 6
injected bugs within <= 200 iterations each:

  1. Bug 1: Disable linear double-move check (`DL3102` in `bootstrap/mir.derp`)
            -> caught by `soundness_fuzz.py` (real double-free in miri + ASan)
  2. Bug 2: Disable slice bounds check (`dl_bounds_check` / `dl_subslice_check`
            in `bootstrap/c23.derp`)
            -> caught by `soundness_fuzz.py` (ASan OOB / missing trap vs miri)
  3. Bug 3a: Corrupt signed division (`dl_div_i64` / `dl_div_i32` in `bootstrap/c23.derp`)
            -> caught by `diff_fuzz.py` (checksum divergence vs `derpc miri`)
  4. Bug 3b: Corrupt bitfield mask emission (`mask` in `bootstrap/c23.derp`)
            -> caught by `diff_fuzz.py` (checksum divergence vs `derpc miri`)
  5. Bug 5: Disable partial linear field move check (`check_partial_linear_move`
            in `bootstrap/mir.derp`)
            -> caught by `soundness_fuzz.py` (real double-free on HeapBox in miri + ASan)
  6. Bug 6: Disable `MutSlice` aliasing havoc (`havoc_slot_aliases` in
            `bootstrap/verify.derp`)
            -> caught by `verify_fuzz.py` (Z3 falsely verifies OOB MutSlice alias,
               caught by runtime trap / ASan / divergence!)

Exits 0 iff EVERY injected bug (6/6) is caught in <= max_iters (default 200) iterations.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import List, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import diff_fuzz  # noqa: E402
import soundness_fuzz  # noqa: E402
import verify_fuzz  # noqa: E402


@dataclass
class SyntheticBug:
    bug_id: str
    description: str
    rel_file: str
    patches: List[Tuple[str, str]]
    mode: str  # "soundness", "diff", or "verify"


BUGS: List[SyntheticBug] = [
    SyntheticBug(
        bug_id="BUG1_DISABLE_DL3102",
        description="Disable linear double-move check (DL3102)",
        rel_file="mir.derp",
        patches=[
            (
                'ctx.emit_err("error[DL3102]: use of moved linear variable");',
                '// [INJECTED BUG 1] DL3102 disabled\n            let _ = st_val;',
            ),
        ],
        mode="soundness",
    ),
    SyntheticBug(
        bug_id="BUG2_DISABLE_SLICE_BOUNDS",
        description="Disable slice/index runtime bounds checks",
        rel_file="c23.derp",
        patches=[
            (
                'push_s(inout out, "    if (idx >= len) { dl_trap(\\"index out of bounds\\"); }\\n");',
                'push_s(inout out, "    (void)len; /* [INJECTED BUG 2] bounds check disabled */\\n");',
            ),
            (
                'push_s(inout out, "    if (start > end || end > len) { dl_trap(\\"sub_slice out of bounds\\"); }\\n");',
                'push_s(inout out, "    (void)start; (void)end; (void)len; /* [INJECTED BUG 2] subslice check disabled */\\n");',
            ),
        ],
        mode="soundness",
    ),
    SyntheticBug(
        bug_id="BUG3A_CORRUPT_SIGNED_DIV",
        description="Corrupt signed division emission (dl_div_i64 / dl_div_i32)",
        rel_file="c23.derp",
        patches=[
            (
                'return a / b; }\\n");\n    push_s(inout out, "static inline int64_t dl_div_i64(int64_t a, int64_t b) { if (b == 0) { dl_trap(\\"integer division by zero\\"); } if (a == INT64_MIN && b == -1) { dl_trap(\\"signed integer division overflow\\"); } return a / b; }\\n");',
                'return (a / b) ^ 1; }\\n");\n    push_s(inout out, "static inline int64_t dl_div_i64(int64_t a, int64_t b) { if (b == 0) { dl_trap(\\"integer division by zero\\"); } if (a == INT64_MIN && b == -1) { dl_trap(\\"signed integer division overflow\\"); } return (a / b) ^ 1; }\\n");',
            ),
        ],
        mode="diff",
    ),
    SyntheticBug(
        bug_id="BUG3B_CORRUPT_BITFIELD_MASK",
        description="Corrupt bitfield mask emission (off-by-one width mask)",
        rel_file="c23.derp",
        patches=[
            (
                "let mask: u64 = if bw == 64 { 18446744073709551615u64 } else { (1u64 << (bw as u64)) - 1u64 };",
                "let mask: u64 = if bw == 64 { 18446744073709551615u64 } else { ((1u64 << (bw as u64)) - 1u64) >> 1u64 };",
            ),
        ],
        mode="diff",
    ),
    SyntheticBug(
        bug_id="BUG5_DISABLE_PARTIAL_LINEAR_MOVE",
        description="Disable partial linear field move check (check_partial_linear_move in mir.derp)",
        rel_file="mir.derp",
        patches=[
            (
                'ctx.emit_err("error[DL3102]: cannot partially move linear field out of struct or projection");',
                '// [INJECTED BUG 5] partial linear field move check disabled\n                let _ = sloc;',
            ),
        ],
        mode="soundness",
    ),
    SyntheticBug(
        bug_id="BUG6_DISABLE_VERIFY_MUTSLICE_ALIAS",
        description="Disable MutSlice aliasing havoc (havoc_slot_aliases in verify.derp)",
        rel_file="verify.derp",
        patches=[
            (
                "    if (slot as usize) >= layout.alias_uf.len() { return; }",
                "    // [INJECTED BUG 6] MutSlice aliasing havoc disabled\n    if true { return; }\n    if (slot as usize) >= layout.alias_uf.len() { return; }",
            ),
        ],
        mode="verify",
    ),
]


def build_buggy_derpc(
    seed_derpc: str,
    std_dir: str,
    bug: SyntheticBug,
    work_dir: Path,
) -> Path:
    bs_dst = work_dir / "bootstrap"
    shutil.copytree(REPO_ROOT / "bootstrap", bs_dst)
    target_file = bs_dst / bug.rel_file
    content = target_file.read_text(encoding="utf-8")
    for old, new in bug.patches:
        if old not in content:
            raise RuntimeError(
                f"Patch target not found for {bug.bug_id} in {bug.rel_file}:\n  {old!r}"
            )
        content = content.replace(old, new, 1)
    target_file.write_text(content, encoding="utf-8")

    out_bin = work_dir / f"derpc_{bug.bug_id.lower()}"
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    proc = subprocess.run(
        [seed_derpc, "build", str(bs_dst / "main.derp"), "-o", str(out_bin)],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Failed to compile buggy compiler for {bug.bug_id} (rc={proc.returncode}):\n"
            f"stdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
        )
    return out_bin


def _run_one_bug(args: Tuple[SyntheticBug, str, str, int, int]) -> Tuple[str, bool, int, float, float, str]:
    bug, seed_derpc, std_dir, max_iters, seed_start = args
    t0 = time.monotonic()
    with tempfile.TemporaryDirectory(prefix=f"derp_kill_{bug.bug_id}_") as tmp_str:
        tmp_dir = Path(tmp_str)
        buggy_derpc = build_buggy_derpc(seed_derpc, std_dir, bug, tmp_dir)
        build_dt = time.monotonic() - t0

        t_fuzz = time.monotonic()
        if bug.mode == "soundness":
            passed, escapes, _, first_esc = soundness_fuzz.run_soundness_fuzz(
                count=max_iters,
                seed_start=seed_start,
                derpc=str(buggy_derpc),
                std_dir=std_dir,
                jobs=1,
                stop_on_fail=True,
                fail_dir=tmp_dir / "escapes",
                timeout=15.0,
                quiet=True,
            )
            iters_used = passed + escapes
            caught = escapes > 0 and iters_used <= max_iters
            detail = (
                f"mut={first_esc.mutation} seed={first_esc.seed}: {first_esc.reason}"
                if first_esc
                else "NOT CAUGHT"
            )
        elif bug.mode == "verify":
            passed, escapes, _, first_esc = verify_fuzz.run_verify_fuzz(
                count=max_iters,
                seed_start=seed_start,
                derpc=str(buggy_derpc),
                std_dir=std_dir,
                jobs=1,
                stop_on_fail=True,
                fail_dir=tmp_dir / "verify_escapes",
                timeout=20.0,
                quiet=True,
            )
            iters_used = passed + escapes
            caught = escapes > 0 and iters_used <= max_iters
            detail = (
                f"family={first_esc.family} seed={first_esc.seed}: {first_esc.reason}"
                if first_esc
                else "NOT CAUGHT"
            )
        else:
            passed, failed, first_fail = diff_fuzz.run_diff_fuzz(
                count=max_iters,
                seed_start=seed_start,
                derpc=str(buggy_derpc),
                std_dir=std_dir,
                jobs=1,
                stop_on_fail=True,
                fail_dir=tmp_dir / "diffs",
                timeout=15.0,
                quiet=True,
            )
            iters_used = passed + failed
            caught = failed > 0 and iters_used <= max_iters
            detail = (
                f"seed={first_fail.seed}: {first_fail.reason}"
                if first_fail
                else "NOT CAUGHT"
            )
        fuzz_dt = time.monotonic() - t_fuzz
        return (bug.bug_id, caught, iters_used, build_dt, fuzz_dt, detail)


def run_kill_test(
    seed_derpc: str,
    std_dir: str,
    max_iters: int,
    seed_start: int,
) -> bool:
    print("==================================================================")
    print(f"=== V2-G5 Fuzzer Effectiveness Mutation Kill-Test (6/6, limit <= {max_iters} iters) ===")
    print("==================================================================")

    t_all = time.monotonic()
    tasks = [(bug, seed_derpc, std_dir, max_iters, seed_start) for bug in BUGS]
    with concurrent.futures.ProcessPoolExecutor(max_workers=len(BUGS)) as pool:
        results = list(pool.map(_run_one_bug, tasks))

    all_caught = True
    print("\n=== Kill-Test Summary ===")
    for bid, caught, iters, build_dt, fuzz_dt, detail in results:
        tag = "PASS" if caught else "FAIL"
        print(
            f"  [{tag}] {bid:30s} caught_iter={iters:3d}/{max_iters} "
            f"(build {build_dt:.1f}s, fuzz {fuzz_dt:.2f}s)  ({detail})"
        )
        if not caught:
            all_caught = False
    caught_n = sum(1 for r in results if r[1])
    print(
        f"\nResult: {caught_n}/{len(results)} injected bugs caught within <= {max_iters} iterations "
        f"(total {time.monotonic() - t_all:.1f}s)."
    )
    return all_caught


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify G4 fuzzer catches injected compiler bugs")
    parser.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"), help="Seed derp binary")
    parser.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"), help="Stdlib directory")
    parser.add_argument("--max-iters", type=int, default=200, help="Maximum iterations allowed per bug")
    parser.add_argument("--seed-start", type=int, default=0, help="Starting seed for kill-test")
    args = parser.parse_args()

    ok = run_kill_test(
        seed_derpc=os.path.abspath(args.derpc),
        std_dir=os.path.abspath(args.std_dir),
        max_iters=args.max_iters,
        seed_start=args.seed_start,
    )
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
