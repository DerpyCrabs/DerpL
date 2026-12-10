#!/usr/bin/env python3
"""Time-budgeted multi-mode DerpLang fuzzing campaign runner.

Continuously rotates batches of:
  1. `diff_fuzz.py`      (4-way MIRI vs Clang ASan/UBSan/LSan vs Clang -O3 vs GCC -O2)
  2. `soundness_fuzz.py` (30 adversarial soundness mutation families incl. V2 closures/effects/flow)
  3. `crash_fuzz.py`     (ASan/UBSan/LSan compiler crash & hang fuzzer on mutated corpus)
  4. `verify_fuzz.py`    (Z3 verifier soundness fuzzer, enabled automatically when `z3` is in PATH)

Saves all failing/crashing reproducers to `--fail-dir` and writes a JSON summary
on completion.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent


def run_batch(cmd: list[str], label: str) -> tuple[int, float, str]:
    t0 = time.monotonic()
    p = subprocess.run(cmd, capture_output=True, text=True)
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

    print(
        f"=== DerpLang Fuzz Campaign: duration={args.duration}s jobs={args.jobs} "
        f"arch={os.uname().machine} z3={'yes' if has_z3 else 'no'} ===",
        flush=True,
    )

    deadline = time.monotonic() + args.duration
    t_start = time.monotonic()
    stats = {
        "arch": os.uname().machine,
        "jobs": args.jobs,
        "has_z3": has_z3,
        "diff_total": 0,
        "soundness_total": 0,
        "crash_total": 0,
        "verify_total": 0,
        "batch_failures": [],
    }
    seed_diff = args.seed_base
    seed_sound = args.seed_base
    seed_crash = args.seed_base
    seed_verify = args.seed_base
    round_no = 0

    while time.monotonic() < deadline:
        round_no += 1
        rem = int(deadline - time.monotonic())
        print(f"\n--- Round {round_no} (remaining ~{rem}s) ---", flush=True)

        # 1. 4-way differential fuzzing (batch = 500)
        rc, _, _ = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "diff_fuzz.py"),
                "--count", "500", "--seed-start", str(seed_diff),
                "--derpc", derpc, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", fail_dir,
            ],
            f"diff_fuzz[{seed_diff}..{seed_diff+499}]",
        )
        stats["diff_total"] += 500
        seed_diff += 500
        if rc != 0:
            stats["batch_failures"].append({"kind": "diff_fuzz", "round": round_no, "rc": rc})
        if time.monotonic() >= deadline:
            break

        # 2. Adversarial soundness mutator (batch = 600, 30 families x 20)
        rc, _, _ = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "soundness_fuzz.py"),
                "--count", "600", "--seed-start", str(seed_sound),
                "--derpc", derpc, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", fail_dir,
            ],
            f"soundness_fuzz[{seed_sound}..{seed_sound+599}]",
        )
        stats["soundness_total"] += 600
        seed_sound += 600
        if rc != 0:
            stats["batch_failures"].append({"kind": "soundness_fuzz", "round": round_no, "rc": rc})
        if time.monotonic() >= deadline:
            break

        # 3. Compiler ASan/LSan crash fuzzer (batch = 2000)
        rc, _, _ = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "crash_fuzz.py"),
                "--count", "2000", "--seed-start", str(seed_crash),
                "--derpc", derpc_asan, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", fail_dir,
            ],
            f"crash_fuzz[{seed_crash}..{seed_crash+1999}]",
        )
        stats["crash_total"] += 2000
        seed_crash += 2000
        if rc != 0:
            stats["batch_failures"].append({"kind": "crash_fuzz", "round": round_no, "rc": rc})
        if time.monotonic() >= deadline:
            break

        # 4. Z3 verifier soundness fuzzer (when z3 is available)
        if has_z3:
            rc, _, _ = run_batch(
                [
                    sys.executable, str(SCRIPT_DIR / "verify_fuzz.py"),
                    "--count", "400", "--seed-start", str(seed_verify),
                    "--derpc", derpc, "--std-dir", std_dir,
                    "--jobs", str(args.jobs), "--fail-dir", fail_dir,
                ],
                f"verify_fuzz[{seed_verify}..{seed_verify+399}]",
            )
            stats["verify_total"] += 400
            seed_verify += 400
            if rc != 0:
                stats["batch_failures"].append({"kind": "verify_fuzz", "round": round_no, "rc": rc})

    stats["elapsed_sec"] = round(time.monotonic() - t_start, 2)
    stats["rounds"] = round_no
    reproducers = sorted(p.name for p in Path(fail_dir).glob("*.derp"))
    stats["reproducer_count"] = len(reproducers)
    stats["reproducers_sample"] = reproducers[:25]
    Path(args.report).parent.mkdir(parents=True, exist_ok=True)
    Path(args.report).write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")

    print("\n=== Campaign Complete ===", flush=True)
    print(json.dumps(stats, indent=2), flush=True)
    return 0 if not stats["batch_failures"] and not reproducers else 1


if __name__ == "__main__":
    raise SystemExit(main())
