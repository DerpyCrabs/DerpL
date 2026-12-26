"""Index checked SDK declarations and find calls compatible with a resource."""
import argparse
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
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
    yield from inspect_records(module, result.stdout.splitlines())


def inspect_records(module, lines):
    for line in lines:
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
        comments.append(lines[line].strip().lstrip("/").lstrip())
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


def declarations(task):
    compiler, std, module, layer, relative, includes, profile, children = task
    flags = []
    if profile != "linux" and layer != "linux":
        flags.append("--freestanding")
    if layer in {"core", "kernel"} or profile == "no-alloc":
        flags.append("--no-alloc")
    # Resolve split source modules in the same context as the package.
    # A standalone inspection of a leaf can miss sibling impls.
    groups = {str(path): [] for path in (module, *children)}
    for item in inspect(compiler, std, module, "--public", [*flags, *includes]):
        file = item.pop("file")
        if file in groups:
            groups[file].append(item)
    result = {}
    for filename, symbols in groups.items():
        path = Path(filename)
        if path != module and not symbols and re.search(rb"\bpub\s+(?!import\b)", path.read_bytes()):
            # Some SDK submodules are standalone imports, outside the facade.
            symbols = [item for item in inspect(compiler, std, path, "--public", [*flags, *includes])
                       if item.pop("file") == filename]
        location = Path(relative).parent / path.relative_to(module.parent)
        result[path] = module_details(path, layer, flags, location.as_posix(), symbols)
    return result


def checked_calls(task):
    compiler, std, path, include, output = task
    # A split test entry can yield hundreds of MiB. Keep NDJSON on disk
    # until it is consumed instead of pickling the entire object graph.
    with output.open("wb") as stream:
        result = subprocess.run([compiler, "inspect", path, "--calls", *include],
                                env=dict(os.environ, DERP_STD_DIR=str(std)),
                                stdout=stream, timeout=180)
    if result.returncode:
        with output.open("rb") as stream:
            stream.seek(max(0, output.stat().st_size - 1500))
            raise RuntimeError(f"{path} failed inspection: {stream.read().decode(errors='replace')}")
    return path, output


REEXPORT_STMT = re.compile(r"\bpub\s+import\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*\.\s*\{([^}]*)\}\s*;", re.S)


def strip_comments(source):
    return re.sub(r"//[^\n]*|/\*.*?\*/", " ", source, flags=re.S)


def extract_module_doc(lines):
    """Collect module-level header comments from the preamble without stealing a declaration's doc."""
    preamble = []
    pending = []
    in_import = False
    for raw in lines:
        stripped = raw.strip()
        if in_import:
            if ";" in stripped:
                in_import = False
            continue
        if not stripped:
            if pending:
                preamble.extend(pending)
                pending = []
            continue
        if stripped.startswith("//"):
            pending.append(stripped.lstrip("/").lstrip())
            continue
        if stripped.startswith(("import ", "pub import ")):
            if pending:
                preamble.extend(pending)
                pending = []
            if ";" not in stripped:
                in_import = True
            continue
        # First non-import declaration reached; drop pending comments attached to it.
        break
    return "\n".join(line for line in preamble if line)


def extract_reexports(source):
    reexports = []
    cleaned = strip_comments(source)
    for match in REEXPORT_STMT.finditer(cleaned):
        subpath = match.group(1)
        for part in match.group(2).split(","):
            entry = part.strip()
            if not entry:
                continue
            alias_parts = re.split(r"\s+as\s+", entry)
            orig = alias_parts[0].strip()
            alias = alias_parts[1].strip() if len(alias_parts) == 2 else orig
            if orig.isidentifier() and alias.isidentifier():
                reexports.append([subpath, orig, alias])
    return reexports


def module_details(module, layer, flags, relative, symbols):
    raw = module.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    source = raw.decode()
    lines = source.splitlines(keepends=True)
    offsets = [0]
    for line in lines:
        offsets.append(offsets[-1] + len(line))
    for item in symbols:
        item.pop("source_version")
        if not item.get("signature"):
            raise ValueError(f"Missing signature in {module}")
        if "parameters" in item:
            item["transfers"] = [p["name"] for p in item["parameters"] if p["mode"] == "own"]
        source_details(item, source, lines, offsets)
    details = dict(layer=layer, profile=flags, file=relative,
                   sha256=digest, symbols=symbols)
    module_doc = extract_module_doc(lines)
    if module_doc:
        details["doc"] = module_doc
    reexports = extract_reexports(source)
    if reexports:
        details["reexports"] = reexports
    return details


