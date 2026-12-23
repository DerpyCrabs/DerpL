"""Exercise the compiler, test runner and actual test binaries together."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


derp = Path(sys.argv[1]).resolve()
root = Path(__file__).resolve().parents[1]


def run(*args, expected=0):
    p = subprocess.run([derp, *args], text=True, capture_output=True, timeout=60)
    assert p.returncode == expected, (args, p.returncode, p.stdout[-1200:], p.stderr[-1200:])
    return p


def inventory(*args):
    result = run(*args, "--list", "--json")
    rows = [json.loads(line) for line in result.stdout.splitlines()]
    names = [row["name"] for row in rows if row["kind"] in {"test", "miri"}]
    assert len(set(names)) == len(names), rows
    return set(names)


def query(symbol, option="tests"):
    data = json.loads(run("inspect", symbol, "--" + option).stdout)
    assert data["symbol"] == symbol and data["schema"] == 1
    return {entry["name"] for entry in data[option]}


def git(*args):
    subprocess.run(["git", *args], check=True, capture_output=True)


def project(*args, expected=0):
    p = subprocess.run([sys.executable, root / "tools/query_project.py", *args],
                       text=True, capture_output=True, timeout=60)
    assert p.returncode == expected, (args, p.stderr, p.stdout[-500:])
    return json.loads(p.stdout) if not expected else p.stderr


def folded_bounds():
    Path("derp.toml").write_text('[package]\nname="app"\nentry="app.derp"\ntest="suite.derp"\n')
    Path("app.derp").write_text("fn main() {}\n")
    Path("capacity.derp").write_text("pub const N: usize = 8usize;\npub fn unrelated_size() -> usize { return 1usize; }\n")
    Path("suite.derp").write_text("""
import capacity.{N as LIMIT, unrelated_size};
struct Frame { bytes: [u8; LIMIT] }
@test fn repeated() can(Panic) { let a = [0u8; LIMIT]; assert(a.len() == 4usize); }
@test fn annotation() can(Panic) { assert(size_of::[[u8; LIMIT]]() == 4usize); }
@test fn layout() can(Panic) { assert(size_of::[Frame]() == 4usize); }
@test fn other() can(Panic) { assert(unrelated_size() == 1usize); }
@test fn control() can(Panic) { assert(true); }
""")
    # A live function in the changed module must not hide a missing constant
    # edge by selecting just one passing test.
    broken = {"repeated", "annotation", "layout"}
    assert query("N") == broken, query("N")
    assert {"repeated", "annotation"} <= query("N", "callers")
    for mode in [("test",), ("miri", "--test")]:
        assert inventory(*mode, "--affected", "capacity.derp") == broken | {"other"}
    rows = run("test", "--affected", "capacity.derp", "--json", expected=1).stdout.splitlines()
    assert {r["name"] for r in map(json.loads, rows) if r.get("status") == "fail"} == broken


def generic_bounds():
    Path("derp.toml").write_text('[package]\nname="app"\nentry="app.derp"\ntest="suite.derp"\n')
    Path("app.derp").write_text("fn main() {}\n")
    Path("contract.derp").write_text("pub interface Measure { fn value(self) -> u32; }\n")
    Path("suite.derp").write_text("""
import contract.{Measure};
struct Sample { n: u32 }
impl Measure for Sample { fn value(self) -> u32 { return self.n; } }
fn tag[T: Measure](sample: T) -> u32 { return 7u32; }
@test fn constrained() can(Panic) { assert(tag::[Sample](Sample { n: 1u32 }) == 7u32); }
@test fn unrelated() can(Panic) { assert(3u32 == 3u32); }
""")
    assert inventory("test", "--affected", "contract.derp") == {"constrained"}
    rows = [json.loads(s) for s in run("inspect", "suite.derp", "--calls").stdout.splitlines()]
    assert any(r["file"].endswith("contract.derp") and r["operation"] == "interface"
               for r in rows), rows


def cyclic_reexports():
    # Loading facade first visits cycle before the re-export targets have
    # been linked. The opposite order must produce the same valid program.
    Path("derp.toml").write_text('[package]\nname="app"\nentry="app.derp"\ntest="suite.derp"\n')
    Path("app.derp").write_text("fn main() {}\n")
    Path("impl_value.derp").write_text("pub fn value() -> u32 { return 12u32; }\n")
    Path("api.derp").write_text("pub import impl_value.{value as current};\n")
    Path("facade.derp").write_text("""\
