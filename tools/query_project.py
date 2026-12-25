#!/usr/bin/env python3
"""Index checked DerpL packages and select tests using the compiler's complete dependency graph."""

import argparse
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import tomllib
from typing import NamedTuple


class Entry(NamedTuple):
    path: Path
    cwd: Path
    flags: tuple[str, ...] = ()


def discover(root: Path) -> tuple[list[Path], list[Path], str]:
    # Use real package and suite roots. An imported module is not a second
    # standalone program, and a negative fixture must not become a test entry.
    entries, configs, sources = [], [], []
    covered = set()
    def unreadable(error):
        raise error

    for folder, dirs, names in os.walk(root, onerror=unreadable):
        dirs[:] = [d for d in dirs if d not in {"target", "build", "node_modules", "__pycache__"}
                   and not d.startswith(".")]
        path = Path(folder)
        configs.extend(path / f for f in names if f in {"derp.toml", "derp.lock", "tests.toml"})
        if "derp.toml" in names:
            entries.append(path / "derp.toml")
        if "derp.toml" in names or "tests.toml" in names or path.parent in covered:
            covered.add(path)
        for f in names:
            if f.endswith(".derp"):
                if path not in covered:
                    entries.append(path / f)
                sources.append(path / f)
    # Detect a new glob match or import shadow even when every previously
    # inspected module still has identical contents. Keep lookups offline.
    catalog = hashlib.sha256()
    for path in sorted(sources + configs):
        catalog.update(os.fsencode(path.relative_to(root)) + b"\0")
        if path.is_symlink():
            catalog.update(os.fsencode(path.resolve()) + b"\0")
    return sorted(entries), sorted(configs), catalog.hexdigest()


def expand_job_vars(entry: str, flags: list[str]) -> list[str]:
    if not any("$JOB_DIR" in f or "$JOB_PARENT" in f for f in flags):
        return flags
    trimmed = entry.rstrip("/") or "/"
    job_dir = os.path.dirname(trimmed) or "."
    job_parent = ".." if job_dir == "." else (os.path.dirname(job_dir) or ".")
    return [f.replace("$JOB_PARENT", job_parent).replace("$JOB_DIR", job_dir) for f in flags]


def inspect_safe_artifact_flags(flags: list[str]) -> tuple[str, ...]:
    # Extract only flags safe and meaningful for `derp inspect`, skipping build-only
    # flags like --lto=thin, --cflag, --no-sse, --alloc-prefix, --forbid-traps.
    switches = {"--freestanding", "--no-alloc", "--verify-elide-checks", "--release",
                "-g", "--debug", "-O0", "-O1", "-O2", "-O3", "-Os", "-Oz"}
    value_opts = {"-I", "-l", "-L", "--target", "--std-dir"}
    skip_value_opts = {"--cflag", "--alloc-prefix", "--target-dir", "--cache-dir", "-o"}
    out = []
    values = iter(flags)
    for option in values:
        if not isinstance(option, str):
            continue
        if option in value_opts:
            arg = next(values, None)
            if isinstance(arg, str):
                out.extend((option, arg))
        elif option in skip_value_opts:
            next(values, None)
        elif option in switches or option.startswith(("-march=", "-mcpu=", "-mtune=")):
            out.append(option)
    return tuple(out)


def plan_flags(plan: Path, flags: list[str]) -> tuple[str, ...]:
    # A test plan may contain commands and output flags. Only forward known
    # compiler inputs to inspection. Never run a job to build an index.
    switches = {"--freestanding", "--no-alloc", "--verify-elide-checks", "--release",
                "-g", "--debug", "-O0", "-O1", "-O2", "-O3", "-Os", "-Oz"}
    values = iter(flags)
    for option in values:
        if option in {"-I", "-l", "-L", "--target", "--std-dir"}:
            if not next(values, None):
                raise ValueError(f"{plan}: missing argument to {option}")
        elif option not in switches and not option.startswith(("-march=", "-mcpu=", "-mtune=")):
            raise ValueError(f"{plan}: cannot safely index test flag {option!r}. Run the full plan")
    return tuple(flags)


def plan_entries(derp: str, plan: Path):
    # The runner owns wildcard expansion, exclusions, auto jobs and manual
    # targets. A single paired job covers the native and interpreted forms.
    proc = sp.run([derp, "test", "--list-all", "--plan", plan, "--json"], capture_output=True, text=True)
    if proc.returncode:
        raise ValueError(f"{plan}: plan discovery failed\n{proc.stderr or proc.stdout}")
    for line in proc.stdout.splitlines():
        job = json.loads(line)
        if job["schema"] != 1 or job["kind"] != "job" or "test_entry" not in job:
            raise ValueError(f"{plan}: rebuild the compiler and test runner")
        entry = job["test_entry"]
        if entry is None:
            yield job, None
        else:
            expanded = expand_job_vars(entry, job["flags"])
            yield job, Entry(Path(os.path.abspath(plan.parent / entry)), plan.parent, plan_flags(plan, expanded))


def version(path: Path) -> str:
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def inspect(derp: str, entry: Entry, flag: str) -> str:
    proc = sp.run([derp, "inspect", entry.path, flag, *entry.flags], cwd=entry.cwd,
                  capture_output=True, text=True)
    if proc.returncode:
        raise ValueError(f"{entry}: {flag} failed\n{proc.stderr or proc.stdout}")
    return proc.stdout


