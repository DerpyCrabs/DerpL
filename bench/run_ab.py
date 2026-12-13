#!/usr/bin/env python3
"""A/B comparison runner for bench/ab_derplang/dma_ring.derp vs bench/ab_rust/dma_ring.rs."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import time


def measure(cmd):
    t0 = time.monotonic()
    r = sp.run(cmd, stdout=sp.PIPE, stderr=sp.PIPE, text=True)
    dt = round((time.monotonic() - t0) * 1000.0, 2)
    return r.returncode, dt, r.stdout, r.stderr


def median(values):
    s = sorted(values)
    return s[len(s) // 2]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--derp", default="bin/derp")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    root = Path(__file__).resolve().parents[1]
    derp_src = root / "bench/ab_derplang/dma_ring.derp"
    rust_src = root / "bench/ab_rust/dma_ring.rs"
    derp_bin = str((root / args.derp).resolve()) if not Path(args.derp).is_absolute() else args.derp
    runs = max(1, args.runs)

    with tempfile.TemporaryDirectory(prefix="derp-ab-") as tmp:
        tmp_path = Path(tmp)
        report = {
            "runs": runs,
            "derp": {"loc": len(derp_src.read_text().splitlines()), "bytes": derp_src.stat().st_size},
            "rust": {"loc": len(rust_src.read_text().splitlines()), "bytes": rust_src.stat().st_size},
        }
        code, ms, out, err = measure([derp_bin, "test", str(derp_src), "--sanitize"])
        if code != 0:
            sys.stderr.write(f"derp bench failed:\n{out}\n{err}\n")
            return 1
        report["derp"]["test_sanitize_ms"] = ms

        derp_rel_build, derp_rel_run = [], []
        for _ in range(runs):
            derp_exe = tmp_path / "dma_ring_derp"
            code, ms_b, out, err = measure([derp_bin, "test", "--release", str(derp_src), "-o", str(derp_exe)])
            if code == 0 and derp_exe.exists():
                derp_rel_build.append(ms_b)
                c2, ms_r, _, _ = measure([str(derp_exe)])
                if c2 == 0:
                    derp_rel_run.append(ms_r)
            else:
                code, ms_b, out, err = measure([derp_bin, "test", "--release", str(derp_src)])
                if code != 0:
                    sys.stderr.write(f"derp release test failed:\n{out}\n{err}\n")
                    return 1
                derp_rel_build.append(ms_b)
        report["derp"]["test_release_ms"] = median(derp_rel_build)
        if derp_rel_run:
            report["derp"]["test_run_ms"] = median(derp_rel_run)

        derp_obj_times = []
        derp_obj = tmp_path / "dma_ring.o"
        for _ in range(runs):
            code, ms, out, err = measure([derp_bin, "build", "--freestanding", "--no-alloc", "--release", "--obj", str(derp_src), "-o", str(derp_obj)])
            if code != 0:
                sys.stderr.write(f"derp freestanding build failed:\n{out}\n{err}\n")
                return 1
            derp_obj_times.append(ms)
        report["derp"]["freestanding_obj_ms"] = median(derp_obj_times)
        report["derp"]["freestanding_obj_bytes"] = derp_obj.stat().st_size

        if shutil.which("rustc"):
            rust_build, rust_run = [], []
            for _ in range(runs):
                rust_exe = tmp_path / "dma_ring_rs"
                code, ms, _, _ = measure(["rustc", "--test", "-O", str(rust_src), "-o", str(rust_exe)])
                if code == 0:
                    rust_build.append(ms)
                    c2, ms2, _, _ = measure([str(rust_exe)])
                    if c2 == 0:
                        rust_run.append(ms2)
            if rust_build:
                report["rust"]["test_build_ms"] = median(rust_build)
            if rust_run:
                report["rust"]["test_run_ms"] = median(rust_run)

        if args.json:
            print(json.dumps(report, indent=2))
        else:
            print(f"PASS bench A/B: DerpL ({report['derp']['loc']} LOC, obj {report['derp']['freestanding_obj_bytes']}B in {report['derp']['freestanding_obj_ms']}ms, release test {report['derp']['test_release_ms']}ms) vs Rust ({report['rust']['loc']} LOC)")
        return 0


if __name__ == "__main__":
    sys.exit(main())