import cycle.{get};
pub import api.{current as version};
@test fn local() can(Panic) { assert(get() == 12u32); }
""")
    Path("cycle.derp").write_text("""\
import facade.{version as public_version};
pub fn get() -> u32 { return public_version(); }
""")
    for imports in ("import facade; import cycle.{get};", "import cycle.{get}; import facade;"):
        Path("suite.derp").write_text(imports + """
@test fn external() can(Panic) { assert(get() == 12u32); }
@test fn control() can(Panic) { assert(7u32 == 7u32); }
""")
        expected = {"local", "external"}
        assert inventory("test", "--affected", "facade.derp") == expected
        assert inventory("test", "--affected", "api.derp") == expected
        assert query("value") == expected
    run("test", "--affected", "facade.derp")
    index = Path(".build/cycle.json")
    index.parent.mkdir(exist_ok=True)
    assert project("index", ".", "--derp", derp, "-o", index)["complete"]
    affected = project("impacted-tests", index, "facade.derp")
    assert set(affected["impacted_tests"]) == {"facade.derp::local", "suite.derp::external"}, affected


def nested_package():
    """A local change cannot hide a change to a sibling path dependency."""
    git("init", "--quiet")
    Path(".gitignore").write_text("target/\n")
    shared = Path("shared")
    shared.mkdir()
    (shared / "derp.toml").write_text('[package]\nname="shared"\nentry="lib.derp"\n')
    dep = shared / "lib.derp"
    dep.write_text("pub fn external() -> u32 { return 1u32; }\n")
    pkg = Path("nested app")
    pkg.mkdir()
    (pkg / "derp.toml").write_text(
        '[package]\nname="app"\nentry="app.derp"\ntest="suite.derp"\n'
        '[dependencies]\nshared = { path = "../shared" }\n')
    (pkg / "app.derp").write_text("fn main() {}\n")
    (pkg / "suite.derp").write_text("""\
import local.{local_value};
import shared.{external};
import unused;
@test fn local_case() can(Panic) { assert(local_value() == 1u32); }
@test fn sibling_case() can(Panic) { assert(external() == 1u32); }
@test fn sentinel() { assert(true); }
""")
    local = pkg / "local.derp"
    local.write_text("pub fn local_value() -> u32 { return 1u32; }\n")
    unused = pkg / "unused.derp"
    unused.write_text("pub fn idle() -> u32 { return 0u32; }\n")
    git("add", ".")
    git("-c", "user.email=tests@localhost", "-c", "user.name=DerpL",
        "-c", "commit.gpgsign=false", "commit", "-qm", "base")
    local.write_text(local.read_text() + "// edit\n")
    assert inventory("test", pkg, "--affected") == {"local_case"}
    dep.write_text(dep.read_text().replace("1u32", "2u32"))
    git("add", str(dep))
    for engine in (("test",), ("miri", "--test")):
        selected = inventory(*engine, pkg, "--affected")
        assert selected == {"local_case", "sibling_case"}, selected
        # A known module without a proven test path forces the full suite,
        # including when a second changed file does have a test path.
        selected = inventory(*engine, pkg, "--affected", local, unused)
        assert selected == {"local_case", "sibling_case", "sentinel"}, selected
    result = run("test", pkg, "--affected", "--json", expected=1)
    failures = [r["name"] for r in map(json.loads, result.stdout.splitlines()) if r.get("status") == "fail"]
    assert failures == ["sibling_case"], failures
    # A staged edit and its unstaged reversal cancel out in "git diff HEAD".
    # Both sides of the index still count as changes.
    dep.write_text(dep.read_text().replace("2u32", "1u32"))
    assert inventory("test", pkg, "--affected") == {"local_case", "sibling_case"}
    # Whitespace, including an embedded newline, is part of the untracked path.
    (shared / "extra\nfile.derp").write_text("")
    assert inventory("test", pkg, "--affected") == {"local_case", "sibling_case", "sentinel"}


def planned_package():
    # A package manifest alone misses independent suites in tests.toml.
    # Use the actual runner for flags, patterns, negative and manual jobs.
    Path("derp.toml").write_text('[package]\nname="app"\nentry="app.derp"\n')
    Path("app.derp").write_text("@test fn control() {}\n")
    for folder in ("cases", "shared", "negative"):
        Path(folder).mkdir()
    Path("shared/value.derp").write_text("pub fn value() -> u32 { return 12u32; }\n")
    for name in ("unit", "manual"):
        Path(f"cases/{name}.derp").write_text(
            f"import value.{{value}};\n@test fn {name}() can(Panic) {{ assert(value() == 12u32); }}\n")
    Path("negative/derp.toml").write_text('[package]\nname="broken"\nentry="invalid.derp"\n')
    Path("negative/invalid.derp").write_text("// expect-error: DL2001\nfn main() { no_such_function(); }\n")
    plan = Path("tests.toml")
    plan.write_text("""\
