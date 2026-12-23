"""Probe the published SDK index through the command an agent uses."""
import json
import re
from pathlib import Path
import subprocess
import sys
import tempfile

home = Path(__file__).resolve().parents[1]
index = Path(sys.argv[1])
doc = json.loads(index.read_bytes())
assert doc["schema"] == 7
sdk_paths = {m["file"] for m in doc["modules"].values()}


def check_locations(value):
    if isinstance(value, dict):
        if "file" in value:
            assert value["file"] in sdk_paths, value
        for child in value.values():
            check_locations(child)
    elif isinstance(value, list):
        for child in value:
            check_locations(child)



def executed_tests(logs):
    jobs, skipped = {}, {}
    for line in (logs / "sdk.log").read_bytes().splitlines():
        row = json.loads(line)
        if row["kind"] == "job" and row["status"] == "pass" and row.get("tests"):
            names = set(row["tests"])
            if row["name"] in jobs or len(names) != len(row["tests"]) or "" in names:
                raise ValueError(("invalid job or test names", row))
            jobs[row["name"]] = names
            skipped[row["name"]] = {case["name"]: case["error"] for case in row["results"] if case["status"] == "skip"}
    # The compiler entry imports LSP tests. Their paired native and Miri
    # inventory is recorded by interpreted.py outside the SDK jobs.
    additional = json.loads((logs / "interpreted.log").read_bytes())["additional"]
    compiler = additional["compiler/main.derp"]
    if not compiler or len(set(compiler)) != len(compiler) or not all(isinstance(n, str) and n for n in compiler):
        raise ValueError("invalid compiler test inventory")
    tests = {"compiler/main.derp": set(compiler)}
    for name in ("std_tests", "std_eco_tests"):
        key = f"std:{name} (asan)"
        tests[f"tests/{name}.derp"] = jobs[key] - skipped[key].keys()
    for key, names in jobs.items():
        names = names - skipped[key].keys()
        if key.startswith("pass:"):
            tests["tests/pass/" + key[5:]] = names
        elif key.startswith("stress:"):
            tests["tests/stress/" + key[7:] + ".derp"] = names
        elif key.startswith("os:"):
            tests["tests/os_examples/" + key[3:]] = names

    def passed_suites(name):
        lines = (logs / (name + ".log")).read_text().splitlines()
        suites, names = [], set()
        for line in lines:
            if re.fullmatch(r"PASS [^\s]+", line):
                test = line.removeprefix("PASS ")
                if not test or test in names:
                    raise ValueError((name, "invalid or duplicate test", test))
                names.add(test)
            elif re.fullmatch(r"\d+ passed, \d+ failed", line):
                if not names or line != f"{len(names)} passed, 0 failed":
                    raise ValueError((name, "invalid test summary", names, line))
                suites.append(names)
                names = set()
        if names or not suites:
            raise ValueError((name, "missing test summary", names))
        return suites

    for package, contract in doc["packages"].items():
        log = logs / ("installed-" + package + ".log")
        *cases, summary = [json.loads(line) for line in log.read_text().splitlines()]
        names = {case["name"] for case in cases}
        omissions = {case["name"]: case["error"] for case in cases if case["status"] == "skip"}
        if (not names or names != jobs["lib:" + package] or len(names) != len(cases)
                or omissions != skipped["lib:" + package]
                or not all(c["kind"] == "test" and c["status"] in ("pass", "skip") for c in cases)
                or summary["kind"] != "summary" or summary["failed"] or summary.get("skipped", 0) != len(omissions)
                or summary["passed"] != len(cases) - len(omissions)):
            raise ValueError(f"{package}: installed tests differ from source")
        tests[contract["test"]] = names - omissions.keys()
    for line in (logs / "sdk-fixtures.log").read_bytes().splitlines():
        fixture = json.loads(line)
        path, passed = fixture["suite"], fixture["passed"]
        if path in tests or not passed or len(set(passed)) != len(passed):
            raise ValueError(f"{path}: invalid fixture results")
        tests[path] = set(passed)
    # Follow the native and interpreted suites in tests/database/check.sh.
    suites = iter(passed_suites("database"))
    transactions = next(suites)
    if transactions != next(suites):
        raise ValueError("database: native and interpreted transactions differ")
    tests["tests/database/transactions.derp"] = transactions
    for package in ("postgres", "sql", "persistence", "workflow"):
        native, interpreted = next(suites), next(suites)
        if native != interpreted or native != jobs["lib:" + package]:
            raise ValueError(f"{package}: native, interpreted or SDK inventories differ")
        # Server-dependent tests skipped by the SDK job ran here against
        # a private cluster in both native and interpreted executions.
        tests[doc["packages"][package]["test"]].update(native)
        if package == "postgres":
            tests["tests/database/async.derp"] = next(suites)
    tests["tests/database/two_workers.derp"] = next(suites)
    if tests["tests/database/two_workers.derp"] != next(suites):
        raise ValueError("database: native and interpreted concurrent worker tests differ")
    tests["tests/database/agent.derp"] = next(suites)
    if tests["tests/database/agent.derp"] != next(suites):
        raise ValueError("database: native and interpreted agent tests differ")
    tests["tests/database/recovery.derp"] = next(suites)
    if list(suites):
        raise ValueError("database: unaccounted suites")
    for suite, passed in zip(("linux_host", "desktop", "gst_pipeline", "wayland_events", "polkit_session", "wayland_server",
                              "kms_session", "vk_shader"),
                             passed_suites("ffi"), strict=True):
        tests[f"tests/ffi/{suite}.derp"] = passed
    tests["tests/fixtures/rune/xwayland.derp"], tests["tests/fixtures/rune/client.derp"] = passed_suites("rune")
    tests["examples/derp_media_server/media_tests.derp"], = passed_suites("media-example-tests")
    return tests


