"""Differential body checks and native artifact cache regressions."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import re
import subprocess as sp
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
compiler = Path(sys.argv[1] if len(sys.argv) > 1 else root / "bin/derp").resolve()
os.environ["DERP_STD_DIR"] = str(root / "std")
os.environ.pop("DERP_TARGET_DIR", None)


def check(source, cache=None):
    cmd = [compiler, "check", "--json", source]
    if cache:
        cmd += ["--modular", "--target-dir", cache, "--stats"]
    result = sp.run(cmd, capture_output=True, timeout=30)
    assert result.returncode in (0, 1), (source, result.stderr)
    return (result.returncode, result.stdout), result.stderr


def compare(source):
    with tempfile.TemporaryDirectory() as work:
        expected, _ = check(source)
        actual, _ = check(source, work)
        assert expected == actual, (source, expected, actual)


with tempfile.TemporaryDirectory() as work:
    cache = Path(work) / "cache"
    source = Path(work) / "program.derp"
    code = """fn first() -> u64 { return VALUE; }
struct Item { value: u64 }
fn second() -> u64 { let a = Item { value: 3u64 }; return a.value; }
fn third() -> u64 { let b = [1u8]; let v = b[..]; return first() + second() + v[0] as u64; }
"""
    source.write_text(code.replace("VALUE", "1u64"))
    assert check(source, cache)[0] == (0, b"")
    source.write_text(code.replace("VALUE", "1u64 + 2u64"))
    result, trace = check(source, cache)
    assert result == (0, b"") and b"bodies=3 hits=2" in trace, trace
    source.write_text("\n" + source.read_text())
    result, trace = check(source, cache)
    assert result == (0, b"") and b"bodies=3 hits=3" in trace, trace
    source.write_text(source.read_text().replace("struct Item", "linear struct Item"))
    expected, _ = check(source)
    assert expected[0] == 1 and check(source, cache)[0] == expected
    source.write_text(code.replace("VALUE", "2u64"))
    assert check(source, cache)[0] == (0, b"")
    next(cache.glob("*.mir")).write_bytes(b"truncated")
    source.write_text(code.replace("VALUE", "3u64"))
    result, trace = check(source, cache)
    assert result == (0, b"") and re.search(rb"bodies=3 hits=0", trace), trace

    # Borrow refinement uses the private leaf through a forward reference.
    # The caller and its local dataflow key stay identical throughout.
    template = """struct Player { name: [u8; 3], score: u8 }
fn caller(inout p: Player) -> u8 {
    let n = p.name[..];
    step(inout p);
    return n[0];
}
fn step(inout p: Player) { update(inout p); }
fn update(inout p: Player) { p.PLACE = 2u8; }
"""
    for place, status in (("score", 0), ("name[0]", 1), ("score", 0), ("name[2]", 1)):
        source.write_text(template.replace("PLACE", place))
        expected, _ = check(source)
        actual, stats = check(source, cache)
        assert actual == expected and expected[0] == status, (place, actual, expected, stats)
        if status:
            assert b"DL3002" in actual[1] and b"borrowed field `name`" in actual[1], actual

    # Keep the query conservative at abstraction boundaries and when either
    # the complete object or the field can be changed through another path.
    for update in (
        "pub fn update(inout p: Player) { p.score = 1u8; }",
        "fn update(inout p: Player) { update(inout p); }",
        "fn update(inout p: Player) { p = Player { name: [0u8; 3], score: 0u8 }; }",
        "fn update(inout p: Player) { let a = inout p.name; a[0] = 2u8; }",
        "fn update(inout p: Player) { trust(RawPtr) { let _ = raw_ptr(p.score); } }",
        "fn update(inout p: Player) { let f: fn(inout Player) = step; f(inout p); }",
        "fn update(inout p: Player) { if p.score != 0u8 { p.name[1] = 1u8; } }",
    ):
        source.write_text(template[:template.index("fn update")] + update)
        expected, _ = check(source)
        actual, stats = check(source, cache)
        assert actual == expected and expected[0] == 1 and actual[1].count(b'"code"') == 1, (update, actual, stats)
        assert b"DL3002" in actual[1], (update, actual)

    child = Path(work) / "child.derp"
    # Invalidate through two direct calls, even if the public types and caller's
    # source are unchanged. The caller returns directly without a local binding.
    source.write_text("""import child.{leaf};
