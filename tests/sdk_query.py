"""Probe the published SDK index through the command an agent uses."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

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
assert len(scopes) == 2 and all(any(e["file"].endswith("w2c_workers.derp") for e in i["examples"]) for i in scopes)

assert any(e["operation"] == "derive" and "@derive" in (home / e["file"]).read_text().splitlines()[e["line"] - 1]
           for e in uses("std.codec.json", "Json"))
assert any(e["operation"] == "type_argument" and e["test"] for e in uses("std.kernel.hw", "Physical"))
assert any(e["operation"] == "binding" and e["matrix_check"] == "rune"
           and "Event.Input(input)" in (home / e["file"]).read_text().splitlines()[e["line"] - 1]
           for e in uses("rune", "Input"))
for path, digest in doc["example_versions"].items():
    assert digest == "sha256:" + hashlib.sha256((home / path).read_bytes()).hexdigest()
for group in doc["linkage"].values():
    assert 0 < group["direct_test"] <= group["from_test"] <= group["linked"] <= group["total"]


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
assert doc["packages"]["rune"]["dependencies"] == ["dbus", "image", "input", "unicode", "wayland"]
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
