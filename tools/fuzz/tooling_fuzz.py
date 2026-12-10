#!/usr/bin/env python3
"""Fuzzer for DerpLang developer tooling: `derp fmt` (idempotency & crash) and `derp lsp` (JSON-RPC robustness).

Runs against the sanitized compiler binary (`--derp` / ASan+UBSan+LSan):
  1. `fmt` on valid generated programs (`gen.py`):
     - Must not crash, hang, or leak memory
     - Strict idempotency: fmt(fmt(src)) == fmt(src)
     - Formatted code must still pass `derp check`
  2. `fmt` on mutated/broken corpus inputs (`crash_fuzz.py`):
     - Must not crash, hang, or trigger ASan/UBSan/LSan
  3. `lsp` JSON-RPC sessions with random edits, hover/definition probes (incl. OOB positions),
     and malformed JSON frames:
     - Must not crash, hang, or trigger ASan/UBSan/LSan
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import crash_fuzz  # noqa: E402
import gen  # noqa: E402

CRASH_MARKERS = (
    "AddressSanitizer",
    "LeakSanitizer",
    "UndefinedBehaviorSanitizer",
    "runtime error:",
    "Segmentation fault",
    "core dumped",
    "derplang trap:",
)


def _has_crash(rc: int, text: str) -> Optional[str]:
    if rc < 0:
        return f"killed by signal {-rc}"
    for m in CRASH_MARKERS:
        if m in text:
            return m
    return None


def _lsp_frame(payload: str) -> bytes:
    b = payload.encode("utf-8")
    return f"Content-Length: {len(b)}\r\n\r\n".encode("ascii") + b


def _test_fmt_valid(seed: int, derp: str, std_dir: str, timeout: float) -> Tuple[bool, str, str]:
    src = gen.generate_program(seed)
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    env["ASAN_OPTIONS"] = "detect_leaks=1"
    env["UBSAN_OPTIONS"] = "halt_on_error=1"

    with tempfile.TemporaryDirectory(prefix=f"derp_fmt_{seed}_") as td:
        p1 = Path(td) / f"seed_{seed}.derp"
        p1.write_text(src, encoding="utf-8")
        try:
            r1 = subprocess.run([derp, "fmt", str(p1)], capture_output=True, text=True, env=env, timeout=timeout)
        except subprocess.TimeoutExpired:
            return False, f"fmt(1) timeout seed={seed}", src
        c = _has_crash(r1.returncode, r1.stdout + r1.stderr)
        if c or r1.returncode != 0:
            return False, f"fmt(1) failed rc={r1.returncode} ({c}): {r1.stderr[:500]}", src

        p2 = Path(td) / f"seed_{seed}_fmt1.derp"
        p2.write_text(r1.stdout, encoding="utf-8")
        try:
            r2 = subprocess.run([derp, "fmt", str(p2)], capture_output=True, text=True, env=env, timeout=timeout)
        except subprocess.TimeoutExpired:
            return False, f"fmt(2) timeout seed={seed}", r1.stdout
        c2 = _has_crash(r2.returncode, r2.stdout + r2.stderr)
        if c2 or r2.returncode != 0:
            return False, f"fmt(2) failed rc={r2.returncode} ({c2}): {r2.stderr[:500]}", r1.stdout

        if r1.stdout != r2.stdout:
            return False, f"fmt non-idempotent on seed={seed} (len1={len(r1.stdout)} len2={len(r2.stdout)})", r1.stdout

        try:
            rc_chk = subprocess.run([derp, "check", str(p2)], capture_output=True, text=True, env=env, timeout=timeout)
        except subprocess.TimeoutExpired:
            return False, f"check after fmt timeout seed={seed}", r1.stdout
        if rc_chk.returncode != 0:
            return False, f"fmt broke valid program seed={seed}: {rc_chk.stdout[:400]} {rc_chk.stderr[:400]}", r1.stdout

    return True, "ok", ""


def _test_fmt_mutated(seed: int, corpus: List[str], derp: str, std_dir: str, timeout: float) -> Tuple[bool, str, str]:
    mut, strat = crash_fuzz.mutate_source(corpus, seed)
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    env["ASAN_OPTIONS"] = "detect_leaks=1"
    env["UBSAN_OPTIONS"] = "halt_on_error=1"

    with tempfile.TemporaryDirectory(prefix=f"derp_fmtmut_{seed}_") as td:
        p = Path(td) / "mut.derp"
        p.write_text(mut, encoding="utf-8", errors="surrogateescape")
        try:
            r = subprocess.run([derp, "fmt", str(p)], capture_output=True, text=True, env=env, timeout=timeout)
        except subprocess.TimeoutExpired:
            return False, f"fmt-mut timeout seed={seed} strat={strat}", mut
        c = _has_crash(r.returncode, r.stdout + r.stderr)
        if c:
            return False, f"fmt-mut CRASH ({c}) seed={seed} strat={strat}: {r.stderr[:500]}", mut
    return True, "ok", ""


def _test_lsp_session(seed: int, corpus: List[str], derp: str, std_dir: str, timeout: float) -> Tuple[bool, str, str]:
    rng = random.Random(seed)
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    env["ASAN_OPTIONS"] = "detect_leaks=1"
    env["UBSAN_OPTIONS"] = "halt_on_error=1"

    uri = f"file:///tmp/lsp_fuzz_{seed}.derp"
    doc0, _ = crash_fuzz.mutate_source(corpus, seed)
    frames: List[bytes] = []
    frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"processId": None, "rootUri": None, "capabilities": {}}})))
    frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}})))
    frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "method": "textDocument/didOpen", "params": {"textDocument": {"uri": uri, "languageId": "derp", "version": 1, "text": doc0}}})))

    req_id = 2
    for step in range(rng.randint(3, 8)):
        action = rng.randrange(4)
        if action == 0:
            doc_next, _ = crash_fuzz.mutate_source(corpus, seed * 31 + step + 1)
            frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "method": "textDocument/didChange", "params": {"textDocument": {"uri": uri, "version": step + 2}, "contentChanges": [{"text": doc_next}]}})))
        elif action == 1:
            frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "id": req_id, "method": "textDocument/hover", "params": {"textDocument": {"uri": uri}, "position": {"line": rng.randint(0, 80), "character": rng.randint(0, 120)}}})))
            req_id += 1
        elif action == 2:
            frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "id": req_id, "method": "textDocument/definition", "params": {"textDocument": {"uri": uri}, "position": {"line": rng.randint(0, 80), "character": rng.randint(0, 120)}}})))
            req_id += 1
        else:
            # Malformed JSON frame
            frames.append(_lsp_frame("{not valid json!!!"))

    frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "id": req_id, "method": "shutdown", "params": None})))
    frames.append(_lsp_frame(json.dumps({"jsonrpc": "2.0", "method": "exit", "params": None})))
    payload = b"".join(frames)

    try:
        r = subprocess.run([derp, "lsp"], input=payload, capture_output=True, env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, f"lsp timeout seed={seed}", doc0
    err_txt = r.stderr.decode("utf-8", errors="replace")
    c = _has_crash(r.returncode, err_txt)
    if c:
        return False, f"lsp CRASH ({c}) seed={seed}: {err_txt[:600]}", doc0
    return True, "ok", ""


def _worker(task: Tuple[str, int, str, str, float, List[str]]) -> Tuple[str, int, bool, str, str]:
    kind, seed, derp, std_dir, timeout, corpus = task
    if kind == "fmt_valid":
        ok, msg, src = _test_fmt_valid(seed, derp, std_dir, timeout)
    elif kind == "fmt_mut":
        ok, msg, src = _test_fmt_mutated(seed, corpus, derp, std_dir, timeout)
    else:
        ok, msg, src = _test_lsp_session(seed, corpus, derp, std_dir, timeout)
    return kind, seed, ok, msg, src


def main() -> int:
    ap = argparse.ArgumentParser(description="DerpLang fmt & lsp fuzzer")
    ap.add_argument("--count", type=int, default=150, help="Total tooling fuzz cases (split across fmt_valid, fmt_mut, lsp)")
    ap.add_argument("--seed-start", type=int, default=0)
    ap.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"))
    ap.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"))
    ap.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 4))
    ap.add_argument("--timeout", type=float, default=15.0)
    ap.add_argument("--fail-dir", type=str, default=str(REPO_ROOT / "target" / "fuzz-failures"))
    args = ap.parse_args()

    derp = os.path.abspath(args.derpc)
    std_dir = os.path.abspath(args.std_dir)
    fail_dir = Path(args.fail_dir)
    fail_dir.mkdir(parents=True, exist_ok=True)
    corpus = crash_fuzz.load_corpus()

    tasks: List[Tuple[str, int, str, str, float, List[str]]] = []
    for i in range(args.count):
        seed = args.seed_start + i
        r = i % 3
        kind = "fmt_valid" if r == 0 else ("fmt_mut" if r == 1 else "lsp")
        tasks.append((kind, seed, derp, std_dir, args.timeout, corpus))

    t0 = time.monotonic()
    passed = 0
    failed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        for kind, seed, ok, msg, src in pool.map(_worker, tasks):
            if ok:
                passed += 1
            else:
                failed += 1
                out_p = fail_dir / f"tooling_{kind}_seed_{seed}.derp"
                out_p.write_text(src, encoding="utf-8", errors="replace")
                (fail_dir / f"tooling_{kind}_seed_{seed}.txt").write_text(msg + "\n", encoding="utf-8")
                print(f"[tooling_fuzz] FAIL {kind} seed={seed}: {msg}", flush=True)

    dt = time.monotonic() - t0
    print(f"[tooling_fuzz] DONE: {passed} passed, {failed} failed (fmt_valid + fmt_mut + lsp) in {dt:.2f}s", flush=True)
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
