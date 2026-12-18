"""Wave 4 integration checks against the installed compiler and test runner."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
derp = Path(sys.argv[1] if len(sys.argv) > 1 else root / "bin/derp").resolve()


def run(*args, rc=0, stdin=None, exe=derp):
    p = subprocess.run([exe, *args], input=stdin, text=True, capture_output=True, timeout=60, cwd=root)
    assert p.returncode == rc, (args, p.returncode, p.stdout, p.stderr)
    return p.stdout


def records(*args, **kwargs):
    rows = [json.loads(s) for s in run(*args, "--json", **kwargs).splitlines()]
    assert rows and all(r["schema"] == 1 for r in rows), rows
    return rows


assert run("--version").strip() == "derp 0.26.0 (language 0.26, std 0.26, diagnostics 1)"
with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    src = tmp / "main.derp"
    src.write_text("""@test fn alpha() can(Block) { print_str("output"); }
@test fn beta() -> Result[(), i32] { return Err(1i32); }
fn main() -> i32 { return 0i32; }
""")
    for mode, flags in [("test", []), ("miri", ["--test"])]:
        a, b, summary = records(mode, src, *flags, rc=1)
        assert a["kind"] == b["kind"] == mode and a["name"] == "alpha" and b["name"] == "beta"
        assert a["status"] == "pass" and b["status"] == "fail"
        assert summary == dict(schema=1, kind="summary", passed=1, failed=1)
        if mode == "test":
            assert a["duration_ms"] >= 0 and b["duration_ms"] >= 0
        else:
            assert b["error"]
        one, summary = records(mode, src, *flags, "--filter", "alpha")
        assert one["name"] == "alpha" and summary["failed"] == 0
    assert records("miri", src)[0]["status"] == "pass"
    failure, summary = records("miri", root / "tests/miri_fail/divide_zero.derp", rc=1)
    assert failure["error"] and failure["status"] == "fail" and summary["failed"] == 1
    binary = tmp / 'escaped "name"'
    for extra in [[], ["--target-dir", tmp / "cache"], ["--target-dir", tmp / "cache"], ["--modular", "--target-dir", tmp / "cache"]]:
        (build,) = records("build", src, "-o", binary, *extra)
        assert build == dict(schema=1, kind="build", status="ok", output=str(binary))
        run(exe=binary)
    (link,) = records("build", src, "-o", binary, "-l", "nonexistent_wave4", rc=1)
    assert link["kind"] == "clang_error" and link["exit_code"] and "nonexistent_wave4" in link["stderr"]
    (mir,) = records("dump-mir", src)
    main = next(b for b in mir["bodies"] if b["name"] == "main")
    assert main["params"] == [] and main["locals"] and main["blocks"][0]["instructions"]
    assert main["blocks"][0]["terminator"].strip() == "return;"
    src.write_text("@test fn aborting() { assert(false); }\n@test fn next_test() {}\n")
    a, b, summary = records("test", src, rc=1)
    assert a["status"] == "fail" and b["status"] == "pass" and summary["failed"] == 1
    a, b, summary = records("miri", "--test", src, rc=1)
    assert a["status"] == "fail" and "assertion failed" in a["error"] and b["status"] == "pass"
    assert summary["passed"] == summary["failed"] == 1
    print("PASS compiler JSON, test isolation, MIRI, MIR, build cache and linker errors")

    src.write_text("""linear struct Handle { n: i32 }