fn mid(x: Slice[u8], y: Slice[u8]) -> Slice[u8] { return leaf(y, x); }
fn caller(a: Slice[u8]) -> Slice[u8] { let b = [0u8; 1]; return mid(b[..], a); }
""")
    for value, status in (("x", 0), ("y", 1), ('"literal"', 0), ("y", 1), ("x", 0)):
        child.write_text(f"pub fn leaf(x: Slice[u8], y: Slice[u8]) -> Slice[u8] {{ return {value}; }}")
        expected, _ = check(source)
        result, trace = check(source, cache)
        assert expected[0] == status and result == expected, (value, expected, result, trace)
        if status:
            assert b"DL2005" in result[1], result

    # Change an imported generic body, then its public effect and return type.
    # An unchanged caller must still be checked against the new declaration.
    child = Path(work) / "child.derp"
    source.write_text("import child.{pick}; fn caller() -> u32 { return pick::[u32](7u32); }")
    for decl, status in [
        ("-> T { return x; }", 0),
        ("-> T { let next = x; return next; }", 0),
        ("-> T can(Block) { return x; }", 1),
        ("-> bool { return true; }", 1),
        ("-> T { return x; }", 0),
    ]:
        child.write_text("pub fn pick[T](x: T) " + decl)
        expected, _ = check(source)
        assert expected[0] == status and check(source, cache)[0] == expected, (decl, expected)

    # Resolve a composite signature once, then change the leaf, the child
    # type, the array bound and the imported declaration independently.
    module = Path(work) / "shape.derp"
    source.write_text("""import shape.{pick};
fn forward(v: Option[[u32; 4]]) -> Option[[u32; 4]] { return pick(v); }
""")
    def shape(inner, size, effect="", tail=""):
        ty = f"Option[[{inner}; {size}]]"
        return f"pub fn pick(x: {ty}) -> {ty} {effect} {{ return x; }}{tail}"

    for decl, status in (
        (shape("u32", 4), 0),
        (shape("u32", 4, tail=" // local edit"), 0),
        (shape("u32", 5), 1),
        (shape("u64", 4), 1),
        (shape("u32", 4, "can(Block)"), 1),
    ):
        module.write_text(decl)
        expected, _ = check(source)
        result, trace = check(source, cache)
        assert expected[0] == status and result == expected, (decl, expected, result)
        if "local edit" in decl:
            assert re.search(rb"signatures\] slots=4 hits=[1-4] ", trace), trace

    sig = next(cache.glob("*.sig"))
    for i, contents in enumerate((b"cut", b"\xff" * 16, bytes(16), bytes(range(16)))):
        sig.write_bytes(contents)
        module.write_text(shape("u32", 4, tail=f" // rebuild {i}"))
        expected, _ = check(source)
        result, trace = check(source, cache)
        assert result == expected == (0, b"") and b"slots=4 hits=0 " in trace, trace
        assert sig.stat().st_size == 16

    # Shift named locals across 8-slot initialization words and 32-slot
    # liveness words. Adjacent variables must keep independent states.
    for count in (0, 6, 7, 8, 15, 30, 31, 32, 63, 64):
        pad = "".join(f"    var pad{i}: u32;\n" for i in range(count))
        for test, code in (("branch_divergence_linear", b"DL3103"),
                           ("mir_loop_continue_moved", b"DL3102"),
                           ("mir_slice_live_across_continue", b"DL3002")):
            fixture = (root / f"tests/fail/{test}.derp").read_text()
            start = fixture.index("{", fixture.index("fn bad")) + 1
            source.write_text(fixture[:start] + "\n" + pad + fixture[start:])
            expected, _ = check(source)
            assert expected[0] == 1 and code in expected[1], (count, test, expected)
            assert check(source, cache)[0] == expected
        source.write_text("fn good(flag: bool) -> u32 {\n" + pad + """
    var n: u32;
    if flag { n = 1u32; } else { n = 2u32; }
    var buf = [1u8];
    let view = buf[..];
    let value = view[0];
    buf[0] = 9u8;
    return n + value as u32;
}
""")
        expected, _ = check(source)
        assert expected == (0, b"") and check(source, cache)[0] == expected, (count, expected)

sources = sorted((root / "tests/pass").glob("*.derp")) + sorted((root / "tests/fail").glob("*.derp"))
with ThreadPoolExecutor(max_workers=6) as pool:
    list(pool.map(compare, sources))

# A proof-only operand must invalidate its body without affecting generated code.
with tempfile.TemporaryDirectory() as work:
    cache = Path(work) / "cache"
    source = Path(work) / "measure.derp"
    obj = Path(work) / "measure.o"
    images = []
    for operand in ("remaining", "n"):
        source.write_text(f"""@export("C")