executed = executed_tests(Path(sys.argv[2])) if len(sys.argv) > 2 else None
for module in doc["modules"].values():
    for item in module["symbols"]:
        roots = [(e["suite_file"], e["entry"]) for e in item["examples"] if e["test"]]
        if not roots or (executed is not None and not any(name in executed.get(file, ()) for file, name in roots)):
            raise ValueError((module["file"], item["line"], item["name"], "missing test root", roots))

for module in doc["modules"].values():
    source = Path(module["file"])
    assert not source.is_absolute() and ".." not in source.parts
    for item in module["symbols"]:
        check_locations({k: v for k, v in item.items() if k != "examples"})
        assert item["examples"], (module["file"], item["name"])
        assert all(e["matrix_check"] for e in item["examples"])

def uses(module, name):
    return next(s["examples"] for s in doc["modules"][module]["symbols"] if s["name"] == name)

# Split packages execute imported tests via the manifest test suite. Keep
# both the actual declaration location and the suite used for execution.
assert any(e["suite_file"] == "libs/http_api/http_api_tests.derp"
           and e["entry_file"].startswith("libs/http_api/tests/")
           and e["matrix_check"] == "installed-http_api"
           and e["entry"] in (home / e["entry_file"]).read_text().splitlines()[e["entry_line"] - 1]
           for m in doc["modules"].values() for s in m["symbols"] for e in s["examples"] if e["test"])

for name in ("Clock", "Logger", "Rng", "Queue", "RingQueue"):
    assert uses("std.core.effect", name)
for db in ("sqlite", "postgres"):
    assert any(e["file"].endswith("_tests.derp") for e in uses(db, "transaction"))
scopes = [i for i in doc["modules"]["std.linux.thread"]["symbols"] if i["name"] == "scoped"]
# The five displayed examples change as new direct users are added. Check
# that each declaration resolves to its own call form in an executed test.
assert len(scopes) == 2
for scope in scopes:
    method = "initial:" in scope["signature"]
    assert any(e["test"] and e["direct"] and e["operation"] == "call"
               and ("ThreadPool::" in (home / e["file"]).read_text().splitlines()[e["line"] - 1]) == method
               for e in scope["examples"])

assert any(e["operation"] == "derive" and "@derive" in (home / e["file"]).read_text().splitlines()[e["line"] - 1]
           for e in uses("std.codec.json", "Json"))
assert any(e["operation"] == "layout" and e["test"] for e in uses("wayland_protocols.wl_protocols_gen", "XdgWmBaseInterface"))
assert any(e["operation"] == "receiver" and e["test"] for e in uses("sql.pg_migrator", "PgMigrator"))
for name in ("VkHeadCanvas", "VkRingSlot"):
    assert any(e["operation"] == "binding" and e["test"] and "*" + name in (home / e["file"]).read_text().splitlines()[e["line"] - 1]
               for e in uses("vk_compositor.gpu2d_state", name))
assert any(e["operation"] == "type_argument" and e["test"] for e in uses("std.kernel.hw", "Physical"))
assert any(e["operation"] == "binding" and e["matrix_check"] == "rune"
           and "Event.Input(input)" in (home / e["file"]).read_text().splitlines()[e["line"] - 1]
           for e in uses("rune", "Input"))
