#!/usr/bin/env python3
"""Index checked DerpL packages and select tests using the compiler's complete dependency graph."""

import argparse
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile


def discover(root: Path) -> tuple[list[Path], list[Path]]:
    # A package's test manifest already brings in private and imported modules.
    # Compiling those same files as standalone programs changes name resolution
    # and turns a single test declaration into one test per import path.
    entries, configs = [], []
    for folder, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if d not in {"target", "build", "node_modules", "__pycache__"}
                   and not d.startswith(".")]
        path = Path(folder)
        configs.extend(path / f for f in names if f in {"derp.toml", "derp.lock", "tests.toml"})
        if "derp.toml" in names:
            entries.append(path / "derp.toml")
        elif not any((root / parent / "derp.toml").is_file() for parent in path.relative_to(root).parents):
            entries.extend(path / f for f in names if f.endswith(".derp"))
    return sorted(entries), sorted(configs)


def version(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def inspect(derp: str, entry: Path, flag: str) -> str:
    proc = sp.run([derp, "inspect", entry, flag], capture_output=True, text=True)
    if proc.returncode:
        raise ValueError(f"{entry}: {flag} failed\n{proc.stderr or proc.stdout}")
    return proc.stdout


def name(node: dict) -> str:
    return ".".join(filter(None, (node["owner"], node["name"])))


def test_reach(graph: dict, files: list[str]) -> tuple[list[int], list[str]]:
    # Propagate sets of test roots through the actual caller relation. Source
    # locations belong to templates, but distinct instances have distinct edges.
    nodes = graph["nodes"]
    reached = [0] * len(nodes)
    children = [[] for _ in nodes]
    for edge in graph["edges"]:
        if not all(0 <= edge[k] < len(nodes) for k in ("caller", "target", "source")):
            raise ValueError("invalid dependency endpoint")
        children[edge["caller"]].append(edge["target"])
    tests, queue = [], deque()
    for i, node in enumerate(nodes):
        if not 0 <= node["module"] < len(files) or not 0 <= node["template"] < len(nodes):
            raise ValueError("invalid declaration")
        if node["test"]:
            reached[i] = 1 << len(tests)
            tests.append(f"{files[node['module']]}::{name(node)}")
            queue.append(i)
    queued = set(queue)
    while queue:
        caller = queue.popleft()
        queued.remove(caller)
        for callee in children[caller]:
            merged = reached[callee] | reached[caller]
            if reached[callee] != merged:
                reached[callee] = merged
                if callee not in queued:
                    queued.add(callee)
                    queue.append(callee)
    return reached, tests


def build_index(derp: str, root: Path, max_files: int = 0) -> dict:
    root = root.resolve()
    entries, configs = discover(root)
    if not entries:
        raise ValueError(f"no DerpL entries under {root}")
    if 0 < max_files < len(entries):
        raise ValueError("--max-files would omit entries. Index a smaller project root instead")

    def relative(path):
        return os.path.relpath(Path(path).resolve(), root)

    versions = {relative(p): version(p) for p in configs}
    symbols, references = {}, set()
    file_tests, symbol_tests = defaultdict(set), defaultdict(set)
    all_tests, opaque = set(), []

    def read(entry):
        graph = json.loads(inspect(derp, entry, "--graph"))
        if graph["schema"] != 1 or not isinstance(graph["complete"], bool):
            raise ValueError(f"{entry}: unsupported graph")
        public = [json.loads(row) for row in inspect(derp, entry, "--public").splitlines() if row.strip()]
        return graph, public

    with ThreadPoolExecutor(max_workers=min(4, len(entries))) as pool:
        for entry, (graph, public) in zip(entries, pool.map(read, entries)):
            if not graph["complete"]:
                opaque.append(relative(entry))
            files = []
            for module in graph["modules"]:
                file = relative(module["file"])
                files.append(file)
                if versions.setdefault(file, module["source_version"]) != module["source_version"]:
                    raise ValueError(f"{file} changed while indexing")
            nodes = graph["nodes"]
            reached, tests = test_reach(graph, files)
            all_tests.update(tests)

            def source(node):
                return files[node["module"]]

            def add_symbol(file, node):
                if file.startswith("../") or not node["name"]:
                    return
                key = f'{file}::{name(node)}@{node["line"]}'
                symbols[key] = dict(file=file, owner=node.get("owner", ""), name=node["name"],
                                    line=node["line"], signature=node.get("signature", ""),
                                    effects=node.get("effects", []), public=node.get("public", True))

            for rec in public:
                rec.setdefault("owner", "")
                add_symbol(relative(rec["file"]), rec)
            for i, node in enumerate(nodes):
                file = source(node)
                if i == node["template"] and node["name"]:
                    key = f'{file}::{name(node)}@{node["line"]}'
                    if key not in symbols:
                        add_symbol(file, node)
                mask = reached[i]
                while mask:
                    bit = mask & -mask
                    test = tests[bit.bit_length() - 1]
                    file_tests[file].add(test)
                    if node["name"] and not file.startswith("../"):
                        symbol_tests[name(node)].add(test)
                    mask ^= bit
            for edge in graph["edges"]:
                caller = nodes[edge["source"]]
                target = nodes[edge["target"]]
                if not target["name"] or source(target).startswith("../") or edge["operation"] == "specialization":
                    continue
                references.add((name(target), source(target), target["line"], source(caller),
                                edge["line"], name(caller), edge["operation"]))

    def ordered(table):
        return {key: sorted(values) for key, values in table.items()}

    fields = ("symbol", "callee_file", "callee_line", "caller_file", "line", "caller", "operation")
    data = dict(schema=2, root=str(root), entries=[relative(p) for p in entries],
                indexed_files=len(versions), versions=versions, complete=not opaque, opaque=opaque,
                symbols=symbols, uses=[dict(zip(fields, r)) for r in sorted(references)],
                tests=sorted(all_tests), file_to_tests=ordered(file_tests), symbol_to_tests=ordered(symbol_tests))
    validate(data)
    return data


def validate(idx):
    if idx["schema"] != 2:
        raise ValueError("rebuild the project index with the current compiler")
    root = Path(idx["root"])
    entries, configs = discover(root)
    if idx["entries"] != [os.path.relpath(p, root) for p in entries] or any(
            os.path.relpath(p, root) not in idx["versions"] for p in configs):
        raise ValueError("project entries changed. Rebuild the index or run all tests")
    for path, digest in idx["versions"].items():
        if version(root / path) != digest:
            raise ValueError(f"{path} changed. Rebuild the index or run all tests")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    build = sub.add_parser("index", help="Build a checked semantic project index")
    build.add_argument("root", type=Path)
    build.add_argument("--derp", default=str(Path(__file__).resolve().parents[1] / "bin/derp"))
    build.add_argument("-o", "--out", type=Path, required=True)
    build.add_argument("--max-files", type=int, default=0, help="Reject indexes above this entry count")
    refs = sub.add_parser("refs", help="Find direct uses and transitive covering tests")
    refs.add_argument("index", type=Path)
    refs.add_argument("symbol")
    impact = sub.add_parser("impacted-tests", help="Select impacted tests or fall back to the full inventory")
    impact.add_argument("index", type=Path)
    impact.add_argument("files", nargs="+")
    args = parser.parse_args()
    if args.cmd == "index":
        idx = build_index(args.derp, args.root, args.max_files)
        with tempfile.NamedTemporaryFile(mode="w", dir=args.out.parent, delete=False) as out:
            json.dump(idx, out, sort_keys=True)
            out.write("\n")
        Path(out.name).replace(args.out)
        print(json.dumps(dict(indexed_files=idx["indexed_files"], symbols=len(idx["symbols"]),
                              uses=len(idx["uses"]), complete=idx["complete"])))
        return

    idx = json.loads(args.index.read_text())
    validate(idx)
    if args.cmd == "refs":
        def matches(symbol):
            return symbol == args.symbol or symbol.endswith("." + args.symbol)
        tests = {t for s, cases in idx["symbol_to_tests"].items() if matches(s) for t in cases}
        print(json.dumps(dict(symbol=args.symbol, complete=idx["complete"],
                              declarations=[s for s in idx["symbols"].values() if matches(name(s))],
                              references=[r for r in idx["uses"] if matches(r["symbol"])],
                              covering_tests=sorted(tests)), indent=2))
    else:
        root = Path(idx["root"])
        impacted = set()
        fallback = not idx["complete"]
        for raw in args.files:
            rel = os.path.relpath((root / raw).resolve(), root)
            cases = idx["file_to_tests"].get(rel)
            if not cases:
                fallback = True
            else:
                impacted.update(cases)
        print(json.dumps(dict(changed_files=args.files, complete=idx["complete"], fallback=fallback,
                              impacted_tests=idx["tests"] if fallback else sorted(impacted)), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, IndexError) as error:
        sys.exit(f"query_project: {error}")