pub fn countdown(n: u32) -> u32 {{
    var remaining = n;
    while remaining > 0u32 decreases({operand}) {{
        remaining -= 1u32;
    }}
    return remaining;
}}
""")
        result, trace = check(source, cache)
        assert result == (0, b"") and b"bodies=1 hits=0" in trace, trace
        proof = sp.run([compiler, "verify", "--json", source], capture_output=True, timeout=15)
        assert proof.returncode == int(operand == "n"), proof
        assert b'"check":"decrease"' in proof.stdout, proof
        sp.run([compiler, "build", "--obj", "--release", source, "-o", obj], check=True, timeout=30)
        # Clang may place countdown in its own function section.
        images.append(sp.check_output(["objcopy", "-O", "binary", "-j", ".text", "-j", ".text.countdown",
                                       obj, "/dev/stdout"]))
    assert images[0] and images[0] == images[1]

print(f"Modular and full checks agree for {len(sources)} sources")

# Reuse the exact same source, cache, linker arguments, and input timestamps.
with tempfile.TemporaryDirectory() as work:
    folder = Path(work)
    source = folder / "main.derp"
    binary = folder / "program"
    archive = folder / "libw11a.a"
    header = folder / "selection.h"
    source.write_text('@extern("C") fn w11a_number() -> i32;\nfn main() -> i32 can(Ffi) { return w11a_number(); }\n')
    (folder / "entry.h").write_text('#include "selection.h"\n')
    header.write_text("extern int w11a_first(void); int w11a_number(void) { return w11a_first(); }\n")
    args = [compiler, "build", source, "--single-unit", "--target-dir", folder / "cache",
            "--stats", "-L", folder, "-lw11a", "-I", folder,
            "--cflag", "-include", "--cflag", "entry.h", "-o", binary]

    def rebuild(value):
        obj = folder / "number.o"
        sp.run(["clang", "-x", "c", "-c", "-", "-o", obj], check=True, timeout=15,
               input=f"int w11a_first(void) {{ return {value}; }} int w11a_second(void) {{ return 33; }}".encode())
        sp.run(["ar", "rcs", archive, obj], check=True, timeout=15)

    def build_and_run(expected, status, env=None):
        result = sp.run(args, capture_output=True, timeout=30)
        assert result.returncode == 0 and b"[derp cache] " + status in result.stderr, result
        assert sp.run([binary], timeout=5, env=env).returncode == expected

    rebuild(11)
    build_and_run(11, b"MISS")
    build_and_run(11, b"HIT")
    before = archive.stat()
    rebuild(22)
    os.utime(archive, ns=(before.st_atime_ns, before.st_mtime_ns))
    build_and_run(22, b"MISS")
    before = header.stat()
    header.write_text("extern int w11a_second(void); int w11a_number(void) { return w11a_second(); }\n")
    os.utime(header, ns=(before.st_atime_ns, before.st_mtime_ns))
    build_and_run(33, b"MISS")
    artifacts = set((folder / "cache").glob("*.bin"))
    native = sp.run([*args, "-march=native"], capture_output=True, timeout=30)
    assert native.returncode == 0 and b"[derp cache] HIT" not in native.stderr, native
    assert set((folder / "cache").glob("*.bin")) == artifacts
    print("PASS single-unit archive and transitive header invalidation")

    # A shared object takes precedence over the existing archive. A rebuild
    # with the same timestamps must also invalidate the executable.
    shared = folder / "libw11a.so"
    local = dict(os.environ, LD_LIBRARY_PATH=str(folder))
    for value in (45, 54):
        sp.run(["clang", "-x", "c", "-fPIC", "-shared", "-", "-o", shared], check=True, timeout=15,
               input=f"int w11a_second(void) {{ return {value}; }}".encode())
        os.utime(shared, ns=(before.st_atime_ns, before.st_mtime_ns))
        build_and_run(value, b"MISS", local)
        build_and_run(value, b"HIT", local)
        archive.unlink(missing_ok=True)
    print("PASS shared library selection and invalidation")

with tempfile.TemporaryDirectory() as work:
    project = Path(work)
    source = project / "probe.derp"
    source.write_text("@test fn one() {}\n@test fn two() {}\n")
    for mode, flags, prefix in (("check", [], b"[derp check] "),
                                ("test", ["--sanitize", "--json"], b"[derp cache] ")):
        for case, status in (("one", b"MISS"), ("two", b"HIT")):
            args = [compiler, mode, source, "--stats", *flags]
            if mode == "test":
                args += ["--exact", case]
            run = sp.run(args, cwd=project, capture_output=True, timeout=30)
            assert run.returncode == 0 and prefix + status in run.stderr, run
            if mode == "test":
                assert f'"name":"{case}"'.encode() in run.stdout, run
    assert len(list((project / "target/derp_cache").glob("*.bin"))) == 1
    print("PASS default check and sanitized test cache with fresh test selection")
