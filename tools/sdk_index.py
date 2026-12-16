"""Index checked SDK declarations and find calls compatible with a resource."""
import argparse
from collections import defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import tomllib


def inspect(compiler, std, module, mode, flags):
    result = subprocess.run([compiler, "inspect", module, mode, *flags],
                            env=dict(os.environ, DERP_STD_DIR=str(std)),
                            stdout=subprocess.PIPE, text=True, timeout=60)
    if result.returncode:
        raise RuntimeError(f"{module} failed inspection\n{result.stdout[-1500:]}")
    for line in result.stdout.splitlines():
        item = json.loads(line)
        if item.get("schema") != 1 or not item.get("line"):
            raise ValueError(f"{module} returned invalid record {item}")
        yield item


# Ignore delimiters in literals and comments while balancing contract expressions.
HEADER_TOKEN = re.compile(r"""//[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\w+|[(){};]""")


def source_details(item, source, lines, offsets):
    line = item["line"] - 1
    while line and lines[line - 1].lstrip().startswith("@") and "pub " not in lines[line - 1]:
        line -= 1
    comments = []
    while line and lines[line - 1].lstrip().startswith("//"):
        line -= 1
        comments.append(lines[line].strip()[2:].lstrip())
    item["doc"] = "\n".join(reversed(comments))
    contracts = item["contracts"] = {"requires": [], "ensures": []}
    start = offsets[item["line"] - 1]
    if item["signature"].startswith("pub interface "):
        item["methods"] = []
        begin = None
        for match in HEADER_TOKEN.finditer(source, start):
            if match[0] == "{":
                begin = match.end()
            elif match[0] == "}":
                break
            elif match[0] == ";" and begin is not None:
                method = re.sub(r"//[^\n]*", "", source[begin:match.start()])
                item["methods"].append(" ".join(method.split()))
                begin = match.end()
    if "parameters" not in item:
        return
    # The compiler supplies the resolved effect list and signature.
    depth = 0
    clause = None
    for match in HEADER_TOKEN.finditer(source, start):
        token = match[0]
        if token == "(":
            if depth == 0:
                begin = match.end()
            depth += 1
        elif token == ")":
            depth -= 1
            if depth == 0 and clause:
                expression = source[begin:match.start()].strip()
                contracts[clause].append(expression)
                clause = None
        elif depth == 0:
            if token in ("{", ";"):
                break
            if token in contracts:
                clause = token


def declarations(compiler, std, module, layer, relative, includes, profile=None):
    flags = []
    if profile != "linux" and layer != "linux":
        flags.append("--freestanding")
    if layer in {"core", "kernel"} or profile == "no-alloc":
        flags.append("--no-alloc")
    symbols = []
    raw = module.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    source = raw.decode()
    lines = source.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    for item in inspect(compiler, std, module, "--public", [*flags, *includes]):
        if Path(item.pop("file")).resolve() == module:
            if item.pop("source_version") != "sha256:" + digest:
                raise ValueError(f"{module} changed during inspection")
            if not item.get("signature"):
                raise ValueError(f"Missing signature in {module}")
            if "parameters" in item:
                item["transfers"] = [p["name"] for p in item["parameters"] if p["mode"] == "own"]
            source_details(item, source, lines, offsets)
            symbols.append(item)
    return dict(layer=layer, profile=flags, file=relative,
                sha256=digest, symbols=symbols)


def matrix_check(entry):
    """The release command that owns the entry, including non-@test integrations."""
    if entry.startswith("libs/"):
        return "installed-" + entry.split("/")[1]
    if entry.startswith("tests/database/"):
        return "database"
    if entry.startswith("tests/ffi/"):
        return "ffi"
    if entry.startswith(("tests/pass/", "tests/os_examples/", "tests/std")) or entry == "tools/test_runner.derp":
        return "sdk"
    return {
        "compiler/main.derp": "bootstrap",
        "tests/tls/client.derp": "tls",
        "tests/fixtures/rune/client.derp": "rune",
        "examples/derp_media_server/media_tests.derp": "media-example-tests",
        "examples/derp_media_server/server_main.derp": "media-example",
        "examples/derp_json_cli/main.derp": "json-cli",
    }[entry]


