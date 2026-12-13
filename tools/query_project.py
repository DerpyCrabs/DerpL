#!/usr/bin/env python3
"""Project-wide semantic index, find-references, and reverse-dependency test selection for DerpL.

Uses `derp inspect --public` and `derp inspect --calls` to index user repositories
(not just `std/` and `libs/`), enabling AI agents to query symbols, callers, and
exact impacted `@test` targets in JSON without grepping blindly.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess as sp
import sys


def run_inspect(derp: str, entry: Path, flag: str) -> list[dict]:
    proc = sp.run([derp, "inspect", str(entry), flag], stdout=sp.PIPE, stderr=sp.PIPE, text=True)
    if proc.returncode != 0:
        return []
    out = []
    for line in proc.stdout.splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return out


def discover_entries(root: Path) -> list[Path]:
    entries = set()
    for p in sorted(root.rglob("*.derp")):
        parts = set(p.parts)
        if any(skip in parts for skip in (".git", "target", "build", "node_modules", "__pycache__")):
            continue
        entries.add(p.resolve())
    return sorted(entries)


def build_index(derp: str, root: Path, max_files: int = 0) -> dict:
    root = root.resolve()
    entries = discover_entries(root)
    if max_files > 0:
        entries = entries[:max_files]

    symbols: dict[str, dict] = {}
    decl_to_sym: dict[tuple[str, int, str], str] = {}
    uses: list[dict] = []
    file_to_tests: dict[str, set[str]] = {}
    symbol_to_tests: dict[str, set[str]] = {}

    workers = min(len(entries), max(1, os.cpu_count() or 4)) if entries else 1
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pub_results = list(pool.map(lambda e: run_inspect(derp, e, "--public"), entries))
        call_results = list(pool.map(lambda e: run_inspect(derp, e, "--calls"), entries))

    for pubs in pub_results:
        for rec in pubs:
            f = rec.get("file") or ""
            if not f.startswith(str(root)):
                continue
            rel = str(Path(f).resolve().relative_to(root))
            owner = rec.get("owner") or ""
            name = rec.get("name") or ""
            line = int(rec.get("line", 0))
            sym_name = f"{owner}.{name}" if owner else name
            key = f"{rel}::{sym_name}"
            symbols[key] = {
                "file": rel,
                "owner": owner,
                "name": name,
                "line": line,
                "signature": rec.get("signature", ""),
                "effects": rec.get("effects") or [],
            }
            decl_to_sym[(rel, line, name)] = sym_name

    for entry, calls in zip(entries, call_results):
        entry_rel = str(entry.relative_to(root))
        for rec in calls:
            callee_file = rec.get("file") or ""
            caller_file = rec.get("caller_file") or str(entry)
            owner = rec.get("owner") or ""
            name = rec.get("name") or ""
            decl_line = int(rec.get("declaration_line", 0))
            is_test = bool(rec.get("test"))
            root_fn = rec.get("entry") or ""

            if callee_file.startswith(str(root)):
                callee_rel = str(Path(callee_file).resolve().relative_to(root))
                caller_rel = str(Path(caller_file).resolve().relative_to(root)) if caller_file.startswith(str(root)) else entry_rel
                sym_name = decl_to_sym.get((callee_rel, decl_line, name)) or (f"{owner}.{name}" if owner else name)
                uses.append({
                    "symbol": sym_name,
                    "callee_file": callee_rel,
                    "callee_line": decl_line,
                    "caller_file": caller_rel,
                    "caller_line": int(rec.get("line", 0)),
                    "operation": rec.get("operation", ""),
                    "test": is_test,
                    "entry_file": entry_rel,
                    "entry_fn": root_fn,
                })
                if is_test and root_fn:
                    test_id = f"{entry_rel}::{root_fn}"
                    file_to_tests.setdefault(callee_rel, set()).add(test_id)
                    symbol_to_tests.setdefault(sym_name, set()).add(test_id)

    return {
        "schema": 1,
        "root": str(root),
        "indexed_files": len(entries),
        "symbols": symbols,
        "uses": uses,
        "file_to_tests": {k: sorted(v) for k, v in sorted(file_to_tests.items())},
        "symbol_to_tests": {k: sorted(v) for k, v in sorted(symbol_to_tests.items())},
    }


def main():
    ap = argparse.ArgumentParser(description="Project-wide semantic query & reverse test selection")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_idx = sub.add_parser("index", help="Build semantic project index JSON")
    p_idx.add_argument("root", help="Project root directory")
    p_idx.add_argument("--derp", default="bin/derp")
    p_idx.add_argument("-o", "--out", required=True)
    p_idx.add_argument("--max-files", type=int, default=0)

    p_refs = sub.add_parser("refs", help="Find all references and covering tests for a symbol")
    p_refs.add_argument("index", help="Index JSON file")
    p_refs.add_argument("symbol", help="Symbol name (e.g. Regex.compile or sha256)")

    p_imp = sub.add_parser("impacted-tests", help="Select @test targets impacted by changed files")
    p_imp.add_argument("index", help="Index JSON file")
    p_imp.add_argument("files", nargs="+", help="Changed file paths (relative to project root)")

    args = ap.parse_args()
    if args.cmd == "index":
        data = build_index(args.derp, Path(args.root), args.max_files)
        Path(args.out).write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")
        print(json.dumps({"indexed_files": data["indexed_files"], "symbols": len(data["symbols"]), "uses": len(data["uses"])}))
        return 0

    idx = json.loads(Path(args.index).read_text())
    if args.cmd == "refs":
        q = args.symbol
        matched_syms = [v for v in idx["symbols"].values() if v["name"] == q or f"{v['owner']}.{v['name']}" == q]
        matched_uses = [u for u in idx["uses"] if u["symbol"] == q or u["symbol"].endswith("." + q)]
        tests = sorted({f"{u['entry_file']}::{u['entry_fn']}" for u in matched_uses if u.get("test") and u.get("entry_fn")})
        print(json.dumps({"symbol": q, "declarations": matched_syms, "references": matched_uses, "covering_tests": tests}, indent=2))
        return 0

    if args.cmd == "impacted-tests":
        root = Path(idx["root"])
        impacted = set()
        for raw in args.files:
            p = Path(raw)
            rel = str(p.resolve().relative_to(root)) if p.is_absolute() and str(p.resolve()).startswith(str(root)) else raw
            for t in idx["file_to_tests"].get(rel, []):
                impacted.add(t)
        print(json.dumps({"changed_files": args.files, "impacted_tests": sorted(impacted)}, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