# Fixtures with their own temporary servers, databases or reference engines.
# Each command can run several entries. The release probe compares every
# observed PASS against that entry's independently discovered inventory.
SQL = ("sql", "sqlite", "postgres", "tls")
AI = (*SQL, "ai", "http_client", "websocket", "compress", "opentelemetry", "persistence")
FIXTURES = {
    "tests/effect/pg_auth.mjs": {"libs/postgres/auth_tests.derp": ("postgres",)},
    "tests/effect/pg_connection.mjs": {"libs/postgres/connection_tests.derp": ("postgres",)},
    "tests/effect/pg_sessions.mjs": {
        "libs/postgres/session_peer_tests.derp": ("postgres",),
        "libs/postgres/session_query_tests.derp": ("postgres",),
        "tests/effect/pg_sessions_sql.derp": SQL,
    },
    "tests/effect/pg_services.mjs": {
        "libs/sql/tests/pg_upstream.derp": (*SQL, "persistence"),
        "libs/sql/tests/pg_persistence.derp": (*SQL, "persistence"),
    },
    "tests/effect/pg_client.mjs": {"libs/sql/tests/pg_services.derp": SQL},
    "libs/sql/tests/pg_trace.mjs": {"libs/sql/tests/pg_trace.derp": SQL},
    "libs/sql/tests/pg_verified.mjs": {"libs/sql/tests/pg_verified.derp": SQL},
    "tests/effect/sqlite_service.mjs": {"libs/sql/tests/sqlite_service.derp": SQL},
    "tests/effect/sql_scope_interrupt.mjs": {"libs/sql/tests/interruption.derp": SQL},
    "tests/effect/sql_interrupt.mjs": {"tests/database/sql_interrupt.derp": SQL},
    "tests/effect/kv_adapters.mjs": {"libs/persistence/tests/kv_adapters.derp": (*SQL, "persistence")},
    "tests/effect/ai_telemetry.mjs": {"tests/effect/ai_telemetry.derp": AI},
    "tests/effect/provider_names.mjs": {"tests/effect/provider_names.derp": AI},
}
for case in ("workflow_bindings", "workflow_live", "workflow_inheritance"):
    deps = (*SQL, "workflow", "workflow_proxy", "persistence", "http_api", "http_server",
            "http_client", "compress", "websocket")
    FIXTURES[f"tests/effect/{case}.mjs"] = {f"tests/effect/{case}.derp": deps}
for case in ("native", "cleanup"):
    entry = f"libs/sql/tests/sqlite_upstream_{case}.derp"
    FIXTURES[entry] = {entry: SQL}
FIXTURE_ENTRIES = {entry: deps for group in FIXTURES.values() for entry, deps in group.items()}


def matrix_check(entry):
    """The release command that owns the entry, including non-@test integrations."""
    if entry in FIXTURE_ENTRIES:
        return "sdk-fixtures"
    if entry.startswith("libs/"):
        return "installed-" + entry.split("/")[1]
    if entry.startswith("tests/database/"):
        return "database"
    if entry.startswith("tests/ffi/"):
        return "ffi"
    if entry.startswith(("tests/pass/", "tests/os_examples/", "tests/stress/", "tests/fixtures/rune/wayland/")) or (entry.startswith("tests/") and entry.count("/") == 1) or entry == "tools/test_runner.derp":
        return "sdk"
    return {
        "compiler/main.derp": "interpreted",
        "tests/tls/client.derp": "tls",
        "tests/tls/https/https.derp": "tls",
        "tests/fixtures/rune/client.derp": "rune",
        "tests/fixtures/rune/xwayland.derp": "rune",
        "examples/derp_media_server/media_tests.derp": "media-example-tests",
        "examples/derp_media_server/server_main.derp": "media-example",
        "examples/derp_json_cli/main.derp": "json-cli",
    }[entry]