def build(compiler, std, sources):
    modules, packages, files = {}, {}, {}
    samples = {p: [] for folder in ("tests", "tests/pass", "tests/os_examples", "tests/ffi")
               for p in (sources / folder).glob("*.derp")}
    samples[sources / "tests/fixtures/rune/client.derp"] = ["-I", sources / "libs/rune"]
    for test, deps in {
        "agent": ("ai", "http_client", "websocket", "tls", "compress", "sql", "persistence", "workflow", "postgres", "sqlite"),
        "transactions": ("postgres",),
        "async": ("postgres", "sqlite", "sql"),
        "two_workers": ("postgres", "sqlite", "sql", "persistence"),
    }.items():
        samples[sources / f"tests/database/{test}.derp"] = [
            arg for dep in deps for arg in ("-I", sources / "libs" / dep)
        ]
    samples[sources / "tests/tls/client.derp"] = ["-I", sources / "libs/tls"]
    for entry in ("compiler/main.derp", "tools/test_runner.derp", "examples/derp_media_server/media_tests.derp",
                  "examples/derp_media_server/server_main.derp", "examples/derp_json_cli/main.derp"):
        samples[sources / entry] = []
    for path in sorted(std.rglob("*.derp")):
        relative = path.relative_to(std.parent)
        name = ".".join(relative.with_suffix("").parts)
        files[path] = name
        modules[name] = declarations(compiler, std, path, relative.parts[1], relative.as_posix(), [])
    libraries = sources / "libs"
    inventory = {p for p in libraries.rglob("*.derp")
                 if not {"target", ".git"}.intersection(p.relative_to(libraries).parts)}
    for manifest in sorted(libraries.glob("*/derp.toml")):
        data = tomllib.loads(manifest.read_text())
        pkg = data["package"]
        if pkg["name"] != manifest.parent.name or not (manifest.parent / pkg["entry"]).is_file():
            raise ValueError(f"Invalid SDK entry in {manifest}")
        contract = data["sdk"]
        if (contract.get("level") not in {"abi", "resource", "protocol", "service"}
                or contract.get("profile") not in {"linux", "freestanding", "no-alloc"}
                or any(not contract.get(k, "").strip() for k in ("errors", "scenario"))):
            raise ValueError(f"Incomplete SDK contract in {manifest}")
        if "prepare" in contract and not (sources / contract["prepare"]).is_file():
            raise ValueError(f"Missing native build step for {manifest}")
        if contract["profile"] != "linux" and any(data.get("build", {}).get(k) for k in ("pkg_config", "libs")):
            raise ValueError(f"Hosted linkage in a portable SDK contract in {manifest}")
        deps = data.get("dependencies", {})
        include = [arg for dep in deps.values() for arg in ("-I", (manifest.parent / dep["path"]).resolve())]
        sample = manifest.parent / pkg["test"]
        if not sample.is_file() or sample == manifest.parent / pkg["entry"] or sample not in inventory:
            raise ValueError(f"Invalid test entry in {manifest}")
        samples[sample] = include
        packages[pkg["name"]] = dict(**contract, version=pkg["version"], dependencies=sorted(deps),
                                     entry=(manifest.parent / pkg["entry"]).relative_to(sources).as_posix(),
                                     build=data.get("build", {}), test=sample.relative_to(sources).as_posix())
        for name, dependency in deps.items():
            if (manifest.parent / dependency["path"]).resolve() != libraries / name:
                raise ValueError(f"{manifest}: dependency {name} must point at its SDK package")
        for path in sorted(manifest.parent.glob("*.derp")):
            if path == sample:
                continue
            name = pkg["name"] if path.stem == pkg["name"] else pkg["name"] + "." + path.stem
            files[path] = name
            modules[name] = declarations(compiler, std, path, "package", path.relative_to(sources).as_posix(), include, contract["profile"])
            modules[name]["package"] = pkg["name"]
    missing = inventory - files.keys() - samples.keys()
    if missing:
        raise ValueError(f"Unindexed SDK modules: {sorted(missing)}")
    # Resolve actual checked uses. A static path from a test is evidence
    # of a concrete instantiation, not a claim about runtime branch coverage.
    uses = defaultdict(set)
    evidence = {}
    paths = {}

    def record(filename):
        if filename not in paths:
            absolute = Path(filename).resolve()
            if absolute in files:
                relative = modules[files[absolute]]["file"]
            else:
                relative = absolute.relative_to(sources).as_posix()
            raw = (sources / relative).read_bytes()
            evidence[relative] = "sha256:" + hashlib.sha256(raw).hexdigest()
            paths[filename] = (relative, len(raw.splitlines()))
        return paths[filename]

    for path, include in sorted(samples.items()):
        entry, length = record(str(path))
        for call in inspect(compiler, std, path, "--calls", include):
            target = files.get(Path(call["file"]))
            if not target:
                continue
            caller, lines = record(call["caller_file"])
            if (call["source_version"] != "sha256:" + modules[target]["sha256"]
                    or evidence[caller] != call["caller_version"]
                    or not 1 <= call["line"] <= lines or not 1 <= call["entry_line"] <= length):
                raise ValueError(f"Inconsistent source for {target} in {path}: {call}")
            key = (target, call["declaration_line"], call["name"])
            uses[key].add((not call["test"], not call["direct"], caller != entry, caller,
                           call["line"], call["caller"], call["operation"], entry, call["entry_line"], call["entry"]))
    # Diagnostics nested in signatures (including instantiation origins)
    # can refer to either the installed std or the package source tree.
    def relocate(value):
        if isinstance(value, dict):
            if "file" in value:
                name = files[Path(value["file"])]
                value["file"] = modules[name]["file"]
            for child in value.values():
                relocate(child)
        elif isinstance(value, list):
            for child in value:
                relocate(child)

    linked = 0
    coverage = {key: dict(total=0, linked=0, from_test=0, direct_test=0) for key in ("callables", "other")}
    for name, module in modules.items():
        for symbol in module["symbols"]:
            relocate(symbol)
            matches = sorted(uses[name, symbol["line"], symbol["name"]])
            examples = symbol["examples"] = []
            seen = set()
            seen_files = set()
            for unique_file in (True, False):
                for helper, indirect, _, file, line, caller, operation, entry, entry_line, root in matches:
                    if len(examples) == 5:
                        break
                    if (file, line) in seen or (unique_file and file in seen_files):
                        continue
                    seen.add((file, line))
                    seen_files.add(file)
                    examples.append(dict(file=file, line=line, caller=caller, test=not helper, direct=not indirect,
                                         operation=operation, entry_file=entry, entry_line=entry_line, entry=root,
                                         matrix_check=matrix_check(entry)))
            group = coverage["callables" if "parameters" in symbol else "other"]
            linked += bool(examples)
            group["total"] += 1
            group["linked"] += bool(examples)
            group["from_test"] += any(e["test"] for e in examples)
            group["direct_test"] += any(e["test"] and e["direct"] for e in examples)
    if not modules or not linked or not packages:
        raise ValueError("Missing SDK declarations, packages or checked uses")
    spec = (sources / "SPEC.md").read_bytes()
    blocks = re.findall(r"```derp\n(.*?)\s*```", spec.decode(), re.S)
    if not blocks:
        raise ValueError("No specification examples")
    with tempfile.TemporaryDirectory() as tmp:
        fixture = Path(tmp) / "spec.derp"
        fixture.write_text("\n".join(blocks) + """
fn identity(x: u64) -> u64 { return x; }
@test fn test_spec() can(Panic) {
    match after_marker("a", "abc") { Some(s) => assert(s.len() == 2usize), None => panic("missing") }
    match after_marker("z", "abc") { None => {}, Some(_) => panic("extra") }
    assert_eq(apply(PhysAddr.new(42u64).raw(), identity), 42u64);
    assert_eq(advance_to_end(17usize), 17usize);
}
""")
        subprocess.run([compiler, "test", "--sanitize", fixture],
                       env=dict(os.environ, DERP_STD_DIR=str(std)), check=True, timeout=45)
    version = subprocess.check_output([compiler, "--version"], text=True).strip()
    return dict(schema=6, compiler=version, modules=modules, packages=packages,
                linkage=coverage, example_versions=evidence,
                specification=dict(sha256=hashlib.sha256(spec).hexdigest(), blocks=len(blocks)),
                linked_declarations=linked)