[tests.unit]
include = "cases/*.derp"
exclude = ["cases/manual.derp"]
flags = ["-I", "shared"]
engines = ["native", "miri"]
[tests.hardware]
entry = "cases/manual.derp"
flags = ["-I", "shared"]
manual = true
[tests.negative]
kind = "compile-fail"
entry = "negative/invalid.derp"
[tests.driver]
command = ["touch", "ran"]
env = ["TEST=fixture-private-value"]
""")
    index = Path("checked.json")
    assert project("index", ".", "--derp", derp, "-o", index)["complete"]
    assert not Path("ran").exists() and "fixture-private-value" not in index.read_text()
    expected = ["cases/manual.derp::manual", "cases/unit.derp::unit"]
    result = project("impacted-tests", index, "shared/value.derp")
    assert not result["fallback"] and result["impacted_tests"] == expected, result
    assert [j["name"] for j in result["other_jobs"]] == ["negative", "driver"]
    assert json.loads(index.read_text())["negative_packages"]["negative/derp.toml"]["name"] == "negative"
    assert project("refs", index, "value")["covering_tests"] == expected
    assert "omit entries" in project("index", ".", "--derp", derp, "-o", index, "--max-files", "2", expected=1)
    added = Path("cases/late.derp")
    added.write_text("@test fn late() {}\n")
    assert "entries changed" in project("impacted-tests", index, "shared/value.derp", expected=1)
    added.unlink()
    plan.write_text(plan.read_text().replace('manual = true', 'manual = true\nenv = ["NAME=fixture-private-value"]'))
    assert not project("index", ".", "--derp", derp, "-o", index)["complete"]
    assert "fixture-private-value" not in index.read_text()
    fallback = project("impacted-tests", index, "shared/value.derp")
    assert fallback["fallback"] and fallback["impacted_tests"] == ["app.derp::control", *expected]
    plan.write_text(plan.read_text().replace('"-I", "shared"', '"--write-lock"'))
    assert "cannot safely index" in project("index", ".", "--derp", derp, "-o", index, expected=1)
    assert not Path("derp.lock").exists() and not Path("ran").exists()


def exercise():
    Path("derp.toml").write_text('[package]\nname="app"\nentry="app.derp"\ntest="suite.derp"\n')
    Path("app.derp").write_text("fn main() -> i32 { return 0; }\n")
    Path("suite.derp").write_text("""\
import leaf.{through};
import other;
fn private_user() -> i32 { return through(); }
@test fn first() can(Panic) { assert(private_user() == 42i32); }
@test fn second() can(Panic) { assert(private_user() == 42i32); }
@test fn control() can(Panic) { assert(7u32 == 7u32); }
""")
    Path("other.derp").write_text("""\
import leaf.{through};
@test fn imported() can(Panic) { assert(through() == 42i32); }
""")
    leaf = Path("leaf.derp")
    leaf.write_text("""\
