#!/usr/bin/env python3
"""Time-budgeted multi-mode DerpLang fuzzing campaign runner.

Continuously rotates batches of:
  1. `diff_fuzz.py`      (4-way MIRI vs Clang ASan/UBSan/LSan vs Clang -O3 vs GCC-14/GCC -O2)
  2. `soundness_fuzz.py` (39 adversarial soundness mutation families with strict must_reject oracle)
  3. `crash_fuzz.py`     (ASan/UBSan/LSan compiler crash/ICE fuzzer across check/emit-c/miri/verify)
  4. `verify_fuzz.py`    (19-family Z3 verifier soundness & completeness fuzzer, enabled when `z3` is in PATH)

Saves all newly-created failing/crashing reproducers to `--fail-dir` and writes a
JSON summary on completion (distinguishing timeouts from hard crashes/escapes and
excluding stale pre-existing files in `--fail-dir`).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent


def _extract_timeout_count(text: str) -> int:
    m = re.search(r"(\d+)\s+timeouts?\b", text)
    return int(m.group(1)) if m else 0


def _extract_crash_count(text: str) -> int:
    for pat in (
        r"(\d+)\s+crashes\b",
        r"(\d+)\s+soundness escapes\b",
        r"(\d+)\s+failed\b",
    ):
        m = re.search(pat, text)
        if m:
            return int(m.group(1))
    return 0


def run_batch(cmd: list[str], label: str, child_env: dict[str, str]) -> tuple[int, float, str]:
    t0 = time.monotonic()
    p = subprocess.run(cmd, capture_output=True, text=True, env=child_env)
    dt = time.monotonic() - t0
    out = (p.stdout + "\n" + p.stderr).strip()
    last = out.splitlines()[-1] if out else "(no output)"
    print(f"[campaign] {label}: rc={p.returncode} ({dt:.1f}s) | {last}", flush=True)
    if p.returncode != 0:
        for line in out.splitlines()[-12:]:
            print(f"    {line}", flush=True)
    return p.returncode, dt, out


def main() -> int:
    ap = argparse.ArgumentParser(description="Time-budgeted DerpLang fuzz campaign")
    ap.add_argument("--duration", type=int, default=1800, help="Total campaign duration in seconds (default 1800 = 30m)")
    ap.add_argument("--derpc", type=str, default=str(REPO_ROOT / "bin" / "derpc"))
    ap.add_argument("--derpc-asan", type=str, default=None, help="Sanitized derpc binary for crash_fuzz (defaults to --derpc)")
    ap.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"))
    ap.add_argument("--jobs", type=int, default=os.cpu_count() or 8)
    ap.add_argument("--seed-base", type=int, default=100000)
    ap.add_argument("--fail-dir", type=str, default=str(REPO_ROOT / "target" / "fuzz-campaign-failures"))
    ap.add_argument("--report", type=str, default=str(REPO_ROOT / "target" / "fuzz-campaign-summary.json"))
    args = ap.parse_args()

    derpc = os.path.abspath(args.derpc)
    derpc_asan = os.path.abspath(args.derpc_asan or args.derpc)
    std_dir = os.path.abspath(args.std_dir)
    fail_dir = os.path.abspath(args.fail_dir)
    Path(fail_dir).mkdir(parents=True, exist_ok=True)
    has_z3 = shutil.which("z3") is not None

    # Snapshot pre-existing reproducers so stale files in --fail-dir are never counted as new failures
    pre_existing = {p.name for p in Path(fail_dir).glob("*.derp")}

    child_env = dict(os.environ)
    child_env["DERP_NO_VERIFY_CACHE"] = "1"

    print(
        f"=== DerpLang Fuzz Campaign: duration={args.duration}s jobs={args.jobs} "
        f"arch={os.uname().machine} z3={'yes' if has_z3 else 'no'} "
        f"pre_existing_reproducers={len(pre_existing)} ===",
        flush=True,
    )

    deadline = time.monotonic() + args.duration
    t_start = time.monotonic()
    stats: dict[str, object] = {
        "arch": os.uname().machine,
        "jobs": args.jobs,
        "has_z3": has_z3,
        "diff_total": 0,
        "soundness_total": 0,
        "crash_total": 0,
        "verify_total": 0,
        "interop_total": 0,
        "crash_timeouts": 0,
        "verify_timeouts": 0,
        "total_timeouts": 0,
        "total_crashes_and_escapes": 0,
        "batch_failures": [],
    }
    seed_diff = args.seed_base
    seed_sound = args.seed_base
    seed_crash = args.seed_base
    seed_verify = args.seed_base
    seed_interop = args.seed_base
    round_no = 0

    while time.monotonic() < deadline:
        round_no += 1
        rem = int(deadline - time.monotonic())
        print(f"\n--- Round {round_no} (remaining ~{rem}s) ---", flush=True)

        # 1. 4-way differential fuzzing (batch = 500)
        rc, _, out = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "diff_fuzz.py"),
                "--count", "500", "--seed-start", str(seed_diff),
                "--derpc", derpc, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", fail_dir,
            ],
            f"diff_fuzz[{seed_diff}..{seed_diff+499}]",
            child_env,
        )
        stats["diff_total"] = int(stats["diff_total"]) + 500
        seed_diff += 500
        if rc != 0:
            stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
            stats["batch_failures"].append({"kind": "diff_fuzz", "round": round_no, "rc": rc})
        if time.monotonic() >= deadline:
            break

        # 2. Adversarial soundness mutator (batch = 780, 39 families x 20)
        rc, _, out = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "soundness_fuzz.py"),
                "--count", "780", "--seed-start", str(seed_sound),
                "--derpc", derpc, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", fail_dir,
            ],
            f"soundness_fuzz[{seed_sound}..{seed_sound+779}]",
            child_env,
        )
        stats["soundness_total"] = int(stats["soundness_total"]) + 780
        seed_sound += 780
        if rc != 0:
            stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
            stats["batch_failures"].append({"kind": "soundness_fuzz", "round": round_no, "rc": rc})
        if time.monotonic() >= deadline:
            break

        # 3. Compiler ASan/UBSan/LSan crash fuzzer (batch = 2000)
        rc, _, out = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "crash_fuzz.py"),
                "--count", "2000", "--seed-start", str(seed_crash),
                "--derpc", derpc_asan, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", fail_dir,
            ],
            f"crash_fuzz[{seed_crash}..{seed_crash+1999}]",
            child_env,
        )
        stats["crash_total"] = int(stats["crash_total"]) + 2000
        c_to = _extract_timeout_count(out)
        stats["crash_timeouts"] = int(stats["crash_timeouts"]) + c_to
        stats["total_timeouts"] = int(stats["total_timeouts"]) + c_to
        seed_crash += 2000
        if rc != 0:
            stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
            stats["batch_failures"].append({"kind": "crash_fuzz", "round": round_no, "rc": rc})
        if time.monotonic() >= deadline:
            break

        # 4. Z3 verifier soundness & completeness fuzzer (batch = 380, 19 families x 20)
        if has_z3:
            rc, _, out = run_batch(
                [
                    sys.executable, str(SCRIPT_DIR / "verify_fuzz.py"),
                    "--count", "380", "--seed-start", str(seed_verify),
                    "--derpc", derpc, "--std-dir", std_dir,
                    "--jobs", str(args.jobs), "--fail-dir", fail_dir,
                ],
                f"verify_fuzz[{seed_verify}..{seed_verify+379}]",
                child_env,
            )
            stats["verify_total"] = int(stats["verify_total"]) + 380
            v_to = _extract_timeout_count(out)
            stats["verify_timeouts"] = int(stats["verify_timeouts"]) + v_to
            stats["total_timeouts"] = int(stats["total_timeouts"]) + v_to
            seed_verify += 380
            if rc != 0:
                stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
                stats["batch_failures"].append({"kind": "verify_fuzz", "round": round_no, "rc": rc})
            if time.monotonic() >= deadline:
                break

        # 5. Interop / multi-module / FFI / Rust FFI / bindgen / comptime / fmt fuzzer (batch = 150, 5 families x 30)
        interop_script = SCRIPT_DIR / "interop_fuzz.py"
        if interop_script.exists():
            rc, _, out = run_batch(
                [
                    sys.executable, str(interop_script),
                    "--count", "150", "--seed-start", str(seed_interop),
                    "--derpc", derpc, "--std-dir", std_dir,
                    "--jobs", str(args.jobs), "--fail-dir", fail_dir,
                ],
                f"interop_fuzz[{seed_interop}..{seed_interop+149}]",
                child_env,
            )
            stats["interop_total"] = int(stats["interop_total"]) + 150
            seed_interop += 150
            if rc != 0:
                stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
                stats["batch_failures"].append({"kind": "interop_fuzz", "round": round_no, "rc": rc})

    stats["elapsed_sec"] = round(time.monotonic() - t_start, 2)
    stats["rounds"] = round_no
    new_reproducers = sorted(
        p.name for p in Path(fail_dir).glob("*.derp") if p.name not in pre_existing
    )
    stats["pre_existing_reproducer_count"] = len(pre_existing)
    stats["reproducer_count"] = len(new_reproducers)
    stats["reproducers_sample"] = new_reproducers[:25]
    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
    Path(args.report).write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")

    print("\n=== Campaign Complete ===", flush=True)
    print(
        f"[campaign] SUMMARY: rounds={round_no}, elapsed={stats['elapsed_sec']}s, "
        f"new_reproducers={len(new_reproducers)} (pre_existing={len(pre_existing)}), "
        f"crashes_and_escapes={stats['total_crashes_and_escapes']}, "
        f"timeouts={stats['total_timeouts']} "
        f"(crash_fuzz={stats['crash_timeouts']}, verify_fuzz={stats['verify_timeouts']})",
        flush=True,
    )
    print(json.dumps(stats, indent=2), flush=True)
    return 0 if not stats["batch_failures"] and not new_reproducers else 1


if __name__ == "__main__":
    raise SystemExit(main())