def tokens(value):
    return re.findall(r"\w+|->|[^\s]", value)


def unify(pattern, target, variables, bindings):
    """Match complete generic arguments including nested tuples and arrays."""
    pattern, target = tokens(pattern), tokens(target)
    pos = 0
    for part in pattern:
        if pos == len(target):
            return False
        if part not in variables:
            if target[pos] != part:
                return False
            pos += 1
            continue
        start = pos
        depth = 0
        while pos < len(target):
            word = target[pos]
            if not depth and word in (",", ";", "]", ")"):
                break
            depth += int(word in ("(", "[")) - int(word in (")", "]"))
            pos += 1
        arg = target[start:pos]
        if depth or not arg or bindings.setdefault(part, arg) != arg:
            return False
    return pos == len(target)


def permits_lock(bound, bindings, maximum):
    if not bound:
        return True
    if "maximum" in bound:
        required = bound["maximum"]
    else:
        value = bindings.get(bound["parameter"], [])
        if len(value) != 1 or not value[0].isdecimal():
            return False
        level = int(value[0])
        if level > 65535:
            return False
        required = level - int(bound["strict"])
    return required <= maximum


def search(index, resource, mode, result, profile, allow, lock_level):
    if index["schema"] != 6:
        raise ValueError("Regenerate the SDK index")
    for name, module in index["modules"].items():
        if profile != "hosted" and "--freestanding" not in module["profile"]:
            continue
        if profile == "no-alloc" and "--no-alloc" not in module["profile"]:
            continue
        for symbol in module["symbols"]:
            if "parameters" not in symbol or (allow is not None and not set(symbol["effects"]) <= allow):
                continue
            if allow is not None and any(v.get("propagated") for v in symbol.get("generic_parameters", [])):
                continue
            generics = {v["name"] for v in symbol.get("generic_parameters", []) if v["kind"] != "effect"}
            bindings = {}
            if result and not unify(symbol["result_type"], result, generics, bindings):
                continue
            limit = lock_level if lock_level is not None else -1
            bound = symbol["lock_bound"] if lock_level is not None or allow is not None else None
            matches = []
            if resource:
                for p in symbol["parameters"]:
                    if mode and mode != p["mode"]:
                        continue
                    sub = bindings.copy()
                    if unify(p["type"], resource, generics, sub) and permits_lock(bound, sub, limit):
                        matches.append(p["name"])
                if not matches:
                    continue
            elif not permits_lock(bound, bindings, limit):
                continue
            package = module.get("package")
            evidence = {item[key] for item in symbol["examples"] for key in ("file", "entry_file")}
            yield dict(module=name, file=module["file"], matching_parameters=matches,
                       source_version="sha256:" + module["sha256"],
                       example_versions={key: index["example_versions"][key] for key in sorted(evidence)},
                       profile=module["profile"], package=package,
                       contract=index["packages"].get(package), **symbol)


