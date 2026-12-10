#!/usr/bin/env python3
"""4-Way Differential Oracle for DerpLang (G4).

For each generated program (seed S .. S + count - 1), runs ALL FOUR backends
and asserts identical exit code (0) + identical stdout checksum + zero
sanitizer diagnostics + zero C23 compiler warnings:
  1. `derpc miri` (reference MIR interpreter, executed with PATH="")
  2. `derpc emit-c` -> `clang -O0 -fsanitize=address,undefined,leak`
  3. `derpc emit-c` -> `clang -O3`
  4. `derpc emit-c` -> `gcc -O2` (when `gcc` is installed)

On any mismatch, crash, or sanitizer diagnostic, saves the reproducer and
failure report under `target/fuzz-failures/`.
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
from typing import List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import gen  # noqa: E402

SANITIZER_MARKERS = (
    "AddressSanitizer",
    "LeakSanitizer",
    "UndefinedBehaviorSanitizer",
    "runtime error:",
    "SUMMARY: Sanitizer",
    "MIRI-UB:",
    "derplang trap:",
)

COMMON_C_FLAGS = [
    "-fwrapv",
    "-fno-strict-aliasing",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-Wno-unused-parameter",
    "-Wno-unused-variable",
    "-Wno-unused-function",
]


def detect_c23_flag(cc: str) -> str:
    """Return '-std=c23' if supported by cc, else '-std=c2x' (GCC 13 on Ubuntu 24.04)."""
    try:
        p = subprocess.run(
            [cc, "-std=c23", "-x", "c", "-fsyntax-only", "-"],
            input="int x = 0;\n",
            capture_output=True,
            text=True,
            timeout=5,
        )
        if p.returncode == 0:
            return "-std=c23"
    except Exception:
        pass
    return "-std=c2x"


GCC_BIN: Optional[str] = (
    "gcc-14" if shutil.which("gcc-14") else ("gcc" if shutil.which("gcc") else None)
)
CLANG_STD_FLAG = detect_c23_flag("clang") if shutil.which("clang") else "-std=c23"
GCC_STD_FLAG = detect_c23_flag(GCC_BIN) if GCC_BIN else "-std=c23"


@dataclass
class RunResult:
    name: str
    rc: int
    stdout: str
    stderr: str


@dataclass
class SeedOutcome:
    seed: int
    ok: bool
    reason: str
    checksum: str
    report: str
    source: str


def has_sanitizer_error(text: str) -> Optional[str]:
    for m in SANITIZER_MARKERS:
        if m in text:
            return m
    return None


def run_cmd(
    cmd: List[str],
    env: dict[str, str],
    timeout: float,
) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -999, out, f"TIMEOUT ({timeout}s)\n{err}"


def evaluate_seed(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    src = gen.generate_program(seed)
    base_env = dict(os.environ)
    base_env["DERP_STD_DIR"] = std_dir
    miri_env = {"PATH": "", "DERP_STD_DIR": std_dir}
    san_env = dict(base_env)
    san_env["ASAN_OPTIONS"] = "detect_leaks=1:abort_on_error=1"
    san_env["UBSAN_OPTIONS"] = "halt_on_error=1:print_stacktrace=1"

    with tempfile.TemporaryDirectory(prefix=f"derp_diff_{seed}_") as tmp:
        derp_path = os.path.join(tmp, f"seed_{seed}.derp")
        c_path = os.path.join(tmp, f"seed_{seed}.c")
        with open(derp_path, "w", encoding="utf-8") as f:
            f.write(src)

        # 1. Reference interpreter: derpc miri (PATH="")
        miri_rc, miri_out, miri_err = run_cmd([derpc, "miri", derp_path], miri_env, timeout)
        miri_res = RunResult("derpc-miri", miri_rc, miri_out, miri_err)

        # Emit C23 once for the 3 C compiler backends
        ec_rc, ec_out, ec_err = run_cmd([derpc, "emit-c", derp_path, "-o", c_path], base_env, timeout)
        if ec_rc != 0:
            report = (
                f"seed={seed}\n"
                f"STAGE: emit-c failed (rc={ec_rc})\n"
                f"emit-c stdout:\n{ec_out}\nemit-c stderr:\n{ec_err}\n"
                f"miri rc={miri_rc} stdout={miri_out!r} stderr={miri_err!r}\n"
            )
            return SeedOutcome(seed, False, f"emit-c failed (rc={ec_rc})", "", report, src)

        backends: List[Tuple[str, List[str], dict[str, str]]] = [
            (
                "clang-O0-asan-ubsan-lsan",
                [
                    "clang",
                    CLANG_STD_FLAG,
                    "-O0",
                    "-fsanitize=address,undefined,leak",
                    "-fno-sanitize-recover=all",
                    *COMMON_C_FLAGS,
                ],
                san_env,
            ),
            (
                "clang-O3",
                ["clang", CLANG_STD_FLAG, "-O3", *COMMON_C_FLAGS],
                base_env,
            ),
        ]
        if has_gcc and GCC_BIN is not None:
            backends.append(
                (
                    f"{GCC_BIN}-O2",
                    [GCC_BIN, GCC_STD_FLAG, "-O2", *COMMON_C_FLAGS],
                    base_env,
                )
            )

        results: List[RunResult] = [miri_res]
        for bname, cc_cmd, run_env in backends:
            bin_path = os.path.join(tmp, bname)
            cc_rc, cc_out, cc_err = run_cmd([*cc_cmd, c_path, "-o", bin_path], base_env, timeout)
            if cc_rc != 0:
                report = (
                    f"seed={seed}\n"
                    f"STAGE: C compile failed for {bname} (rc={cc_rc})\n"
                    f"cmd: {' '.join(cc_cmd)}\n"
                    f"stdout:\n{cc_out}\nstderr:\n{cc_err}\n"
                )
                return SeedOutcome(seed, False, f"{bname} compile failed (rc={cc_rc})", "", report, src)
            r_rc, r_out, r_err = run_cmd([bin_path], run_env, timeout)
            results.append(RunResult(bname, r_rc, r_out, r_err))

        # Check all 4 backends: rc == 0, non-empty identical stdout, zero sanitizer errors
        issues: List[str] = []
        for r in results:
            if r.rc != 0:
                issues.append(f"{r.name} exited with rc={r.rc}")
            marker = has_sanitizer_error(r.stderr) or has_sanitizer_error(r.stdout)
            if marker:
                issues.append(f"{r.name} triggered diagnostic '{marker}'")
            if not r.stdout.strip():
                issues.append(f"{r.name} produced empty stdout")

        unique_outs = {r.stdout.strip() for r in results}
        if len(unique_outs) != 1:
            summary = ", ".join(f"{r.name}={r.stdout.strip()!r}" for r in results)
            issues.append(f"checksum mismatch ({summary})")

        if issues:
            lines = [f"seed={seed}", f"ISSUES: {'; '.join(issues)}", ""]
            for r in results:
                lines.append(f"=== {r.name} (rc={r.rc}) ===")
                lines.append(f"stdout: {r.stdout!r}")
                if r.stderr:
                    lines.append(f"stderr:\n{r.stderr}")
                lines.append("")
            return SeedOutcome(seed, False, "; ".join(issues), "", "\n".join(lines), src)

        return SeedOutcome(seed, True, "ok", results[0].stdout.strip(), "", src)


def save_failure(fail_dir: Path, outcome: SeedOutcome) -> Path:
    fail_dir.mkdir(parents=True, exist_ok=True)
    derp_file = fail_dir / f"diff_seed_{outcome.seed}.derp"
    txt_file = fail_dir / f"diff_seed_{outcome.seed}.txt"
    derp_file.write_text(outcome.source, encoding="utf-8")
    txt_file.write_text(outcome.report, encoding="utf-8")
    return derp_file


def _worker(args: Tuple[int, str, str, bool, float]) -> SeedOutcome:
    return evaluate_seed(*args)


def run_diff_fuzz(
    count: int,
    seed_start: int,
    derpc: str,
    std_dir: str,
    jobs: int,
    stop_on_fail: bool,
    fail_dir: Path,
    timeout: float,
    quiet: bool = False,
) -> Tuple[int, int, Optional[SeedOutcome]]:
    """Run `count` seeds. Returns (passed, failed, first_failure)."""
    has_gcc = GCC_BIN is not None
    if not quiet:
        backends_str = f"miri, clang-O0-ASan/UBSan/LSan ({CLANG_STD_FLAG}), clang-O3" + (
            f", {GCC_BIN}-O2 ({GCC_STD_FLAG})" if has_gcc else ""
        )
        n_backends = 4 if has_gcc else 3
        print(
            f"[diff_fuzz] Running {count} seeds ({seed_start}..{seed_start + count - 1}) "
            f"across {n_backends} backends ({backends_str}), jobs={jobs}, derpc={derpc}"
        )

    t0 = time.monotonic()
    passed = 0
    failed = 0
    first_fail: Optional[SeedOutcome] = None

    seeds = list(range(seed_start, seed_start + count))

    if jobs <= 1 or stop_on_fail:
        # Sequential mode when jobs==1 or stop_on_fail for exact iteration counting
        for idx, s in enumerate(seeds, start=1):
            outcome = evaluate_seed(s, derpc, std_dir, has_gcc, timeout)
            if outcome.ok:
                passed += 1
            else:
                failed += 1
                if first_fail is None:
                    first_fail = outcome
                if fail_dir is not None:
                    saved = save_failure(fail_dir, outcome)
                    if not quiet:
                        print(f"[diff_fuzz] FAIL iter={idx} seed={s}: {outcome.reason} -> {saved}")
                if stop_on_fail:
                    break
            if not quiet and idx % 100 == 0:
                dt = time.monotonic() - t0
                print(f"[diff_fuzz] progress {idx}/{count} ({passed} pass, {failed} fail, {dt:.1f}s)")
    else:
        work = [(s, derpc, std_dir, has_gcc, timeout) for s in seeds]
        with concurrent.futures.ProcessPoolExecutor(max_workers=jobs) as pool:
            for idx, outcome in enumerate(pool.map(_worker, work, chunksize=4), start=1):
                if outcome.ok:
                    passed += 1
                else:
                    failed += 1
                    if first_fail is None:
                        first_fail = outcome
                    if fail_dir is not None:
                        saved = save_failure(fail_dir, outcome)
                        if not quiet:
                            print(f"[diff_fuzz] FAIL iter={idx} seed={outcome.seed}: {outcome.reason} -> {saved}")
                if not quiet and idx % 200 == 0:
                    dt = time.monotonic() - t0
                    print(f"[diff_fuzz] progress {idx}/{count} ({passed} pass, {failed} fail, {dt:.1f}s)")

    dt = time.monotonic() - t0
    if not quiet:
        print(
            f"[diff_fuzz] DONE: {passed} passed, {failed} failed "
            f"(total {passed + failed}/{count}) in {dt:.2f}s"
        )
    return passed, failed, first_fail


def main() -> int:
    parser = argparse.ArgumentParser(description="4-way differential fuzzer for DerpLang")
    parser.add_argument("--count", type=int, default=2000, help="Number of randomized programs to test")
    parser.add_argument("--seed-start", type=int, default=0, help="Starting PRNG seed")
    parser.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"), help="Path to derp binary")
    parser.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"), help="Path to stdlib directory")
    parser.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 4), help="Parallel worker processes")
    parser.add_argument("--stop-on-fail", action="store_true", help="Stop immediately on first failure")
    parser.add_argument(
        "--fail-dir",
        type=str,
        default=str(REPO_ROOT / "target" / "fuzz-failures"),
        help="Directory to save failing reproducers",
    )
    parser.add_argument("--timeout", type=float, default=15.0, help="Per-subprocess timeout in seconds")
    args = parser.parse_args()

    passed, failed, _ = run_diff_fuzz(
        count=args.count,
        seed_start=args.seed_start,
        derpc=os.path.abspath(args.derpc),
        std_dir=os.path.abspath(args.std_dir),
        jobs=args.jobs,
        stop_on_fail=args.stop_on_fail,
        fail_dir=Path(args.fail_dir),
        timeout=args.timeout,
    )
    return 0 if failed == 0 and passed == args.count else 1


if __name__ == "__main__":
    raise SystemExit(main())
