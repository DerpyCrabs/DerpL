#!/usr/bin/env python3
"""Atomic, source_version-checked diagnostic edit applier for DerpL.

Runs `derp check --json <entry>`, validates every suggested edit against its
file's SHA-256 `source_version` and `original` bytes, applies non-overlapping
edits atomically, and re-runs the compiler's `recheck` argv to verify progress.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess as sp
import sys


def sha256_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def line_col_to_offset(data: bytes, line: int, col: int) -> int:
    # 1-based UTF-8 byte coordinates
    cur_line = 1
    idx = 0
    n = len(data)
    while cur_line < line and idx < n:
        nl = data.find(b"\n", idx)
        if nl < 0:
            return n
        idx = nl + 1
        cur_line += 1
    return min(n, idx + max(0, col - 1))


def apply_edits_to_file(path: Path, edits: list) -> tuple[bool, int, str]:
    raw = path.read_bytes()
    actual_ver = sha256_bytes(raw)
    spans = []
    for ed in edits:
        ver = ed.get("source_version")
        if ver and ver != actual_ver:
            return False, 0, f"stale source_version for {path}: expected {ver}, got {actual_ver}"
        start = line_col_to_offset(raw, ed["line"], ed["column"])
        end = line_col_to_offset(raw, ed["end_line"], ed["end_column"])
        orig = ed["original"].encode("utf-8")
        repl = ed["replacement"].encode("utf-8")
        if raw[start:end] != orig:
            return False, 0, f"original text mismatch at {path}:{ed['line']}:{ed['column']}"
        spans.append((start, end, repl))

    # Sort descending and reject overlapping ranges
    spans.sort(key=lambda x: (x[0], x[1]), reverse=True)
    prev_start = len(raw) + 1
    buf = bytearray(raw)
    applied = 0
    for start, end, repl in spans:
        if end > prev_start:
            continue  # skip overlapping edit safely
        buf[start:end] = repl
        prev_start = start
        applied += 1

    tmp = path.with_suffix(path.suffix + ".fix.tmp")
    tmp.write_bytes(bytes(buf))
    tmp.replace(path)
    return True, applied, ""


def main():
    ap = argparse.ArgumentParser(description="Apply compiler-suggested JSON edits atomically")
    ap.add_argument("entry", help="DerpL entry file or derp.toml")
    ap.add_argument("--derp", default="bin/derp", help="Path to derp compiler")
    ap.add_argument("--dry-run", action="store_true", help="Report applicable edits without writing")
    ap.add_argument("--json", action="store_true", help="Emit structured JSON summary")
    args = ap.parse_args()

    proc = sp.run([args.derp, "check", "--json", args.entry], stdout=sp.PIPE, stderr=sp.PIPE, text=True)
    diagnostics = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.startswith("{"):
            diagnostics.append(json.loads(line))

    by_file = {}
    recheck_argv = None
    for d in diagnostics:
        if recheck_argv is None and d.get("recheck"):
            recheck_argv = d["recheck"]
        for ed in d.get("edits") or []:
            fpath = ed.get("file") or d.get("file")
            if not fpath:
                continue
            item = dict(ed)
            item.setdefault("source_version", d.get("source_version"))
            by_file.setdefault(fpath, []).append(item)

    applied_total = 0
    files_changed = []
    errors = []

    if not args.dry_run:
        for fpath, edits in sorted(by_file.items()):
            ok, count, err = apply_edits_to_file(Path(fpath), edits)
            if not ok:
                errors.append(err)
            elif count > 0:
                applied_total += count
                files_changed.append(fpath)

    remaining = len(diagnostics)
    if applied_total > 0 and recheck_argv:
        rc = sp.run(recheck_argv, stdout=sp.PIPE, stderr=sp.PIPE, text=True)
        remaining = sum(1 for ln in rc.stdout.splitlines() if ln.strip().startswith("{"))

    result = {
        "schema": 1,
        "initial_diagnostics": len(diagnostics),
        "edits_found": sum(len(v) for v in by_file.values()),
        "edits_applied": applied_total,
        "files_changed": files_changed,
        "remaining_diagnostics": remaining,
        "errors": errors,
    }
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print(f"derp-fix: applied {applied_total} edit(s) across {len(files_changed)} file(s); remaining diagnostics: {remaining}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