def matches_task(symbol, phrase):
    # Include parameter names and the documented operation as well as the API name.
    text = " ".join((symbol["module"], symbol["signature"], symbol["doc"]))
    text = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text).casefold()
    terms = re.findall(r"[^\W_]+", phrase.casefold())
    return bool(terms) and all(term in text for term in terms)


def draft_functions(source):
    """Find free function names even while a declaration is incomplete."""
    names = set()
    depth = 0
    pending = False
    pos = 0
    tokens = re.compile(r"/\*|" + HEADER_TOKEN.pattern)
    while m := tokens.search(source, pos):
        token = m[0]
        pos = m.end()
        if token == "/*":
            level = 1
            for marker in re.compile(r"/\*|\*/").finditer(source, pos):
                level += 1 if marker[0] == "/*" else -1
                if level == 0:
                    pos = marker.end()
                    break
            else:
                break
            continue
        if token.startswith("//"):
            continue
        if pending and token.isidentifier():
            names.add(token)
        depth += int(token == "{") - int(token == "}")
        pending = depth == 0 and token == "fn"
    return names


def compare_installed(sources, installed):
    """Compare the active versions without changing the user package store."""
    libs = sources / "libs"
    manifests = {p.parent.name: tomllib.loads(p.read_text()) for p in libs.glob("*/derp.toml")}
    mismatch = False
    for name, manifest in sorted(manifests.items()):
        version = manifest["package"]["version"]
        package = installed / name / version
        differences = []
        if not (package / "derp.toml").is_file():
            differences.append("missing package")
        else:
            # Installation resolves sibling path dependencies to exact versions.
            for dep, spec in manifest.get("dependencies", {}).items():
                if isinstance(spec, dict) and "path" in spec:
                    manifest["dependencies"][dep] = {"version": manifests[dep]["package"]["version"]}
            if manifest != tomllib.loads((package / "derp.toml").read_text()):
                differences.append("derp.toml")
            local = libs / name
            paths = {p.relative_to(base) for base in (local, package) for p in base.rglob("*.derp")
                     if not {"target", ".git"}.intersection(p.relative_to(base).parts)}
            for path in sorted(paths):
                a, b = local / path, package / path
                if not a.is_file() or not b.is_file() or a.read_bytes() != b.read_bytes():
                    differences.append(path.as_posix())
        mismatch |= bool(differences)
        print(json.dumps(dict(package=name, version=version, differences=differences)))
    return int(mismatch)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    home = Path(__file__).resolve().parents[1]
    parser.add_argument("--derp", type=Path, default=home / "bin/derp")
    parser.add_argument("--sources", type=Path, default=home)
    parser.add_argument("-o", type=Path, default=home / "target/sdk-index.json")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--query", type=Path, metavar="INDEX")
    mode.add_argument("--compare-installed", type=Path, metavar="PACKAGES",
                      help="compare source files and resolved manifests with an installed package directory")
    task = parser.add_mutually_exclusive_group()
    task.add_argument("--find", help="match words in module, operation, signature or documentation")
    task.add_argument("--suggest", type=Path, metavar="FILE", help="find SDK functions named like free functions in a draft")
    parser.add_argument("--resource")
    parser.add_argument("--mode", choices=["in", "inout", "own"])
    parser.add_argument("--result")
    parser.add_argument("--profile", choices=["hosted", "freestanding", "no-alloc"], default="hosted")
    parser.add_argument("--allow", help="comma-separated effect budget, empty for no declared effects")
    parser.add_argument("--lock-level", type=int, help="maximum available ordered lock level, 0 to 65535")
    args = parser.parse_args()
    if (args.find is not None or args.suggest) and not args.query:
        parser.error("--find and --suggest require --query")
    if args.compare_installed:
        raise SystemExit(compare_installed(args.sources.resolve(strict=True), args.compare_installed))
    if args.lock_level is not None and not 0 <= args.lock_level <= 65535:
        parser.error("--lock-level must be in 0..65535")
    if args.query:
        if args.mode and not args.resource:
            parser.error("--mode requires --resource")
        allow = None if args.allow is None else {e.strip() for e in args.allow.split(",") if e.strip()}
        draft = draft_functions(args.suggest.read_text()) if args.suggest else None
        for match in search(json.loads(args.query.read_text()), args.resource, args.mode, args.result, args.profile, allow, args.lock_level):
            if draft is not None and (match.get("owner") or match["name"] not in draft):
                continue
            if args.find is None or matches_task(match, args.find):
                print(json.dumps(match, sort_keys=True))
        return
    compiler = args.derp.resolve(strict=True)
    std = (compiler.parents[1] / "std").resolve(strict=True)
    doc = build(compiler, std, args.sources.resolve(strict=True))
    args.o.parent.mkdir(parents=True, exist_ok=True)
    tmp = args.o.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, sort_keys=True, indent=2) + "\n")
    tmp.replace(args.o)
    print(f"{len(doc['modules'])} modules, {len(doc['packages'])} packages, "
          f"{sum(len(m['symbols']) for m in doc['modules'].values())} declarations, "
          f"{doc['linked_declarations']} with checked uses")


if __name__ == "__main__":
    main()