for group in doc["linkage"].values():
    assert 0 < group["direct_test"] <= group["from_test"] == group["linked"] == group["total"]


def query(resource, result, profile="freestanding", allow="Alloc", mode="inout"):
    records = subprocess.check_output([
        sys.executable, home / "tools/sdk_index.py", "--query", index, "--resource", resource,
        "--result", result, "--profile", profile, "--allow", allow, "--mode", mode,
    ], timeout=15)
    return [json.loads(row) for row in records.splitlines()]


resource, result = "LinearVec[Ticket]", "Result[(),Unstored[Ticket]]"
push, = query(resource, result)
assert push["module"] == "std.alloc.vec" and push["name"] == "push"
assert push["matching_parameters"] == ["self"] and push["transfers"] == ["val"]
assert push["error_type"] == "Unstored[T]" and push["generic_parameters"][0]["accepts_linear"]
assert any(sample["test"] for sample in push["examples"])
for sample in push["examples"]:
    assert sample["entry"] in (home / sample["entry_file"]).read_text().splitlines()[sample["entry_line"] - 1]
    assert ".push(" in (home / sample["file"]).read_text().splitlines()[sample["line"] - 1]
assert not query(resource, result, allow="")
assert not query(resource, result, mode="own")
# Matching a bare payload is supported when the result fixes that variable.
payloads = query("Ticket", result, mode="own")
assert any(r["module"] == "std.alloc.vec" and r["owner"] == "LinearVec" and r["name"] == "push"
           and r["matching_parameters"] == ["val"] for r in payloads)
assert not query(resource, result, profile="no-alloc")
assert not query(resource, "Result[(),Unstored[Other]]")
nested = "RingBuf[Option[(A, B)],16]"
fixed = query(nested, "Result[(), Option[(A,B)]]", "no-alloc", "")
assert {e["name"] for e in fixed} >= {"push", "push_front"}, fixed
assert "with_front" not in {e["name"] for e in query(nested, "bool", "no-alloc", "", "in")}
assert "rune" in doc["packages"] and "sqlite" in doc["packages"]
assert all(p["errors"] and p["scenario"] and (home / p["test"]).is_file() for p in doc["packages"].values())
assert "prepare" not in doc["packages"]["rune"]
assert doc["packages"]["rune"]["dependencies"] == ["dbus", "image", "input", "unicode"]
assert doc["packages"]["pipewire"]["level"] == "resource"
period, = query("DrmMode", "u64", "no-alloc", "", "in")
assert period["name"] == "fixed_period_ns" and period["contract"]["level"] == "abi"
assert period["package"] == "drm" and period["examples"]
keymaps = query("Keymap", "Result[(), IoError]", "hosted", "Block,Ffi", "own")
assert len(keymaps) == 1 and keymaps[0]["contract"]["build"]["pkg_config"] == ["xkbcommon"]
assert not query("Keymap", "Result[(), IoError]", "freestanding", "Block,Ffi", "own")
def locks(level, resource="OrderedMutex[u32, 3]"):
    rows = subprocess.check_output([
        sys.executable, home / "tools/sdk_index.py", "--query", index, "--resource", resource,
        "--mode", "in", "--profile", "no-alloc", "--lock-level", str(level),
    ], timeout=15)
    return {entry["name"] for entry in map(json.loads, rows.splitlines()) if entry.get("owner") == "OrderedMutex" and "self" in entry["matching_parameters"]}


assert locks(3) == {"with", "try_with"}
assert not locks(2)
assert not locks(65535, "OrderedMutex[u32, 65536]")
assert locks(0, "OrderedMutex[u32, 0]") == {"with", "try_with"}
assert not locks(5, "OrderedMutex[u32, RANK]")
assert doc["specification"]["blocks"] > 0
print("SDK resource, effect, ownership, result and profile queries passed")

for phrase, expected in (("slice prefix", "slice_starts_with"), ("split once", "slice_split_once"),
                         ("parse u64", "parse_u64")):
    rows = subprocess.check_output([sys.executable, home / "tools/sdk_index.py", "--query", index,
                                    "--profile", "no-alloc", "--find", phrase], timeout=15)
    assert any(r["module"] == "std.core.text" and r["name"] == expected
               for r in map(json.loads, rows.splitlines())), phrase


def guide_query(phrase, *extra, as_json=True):
    cmd = [sys.executable, home / "tools/sdk_index.py", "--query", index, "--guide", phrase, *extra]
    if as_json:
        cmd.append("--json")
    out = subprocess.check_output(cmd, text=True, timeout=15)
    return json.loads(out) if as_json else out


