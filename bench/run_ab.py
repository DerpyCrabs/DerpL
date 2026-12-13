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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--derp", default="bin/derp")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    root = Path(__file__).resolve().parents[1]
    derp_src = root / "bench/ab_derplang/dma_ring.derp"
    rust_src = root / "bench/ab_rust/dma_ring.rs"
    derp_bin = str((root / args.derp).resolve()) if not Path(args.derp).is_absolute() else args.derp

    with tempfile.TemporaryDirectory(prefix="derp-ab-") as tmp:
        tmp_path = Path(tmp)
        report = {
            "derp": {"loc": len(derp_src.read_text().splitlines()), "bytes": derp_src.stat().st_size},
            "rust": {"loc": len(rust_src.read_text().splitlines()), "bytes": rust_src.stat().st_size},
        }
        code, ms, out, err = measure([derp_bin, "test", str(derp_src), "--sanitize"])
        if code != 0:
            sys.stderr.write(f"derp bench failed:\n{out}\n{err}\n")
            return 1
        report["derp"]["test_sanitize_ms"] = ms

        derp_obj = tmp_path / "dma_ring.o"
        code, ms, out, err = measure([derp_bin, "build", "--freestanding", "--no-alloc", "--release", "--obj", str(derp_src), "-o", str(derp_obj)])
        if code != 0:
            sys.stderr.write(f"derp freestanding build failed:\n{out}\n{err}\n")
            return 1
        report["derp"]["freestanding_obj_ms"] = ms
        report["derp"]["freestanding_obj_bytes"] = derp_obj.stat().st_size

        if shutil.which("rustc"):
            rust_exe = tmp_path / "dma_ring_rs"
            code, ms, out, err = measure(["rustc", "--test", "-O", str(rust_src), "-o", str(rust_exe)])
            if code == 0:
                report["rust"]["test_build_ms"] = ms
                c2, ms2, _, _ = measure([str(rust_exe)])
                report["rust"]["test_run_ms"] = ms2 if c2 == 0 else None

        if args.json:
            print(json.dumps(report, indent=2))
        else:
            print(f"PASS bench A/B: DerpL ({report['derp']['loc']} LOC, obj {report['derp']['freestanding_obj_bytes']}B in {report['derp']['freestanding_obj_ms']}ms) vs Rust ({report['rust']['loc']} LOC)")
        return 0


if __name__ == "__main__":
    sys.exit(main())
