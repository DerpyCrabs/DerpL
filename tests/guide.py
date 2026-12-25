"""Use the installed command outside a project, including diagnostic repairs."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
derp = Path(sys.argv[1] if len(sys.argv) > 1 else root / "bin/derp").resolve()


def run(*args, expected=0):
    p = subprocess.run([derp, *args], cwd=work, env=env, text=True, capture_output=True, timeout=100)
    assert p.returncode == expected, (args, p.returncode, p.stdout[-1200:], p.stderr[-1200:])
    return p.stdout


def guide(*args):
    return json.loads(run("guide", *args, "--json"))


def error(src, code):
    if isinstance(src, str):
        main.write_text(src)
        src = main
    result = run("check", "--json", src, expected=1)
    hits = [row for row in map(json.loads, result.splitlines()) if row["code"] == code]
    assert len(hits) == 1, (src, result)
    return hits[0]


with tempfile.TemporaryDirectory() as name:
    work = Path(name)
    env = dict(os.environ, DERP_TARGET_DIR=str(work / "cache"))
    env.setdefault("DERP_STD_DIR", str(root / "std"))
    main = work / "main.derp"
    # A local project cannot shadow the SDK script or its imports.
    (work / "tools").mkdir()
    (work / "tools/sdk_index.py").write_text("raise SystemExit(97)")
    (work / "json.py").write_text("raise SystemExit(98)")
    cache = work / "cache/guide.json"
    topics = guide()["topics"]
    for topic in ("DL2001", "DL2002", "DL2008", "DL3002", "DL4001", "ownership", "effects", "testing", "model"):
        assert topic in topics
        data = guide(topic)
        assert data["topic"] == topic and data["text"], data
    assert not cache.exists()
    run("guide", "api", expected=2)
    safe_sql = run("guide", "api", "safe", "sql", "--limit", "5")
    assert "register_unsafe" not in safe_sql, safe_sql
    run("guide", "--unknown", expected=2)
    cache.parent.mkdir(exist_ok=True)
    cache.write_text('{"version":"stale","modules":{}}')
    matches = guide("api", "LinearVec.push", "--mode", "own", "--profile", "freestanding", "--allow", "Alloc")
    first = matches["results"][0]
    assert first["import"] == "import std.alloc.vec.{LinearVec};" and first["matching_parameters"] == ["val"]
    written = cache.stat().st_mtime_ns
    assert json.loads(cache.read_bytes())["version"] != "stale"
    for query, module, name in (("Dispose", "std.core.dispose", "Dispose"),
                                ("std.linux.cli.Command", "std.linux.cli", "Command"),
                                ("Config", "std.linux.config", "Config")):
        generator = guide("api", query, "--limit", "1")["results"][0]
        assert generator["signature"] == f"pub comptime impl[T] {name}", generator
        assert generator["import"] == f"import {module}.{{{name}}};"
    commands = guide("Command", "--limit", "3")["results"]
    assert {s["module"] for s in commands} == {"std.linux.cli", "std.linux.proc", "std.core.sink_channel"}
    enum = run("guide", "api", "FaultPoint", "--profile", "no-alloc", "--limit", "1")
    assert "import std.core.fault.{FaultPoint};" in enum and "pub enum FaultPoint" in enum, enum
    assert "effects:" not in enum
    for flag, value in (("--allow", "Alloc"), ("--mode", "own"), ("--resource", "StrBuf"),
                        ("--result", "()"), ("--lock-level", "0")):
        assert all("parameters" in row for row in guide("Dispose", flag, value)["results"])
    assert not guide("LinearVec.push", "--allow", "")["results"]
    assert not guide("LinearVec.push", "--profile", "no-alloc")["results"]
    assert guide("LinearVec.push_or_dispose")["results"][0]["projected_effects"] == ["T.dispose"]
    assert not guide("LinearVec.push_or_dispose", "--allow", "Alloc")["results"]
    simple = run("guide", "api", "parse_u64", "--allow", "", "--profile", "no-alloc", "--limit", "1")
    assert "import std.core.text.{parse_u64};" in simple and "effects: none" in simple, simple
    assert cache.stat().st_mtime_ns == written

    helper = work / "helper.derp"
    helper.write_text("fn hidden() -> u32 { return 1u32; }\npub fn hello() -> u32 { return hidden(); }\n")
    e = error("import helper.{hidden};\nfn main() {}", "DL2001")
    assert "private" in e["message"] and e["related"][0]["file"] == str(helper), e
    for call in ("hidden()", "hidden"):
        e = error(f"import helper;\nfn main() {{ let v = {call}; }}", "DL2001")
        assert "private" in e["message"] and e["related"][0]["role"] == "declaration", e
    for typo in ("hellp", "helol", "helo", "helloo"):
        msg = error("import helper.{" + typo + "};\nfn main() {}", "DL2001")["message"]
        assert "absent" in msg and "import helper.{hello};" in msg, msg
    assert "hidden" not in error("import helper.{hiden};\nfn main() {}", "DL2001")["message"]
    msg = error("import helper.{helol as greet};\nfn main() {}", "DL2001")["message"]
    assert "import helper.{hello as greet};" in msg, msg
    helper.write_text(helper.read_text() + "pub fn cello() {}\n")
    assert "Try" not in error("import helper.{jello};\nfn main() {}", "DL2001")["message"]
    e = error("import std.alloc.vec.{Unstored};\nfn main() {}", "DL2001")
    assert "import std.core.storage.{Unstored};" in e["message"], e
    main.write_text("import std.core.storage.{Unstored};\nfn main() {}")
    run("check", main)
    typo = error("fn advance() {} fn main() { advnace(); }", "DL2001")
    assert "Did you mean `advance`" in typo["message"], typo

    fail = root / "tests/fail"
    for fixture, fragments in (
        ("missing_literal_required", ["`y`", "`z`"]),
        ("missing_literal_mixed", ["`path`", "port = 80", "tls = true", "..default"]),
        ("missing_literal_default", ["port = 8080", "retries = 3", "..default"]),
        ("missing_literal_private", ["Private fields"]),
    ):
        msg = error(fail / (fixture + ".derp"), "DL2002")["message"]
        assert all(fragment in msg for fragment in fragments), msg
        if fixture.endswith("private"):
            assert "slot" not in msg and "serial" not in msg and "..default" not in msg, msg
    for fixture, cause in (
        ("comptime_runtime_arg", "runtime_x"), ("comptime_if_runtime_cond", "runtime_flag"),
        ("comptime_call_non_const", "runtime_double"), ("comptime_call_alloc", "runtime_alloc"),
    ):
        msg = error(fail / (fixture + ".derp"), "DL2008")["message"]
        assert cause in msg and (not fixture.endswith("alloc") or "can(Alloc)" in msg), msg
    main.write_text("""fn choose(runtime_flag: bool) -> i32 {
    return comptime if runtime_flag { 42i32 } else { 0i32 };
}
""")
    diagnostics = list(map(json.loads, run("check", "--json", main, expected=1).splitlines()))
    assert [row["code"] for row in diagnostics] == ["DL2008"], diagnostics
    assert "runtime_flag" in diagnostics[0]["message"]
    # A successfully evaluated condition with no selected branch really is unit.
    error("fn choose() -> i32 { return comptime if false { 42i32 }; }", "DL2002")
    for declaration in ("fn", "pub fn"):
        e = error("""struct Player { name: [u8; 3], score: u32 }