guided = guide_query("LinearVec.push", "--profile", "freestanding", "--allow", "Alloc")
assert guided["schema"] == 1 and guided["query"] == "LinearVec.push"
assert guided["results"] and guided["results"][0]["module"] == "std.alloc.vec"
assert guided["results"][0]["owner"] == "LinearVec" and guided["results"][0]["name"] == "push"
assert guided["results"][0]["import"] == "import std.alloc.vec.{LinearVec};"
assert not guide_query("LinearVec.push", "--allow", "")["results"]
assert not guide_query("LinearVec.push", "--profile", "no-alloc")["results"]
# --mode works in --guide without --resource.
own_push = guide_query("LinearVec.push", "--mode", "own", "--profile", "freestanding", "--allow", "Alloc")
assert own_push["results"] and own_push["results"][0]["matching_parameters"] == ["val"]
inout_push = guide_query("LinearVec.push", "--mode", "inout", "--profile", "freestanding", "--allow", "Alloc")
assert inout_push["results"] and inout_push["results"][0]["matching_parameters"] == ["self"]
assert not guide_query("LinearVec.push", "--mode", "in", "--profile", "freestanding", "--allow", "Alloc")["results"]
# Exact match ranks ahead of prefix/partial matches and task-word matches.
exact_parse = guide_query("parse_u64", "--profile", "no-alloc")
assert exact_parse["results"] and exact_parse["results"][0]["module"] == "std.core.text"
assert exact_parse["results"][0]["name"] == "parse_u64"
ranked_push = guide_query("push", "--profile", "no-alloc", "--allow", "")
names = [r["name"] for r in ranked_push["results"]]
assert "push" in names and "push_front" in names and names.index("push") < names.index("push_front")
partial = guide_query("starts_with", "--profile", "no-alloc")
assert any(r["module"] == "std.core.text" and r["name"] == "slice_starts_with" for r in partial["results"])
task_match = guide_query("slice prefix", "--profile", "no-alloc")
assert any(r["module"] == "std.core.text" and r["name"] == "slice_starts_with" for r in task_match["results"])
limited = guide_query("push", "--limit", "1")
assert len(limited["results"]) == 1
text_out = guide_query("LinearVec.push", "--profile", "freestanding", "--allow", "Alloc", "--limit", "1", as_json=False)
assert "import std.alloc.vec.{LinearVec};" in text_out
assert "signature:" in text_out and "push(" in text_out
assert "effects: Alloc" in text_out
pure_text = guide_query("parse_u64", "--profile", "no-alloc", "--allow", "", "--limit", "1", as_json=False)
assert "import std.core.text.{parse_u64};" in pure_text and "effects: none" in pure_text
mode_guard = subprocess.run([sys.executable, home / "tools/sdk_index.py", "--query", index, "--mode", "own"],
                            capture_output=True, text=True, timeout=15)
assert mode_guard.returncode != 0

with tempfile.TemporaryDirectory() as work:
    draft = Path(work) / "draft.derp"
    draft.write_text("""// fn parse_u64()
/* /* nested */ fn slice_eq() */
impl Item { fn slice_ends_with(self) {} }
fn local() { let s = "fn slice_split_once("; }
pub fn slice_starts_with(""")
    rows = subprocess.check_output([sys.executable, home / "tools/sdk_index.py", "--query", index,
                                    "--profile", "no-alloc", "--suggest", draft], timeout=15)
    assert [(r["module"], r["name"]) for r in map(json.loads, rows.splitlines())] == [
        ("std.core.text", "slice_starts_with")]

    libs = Path(work) / "libs"
    packages = Path(work) / "packages"
    for name in ("app", "dep"):
        local = libs / name
        local.mkdir(parents=True)
        manifest = f'[package]\nname = "{name}"\nversion = "1.0.0"\n'
        (local / "derp.toml").write_text(manifest)
    (libs / "app/main.derp").write_text("fn local() {}")
    installed = packages / "app/1.0.0"
    installed.mkdir(parents=True)
    (installed / "derp.toml").write_text((libs / "dep/derp.toml").read_text())
    (installed / "main.derp").write_text("fn stale() {}")
    (installed / "orphan.derp").touch()
    check = subprocess.run([sys.executable, home / "tools/sdk_index.py", "--sources", work,
                            "--compare-installed", packages], capture_output=True, timeout=15)
    assert check.returncode == 1, check
    assert {r["package"]: r["differences"] for r in map(json.loads, check.stdout.splitlines())} == {
        "app": ["derp.toml", "main.derp", "orphan.derp"], "dep": ["missing package"]}
