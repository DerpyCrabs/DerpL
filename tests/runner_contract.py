"""Exercise the installed compiler/runner pair against isolated consumer projects."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[1]
derp = Path(sys.argv[1] if len(sys.argv) > 1 else os.getenv("DERP", root / "bin/derp")).resolve()
env = os.environ.copy()
env.setdefault("DERP_STD_DIR", str(root / "std"))
env.pop("DERP_TARGET_DIR", None)


def invoke(*args, code=0):
    run = subprocess.run([derp, "test", *args, "--json"], cwd=project, env=env,
                         capture_output=True, text=True, timeout=30)
    assert run.returncode == code, run
    rows = [json.loads(line) for line in run.stdout.splitlines()]
    assert all(r["schema"] == 1 for r in rows), run
    return rows


def listing(*args):
    rows = invoke(*args, "--list")
    assert all(r["kind"] == "job" and "status" not in r for r in rows), rows
    return [r["name"] for r in rows]


def execute(*args, failed=0, skipped=0):
    *jobs, summary = invoke(*args, code=int(bool(failed)))
    assert jobs and summary["kind"] == "summary", (jobs, summary)
    assert summary["passed"] == len(jobs) - failed and summary["failed"] == failed, summary
    assert summary["skipped_tests"] == skipped, summary
    assert len({j["artifacts"] for j in jobs}) == len(jobs), jobs
    for job in jobs:
        assert job["kind"] == "job" and job["duration_ms"] >= 0, job
        assert json.loads((Path(job["artifacts"]) / "result.json").read_text()) == job
    return jobs


with tempfile.TemporaryDirectory(prefix="derp-runner-") as directory:
    project = Path(directory)
    tests = project / "tests"
    tests.mkdir()
    (tests / "z.derp").write_text('@test fn last() {}')
    (tests / "a.derp").write_text('''
@test fn basic() {}
@test fn basic_extra() {}
@test fn missing() { test_skip("requires device"); return; }
''')
    assert listing(".") == ["local:a.derp", "local:z.derp"]
    single, = execute(".", "--exact", "local:a.derp::basic")
    assert single["tests"] == ["basic"], single
    binary, = (project / "target/derp_cache").glob("*.bin")
    cold = binary.stat()
    group, = execute(".", "--filter", "a.derp::basic")
    assert group["tests"] == ["basic", "basic_extra"], group
    assert list(binary.parent.glob("*.bin")) == [binary]
    assert binary.stat().st_ino == cold.st_ino and binary.stat().st_mtime_ns == cold.st_mtime_ns
    pair, = execute(".", "--exact", "local:a.derp", "--engine", "native,miri", skipped=1)
    assert pair["engines"] == ["native", "miri"], pair
    assert pair["tests"] == ["basic", "basic_extra", "missing"], pair
    assert [r["status"] for r in pair["results"]] == ["pass", "pass", "skip"], pair
    assert pair["results"][2]["error"] == "requires device"
    miri = (Path(pair["artifacts"]) / "miri/stdout.log").read_text().splitlines()
    assert [json.loads(line)["kind"] for line in miri] == ["miri"] * 3 + ["summary"]

    members = ["util", "packages/service"]
    workspace = project / "workspace"
    workspace.mkdir()
    (workspace / "derp.toml").write_text("[workspace]\nmembers = " + json.dumps(members))
    for member in members:
        folder = workspace / member
        folder.mkdir(parents=True)
        (folder / "main.derp").write_text("pub fn main() {}")
        (folder / "suite.derp").write_text(f"@test fn test_{folder.name}() {{}}")
        (folder / "derp.toml").write_text(f'''
[package]
name = "{folder.name}"
version = "0.1.0"
entry = "main.derp"
test = "suite.derp"
''')
    assert listing(workspace, "--workspace") == members
    jobs = execute(workspace, "--workspace", "-j", "2")
    assert {j["name"]: j["tests"] for j in jobs} == {
        "util": ["test_util"], "packages/service": ["test_service"]}

    plan = project / "tests.toml"
    plan.write_text('''
[tests.unit]
entry = "tests/a.derp"
tags = ["fast"]
[tests.device]
entry = "tests/z.derp"
manual = true
tags = ["hardware"]
''')
    assert listing(".") == ["unit"]
    automatic, manual = invoke("--list-all", "--plan", plan)
    assert not automatic["manual"] and automatic["test_entry"] == "tests/a.derp"
    assert manual["manual"] and manual["test_entry"] == "tests/z.derp"
    assert not manual["custom_context"] and manual["flags"] == []
    assert listing("--tag", "fast") == ["unit"]
    assert listing("--tag", "hardware") == ["device"]
    assert listing("--filter", "dev") == []
    assert listing("--exact", "dev") == []
    device, = execute("--plan", plan, "--exact", "device::last")
    assert device["tests"] == ["last"], device
    env["DERP_TARGET_DIR"] = str(project / "configured")
    selected, = execute("--plan", plan, "--exact", "device::last", "--sanitize")
    assert selected["tests"] == ["last"]
    assert len(list((project / "configured/derp_cache").glob("*.bin"))) == 1
    nested = project / "nested"
    nested.mkdir()
    (nested / "tests.toml").write_text('[tests.probe]\nentry = "probe.derp"\nsanitize = true')
    (nested / "probe.derp").write_text("@test fn probe() {}")
    probe, = execute("--plan", nested / "tests.toml", "--target-dir", "override")
    assert probe["tests"] == ["probe"]
    assert len(list((project / "override").glob("*.bin"))) == 1
    assert not (nested / "override").exists()
    subprocess.run([derp, "clean"], cwd=project, env=env, check=True, timeout=5)
    assert not (project / "configured/derp_cache").exists()
    assert binary.exists() and (project / "override").exists()
    del env["DERP_TARGET_DIR"]

    (tests / "broken.derp").write_text("""