def catalog(compiler, std, sources, samples):
    modules, packages, files = {}, {}, {}
    tasks = []
    for path in sorted(std.rglob("*.derp")):
        relative = path.relative_to(std.parent)
        name = ".".join(relative.with_suffix("").parts)
        files[path] = name
        tasks.append((compiler, std, path, relative.parts[1], relative.as_posix(), [], None, []))
    libraries = sources / "libs"
    inventory = {p for p in libraries.rglob("*.derp")
                 if not {"target", ".git", "tests", "compile_fail"}.intersection(p.relative_to(libraries).parts[1:-1])}
    for manifest in sorted(libraries.glob("*/derp.toml")):
        data = tomllib.loads(manifest.read_text())
        pkg = data["package"]
        if pkg["name"] != manifest.parent.name or not (manifest.parent / pkg["entry"]).is_file():
            raise ValueError(f"Invalid SDK entry in {manifest}")
        contract = data.get("sdk")
        if contract is None:
            inventory = {p for p in inventory if not p.is_relative_to(manifest.parent)}
            continue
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
        entry = manifest.parent / pkg["entry"]
        files[entry] = pkg["name"]
        children = sorted((set(manifest.parent.glob("*.derp")) | set((manifest.parent / "src").rglob("*.derp")))
                          - {entry, sample})
        for child in children:
            files[child] = pkg["name"] + "." + ".".join(child.relative_to(manifest.parent).with_suffix("").parts)
        # Independently imported adapters can require a different platform
        # than the package facade. Never relax the profile of the facade.
        for file, profile in contract.get("module_profiles", {}).items():
            path = manifest.parent / file
            if path not in children or profile not in {"linux", "freestanding", "no-alloc"}:
                raise ValueError(f"{manifest}: invalid SDK module profile for {file}")
            children.remove(path)
            tasks.append((compiler, std, path, "package", path.relative_to(sources).as_posix(),
                          include, profile, []))
        tasks.append((compiler, std, entry, "package", entry.relative_to(sources).as_posix(),
                      include, contract["profile"], children))
    missing = inventory - files.keys() - samples.keys()
    if missing:
        raise ValueError(f"Unindexed SDK modules: {sorted(missing)}")
    with ProcessPoolExecutor(max_workers=min(8, os.cpu_count() or 1)) as workers:
        for group in workers.map(declarations, tasks):
            for path, module in group.items():
                name = files[path]
                if module["layer"] == "package":
                    module["package"] = name.split(".")[0]
                modules[name] = module
    return modules, packages, files


