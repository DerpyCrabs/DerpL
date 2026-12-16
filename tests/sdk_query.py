"""Probe the published SDK index through the command an agent uses."""
import hashlib
import json
import re
from pathlib import Path
import subprocess
import sys
import tempfile

home = Path(__file__).resolve().parents[1]
index = Path(sys.argv[1])
doc = json.loads(index.read_bytes())
assert doc["schema"] == 6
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
    jobs = {}
    for line in (logs / "sdk.log").read_bytes().splitlines():
        row = json.loads(line)
        if row["kind"] == "job" and row["status"] == "pass" and row.get("tests"):
            names = set(row["tests"])
            if row["name"] in jobs or len(names) != len(row["tests"]) or "" in names:
                raise ValueError(("invalid job or test names", row))
            jobs[row["name"]] = names
    tests = {}
    for name in ("std_tests", "std_eco_tests"):
        tests[f"tests/{name}.derp"] = jobs[f"std:{name} (asan)"]
    for key, names in jobs.items():
        if key.startswith("pass:"):
            tests["tests/pass/" + key[5:]] = names
        elif key.startswith("os:"):
            tests["tests/os_examples/" + key[3:]] = names

    def passed_suites(name):
        lines = (logs / (name + ".log")).read_text().splitlines()
        suites, names = [], set()
        for line in lines:
            if line.startswith("PASS "):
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
        names, = passed_suites("installed-" + package)
        if not names or names != jobs["lib:" + package]:
            raise ValueError(f"{package}: installed tests differ from source")
        tests[contract["test"]] = names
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
        if package == "postgres":
            tests["tests/database/async.derp"] = next(suites)
    tests["tests/database/two_workers.derp"] = next(suites)
    if tests["tests/database/two_workers.derp"] != next(suites):
        raise ValueError("database: native and interpreted concurrent worker tests differ")
    tests["tests/database/agent.derp"] = next(suites)
    if tests["tests/database/agent.derp"] != next(suites):
        raise ValueError("database: native and interpreted agent tests differ")
    if list(suites):
        raise ValueError("database: unaccounted suites")
    tests["examples/derp_media_server/media_tests.derp"], = passed_suites("media-example-tests")
    return tests


executed = executed_tests(Path(sys.argv[2])) if len(sys.argv) > 2 else None
for module in doc["modules"].values():
    for item in module["symbols"]:
        roots = [(e["entry_file"], e["entry"]) for e in item["examples"] if e["test"]]
        if not roots or (executed is not None and not any(name in executed.get(file, ()) for file, name in roots)):
            raise ValueError((module["file"], item["line"], item["name"], "missing test root", roots))

for module in doc["modules"].values():
    source = Path(module["file"])
    assert not source.is_absolute() and ".." not in source.parts
    assert hashlib.sha256((home / source).read_bytes()).hexdigest() == module["sha256"]
    for item in module["symbols"]:
        check_locations({k: v for k, v in item.items() if k != "examples"})
        assert item["examples"], (module["file"], item["name"])
        assert all(e["matrix_check"] for e in item["examples"])

def uses(module, name):
    return next(s["examples"] for s in doc["modules"][module]["symbols"] if s["name"] == name)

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
assert any(e["operation"] == "type_argument" and e["test"] for e in uses("std.kernel.hw", "Physical"))
assert any(e["operation"] == "binding" and e["matrix_check"] == "rune"
           and "Event.Input(input)" in (home / e["file"]).read_text().splitlines()[e["line"] - 1]
           for e in uses("rune", "Input"))
for path, digest in doc["example_versions"].items():
    assert digest == "sha256:" + hashlib.sha256((home / path).read_bytes()).hexdigest()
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
assert push["source_version"] == "sha256:" + hashlib.sha256((home / push["file"]).read_bytes()).hexdigest()
for sample in push["examples"]:
    for key in ("file", "entry_file"):
        assert push["example_versions"][sample[key]] == doc["example_versions"][sample[key]]
    assert sample["entry"] in (home / sample["entry_file"]).read_text().splitlines()[sample["entry_line"] - 1]
    assert ".push(" in (home / sample["file"]).read_text().splitlines()[sample["line"] - 1]
assert not query(resource, result, allow="")
assert not query(resource, result, mode="own")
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