@test fn first() { assert(false); }
@test fn later() {}
@test fn unavailable() { test_skip("requires Redis"); return; }
""")
    plan.write_text('[tests.broken]\nentry = "tests/broken.derp"')
    broken, = execute("--plan", plan, failed=1, skipped=1)
    assert broken["tests"] == ["first", "later", "unavailable"], broken
    assert [r["status"] for r in broken["results"]] == ["fail", "pass", "skip"], broken
    assert "assertion failed" in broken["results"][0]["error"], broken
    (tests / "broken.derp").unlink()

    plan.write_text('''
[tests.stable]
command = ["true"]
[tests.repair]
command = ["test", "-f", "ready"]
''')
    initial = execute("--plan", plan, failed=1)
    assert {j["name"]: j["status"] for j in initial} == {"stable": "pass", "repair": "fail"}
    assert listing("--failed") == ["repair"]
    (project / "ready").touch()
    repaired, = execute("--failed")
    assert repaired["name"] == "repair" and repaired["status"] == "pass"
    assert listing("--failed") == []

    plan.write_text('''
[tests.seed]
command = ["sh", "-ec", 'printf "%s/%s" "$DERP_TEST_SEED" "$EXTRA" > "$DERP_TEST_ARTIFACTS/observed"']
env = ["EXTRA=x=y"]
''')
    jobs = execute("--repeat", "3", "--seed", "137")
    assert [j["attempt"] for j in jobs] == [1, 2, 3], jobs
    for job in jobs:
        assert job["seed"] == 137
        assert (Path(job["artifacts"]) / "observed").read_text() == "137/x=y"

    # The two device jobs must never overlap. A third, unrelated job must
    # run concurrently to release the first one, even with just two slots.
    (project / "resource.py").write_text('''
from pathlib import Path
import sys
import time

device, gate = Path("device"), Path("gate")
def wait_for(path):
    until = time.monotonic() + 4
    while not path.exists():
        assert time.monotonic() < until, path
        time.sleep(0.01)

if sys.argv[1] == "free":
    wait_for(device)
    gate.touch()
else:
    device.mkdir()
    try:
        wait_for(gate)
    finally:
        device.rmdir()
''')
    plan.write_text('''
[tests.left]
resource = "device"
command = ["python3", "resource.py", "left"]
[tests.right]
resource = "device"
command = ["python3", "resource.py", "right"]
[tests.other]
command = ["python3", "resource.py", "free"]
''')
    assert len(execute("--jobs", "2")) == 3
    assert (project / "gate").exists() and not (project / "device").exists()

    plan.write_text('''
[tests.stall]
command = ["sh", "-c", 'echo "$DERP_TEST_TMP" > scratch; touch "$DERP_TEST_TMP/data"; echo $$ > parent; sleep 15 & echo $! > child; wait']
timeout_ms = 500
''')
    expired, = execute("--plan", plan, failed=1)
    assert expired["status"] == "timeout" and "500" in expired["error"], expired
    assert not Path((project / "scratch").read_text().strip()).exists()
    for name in ("parent", "child"):
        pid = int((project / name).read_text())
        deadline = time.monotonic() + 2
        while Path(f"/proc/{pid}").exists():
            assert time.monotonic() < deadline, f"unreaped {name} {pid}"
            time.sleep(0.01)

    plan.write_text('''
[tests.foreign]
command = ["cat", "events"]
report = "test"
''')
    events = project / "events"
    row = '{"schema":1,"kind":"test","name":"smoke","status":"pass"}'
    end = '{"schema":1,"kind":"summary","passed":1,"failed":0}'
    events.write_text(f"{row}\n{end}\n")
    foreign, = execute("--plan", plan)
    assert foreign["tests"] == ["smoke"] and foreign["results"] == [json.loads(row)]
    for bad in ("", row, row + "\n" + row + "\n" + end, end + "\n" + row,
                row + "\n" + end.replace('"passed":1', '"passed":0'),
                row.replace('"schema":1', '"schema":2,"schema":1') + "\n" + end):
        events.write_text(bad)
        rejected, = execute("--plan", plan, failed=1)
        assert "results" not in rejected and "tests" not in rejected
        assert rejected["status"] == "fail" and "invalid test report" in rejected["error"]

    plan.write_text('[tests.unit]\ninclude = "tests/*.derp"\nexclude = ["tests/z.derp"]')
    assert listing("--plan", plan) == ["unit:a.derp"]
    for invalid in ('entry = "tests/a.derp"\nexclude = []',
                    'include = "tests/*.derp"\nexclude = ["missing.derp"]',
                    'command = []', 'command = ["true"]\ntimeout_ms = 0',
                    'command = ["true"]\nentry = "tests/a.derp"',
                    'entry = "tests/a.derp"\nengines = ["bogus"]',
                    'entry = "tests/a.derp"\nunknown = true',
                    'include = "tests/missing*.derp"',
                    'command = ["true"]\nenv = ["invalid"]'):
        plan.write_text("[tests.bad]\n" + invalid)
        invoke("--plan", plan, "--list", code=2)

    plan.write_text('[tests.external]\ncommand = ["touch", "ran"]')
    external, = invoke("--list-all")
    assert external["test_entry"] is None and "touch" not in json.dumps(external)
    assert not (project / "ran").exists()
    invoke("--plan", plan, "--exact", "external::invalid", code=2)
    assert not (project / "ran").exists()

print("runner contract passed")