def name(node: dict) -> str:
    return ".".join(filter(None, (node["owner"], node["name"])))


def test_reach(graph: dict, files: list[str]) -> tuple[list[int], list[str]]:
    # Propagate sets of test roots transitively through all caller/source/template
    # edges so multi-hop reverse dependencies and pasted expressions reach every test.
    nodes = graph["nodes"]
    reached = [0] * len(nodes)
    children = [set() for _ in nodes]
    for edge in graph["edges"]:
        if not all(0 <= edge[k] < len(nodes) for k in ("caller", "target", "source")):
            raise ValueError("invalid dependency endpoint")
        children[edge["caller"]].add(edge["target"])
        if edge["source"] != edge["caller"]:
            children[edge["caller"]].add(edge["source"])
    tests, queue = [], deque()
    for i, node in enumerate(nodes):
        if not 0 <= node["module"] < len(files) or not 0 <= node["template"] < len(nodes):
            raise ValueError("invalid declaration")
        if node["template"] != i:
            children[i].add(node["template"])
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
    derp = os.path.abspath(shutil.which(derp) or derp)
    packages, configs, catalog = discover(root)

    def relative(path):
        return os.path.relpath(Path(path).resolve(), root)

    versions = {relative(p): version(p) for p in configs}
    symbols, references = {}, set()
    file_tests, symbol_tests = defaultdict(set), defaultdict(set)
    all_tests, opaque, other_jobs = set(), set(), []
    targets, negative, negative_packages, artifact_entries = set(), {}, {}, {}
    for plan in configs:
        if plan.name != "tests.toml":
            continue
        for job, entry in plan_entries(derp, plan):
            if entry is None:
                other = dict(plan=relative(plan), name=job["name"], manual=job["manual"])
                other_jobs.append(other)
                if "compile_fail" in job:
                    negative[(plan.parent / job["compile_fail"]).resolve()] = other
                continue
            targets.add(entry)
            if job["custom_context"]:
                opaque.add(relative(plan))
        plan_doc = tomllib.loads(plan.read_text())
        for cfg in (plan_doc.get("artifacts") or {}).values():
            if isinstance(cfg, dict) and isinstance(cfg.get("entry"), str) and cfg["entry"]:
                art_path = Path(os.path.abspath(plan.parent / cfg["entry"]))
                raw_flags = cfg.get("flags") if isinstance(cfg.get("flags"), list) else []
                art_flags = inspect_safe_artifact_flags(expand_job_vars(cfg["entry"], raw_flags))
                artifact_entries[art_path.resolve()] = Entry(art_path, plan.parent, art_flags)
    planned = {e.path.resolve() for e in targets}
    for path in packages:
        # Preserve the actual flags and working directory of each plan job.
        # A second, unconfigured check can silently resolve different imports.
        if path.resolve() in planned:
            continue
        # A manifest can supply dependencies for a negative suite. Its
        # designated compile-fail input must not be checked as a success.
        if path.resolve() in negative:
            negative_packages[relative(path)] = negative[path.resolve()]
            continue
        if path.name == "derp.toml" and negative:
            package = tomllib.loads(path.read_text()).get("package", {})
            main = package.get("test") or package.get("entry")
            if main and (path.parent / main).resolve() in negative:
                negative_packages[relative(path)] = negative[(path.parent / main).resolve()]
                continue
        if path.resolve() in artifact_entries:
            targets.add(artifact_entries[path.resolve()])
            continue
        targets.add(Entry(path, path.parent))
    entries = sorted(targets)
    if not entries:
        raise ValueError(f"no DerpL test or package entries under {root}")
    if 0 < max_files < len(entries):
        raise ValueError("--max-files would omit entries. Index a smaller project root instead")

    def read(entry):
        graph = json.loads(inspect(derp, entry, "--graph"))
        if graph["schema"] != 1 or not isinstance(graph["complete"], bool):
            raise ValueError(f"{entry}: unsupported graph")
        public = [json.loads(row) for row in inspect(derp, entry, "--public").splitlines() if row.strip()]
        return graph, public

    with ThreadPoolExecutor(max_workers=min(4, len(entries))) as pool:
        for entry, (graph, public) in zip(entries, pool.map(read, entries)):
            if not graph["complete"]:
                opaque.add(relative(entry.path))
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
    data = dict(schema=3, root=str(root), catalog=catalog, other_jobs=other_jobs, negative_packages=negative_packages,
                entries=[dict(file=relative(e.path), cwd=relative(e.cwd), flags=e.flags) for e in entries],
                indexed_files=len(versions), versions=versions, complete=not opaque, opaque=sorted(opaque),
                symbols=symbols, uses=[dict(zip(fields, r)) for r in sorted(references)],
                tests=sorted(all_tests), file_to_tests=ordered(file_tests), symbol_to_tests=ordered(symbol_tests))
    validate(data)
    return data


def validate(idx):
    if idx["schema"] != 3:
        raise ValueError("rebuild the project index with the current compiler")
    root = Path(idx["root"])
    if idx["catalog"] != discover(root)[2]:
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
                              other_jobs=idx["other_jobs"], impacted_tests=idx["tests"] if fallback else sorted(impacted)), indent=2))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, IndexError) as error:
        sys.exit(f"query_project: {error}")
