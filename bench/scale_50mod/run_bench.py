#!/usr/bin/env python3
"""50-module (~22k LOC) OS-style compile-speed & incremental-rebuild benchmark.

Compares DerpL (--modular and single-TU) vs Rust (cargo) across:
  1. Check-only latency (warm deps, after 1-line edit in leaf mod_49)
  2. Cold build (-O0 debug)
  3. Cold build (-O3 release)
  4. 1-module incremental rebuild (-O0 debug, body edit in mod_49)
  5. 1-module incremental rebuild (-O3 release, body edit in mod_49)
  6. Single-TU vs --modular comparison for DerpL
  7. Binary sizes and --modular cache hit stats

Saves structured results to target/scale_50mod/results.json and restores mod_49 cleanly.
"""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import statistics
import subprocess
import time
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
REPO_ROOT = ROOT.parent.parent
DERP_BIN = Path(os.environ.get("DERP", REPO_ROOT / "bin" / "derp")).resolve()
DERP_PROJ = ROOT / "derp_proj"
RUST_PROJ = ROOT / "rust_proj"
DERP_MAIN = DERP_PROJ / "main.derp"
DERP_MOD49 = DERP_PROJ / "mod_49.derp"
RUST_MOD49 = RUST_PROJ / "src" / "mod_49.rs"
RESULTS_PATH = REPO_ROOT / "target" / "scale_50mod" / "results.json"

WORK_DIR = RESULTS_PATH.parent / "work"
RUNS = 3

STATS_RE = re.compile(r"\[derp phase\] (\w+)=(\d+)ns")

MARKER_RE = re.compile(
    r"(let leaf_tweak: u64 = )0x[0-9A-Fa-f_]+(u64; // BENCH_EDIT_MARKER)"
)


def run_cmd(cmd: list[str], cwd: Path | None = None) -> tuple[float, str, str]:
    t0 = time.perf_counter()
    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return elapsed_ms, proc.stdout, proc.stderr


def get_version(cmd: list[str]) -> str:
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    out = (proc.stdout or proc.stderr).strip().splitlines()
    return out[0] if out else "unknown"


def parse_derp_stats(stderr: str) -> dict[str, Any] | None:
    stats = {phase + "_ms": int(ns) / 1e6 for phase, ns in STATS_RE.findall(stderr)}
    objects = re.search(r"\[derp cache\] units=(\d+) hits=(\d+)", stderr)
    if objects and "mir_ms" in stats:
        units, hits = map(int, objects.groups())
        return dict(stats, units=units, hits=hits, compiled=units-hits)
    cache = re.search(r"\[derp cache\] (HIT|MISS)", stderr)
    if not cache or "mir_ms" not in stats:
        raise RuntimeError(f"Missing --stats data: {stderr[:1024]}")
    # Non-modular artifact cache.
    hit = int(cache[1] == "HIT")
    return dict(stats, units=1, hits=hit, compiled=1-hit)


def set_mod49_tweak(path: Path, val: int) -> None:
    text = path.read_text()
    new_hex = f"0x{val:016X}"
    new_text, count = MARKER_RE.subn(rf"\g<1>{new_hex}\g<2>", text)
    if count != 1:
        raise RuntimeError(f"Expected 1 BENCH_EDIT_MARKER in {path}, found {count}")
    path.write_text(new_text)


def count_loc(directory: Path, pattern: str) -> tuple[int, int]:
    files = sorted(directory.glob(pattern))
    loc = sum(len(f.read_text().splitlines()) for f in files)
    return len(files), loc