fn twice[T](x: T) -> T { return x; }
fn original(v: i32) -> i32 { return v + 1i32; }
fn apply(cb: fn(i32) -> i32) -> i32 { return cb(41i32); }
pub fn through() -> i32 { return twice::[i32](apply(original)); }
""")
    git("init", "--quiet")
    git("add", ".")
    git("-c", "user.email=tests@localhost", "-c", "user.name=DerpL",
        "-c", "commit.gpgsign=false", "commit", "-qm", "initial")
    hit = {"first", "second", "imported"}
    full = hit | {"control"}
    assert inventory("test") == full
    assert inventory("test", "--affected", "./leaf.derp", str(leaf.resolve())) == hit
    assert inventory("miri", "--test", "--affected", "leaf.derp") == hit
    assert query("original") == query("twice") == query("through") == hit
    assert query("private_user", "callers") == {"first", "second"}
    assert query("original", "callers") == {"apply", "through"}
    graph = json.loads(run("inspect", "derp.toml", "--graph").stdout)
    assert graph["complete"]
    assert {"indirect", "specialization", "function_value"} <= {e["operation"] for e in graph["edges"]}
    assert any(n["test"] and graph["modules"][n["module"]]["file"].endswith("/other.derp")
               for n in graph["nodes"])
    index = Path(".build/project.json")
    index.parent.mkdir(exist_ok=True)
    assert project("index", ".", "--derp", derp, "-o", index)["complete"]
    expected = ["other.derp::imported", "suite.derp::first", "suite.derp::second"]
    for symbol in ("original", "twice", "through"):
        refs = project("refs", index, symbol)
        assert refs["covering_tests"] == expected and len(refs["declarations"]) == 1, refs
    precise = project("impacted-tests", index, leaf, leaf.resolve())
    assert not precise["fallback"] and precise["impacted_tests"] == expected, precise
    fallback = project("impacted-tests", index, leaf, "outside.derp")
    assert fallback["fallback"] and len(fallback["impacted_tests"]) == 4, fallback
    run("inspect", "missing", "--tests", expected=1)
    run("test", "--affected", "--exact", "control", expected=2)
    assert inventory("test", "--affected", "missing.derp") == full
    assert inventory("test", "derp.toml", "--affected", "derp.toml") == full
    plan = Path("tests.toml")
    plan.write_text('[tests.affected]\nentry = "derp.toml"\nengines = ["native", "miri"]\n')
    planned = run("test", "--affected", "leaf.derp", "--json")
    jobs = [json.loads(row) for row in planned.stdout.splitlines()]
    assert jobs[-1]["passed"] == 1 and jobs[0]["engines"] == ["native", "miri"], jobs
    assert set(jobs[0]["tests"]) == hit and len(jobs[0]["tests"]) == len(hit), jobs
    plan.unlink()
    leaf.write_text(leaf.read_text().replace("+ 1i32", "+ 2i32"))
    assert "changed" in project("impacted-tests", index, leaf, expected=1)
    assert inventory("test", "--affected") == hit
    git("add", "leaf.derp")
    rows = [json.loads(line) for line in run("test", "--affected", "--json", expected=1).stdout.splitlines()]
    assert {r["name"] for r in rows if r.get("status") == "fail"} == hit
    assert rows[-1]["failed"] == 3 and rows[-1]["passed"] == 0
    Path("unknown file.derp").write_text("")
    assert inventory("test", "--affected") == full
    leaf.write_text(leaf.read_text().replace("+ 2i32", "+ 1i32"))
    Path("suite.derp").write_text(Path("suite.derp").read_text() + """
@test fn opaque() {
    let cb = trust(Transmute) { transmute::[fn()](0usize) };
    cb();
}
""")
    # Never execute the opaque target. The listing must include the control.
    assert inventory("test", "--affected", "leaf.derp") == full | {"opaque"}
    assert not json.loads(run("inspect", "--graph").stdout)["complete"]
    assert json.loads(run("inspect", "through", "--tests").stdout)["fallback"]
    assert not project("index", ".", "--derp", derp, "-o", index)["complete"]
    opaque = project("impacted-tests", index, leaf)
    assert opaque["fallback"] and len(opaque["impacted_tests"]) == 5, opaque
    index.write_text('{"schema":3,')
    assert "query_project" in project("impacted-tests", index, leaf, expected=1)

    def checked_tests(file, symbol):
        data = json.loads(run("inspect", root / "tests/pass" / file, "--tests", symbol).stdout)
        assert data["complete"], data
        return {case["name"] for case in data["tests"]}

    assert checked_tests("derive_dispose.derp", "Dispose") == {"order_and_context", "optional_owners"}
    assert checked_tests("global_fn_pointers.derp", "increment") == {"call_global_hooks"}


with tempfile.TemporaryDirectory() as work:
    os.chdir(work)
    os.environ["DERP_TARGET_DIR"] = str(Path(work) / ".build")
    Path(".gitignore").write_text(".build/\ntarget/\n")
    exercise()
    Path("reexports").mkdir()
    os.chdir("reexports")
    cyclic_reexports()
    Path("bounds").mkdir()
    os.chdir("bounds")
    generic_bounds()
    Path("lengths").mkdir()
    os.chdir("lengths")
    folded_bounds()
    Path("nested").mkdir()
    os.chdir("nested")
    nested_package()
    Path("planned").mkdir()
    os.chdir("planned")
    planned_package()
print("Verified reverse graph, affected tests, imported tests, Git discovery and fallback")