fn f(inout p: Player) -> u8 {
    let name = p.name[..];
    update(inout p);
    return name[1];
}
""" + declaration + " update(inout p: Player) { p.name[0] = 0u8; }", "DL3002")
        assert "name" in e["message"] and "disjoint fields" in e["message"], e
        assert e["state_hint"]["borrow_line"] == 3 and e["state_hint"]["name"] == "p", e
    raw = error("fn expose(x: u32) { let p = raw_ptr(x); }", "DL4001")
    assert "Slice[T]" in raw["message"] and not raw.get("edits"), raw
    for src, suggestion in (
        ("import std.alloc.str.{StrBuf}; fn f(inout b: StrBuf) { let _ = b.push_slice(\"ok\"); }", "FixedWriter"),
        ("import std.alloc.vec.{Vec}; fn f(inout v: Vec[u8]) { let _ = v.push(0u8); }", "RingBuf"),
        ("import std.linux.net.{TcpStream}; import std.alloc.str.{StrBuf}; "
         "fn f(s: TcpStream, inout buf: StrBuf) can(Block, Ffi) { let _ = s.read_into(inout buf, 64usize); }",
         "TcpStream.read`"),
    ):
        e = error(src, "DL4001")
        assert suggestion in e["message"] and "trust(" not in json.dumps(e), e
    print("PASS built-in guide, checked API search, cache and diagnostic suggestions")