def summarize(samples: list[float], stats_list: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    res: dict[str, Any] = {
        "runs_ms": [round(x, 2) for x in samples],
        "median_ms": round(statistics.median(samples), 2),
        "min_ms": round(min(samples), 2),
        "max_ms": round(max(samples), 2),
    }
    if stats_list:
        valid = [s for s in stats_list if s is not None]
        if valid:
            res["derp_stats_median"] = {
                k: round(statistics.median(sample.get(k, 0) for sample in valid), 3)
                for k in sorted(set().union(*valid))
            }
    return res


def clean_dir(path: Path) -> None:
    if path.exists():
        shutil.rmtree(path)


def verify_checksum(bin_path: Path) -> str:
    _, out, _ = run_cmd([str(bin_path)])
    value = out.strip()
    if not value:
        raise RuntimeError(f"No checksum produced by {bin_path}")
    return value


def main() -> None:
    if not DERP_BIN.exists():
        raise SystemExit(f"Missing derp release binary: {DERP_BIN}")
    if not DERP_MAIN.exists() or not RUST_MOD49.exists():
        raise SystemExit("Run generate.py first to create derp_proj/ and rust_proj/.")

    os.environ["CARGO_TARGET_DIR"] = str(WORK_DIR / "rust-target")
    orig_derp_mod49 = DERP_MOD49.read_text()
    orig_rust_mod49 = RUST_MOD49.read_text()

    clean_dir(WORK_DIR)
    WORK_DIR.mkdir(parents=True, exist_ok=True)

    derp_files, derp_loc = count_loc(DERP_PROJ, "*.derp")
    rust_files, rust_loc = count_loc(RUST_PROJ / "src", "*.rs")

    results: dict[str, Any] = {
        "environment": {
            "platform": platform.platform(),
            "cpu_count": os.cpu_count(),
            "derp": get_version([str(DERP_BIN), "--version"]),
            "rustc": get_version(["rustc", "--version"]),
            "cargo": get_version(["cargo", "--version"]),
            "clang": get_version(["clang", "--version"]),
        },
        "project": {
            "modules": 50,
            "derp_files": derp_files,
            "derp_loc": derp_loc,
            "rust_files": rust_files,
            "rust_loc": rust_loc,
        },
        "runs_per_measurement": RUNS,
        "checksums": {},
        "benchmarks": {},
        "binary_sizes_bytes": {},
    }

    try:
        # ------------------------------------------------------------------
        # 1. Cold build (-O0 debug): DerpL modular, DerpL single-TU, Rust
        # ------------------------------------------------------------------
        print("[1/6] Cold build (-O0 debug)...")
        derp_mod_o0_samples: list[float] = []
        derp_mod_o0_stats: list[dict[str, Any]] = []
        derp_mod_o0_bin = WORK_DIR / "derp_mod_o0.out"
        derp_mod_o0_cache = WORK_DIR / "cache_mod_o0"
        for _ in range(RUNS):
            clean_dir(derp_mod_o0_cache)
            if derp_mod_o0_bin.exists():
                derp_mod_o0_bin.unlink()
            ms, _, err = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "--modular", "--target-dir", str(derp_mod_o0_cache),
                "-o", str(derp_mod_o0_bin),
            ])
            derp_mod_o0_samples.append(ms)
            st = parse_derp_stats(err)
            if st:
                derp_mod_o0_stats.append(st)

        derp_tu_o0_samples: list[float] = []
        derp_tu_o0_bin = WORK_DIR / "derp_tu_o0.out"
        for _ in range(RUNS):
            if derp_tu_o0_bin.exists():
                derp_tu_o0_bin.unlink()
            ms, _, _ = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "-o", str(derp_tu_o0_bin),
            ])
            derp_tu_o0_samples.append(ms)

        rust_o0_samples: list[float] = []
        for _ in range(RUNS):
            clean_dir(WORK_DIR / "rust-target")
            ms, _, _ = run_cmd(["cargo", "build"], cwd=RUST_PROJ)
            rust_o0_samples.append(ms)

        cs_derp_mod_o0 = verify_checksum(derp_mod_o0_bin)
        cs_derp_tu_o0 = verify_checksum(derp_tu_o0_bin)
        cs_rust_o0 = verify_checksum(WORK_DIR / "rust-target" / "debug" / "scale_50mod")
        assert cs_derp_mod_o0 == cs_derp_tu_o0 == cs_rust_o0, (
            f"O0 checksum mismatch: {cs_derp_mod_o0} vs {cs_derp_tu_o0} vs {cs_rust_o0}"
        )
        results["checksums"]["baseline_o0"] = cs_derp_mod_o0

        results["binary_sizes_bytes"]["derp_modular_o0"] = derp_mod_o0_bin.stat().st_size
        results["binary_sizes_bytes"]["derp_single_tu_o0"] = derp_tu_o0_bin.stat().st_size
        results["binary_sizes_bytes"]["rust_o0"] = (
            WORK_DIR / "rust-target" / "debug" / "scale_50mod"
        ).stat().st_size

        results["benchmarks"]["cold_build_o0"] = {
            "derp_modular": summarize(derp_mod_o0_samples, derp_mod_o0_stats),
            "derp_single_tu": summarize(derp_tu_o0_samples),
            "rust_cargo": summarize(rust_o0_samples),
        }

        # ------------------------------------------------------------------
        # 2. 1-module incremental rebuild (-O0 debug): body edit in mod_49
        #    (caches from step 1 are already warm!)
        # ------------------------------------------------------------------
        print("[2/6] Incremental 1-module rebuild (-O0 debug)...")
        derp_inc_mod_o0_samples: list[float] = []
        derp_inc_mod_o0_stats: list[dict[str, Any]] = []
        derp_inc_tu_o0_samples: list[float] = []
        rust_inc_o0_samples: list[float] = []

        for r in range(RUNS):
            tweak_val = 0x100 + r
            set_mod49_tweak(DERP_MOD49, tweak_val)
            ms, _, err = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "--modular", "--target-dir", str(derp_mod_o0_cache),
                "-o", str(derp_mod_o0_bin),
            ])
            derp_inc_mod_o0_samples.append(ms)
            st = parse_derp_stats(err)
            if st:
                derp_inc_mod_o0_stats.append(st)

            ms_tu, _, _ = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "-o", str(derp_tu_o0_bin),
            ])
            derp_inc_tu_o0_samples.append(ms_tu)

            set_mod49_tweak(RUST_MOD49, tweak_val)
            ms_r, _, _ = run_cmd(["cargo", "build"], cwd=RUST_PROJ)
            rust_inc_o0_samples.append(ms_r)

            if r == RUNS - 1:
                c1 = verify_checksum(derp_mod_o0_bin)
                c2 = verify_checksum(WORK_DIR / "rust-target" / "debug" / "scale_50mod")
                assert c1 == c2 and c1 != cs_derp_mod_o0, (
                    f"Incremental O0 checksum check failed: {c1} vs {c2}"
                )
                results["checksums"]["incremental_mutated_o0"] = c1

        results["benchmarks"]["incremental_1mod_o0"] = {
            "derp_modular": summarize(derp_inc_mod_o0_samples, derp_inc_mod_o0_stats),
            "derp_single_tu": summarize(derp_inc_tu_o0_samples),
            "rust_cargo": summarize(rust_inc_o0_samples),
        }

        # Restore before check-only benchmark
        DERP_MOD49.write_text(orig_derp_mod49)
        RUST_MOD49.write_text(orig_rust_mod49)

        # ------------------------------------------------------------------
        # 3. Check-only latency (warm deps, after editing leaf mod_49)
        # ------------------------------------------------------------------
        print("[3/6] Check-only latency (warm, leaf mod_49 edit)...")
        derp_check_cache = WORK_DIR / "cache_check"
        clean_dir(derp_check_cache)
        # Warm cargo check and derp modular check once
        run_cmd(["cargo", "check"], cwd=RUST_PROJ)
        run_cmd([str(DERP_BIN), "check", "--modular", "--target-dir", str(derp_check_cache), str(DERP_MAIN)])

        derp_check_samples: list[float] = []
        derp_check_mod_samples: list[float] = []
        rust_check_samples: list[float] = []
        for r in range(RUNS):
            tweak_val = 0x200 + r
            set_mod49_tweak(DERP_MOD49, tweak_val)
            ms_d, _, _ = run_cmd([str(DERP_BIN), "check", str(DERP_MAIN)])
            derp_check_samples.append(ms_d)
            ms_dm, _, _ = run_cmd([str(DERP_BIN), "check", "--modular", "--target-dir", str(derp_check_cache), str(DERP_MAIN)])
            derp_check_mod_samples.append(ms_dm)

            set_mod49_tweak(RUST_MOD49, tweak_val)
            ms_r, _, _ = run_cmd(["cargo", "check"], cwd=RUST_PROJ)
            rust_check_samples.append(ms_r)

        results["benchmarks"]["check_only_warm"] = {
            "derp_check": summarize(derp_check_samples),
            "derp_check_modular": summarize(derp_check_mod_samples),
            "rust_cargo_check": summarize(rust_check_samples),
        }

        # Restore before release cold build
        DERP_MOD49.write_text(orig_derp_mod49)
        RUST_MOD49.write_text(orig_rust_mod49)

        # ------------------------------------------------------------------
        # 4. Cold build (-O3 release): DerpL modular, DerpL single-TU, Rust
        # ------------------------------------------------------------------
        print("[4/6] Cold build (-O3 release)...")
        derp_mod_o3_samples: list[float] = []
        derp_mod_o3_stats: list[dict[str, Any]] = []
        derp_mod_o3_bin = WORK_DIR / "derp_mod_o3.out"
        derp_mod_o3_cache = WORK_DIR / "cache_mod_o3"
        for _ in range(RUNS):
            clean_dir(derp_mod_o3_cache)
            if derp_mod_o3_bin.exists():
                derp_mod_o3_bin.unlink()
            ms, _, err = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "--modular", "--release", "--target-dir", str(derp_mod_o3_cache),
                "-o", str(derp_mod_o3_bin),
            ])
            derp_mod_o3_samples.append(ms)
            st = parse_derp_stats(err)
            if st:
                derp_mod_o3_stats.append(st)

        derp_tu_o3_samples: list[float] = []
        derp_tu_o3_bin = WORK_DIR / "derp_tu_o3.out"
        for _ in range(RUNS):
            if derp_tu_o3_bin.exists():
                derp_tu_o3_bin.unlink()
            ms, _, _ = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "--release", "-o", str(derp_tu_o3_bin),
            ])
            derp_tu_o3_samples.append(ms)

        rust_o3_samples: list[float] = []
        for _ in range(RUNS):
            clean_dir(WORK_DIR / "rust-target")
            ms, _, _ = run_cmd(["cargo", "build", "--release"], cwd=RUST_PROJ)
            rust_o3_samples.append(ms)

        cs_derp_mod_o3 = verify_checksum(derp_mod_o3_bin)
        cs_derp_tu_o3 = verify_checksum(derp_tu_o3_bin)
        cs_rust_o3 = verify_checksum(WORK_DIR / "rust-target" / "release" / "scale_50mod")
        assert cs_derp_mod_o3 == cs_derp_tu_o3 == cs_rust_o3 == cs_derp_mod_o0, (
            f"O3 checksum mismatch: {cs_derp_mod_o3} vs {cs_derp_tu_o3} vs {cs_rust_o3}"
        )
        results["checksums"]["baseline_o3"] = cs_derp_mod_o3

        results["binary_sizes_bytes"]["derp_modular_o3"] = derp_mod_o3_bin.stat().st_size
        results["binary_sizes_bytes"]["derp_single_tu_o3"] = derp_tu_o3_bin.stat().st_size
        results["binary_sizes_bytes"]["rust_o3"] = (
            WORK_DIR / "rust-target" / "release" / "scale_50mod"
        ).stat().st_size

        results["benchmarks"]["cold_build_o3"] = {
            "derp_modular": summarize(derp_mod_o3_samples, derp_mod_o3_stats),
            "derp_single_tu": summarize(derp_tu_o3_samples),
            "rust_cargo": summarize(rust_o3_samples),
        }

        # ------------------------------------------------------------------
        # 5. 1-module incremental rebuild (-O3 release): body edit in mod_49
        # ------------------------------------------------------------------
        print("[5/6] Incremental 1-module rebuild (-O3 release)...")
        derp_inc_mod_o3_samples: list[float] = []
        derp_inc_mod_o3_stats: list[dict[str, Any]] = []
        derp_inc_tu_o3_samples: list[float] = []
        rust_inc_o3_samples: list[float] = []

        for r in range(RUNS):
            tweak_val = 0x300 + r
            set_mod49_tweak(DERP_MOD49, tweak_val)
            ms, _, err = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "--modular", "--release", "--target-dir", str(derp_mod_o3_cache),
                "-o", str(derp_mod_o3_bin),
            ])
            derp_inc_mod_o3_samples.append(ms)
            st = parse_derp_stats(err)
            if st:
                derp_inc_mod_o3_stats.append(st)

            ms_tu, _, _ = run_cmd([
                str(DERP_BIN), "build", str(DERP_MAIN),
                "--release", "-o", str(derp_tu_o3_bin),
            ])
            derp_inc_tu_o3_samples.append(ms_tu)

            set_mod49_tweak(RUST_MOD49, tweak_val)
            ms_r, _, _ = run_cmd(["cargo", "build", "--release"], cwd=RUST_PROJ)
            rust_inc_o3_samples.append(ms_r)

            if r == RUNS - 1:
                c1 = verify_checksum(derp_mod_o3_bin)
                c2 = verify_checksum(WORK_DIR / "rust-target" / "release" / "scale_50mod")
                assert c1 == c2 and c1 != cs_derp_mod_o3, (
                    f"Incremental O3 checksum check failed: {c1} vs {c2}"
                )
                results["checksums"]["incremental_mutated_o3"] = c1

        results["benchmarks"]["incremental_1mod_o3"] = {
            "derp_modular": summarize(derp_inc_mod_o3_samples, derp_inc_mod_o3_stats),
            "derp_single_tu": summarize(derp_inc_tu_o3_samples),
            "rust_cargo": summarize(rust_inc_o3_samples),
        }

    finally:
        # Always restore mod_49 cleanly
        DERP_MOD49.write_text(orig_derp_mod49)
        RUST_MOD49.write_text(orig_rust_mod49)

    # ------------------------------------------------------------------
    # 6. Restore & final verification + save results.json
    # ------------------------------------------------------------------
    print("[6/6] Restoring mod_49 and verifying clean state...")
    clean_dir(WORK_DIR)
    RESULTS_PATH.write_text(json.dumps(results, indent=2) + "\n")
    print(f"Saved results to {RESULTS_PATH}\n")

    # Pretty-print summary table
    b = results["benchmarks"]
    check = b["check_only_warm"]
    plain = check["derp_check"]["median_ms"]
    cargo = check["rust_cargo_check"]["median_ms"]
    print(f"Warm check after edit: derp check {plain:.1f} ms, cargo check {cargo:.1f} ms")
    rows = [
        (
            "Cold build (-O0 debug)",
            b["cold_build_o0"]["derp_modular"]["median_ms"],
            b["cold_build_o0"]["derp_single_tu"]["median_ms"],
            b["cold_build_o0"]["rust_cargo"]["median_ms"],
            f"{b['cold_build_o0']['derp_modular']['derp_stats_median']['hits']}/"
            f"{b['cold_build_o0']['derp_modular']['derp_stats_median']['units']}",
        ),
        (
            "Cold build (-O3 release)",
            b["cold_build_o3"]["derp_modular"]["median_ms"],
            b["cold_build_o3"]["derp_single_tu"]["median_ms"],
            b["cold_build_o3"]["rust_cargo"]["median_ms"],
            f"{b['cold_build_o3']['derp_modular']['derp_stats_median']['hits']}/"
            f"{b['cold_build_o3']['derp_modular']['derp_stats_median']['units']}",
        ),
        (
            "Incremental 1-mod (-O0 debug)",
            b["incremental_1mod_o0"]["derp_modular"]["median_ms"],
            b["incremental_1mod_o0"]["derp_single_tu"]["median_ms"],
            b["incremental_1mod_o0"]["rust_cargo"]["median_ms"],
            f"{b['incremental_1mod_o0']['derp_modular']['derp_stats_median']['hits']}/"
            f"{b['incremental_1mod_o0']['derp_modular']['derp_stats_median']['units']}",
        ),
        (
            "Incremental 1-mod (-O3 release)",
            b["incremental_1mod_o3"]["derp_modular"]["median_ms"],
            b["incremental_1mod_o3"]["derp_single_tu"]["median_ms"],
            b["incremental_1mod_o3"]["rust_cargo"]["median_ms"],
            f"{b['incremental_1mod_o3']['derp_modular']['derp_stats_median']['hits']}/"
            f"{b['incremental_1mod_o3']['derp_modular']['derp_stats_median']['units']}",
        ),
    ]

    print(
        f"{'Benchmark':<34} | {'Derp --mod':>10} | {'Derp 1-TU':>10} | {'Rust cargo':>10} | {'Speedup':>8} | {'Cache Hits':>10}"
    )
    print("-" * 98)
    for name, d_mod, d_tu, r_ms, hits in rows:
        tu_str = f"{d_tu:.1f} ms" if d_tu is not None else "n/a"
        sp = r_ms / d_mod if d_mod > 0 else 0.0
        print(
            f"{name:<34} | {d_mod:>7.1f} ms | {tu_str:>10} | {r_ms:>7.1f} ms | {sp:>6.2f}x | {hits:>10}"
        )


if __name__ == "__main__":
    main()