def build(compiler, std, sources):
    samples = {p: [] for folder in ("tests", "tests/pass", "tests/os_examples", "tests/ffi", "tests/stress")
               for p in (sources / folder).glob("*.derp")}
    for path in list(samples):
        if path.parent.name in ("tests", "ffi") and re.search(r"^\s*import\s+testing\b", path.read_text(), re.M):
            samples[path] = [*samples[path], "-I", sources / "libs/testing"]
    for entry, deps in FIXTURE_ENTRIES.items():
        samples[sources / entry] = [arg for dep in deps for arg in ("-I", sources / "libs" / dep)]
    samples[sources / "tests/fixtures/rune/client.derp"] = ["-I", sources / "libs/rune"]
    samples[sources / "tests/fixtures/rune/xwayland.derp"] = ["-I", sources / "libs/xcb"]
    samples[sources / "tests/fixtures/rune/wayland/lifecycle.derp"] = [
        arg for dep in ("rune", "wayland", "wayland_protocols") for arg in ("-I", sources / "libs" / dep)]
    samples[sources / "tests/ffi/desktop.derp"] = ["-I", sources / "libs/input", "-I", sources / "libs/seat_input"]
    samples[sources / "tests/ffi/gst_pipeline.derp"] = ["-I", sources / "libs/gstreamer"]
    samples[sources / "tests/ffi/wayland_events.derp"] = ["-I", sources / "libs/wayland"]
    samples[sources / "tests/ffi/polkit_session.derp"] = ["-I", sources / "libs/polkit"]
    samples[sources / "tests/ffi/wayland_server.derp"] = ["-I", sources / "libs/wayland"]
    samples[sources / "tests/ffi/kms_session.derp"] = ["-I", sources / "libs/kms_backend", "-I", sources / "libs/drm"]
    samples[sources / "tests/ffi/vk_shader.derp"] = ["-I", sources / "libs/vk_compositor", "-I", sources / "libs/drm"]
    for test, deps in {
        "agent": ("ai", "http_client", "websocket", "tls", "compress", "sql", "persistence", "workflow", "postgres", "sqlite"),
        "transactions": ("postgres",),
        "recovery": ("testing",),
        "async": ("postgres", "sqlite", "sql"),
        "two_workers": ("postgres", "sqlite", "sql", "persistence"),
    }.items():
        samples[sources / f"tests/database/{test}.derp"] = [
            arg for dep in deps for arg in ("-I", sources / "libs" / dep)
        ]
    samples[sources / "tests/tls/client.derp"] = ["-I", sources / "libs/tls"]
    samples[sources / "tests/tls/https/https.derp"] = [
        "-I", sources / "libs/http_server", "-I", sources / "libs/tls",
    ]
    for entry in ("compiler/main.derp", "tools/test_runner.derp", "examples/derp_media_server/media_tests.derp",
                  "examples/derp_media_server/server_main.derp", "examples/derp_json_cli/main.derp"):
        samples[sources / entry] = []
    modules, packages, files = catalog(compiler, std, sources, samples)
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

    # Bound the number of large inspection results held at once.
    with tempfile.TemporaryDirectory() as work, ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 1)) as workers:
        jobs = [(compiler, std, path, include, Path(work) / str(n))
                for n, (path, include) in enumerate(sorted(samples.items()))]
        for i in range(0, len(jobs), 8):
            group = jobs[i:i + 8]
            for path, output in workers.map(checked_calls, group):
                suite, suite_length = record(str(path))
                with output.open("rb") as stream:
                    for call in inspect_records(path, stream):
                        target = files.get(Path(call["file"]))
                        if not target:
                            continue
                        caller, lines = record(call["caller_file"])
                        entry, length = suite, suite_length
                        if "entry_file" in call:
                            entry, length = record(call["entry_file"])
                        if not 1 <= call["line"] <= lines or not 1 <= call["entry_line"] <= length:
                            raise ValueError(f"Inconsistent source for {target} in {path}: {call}")
                        key = (target, call["declaration_line"], call["name"])
                        uses[key].add((not call["test"], not call["direct"], caller != entry, caller,
                                       call["line"], call["caller"], call["operation"], entry, call["entry_line"], call["entry"], suite))
                output.unlink()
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
                for helper, indirect, _, file, line, caller, operation, entry, entry_line, root, suite in matches:
                    if len(examples) == 5:
                        break
                    if (file, line) in seen or (unique_file and file in seen_files):
                        continue
                    seen.add((file, line))
                    seen_files.add(file)
                    examples.append(dict(file=file, line=line, caller=caller, test=not helper, direct=not indirect,
                                         operation=operation, entry_file=entry, entry_line=entry_line, entry=root,
                                         suite_file=suite, matrix_check=matrix_check(suite)))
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
    return dict(schema=7, compiler=version, modules=modules, packages=packages,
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


def catalog_version(compiler, std, sources):
    digest = hashlib.sha256()
    paths = [compiler, Path(__file__), *sorted(std.rglob("*.derp"))]
    for folder, dirs, names in os.walk(sources / "libs"):
        dirs[:] = sorted(d for d in dirs if d not in {"target", ".git", "tests", "compile_fail"})
        paths.extend(Path(folder) / f for f in sorted(names) if f == "derp.toml" or f.endswith(".derp"))
    for path in paths:
        digest.update(os.fsencode(path) + b"\0")
        digest.update(hashlib.sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def guide_catalog(compiler, std, sources):
    # Guide needs declarations only. Never compile or execute examples while
    # looking up an API. Use the same checked declarations as the full index.
    target = os.environ.get("DERP_TARGET_DIR")
    cache = Path(target) if target else Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "derp"
    path = cache / "guide.json"
    digest = catalog_version(compiler, std, sources)
    try:
        saved = json.loads(path.read_bytes())
        if saved.get("version") == digest:
            return saved
    except (OSError, ValueError, AttributeError):
        pass
    modules, packages, _ = catalog(compiler, std, sources, {})
    for module in modules.values():
        for symbol in module["symbols"]:
            symbol.pop("effect_paths", None)
            symbol.pop("direct_calls", None)
    if digest != catalog_version(compiler, std, sources):
        raise ValueError("the SDK changed during inspection. Retry the query")
    data = dict(schema=7, version=digest, modules=modules, packages=packages, example_versions={})
    try:
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=cache, delete=False) as out:
            out.write(json.dumps(data, separators=(",", ":")).encode())
        Path(out.name).replace(path)
    except OSError:
        # A read-only cache must not invalidate an otherwise checked answer.
        pass
    return data


def search(index, resource, mode, result, profile, allow, lock_level, *, include_declarations=False):
    if index["schema"] != 7:
        raise ValueError("Regenerate the SDK index")
    for name, module in index["modules"].items():
        if profile != "hosted" and "--freestanding" not in module["profile"]:
            continue
        if profile == "no-alloc" and "--no-alloc" not in module["profile"]:
            continue

        def describe(symbol, matches):
            package = module.get("package")
            evidence = {item[key] for item in symbol.get("examples", ()) for key in ("file", "entry_file", "suite_file")}
            return dict(module=name, file=module["file"], matching_parameters=matches,
                       source_version="sha256:" + module["sha256"],
                       example_versions={key: index["example_versions"][key] for key in sorted(evidence)},
                       profile=module["profile"], package=package,
                       contract=index["packages"].get(package), **symbol)

        for symbol in module["symbols"]:
            if "parameters" not in symbol:
                # A type or generator is not evidence that an operation can
                # satisfy a capability budget or consume a given resource.
                if include_declarations and all(v is None for v in (resource, mode, result, allow, lock_level)):
                    yield describe(symbol, [])
                continue
            if allow is not None and not set(symbol["effects"]) <= allow:
                continue
            # A callback's inferred capability set does not erase the
            # declaration's own lock bound. A capability budget still needs
            # a fully known effect set.
            if (allow is not None or lock_level is not None) and symbol.get("projected_effects"):
                continue
            if (allow is not None or (lock_level is not None and not symbol["lock_bound"])) and any(
                    v.get("propagated") for v in symbol.get("generic_parameters", [])):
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
                    # An unbound T accepts every resource. It identifies an
                    # operation only if its type follows from the requested result.
                    if p["type"] in generics and p["type"] not in bindings:
                        continue
                    sub = bindings.copy()
                    if unify(p["type"], resource, generics, sub) and permits_lock(bound, sub, limit):
                        matches.append(p["name"])
                if not matches:
                    continue
            else:
                if not permits_lock(bound, bindings, limit):
                    continue
                if mode:
                    matches = [p["name"] for p in symbol["parameters"] if p["mode"] == mode]
                    if not matches:
                        continue
            yield describe(symbol, matches)


CONSTRUCTOR_NAMES = frozenset({
    "new", "parse", "checked", "empty", "nil", "default", "open", "create", "connect", "take",
})


def word_tokens(text):
    if not text:
        return []
    expanded = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", text)
    expanded = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", expanded)
    return [t.casefold() for t in re.findall(r"[^\W_]+", expanded)]


def token_match_penalty(term, token_set):
    if term in token_set:
        return 0
    if len(term) >= 3 and any(tok.startswith(term) for tok in token_set):
        return 1
    return None


def all_terms_match(terms, token_set):
    total = 0
    for term in terms:
        penalty = token_match_penalty(term, token_set)
        if penalty is None:
            return None
        total += penalty
    return total


def facade_reexports(index):
    """Map (defining_module, symbol_name) -> (package_root, exported_name) for package facade re-exports."""
    modules = index.get("modules", {})
    by_module = {}
    for mod_name, mod in modules.items():
        pkg = mod.get("package")
        entries = {}
        for subpath, orig, alias in mod.get("reexports", ()):
            if pkg and f"{pkg}.{subpath}" in modules:
                target_mod = f"{pkg}.{subpath}"
            else:
                target_mod = subpath
            entries[alias] = (target_mod, orig)
        if entries:
            by_module[mod_name] = entries
    facades = {}
    for pkg in index.get("packages", {}):
        if pkg not in by_module:
            continue
        for alias, (src_mod, orig) in by_module[pkg].items():
            seen = {(pkg, alias)}
            cur_mod, cur_name = src_mod, orig
            while (cur_mod, cur_name) not in seen and cur_mod in by_module and cur_name in by_module[cur_mod]:
                seen.add((cur_mod, cur_name))
                cur_mod, cur_name = by_module[cur_mod][cur_name]
            if cur_mod == pkg or cur_mod.startswith(pkg + "."):
                facades.setdefault((cur_mod, cur_name), (pkg, alias))
    return facades


def decl_kind_rank(symbol):
    if "parameters" not in symbol:
        sig = symbol.get("signature", "")
        if sig.startswith("pub const "):
            return 3
        return 0
    owner = symbol.get("owner") or ""
    if not owner:
        return 1
    name = symbol["name"]
    params = symbol["parameters"]
    has_self = any(p.get("name") == "self" for p in params)
    if not has_self or name in CONSTRUCTOR_NAMES or name.startswith("from_"):
        return 2
    return 4


def module_scope_tier(symbol, facades):
    module = symbol["module"]
    if module.startswith("std."):
        return 0
    package = symbol.get("package")
    target = symbol.get("owner") or symbol["name"]
    if package and (module == package or (module, target) in facades):
        return 1
    padded = f".{module}."
    if ".src." in padded or ".internal." in padded:
        return 3
    return 2


def matches_task(symbol, phrase, module_doc=""):
    # Match whole tokens (or 3+ char prefixes) across symbol, module and package SDK metadata.
    contract = symbol.get("contract") or {}
    text = " ".join((
        symbol["module"],
        symbol["signature"],
        symbol.get("doc", ""),
        module_doc,
        contract.get("scenario", ""),
        contract.get("errors", ""),
    ))
    token_set = set(word_tokens(text))
    terms = word_tokens(phrase)
    return bool(terms) and all_terms_match(terms, token_set) is not None


def import_statement(symbol, facades=None):
    target = symbol.get("owner") or symbol["name"]
    module = symbol["module"]
    if facades and (module, target) in facades:
        facade_mod, exported = facades[(module, target)]
        return f"import {facade_mod}.{{{exported}}};"
    return f"import {module}.{{{target}}};"


def guide_rank(symbol, query, module_doc="", facades=None):
    q = query.strip()
    if not q:
        return None
    facades = facades or {}
    q_cf = q.casefold()
    q_dot = q_cf.replace("::", ".")
    name = symbol["name"]
    owner = symbol.get("owner") or ""
    module = symbol["module"]
    name_cf = name.casefold()
    owner_cf = owner.casefold()
    owner_method = f"{owner}.{name}" if owner else ""
    owner_method_cf = owner_method.casefold()
    qualified = f"{module}.{owner_method or name}"
    qualified_cf = qualified.casefold()
    module_name_cf = f"{module}.{name}".casefold()
    kind_rank = decl_kind_rank(symbol)
    scope_tier = module_scope_tier(symbol, facades)
    mod_seg_exact = module.rsplit(".", 1)[-1].casefold() == q_dot
    tie = (len(name), module, owner, name, symbol["line"])

    if not any(ch.isspace() for ch in q):
        if q_dot == qualified_cf or q_dot == module_name_cf:
            return (0, scope_tier, kind_rank, int(q.replace("::", ".") != qualified), *tie)
        if owner_method_cf and q_dot == owner_method_cf:
            return (1, scope_tier, kind_rank, int(q.replace("::", ".") != owner_method), *tie)
        if q_dot == name_cf:
            return (2, kind_rank, scope_tier, int(not mod_seg_exact), int(q != name), *tie)
        if name_cf.startswith(q_dot):
            return (3, 0, kind_rank, scope_tier, int(not mod_seg_exact), *tie)
        if mod_seg_exact and kind_rank == 0:
            return (3, 1, kind_rank, scope_tier, 0, *tie)
        if owner_method_cf and owner_method_cf.startswith(q_dot):
            return (3, 2, kind_rank, scope_tier, 0, *tie)
        if qualified_cf.startswith(q_dot) or mod_seg_exact:
            return (3, 3, kind_rank, scope_tier, 0, *tie)
        if "." in q_dot:
            left, right = q_dot.rsplit(".", 1)
            if left and right and owner_cf and left in owner_cf and right in name_cf:
                return (4, 1, 0, kind_rank, scope_tier, *tie)
            if left and right and left in module.casefold() and (right in name_cf or (owner_method_cf and right in owner_method_cf)):
                return (4, 2, 0, kind_rank, scope_tier, *tie)
        q_terms = word_tokens(q)
        if q_terms:
            name_toks = set(word_tokens(name))
            pen = all_terms_match(q_terms, name_toks)
            if pen is not None:
                return (4, 0, pen, kind_rank, scope_tier, *tie)
            if owner:
                ident_toks = name_toks | set(word_tokens(owner))
                pen = all_terms_match(q_terms, ident_toks)
                if pen is not None:
                    return (4, 3, pen, kind_rank, scope_tier, *tie)

    terms = word_tokens(q)
    if not terms:
        return None
    ident_toks = set(word_tokens(f"{owner} {name}"))
    sym_toks = ident_toks | set(word_tokens(symbol["signature"])) | set(word_tokens(symbol.get("doc", "")))
    mod_toks = sym_toks | set(word_tokens(module)) | set(word_tokens(module_doc))
    contract = symbol.get("contract") or {}
    pkg_toks = mod_toks | set(word_tokens(contract.get("scenario", ""))) | set(word_tokens(contract.get("errors", "")))
    pkg_pen = all_terms_match(terms, pkg_toks)
    if pkg_pen is None:
        return None
    ident_pen = all_terms_match(terms, ident_toks)
    if ident_pen is not None:
        return (5, 0, ident_pen, scope_tier, kind_rank, *tie)
    any_ident = any(token_match_penalty(t, ident_toks) is not None for t in terms)
    mod_pen = all_terms_match(terms, mod_toks)
    if mod_pen is not None and any_ident:
        sym_pen = all_terms_match(terms, sym_toks)
        return (5, 1, mod_pen, scope_tier, kind_rank, int(sym_pen is None), *tie)
    if mod_pen is not None:
        return (5, 2, mod_pen, scope_tier, kind_rank, *tie)
    return (5, 3, pkg_pen, scope_tier, kind_rank, *tie)


def guide(index, query, resource, mode, result, profile, allow, lock_level, limit=None):
    facades = facade_reexports(index)
    modules = index.get("modules", {})
    ranked = []
    for match in search(index, resource, mode, result, profile, allow, lock_level, include_declarations=True):
        module_doc = modules.get(match["module"], {}).get("doc", "")
        rank = guide_rank(match, query, module_doc=module_doc, facades=facades)
        if rank is not None:
            ranked.append((rank, {**match, "import": import_statement(match, facades)}))
    ranked.sort(key=lambda item: item[0])
    results = [item for _, item in ranked]
    if limit is not None:
        results = results[:limit]
    return results


def first_sentence(doc):
    paragraph = re.split(r"\n\s*\n", doc.strip(), maxsplit=1)[0]
    collapsed = " ".join(paragraph.split())
    if not collapsed:
        return ""
    match = re.search(r"(?<!\be\.g)(?<!\bi\.e)[.!?](?=\s|$)", collapsed)
    if match:
        return collapsed[:match.end()]
    if len(collapsed) > 240:
        return collapsed[:237].rstrip() + "..."
    return collapsed


def format_guide(query, results):
    if not results:
        return f"No matching SDK declarations for {query!r}."
    blocks = []
    for item in results:
        label = f"{item['owner']}.{item['name']}" if item.get("owner") else item["name"]
        lines = [
            f"{label}  [{item['module']}]",
            f"  {item['import']}",
            f"  signature: {item['signature']}",
        ]
        if "parameters" in item:
            effects = [*item["effects"], *item.get("projected_effects", ()),
                       *(p["name"] for p in item.get("generic_parameters", ()) if p.get("propagated"))]
            lines.append(f"  effects: {', '.join(effects) or 'none'}")
            transfers = item.get("transfers") or ()
            if transfers:
                lines.append(f"  transfers (own): {', '.join(transfers)}")
            contracts = item.get("contracts") or {}
            if contracts.get("requires"):
                reqs = [" ".join(expr.split()) for expr in contracts["requires"]]
                lines.append(f"  requires: {'; '.join(reqs)}")
            if contracts.get("ensures"):
                enss = [" ".join(expr.split()) for expr in contracts["ensures"]]
                lines.append(f"  ensures: {'; '.join(enss)}")
        doc = first_sentence(item.get("doc", ""))
        if doc:
            lines.append(f"  doc: {doc}")
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)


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
    parser.add_argument("--std-dir", type=Path, help="compiler SDK source directory")
    parser.add_argument("-o", type=Path, default=home / "target/sdk-index.json")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--query", type=Path, metavar="INDEX")
    mode.add_argument("--compare-installed", type=Path, metavar="PACKAGES",
                      help="compare source files and resolved manifests with an installed package directory")
    task = parser.add_mutually_exclusive_group()
    task.add_argument("--find", help="match words in module, operation, signature or documentation")
    task.add_argument("--suggest", type=Path, metavar="FILE", help="find SDK functions named like free functions in a draft")
    task.add_argument("--guide", metavar="QUERY", help="search SDK functions by name, owner.method or task words")
    parser.add_argument("--resource")
    parser.add_argument("--mode", choices=["in", "inout", "own"])
    parser.add_argument("--result")
    parser.add_argument("--profile", choices=["hosted", "freestanding", "no-alloc"], default="hosted")
    parser.add_argument("--allow", help="comma-separated effect budget, empty for no declared effects")
    parser.add_argument("--lock-level", type=int, help="maximum available ordered lock level, 0 to 65535")
    parser.add_argument("--limit", type=int, help="maximum number of --guide results")
    parser.add_argument("--json", action="store_true", help="emit --guide results as a single JSON object")
    args = parser.parse_args()
    if (args.find is not None or args.suggest) and not args.query:
        parser.error("--find and --suggest require --query")
    if (args.limit is not None or args.json) and args.guide is None:
        parser.error("--limit and --json require --guide")
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be at least 1")
    if args.compare_installed:
        raise SystemExit(compare_installed(args.sources.resolve(strict=True), args.compare_installed))
    if args.lock_level is not None and not 0 <= args.lock_level <= 65535:
        parser.error("--lock-level must be in 0..65535")
    if args.query or args.guide is not None:
        if args.mode and not args.resource and args.guide is None:
            parser.error("--mode requires --resource")
        allow = None if args.allow is None else {e.strip() for e in args.allow.split(",") if e.strip()}
        if args.query:
            index = json.loads(args.query.read_text())
        else:
            std = (args.std_dir or args.sources / "std").resolve(strict=True)
            index = guide_catalog(args.derp.resolve(strict=True), std, args.sources.resolve(strict=True))
        if args.guide is not None:
            results = guide(index, args.guide, args.resource, args.mode, args.result,
                            args.profile, allow, args.lock_level, args.limit)
            if args.json:
                print(json.dumps({"schema": 1, "query": args.guide, "results": results}, sort_keys=True))
            else:
                print(format_guide(args.guide, results))
            return
        draft = draft_functions(args.suggest.read_text()) if args.suggest else None
        modules = index.get("modules", {})
        for match in search(index, args.resource, args.mode, args.result, args.profile, allow, args.lock_level):
            if draft is not None and (match.get("owner") or match["name"] not in draft):
                continue
            module_doc = modules.get(match["module"], {}).get("doc", "")
            if args.find is None or matches_task(match, args.find, module_doc=module_doc):
                print(json.dumps(match, sort_keys=True))
        return
    compiler = args.derp.resolve(strict=True)
    std = (args.std_dir or compiler.parents[1] / "std").resolve(strict=True)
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
