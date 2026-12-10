#!/usr/bin/env python3
"""Overnight multi-mode DerpLang fuzzing campaign runner.

Continuously rotates batches across all 7 fuzzing engines:
  1. `diff_fuzz.py`      (4-way MIRI vs Clang ASan/UBSan/LSan vs Clang -O3 vs GCC -O2)
  2. `soundness_fuzz.py` (adversarial soundness mutation families with strict must_reject oracle)
  3. `crash_fuzz.py`     (ASan/UBSan/LSan compiler crash/ICE fuzzer across check/emit-c/miri/verify)
  4. `verify_fuzz.py`    (Z3 verifier soundness & completeness fuzzer, when `z3` is installed)
  5. `interop_fuzz.py`   (multi-module, C FFI, Rust FFI, bindgen, comptime, fmt)
  6. `stdlib_fuzz.py`    (high-throughput ASan+UBSan+LSan differential fuzzer for std/ & libs/)
  7. `tooling_fuzz.py`   (`derp fmt` idempotency + `derp lsp` JSON-RPC robustness under ASan/LSan)

Designed for unattended overnight runs (`--hours 8` or `--forever`):
  - Auto-builds a sanitized `target/derp-asan` binary for compiler crash/tooling fuzzing
  - Writes incremental JSON checkpoints after EVERY round and on Ctrl+C / SIGTERM
  - Cleans up stray `/tmp/derp_*` temp files between rounds so disk usage stays bounded
  - Deduplicates/caps reproducer volume and preserves every unique failure under `--fail-dir`
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent

_STOP_REQUESTED = False


def _on_signal(_signum: int, _frame: object) -> None:
    global _STOP_REQUESTED
    _STOP_REQUESTED = True
    print("\n[campaign] Stop signal received — finishing current batch and writing summary...", flush=True)


def _extract_timeout_count(text: str) -> int:
    m = re.search(r"(\d+)\s+timeouts?\b", text)
    return int(m.group(1)) if m else 0


def _extract_crash_count(text: str) -> int:
    for pat in (
        r"(\d+)\s+crashes\b",
        r"(\d+)\s+soundness escapes\b",
        r"(\d+)\s+failures\b",
        r"(\d+)\s+failed\b",
    ):
        m = re.search(pat, text)
        if m:
            return int(m.group(1))
    return 0


def _cleanup_stray_tmp() -> None:
    """Clean stray temp directories left behind by timed-out subprocesses."""
    now = time.time()
    for pat in ("/tmp/derp_diff_*", "/tmp/derp_crash_*", "/tmp/derp_fmt_*", "/tmp/derp_fmtmut_*", "/tmp/derp_stdfuzz_*", "/tmp/derp_tmp_*", "/tmp/derp_test_*"):
        for path in glob.glob(pat):
            try:
                st = os.stat(path)
                if now - st.st_mtime > 120:
                    if os.path.isdir(path):
                        shutil.rmtree(path, ignore_errors=True)
                    else:
                        os.unlink(path)
            except OSError:
                pass


def _ensure_asan_compiler(derp: str, std_dir: str, out_path: Path) -> str:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    print(f"[campaign] Building sanitized compiler {out_path} for crash & tooling fuzzing...", flush=True)
    t0 = time.monotonic()
    p = subprocess.run(
        [derp, "build", "--sanitize", str(REPO_ROOT / "bootstrap" / "main.derp"), "-o", str(out_path)],
        capture_output=True, text=True, env=env,
    )
    if p.returncode != 0:
        print(f"[campaign] warning: ASan compiler build failed (rc={p.returncode}), falling back to {derp}:\n{p.stderr[:400]}", flush=True)
        return derp
    print(f"[campaign] Sanitized compiler ready in {time.monotonic() - t0:.1f}s: {out_path}", flush=True)
    return str(out_path)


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


def _write_checkpoint(report_path: Path, fail_dir: Path, pre_existing: set[str], stats: dict[str, object], t_start: float, round_no: int) -> list[str]:
    stats["elapsed_sec"] = round(time.monotonic() - t_start, 2)
    stats["rounds"] = round_no
    new_reproducers = sorted(
        p.name for p in fail_dir.iterdir()
        if p.is_file() and p.suffix in (".derp", ".txt") and p.name not in pre_existing
    )
    stats["pre_existing_reproducer_count"] = len(pre_existing)
    stats["reproducer_count"] = len(new_reproducers)
    stats["reproducers_sample"] = new_reproducers[:50]
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")
    return new_reproducers


def main() -> int:
    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    ap = argparse.ArgumentParser(description="Overnight multi-mode DerpLang fuzz campaign")
    ap.add_argument("--hours", type=float, default=None, help="Total campaign duration in hours (e.g. --hours 8)")
    ap.add_argument("--duration", type=int, default=1800, help="Total campaign duration in seconds (ignored if --hours or --forever is set)")
    ap.add_argument("--forever", action="store_true", help="Run indefinitely until SIGINT/SIGTERM")
    ap.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"))
    ap.add_argument("--derp-asan", "--derpc-asan", dest="derpc_asan", type=str, default=None, help="Sanitized derp binary (auto-built if omitted)")
    ap.add_argument("--no-auto-asan", action="store_true", help="Do not auto-build sanitized compiler")
    ap.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"))
    ap.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 8))
    ap.add_argument("--seed-base", type=int, default=100000)
    ap.add_argument("--fail-dir", type=str, default=str(REPO_ROOT / "target" / "fuzz-campaign-failures"))
    ap.add_argument("--report", type=str, default=str(REPO_ROOT / "target" / "fuzz-campaign-summary.json"))
    args = ap.parse_args()

    duration_sec: float = float("inf") if args.forever else (args.hours * 3600.0 if args.hours is not None else float(args.duration))

    derp = os.path.abspath(args.derpc)
    std_dir = os.path.abspath(args.std_dir)
    if args.derpc_asan:
        derp_asan = os.path.abspath(args.derpc_asan)
    elif args.no_auto_asan:
        derp_asan = derp
    else:
        derp_asan = _ensure_asan_compiler(derp, std_dir, REPO_ROOT / "target" / "derp-asan")

    fail_dir = Path(os.path.abspath(args.fail_dir))
    report_path = Path(os.path.abspath(args.report))
    fail_dir.mkdir(parents=True, exist_ok=True)
    has_z3 = shutil.which("z3") is not None

    pre_existing = {p.name for p in fail_dir.iterdir() if p.is_file()}

    child_env = dict(os.environ)
    child_env["DERP_NO_VERIFY_CACHE"] = "1"
    child_env["DERP_STD_DIR"] = std_dir

    dur_label = "forever" if args.forever else f"{int(duration_sec)}s ({duration_sec / 3600.0:.2f}h)"
    print(
        f"=== DerpLang Overnight Fuzz Campaign: duration={dur_label} jobs={args.jobs} "
        f"arch={os.uname().machine} z3={'yes' if has_z3 else 'no'} "
        f"asan_compiler={'yes' if derp_asan != derp else 'no'} "
        f"pre_existing_reproducers={len(pre_existing)} ===",
        flush=True,
    )

    t_start = time.monotonic()
    deadline = float("inf") if args.forever else t_start + duration_sec
    stats: dict[str, object] = {
        "arch": os.uname().machine,
        "jobs": args.jobs,
        "has_z3": has_z3,
        "asan_compiler": derp_asan,
        "diff_total": 0,
        "soundness_total": 0,
        "crash_total": 0,
        "verify_total": 0,
        "interop_total": 0,
        "stdlib_total": 0,
        "tooling_total": 0,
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
    seed_stdlib = args.seed_base
    seed_tooling = args.seed_base
    round_no = 0

    def keep_going() -> bool:
        return (not _STOP_REQUESTED) and (time.monotonic() < deadline)

    while keep_going():
        round_no += 1
        rem_str = "forever" if args.forever else f"~{int(max(0.0, deadline - time.monotonic()))}s"
        print(f"\n--- Round {round_no} (remaining {rem_str}) ---", flush=True)

        # 1. 4-way differential fuzzing (batch = 300)
        rc, _, out = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "diff_fuzz.py"),
                "--count", "300", "--seed-start", str(seed_diff),
                "--derp", derp, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", str(fail_dir),
            ],
            f"diff_fuzz[{seed_diff}..{seed_diff+299}]",
            child_env,
        )
        stats["diff_total"] = int(stats["diff_total"]) + 300
        seed_diff += 300
        if rc != 0:
            stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
            stats["batch_failures"].append({"kind": "diff_fuzz", "round": round_no, "rc": rc})
        if not keep_going():
            break

        # 2. Adversarial soundness mutator (batch = 780)
        rc, _, out = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "soundness_fuzz.py"),
                "--count", "780", "--seed-start", str(seed_sound),
                "--derp", derp, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", str(fail_dir),
            ],
            f"soundness_fuzz[{seed_sound}..{seed_sound+779}]",
            child_env,
        )
        stats["soundness_total"] = int(stats["soundness_total"]) + 780
        seed_sound += 780
        if rc != 0:
            stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
            stats["batch_failures"].append({"kind": "soundness_fuzz", "round": round_no, "rc": rc})
        if not keep_going():
            break

        # 3. Compiler ASan/UBSan/LSan crash fuzzer (batch = 1500)
        rc, _, out = run_batch(
            [
                sys.executable, str(SCRIPT_DIR / "crash_fuzz.py"),
                "--count", "1500", "--seed-start", str(seed_crash),
                "--derp", derp_asan, "--std-dir", std_dir,
                "--jobs", str(args.jobs), "--fail-dir", str(fail_dir),
            ],
            f"crash_fuzz[{seed_crash}..{seed_crash+1499}]",
            child_env,
        )
        stats["crash_total"] = int(stats["crash_total"]) + 1500
        c_to = _extract_timeout_count(out)
        stats["crash_timeouts"] = int(stats["crash_timeouts"]) + c_to
        stats["total_timeouts"] = int(stats["total_timeouts"]) + c_to
        seed_crash += 1500
        if rc != 0:
            stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
            stats["batch_failures"].append({"kind": "crash_fuzz", "round": round_no, "rc": rc})
        if not keep_going():
            break

        # 4. Z3 verifier soundness & completeness fuzzer (batch = 380)
        if has_z3:
            rc, _, out = run_batch(
                [
                    sys.executable, str(SCRIPT_DIR / "verify_fuzz.py"),
                    "--count", "380", "--seed-start", str(seed_verify),
                    "--derp", derp, "--std-dir", std_dir,
                    "--jobs", str(args.jobs), "--fail-dir", str(fail_dir),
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
            if not keep_going():
                break

        # 5. Interop / multi-module / FFI / Rust FFI / bindgen / comptime / fmt fuzzer (batch = 150)
        interop_script = SCRIPT_DIR / "interop_fuzz.py"
        if interop_script.exists():
            rc, _, out = run_batch(
                [
                    sys.executable, str(interop_script),
                    "--count", "150", "--seed-start", str(seed_interop),
                    "--derp", derp, "--std-dir", std_dir,
                    "--jobs", str(args.jobs), "--fail-dir", str(fail_dir),
                ],
                f"interop_fuzz[{seed_interop}..{seed_interop+149}]",
                child_env,
            )
            stats["interop_total"] = int(stats["interop_total"]) + 150
            seed_interop += 150
            if rc != 0:
                stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
                stats["batch_failures"].append({"kind": "interop_fuzz", "round": round_no, "rc": rc})
            if not keep_going():
                break

        # 6. High-throughput std/ & libs/ differential + ASan/LSan fuzzer (batch = 6000 cases)
        stdlib_script = SCRIPT_DIR / "stdlib_fuzz.py"
        if stdlib_script.exists():
            rc, _, out = run_batch(
                [
                    sys.executable, str(stdlib_script),
                    "--count", "6000", "--seed-start", str(seed_stdlib),
                    "--derp", derp, "--std-dir", std_dir,
                    "--fail-dir", str(fail_dir),
                ],
                f"stdlib_fuzz[seed={seed_stdlib}, ~6000 cases]",
                child_env,
            )
            stats["stdlib_total"] = int(stats["stdlib_total"]) + 6000
            seed_stdlib += 1
            if rc != 0:
                stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
                stats["batch_failures"].append({"kind": "stdlib_fuzz", "round": round_no, "rc": rc})
            if not keep_going():
                break

        # 7. Tooling fuzzer: derp fmt idempotency + derp lsp JSON-RPC under ASan/LSan (batch = 150)
        tooling_script = SCRIPT_DIR / "tooling_fuzz.py"
        if tooling_script.exists():
            rc, _, out = run_batch(
                [
                    sys.executable, str(tooling_script),
                    "--count", "150", "--seed-start", str(seed_tooling),
                    "--derp", derp_asan, "--std-dir", std_dir,
                    "--jobs", str(args.jobs), "--fail-dir", str(fail_dir),
                ],
                f"tooling_fuzz[{seed_tooling}..{seed_tooling+149}]",
                child_env,
            )
            stats["tooling_total"] = int(stats["tooling_total"]) + 150
            seed_tooling += 150
            if rc != 0:
                stats["total_crashes_and_escapes"] = int(stats["total_crashes_and_escapes"]) + max(1, _extract_crash_count(out))
                stats["batch_failures"].append({"kind": "tooling_fuzz", "round": round_no, "rc": rc})

        # Periodic tmp cleanup & incremental checkpoint after every round
        _cleanup_stray_tmp()
        _write_checkpoint(report_path, fail_dir, pre_existing, stats, t_start, round_no)

    new_reproducers = _write_checkpoint(report_path, fail_dir, pre_existing, stats, t_start, round_no)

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