impl Handle { fn dispose(own self) { let Handle { n } = move self; } }
fn use_it(own h: Handle) { (move h).dispose(); }
fn bump(inout x: i32) { x += 1i32; }
fn may() -> Result[(), i32] { return Ok(()); }
fn work() -> Result[(), i32] {
    may();
    return Ok(());
}
fn main() -> i32 can(Alloc) {
    var x = 1i32;
    /* 猫 */ bump(x);
    let a = Handle { n: x };
    use_it(a);
    let b = Handle { n: x };
    print_str("hello");
    return 0i32;
}
""")
    original = src.read_bytes()
    for command in ["check", "test", "build", "miri", "dump-mir"]:
        errors = records(command, src, rc=1)
        assert sorted(d["code"] for d in errors) == ["DL2011", "DL3004", "DL3004", "DL3101", "DL4001"]
        for d in errors:
            assert d["source_version"] == "sha256:" + hashlib.sha256(original).hexdigest()
            (ed,) = d["edits"]
            assert original.splitlines()[ed["line"]-1][ed["column"]-1:ed["end_column"]-1] == ed["original"].encode()
    assert next(d for d in errors if d["code"] == "DL3101")["state_hint"] == dict(name="b", declared_line=15)
    preview = records("fix", src, "--dry-run")
    assert src.read_bytes() == original and sum(d.get("kind") == "fix" for d in preview) == 5
    assert records("fix", src)[-1]["applied"] == 5
    assert "can(Alloc, Block)" in src.read_text() and "defer (move b).dispose();" in src.read_text()
    assert records("fix", src)[-1]["applied"] == 0
    run("check", src)
    src.write_text("fn a() can(Alloc) {} fn b() { a(); a(); }")
    assert records("fix", src)[-1]["applied"] == 1
    assert "fn b() can(Alloc)" in src.read_text()
    src.write_text("fn a() -> Result[(), i32] { return Ok(()); } fn b() -> Result[(), bool] { a(); return Ok(()); }")
    assert "edits" not in records("check", src, rc=1)[0]
    assert records("fix", src, rc=1)[-1]["code"] == "DL2011"
    src.write_text("fn a() -> Result[Result[(), i32], i32] { return Ok(Ok(())); } fn b() -> Result[(), i32] { a(); return Ok(()); }")
    assert all("edits" not in d for d in records("check", src, rc=1))
    src.write_text("fn a() can(Assume) {} fn b() { a(); }")
    assert all("edits" not in d for d in records("check", src, rc=1))
    src.write_text("fn a() -> Result[i32, i32] { return Ok(1i32); } fn b() -> Result[i32, i32] { let x = a()?; return Ok(x); }")
    assert records("fix", src, "--dry-run")[-1]["available"] == 1 and "a()?" in src.read_text()
    assert records("fix", src)[-1]["applied"] == 1 and "try a()" in src.read_text()
    src.write_text("fn a() { var x: i32; print_i64(x as i64); }")
    uninit = next(d for d in records("check", src, rc=1) if d["code"] == "DL3001")
    assert uninit["state_hint"] == dict(name="x", declared_line=1)
    moved = records("check", root / "tests/fail/double_move_linear.derp", rc=1)[0]
    assert moved["state_hint"] == dict(name="t", declared_line=9)
    print("PASS verified edits, preview, recheck, deduplication and unsafe/incompatible exclusions")

    folder = tmp / "sources"
    nested = folder / "nested"
    nested.mkdir(parents=True)
    (nested / "w2c").mkdir()
    (nested / "w2c/source.derp").write_bytes((root / "tests/pass/w2c/source.derp").read_bytes())
    (folder / "cycle").symlink_to(folder)
    (folder / "skip.txt").write_text("unchanged")
    for name in ["w2a_out_init", "w2a_asm_atomics", "w2b_union_transparent_defaults", "w2c_effect_keys", "nested_variant"]:
        code = (root / "tests/pass" / (name + ".derp")).read_text()
        formatted = run("fmt", "--stdin", stdin=code)
        assert run("fmt", "--stdin", stdin=formatted) == formatted
        (nested / (name + ".derp")).write_text(code)
    compact = "@repr(C)union U{ n:u32 }\neffect Tag=Iface[T];\nwith A=a,B=inout b;\nlet v=S{ x:1,..default };\n"
    literals = "let values = (010f64, 1.5f32, 1e2f64, -2f32, 0.25, 42u32);\n"
    assert run("fmt", "--stdin", stdin=literals) == literals
    canonical = run("fmt", "--stdin", stdin=compact)
    assert canonical == "@repr(C) union U { n: u32 }\neffect Tag = Iface[T];\nwith A = a, B = inout b;\nlet v = S { x: 1, ..default };\n"
    src.write_text("fn f(out a:i32){\na=2i32;\n}")
    run("fmt", folder, src, "--check", rc=1)
    run("fmt", "--write", folder, src)
    assert src.read_text() == "fn f(out a: i32) {\n    a = 2i32;\n}\n"
    run("fmt", "--check", folder, src)
    assert (folder / "skip.txt").read_text() == "unchanged"
    for path in nested.glob("*.derp"):
        run("check", path)
    print("PASS stdin, directory recursion, multiple paths and Wave 2 formatting")

    for case in sorted((root / "tests/verify_fail").glob("*.derp")):
        vcs = records("verify", case, rc=1)
        failed = [vc for vc in vcs if vc["status"] == "counterexample"]
        assert failed and all(vc.get("counterexample") for vc in failed), (case, vcs)
    print("PASS counterexamples across verify_fail")

    runner = derp.with_name("derp-test")
    if runner.exists():
        jobs = records("test", "--tag", "fail", "--filter", "aliasing_inout")
        assert jobs[-1]["passed"] == len(jobs)-1 > 0 and jobs[-1]["failed"] == 0
        assert all(j["kind"] == "job" and j["status"] == "pass" for j in jobs[:-1])
        assert all(j["duration_ms"] >= 0 for j in jobs)
        print("PASS runner NDJSON")

with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    (tmp / "main.derp").write_text("fn main() {}\n")
    (tmp / "derp.toml").write_text('[package]\nentry = "main.derp"\n[build]\nlink = ["m"]\n')
    bad = subprocess.run([derp, "check", tmp], capture_output=True, text=True, timeout=15)
    assert bad.returncode == 1 and "DL1003" in bad.stderr and "link" in bad.stderr, bad
    arrays = root / "tests/pass/w11a_array_eq.derp"
    run("verify", arrays)
    run("emit-c", arrays, "-o", tmp / "output.c")
    emitted = (tmp / "output.c").read_text()
    assert "??/" not in emitted and r"\077\077/" in emitted
    print("PASS strict build keys, fixed array equality and C trigraph escaping")
