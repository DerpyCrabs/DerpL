"""Cross-process CLI/LSP tests, including cache invalidation without a timestamp change."""
import hashlib
import json
import os
import re
import signal
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
derp = Path(sys.argv[1] if len(sys.argv) > 1 else root / "bin/derp").resolve()
os.environ["DERP_STD_DIR"] = str(root / "std")


def version(path):
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def check(*args, ok=True):
    result = subprocess.run([derp, "check", "--json", *args], capture_output=True, text=True, timeout=15)
    assert result.returncode == (0 if ok else 1), result
    diagnostics = [json.loads(line) for line in result.stdout.splitlines()]
    assert all(d["schema"] == 1 and d["code"].startswith("DL") for d in diagnostics)
    return diagnostics, result.stderr


# Direct native tests resolve SDK assets from the same directory as imports.
with tempfile.TemporaryDirectory() as work:
    probe = Path(work) / "sdk.derp"
    probe.write_text("""
import std.linux.proc.{getenv_slice};
import std.alloc.str.{StrBuf};
@test
fn resolved_sdk() can(Alloc, Ffi, Panic) {
    var sdk = StrBuf.new();
    defer (move sdk).dispose();
    assert(getenv_slice("DERP_STD_DIR", inout sdk) == Ok(true));
    assert(sdk.eq_slice("EXPECTED"));
}
""".replace("EXPECTED", str((root / "std").resolve())))
    env = os.environ.copy()
    env.pop("DERP_STD_DIR", None)
    subprocess.run([derp, "test", probe, "--std-dir", os.path.relpath(root / "std", work)],
                   cwd=work, env=env, check=True, capture_output=True, timeout=30)


# Miri must load the test entry even when invoked via a package directory.
package = root / "libs/compress"
def listed_tests(entry):
    output = subprocess.check_output([derp, "miri", "--test", "--list", "--json", entry], timeout=15)
    return [json.loads(line)["name"] for line in output.splitlines()]


expected_tests = listed_tests(package / "compress_tests.derp")
assert expected_tests and listed_tests(package) == listed_tests(package / "derp.toml") == expected_tests


# Listing may be empty, executing an empty selection must fail.
for command in (["test"], ["miri", "--test"]):
    argv = [derp, *command, "--json", "--filter", "no_such_case", root / "tests/pass/miri_slot_reuse.derp"]
    result = subprocess.run(argv, capture_output=True, timeout=15)
    assert result.returncode == 1 and b"no tests selected" in result.stderr, result
    assert json.loads(result.stdout) == dict(schema=1, kind="summary", passed=0, failed=0)
    assert not subprocess.check_output([*argv, "--list"], timeout=15).strip()


# The reporter must never determine whether an assertion aborts the whole
# suite. A recorded skip cannot hide an error or satisfy an exact selection.
with tempfile.TemporaryDirectory() as work:
    entry = Path(work) / "contract.derp"
    entry.write_text(r'''
import std.core.test.{TestError,assert_eq_u64};
@test fn bad() { assert_eq(11u64, 12u64, "wrong \"value\""); }
@test fn bad_result() -> Result[(),TestError] {
    test_skip("superseded");
    return assert_eq_u64(42u64,43u64);
}
@test fn omitted() { test_skip("requires Redis"); return; }
@test
@case("positive", 1)
@case("negative", -1)
fn after(x: i32) { assert(x != 0); }
''')
    for mode in (["test", "--modular"], ["miri", "--test"]):
        argv = [derp, *mode, entry]
        result = subprocess.run(argv, capture_output=True, timeout=30)
        assert result.returncode == 1 and b"PASS after" in result.stdout, result
        assert b"SKIP omitted requires Redis" in result.stdout, result
        result = subprocess.run([*argv, "--json"], capture_output=True, timeout=30)
        assert result.returncode == 1, result
        bad, returned, omitted, after, last, summary = map(json.loads, result.stdout.splitlines())
        assert bad["status"] == "fail" and 'wrong "value"' in bad["error"], bad
        assert all(part in bad["error"] for part in ["11", "12", "contract.derp:3"]), bad
        assert returned["status"] == "fail" and "Err(TestError)" in returned["error"], returned
        assert "actual_u64=42" in returned["error"] and "expected_u64=43" in returned["error"], returned
        assert omitted["status"] == "skip" and omitted["error"] == "requires Redis", omitted
        assert (after["name"], after["status"]) == ("after__positive", "pass"), after
        assert (last["name"], last["status"]) == ("after__negative", "pass"), last
        assert summary == dict(schema=1, kind="summary", passed=2, failed=2, skipped=1)
        assert subprocess.check_output([*argv, "--list", "--exact", "after__negative"], timeout=30) == b"after__negative\n"
        assert subprocess.check_output([*argv, "--list", "--exact", "bad"], timeout=30) == b"bad\n"
        assert not subprocess.check_output([*argv, "--list", "--exact", "ba"], timeout=30)
        bad_run = subprocess.run([*argv, "--exact", "ba"], capture_output=True, timeout=30)
        assert bad_run.returncode == 1 and b"no tests selected" in bad_run.stderr, bad_run


# Even exit(0) is not evidence that the test returned. A grandchild left
# running by a trap must be cleaned up before the next test can execute.
if sys.platform == "linux":
    with tempfile.TemporaryDirectory() as work:
        entry = Path(work) / "adopt.derp"
        entry.write_text('''
@extern("C") fn fork() -> i32;
@extern("C") fn sleep(n:u32) -> u32;
@extern("C") fn _exit(n:i32);
@test fn adopt() can(Ffi) {
    if fork() == 0 { let _ = sleep(15u32); _exit(0); }
    assert(false);
}
@test fn early() can(Ffi) { _exit(0); }
@test fn forgotten() can(Ffi) { if fork() == 0 { _exit(0); } }
@test fn next() {}
''')
        result = subprocess.run([derp, "test", "--json", entry], capture_output=True, timeout=10)
        assert result.returncode == 1, result
        orphan, early, forgotten, after, summary = map(json.loads, result.stdout.splitlines())
        assert orphan["status"] == "fail" and "unreaped child process" in orphan["error"], orphan
        assert early["status"] == "fail" and "unexpected process exit 0" in early["error"], early
        assert forgotten["status"] == "fail" and "unreaped child process" in forgotten["error"], forgotten
        assert after["status"] == "pass" and summary["failed"] == 3


    # A recorded counterexample can be replayed without rerunning the
    # generator. A trapped child cannot clean its own temporary directory.
    with tempfile.TemporaryDirectory() as work:
        entry = Path(work) / "hosted.derp"
        saved = Path(work) / "falsified" / "counterexample.bin"
        entry.write_text('''
import std.core.property.{Counterexample};
import std.linux.property.{generated_bytes,replay_bytes};
import std.linux.test.{Test};
import std.linux.fs.{symlink_path,eprintln};
@test fn falsified() -> Result[(),Counterexample] can(Alloc,Ffi,Block) {
    return generated_bytes(10usize,0usize,32usize,128usize,|x| x.len() < 3);
}
@test fn replay() -> Result[(),Counterexample] can(Alloc,Ffi,Block) {
    return replay_bytes("SAVED",|x| x.len() < 3);
}
@test fn cleanup() can(Alloc,Ffi,Block,Panic) {
    let dir = try Test.temp_dir() else |e| panic("create");
    eprintln(dir.path());
    let link = try dir.join("link") else |e| panic("join");
    assert(symlink_path("WORK",link.as_slice()) == Ok(()));
    assert(false);
    (move link).dispose();
    assert((move dir).close() == Ok(()));
}
'''.replace("SAVED",str(saved)).replace("WORK",work))
        env = dict(os.environ, DERP_TEST_SEED="914", DERP_TEST_ARTIFACTS=work)
        result = subprocess.run([derp, "test", "--json", entry], capture_output=True, timeout=30, env=env)
        assert result.returncode == 1, result
        prop, replay, cleanup, summary = map(json.loads, result.stdout.splitlines())
        assert "seed=914" in prop["error"] and "original=32 reduced=3" in prop["error"], prop
        assert saved.read_bytes() == bytes(3)
        assert "original=3 reduced=3 probes=0" in replay["error"], replay
        temp, = [Path(p) for p in result.stderr.decode().splitlines() if p.startswith("/tmp/dt.")]
        assert "assertion failed" in cleanup["error"] and not temp.parent.exists(), result
        assert entry.exists() and summary["failed"] == 3


# The first schedule serializes the two critical sections. The second
# lets each thread hold one mutex while waiting for the other.
def schedule(entry, seed, error=None, test=False):
    mode = ["--test"] if test else []
    result = subprocess.run([derp, "miri", *mode, "--json", "--schedule-seed", str(seed), root / entry],
                            capture_output=True, timeout=15)
    assert result.returncode == int(error is not None), result
    row, totals = map(json.loads, result.stdout.splitlines())
    assert row["kind"] == "miri" and row["status"] == ("fail" if error else "pass"), row
    if error:
        assert row["error"].splitlines()[0] == error, row
        assert row["error"].splitlines().count(f"miri: --schedule-seed {seed}") == 1, row
    else:
        assert row["error"] == "", row
    assert totals == dict(schema=1, kind="summary", passed=int(not error), failed=int(bool(error)))
    return result.stdout


lock_order = "tests/fixtures/threads/lock_order.derp"
deadlock = "MIRI-UB: deadlock, no runnable threads"
schedule(lock_order, 0)
assert schedule(lock_order, 1, deadlock) == schedule(lock_order, 1, deadlock)
schedule("tests/miri_fail/memory_leak.derp", 11, "MIRI-UB: memory leak")
leak = subprocess.run([derp, "miri", "--schedule-seed", "12", root / "tests/miri_fail/foreign_resource_leak.derp"],
                      capture_output=True, timeout=15)
assert leak.returncode == 1 and leak.stderr.splitlines() == [
    b"MIRI-UB: foreign resource leak", b"miri: --schedule-seed 12"], leak
with tempfile.TemporaryDirectory() as directory:
    entry = Path(directory) / "failure.derp"
    entry.write_text("fn main() -> i32 { return 1; }\n")
    schedule(entry, 13, "exit code 1")
for seed in (0, 1, 2, 3, 2**64 - 1):
    schedule("tests/pass/miri_publication.derp", seed, test=True)
    schedule("tests/miri_fail/relaxed_publication.derp", seed,
             "MIRI-UB: data race between thread 2 writing at line 11 and thread 1 reading at line 15")
for args in (["check", "--schedule-seed", "1"], ["miri", "--test", "--list", "--schedule-seed", "1"],
             ["miri", "--schedule-seed", "-1"], ["miri", "--schedule-seed", str(2**64)],
             ["miri", "--schedule-seed", "1", "--schedule-seed", "2"]):
    result = subprocess.run([derp, *args, root / lock_order], capture_output=True, timeout=10)
    assert result.returncode == 2 and b"--schedule-seed" in result.stderr, result


# Static ordering failures must be rejected before the interpreter starts.
bad_order = root / "tests/fail/soundness_atomic_invalid_order.derp"
result = subprocess.run([derp, "miri", "--json", bad_order], capture_output=True, timeout=10)
assert result.returncode == 1
diagnostic, = map(json.loads, result.stdout.splitlines())
assert diagnostic["code"] == "DL2002" and "atomic load requires Relaxed, Acquire or SeqCst" in diagnostic["message"]


# An unsupported operation must identify the symbol or instruction and fail
# the run. A compiler diagnostic or guest exit code cannot stand in for it.
with tempfile.TemporaryDirectory() as work:
    probe = Path(work) / "unsupported.derp"
    for program, operation in (
        ('@extern("C") fn unmodeled_call() -> i32; fn main() -> i32 can(Ffi) { return unmodeled_call(); }',
         "extern unmodeled_call"),
        ('@extern("C") static unmodeled_data: i32; fn main() -> i32 can(Ffi) { return unmodeled_data; }',
         "extern static unmodeled_data"),
        ('fn main() -> i32 can(Asm) { asm("unmodeled_opcode"); return 0i32; }', "assembly unmodeled_opcode"),
    ):
        probe.write_text(program + "\n")
        result = subprocess.run([derp, "miri", "--json", probe], capture_output=True, timeout=10)
        assert result.returncode == 1, result
        failure, totals = map(json.loads, result.stdout.splitlines())
        assert (failure["kind"], failure["name"], failure["status"]) == ("miri", "main", "fail")
        assert failure["error"].splitlines()[0] == "miri: unsupported " + operation
        assert totals == dict(schema=1, kind="summary", passed=0, failed=1)


# Native signed arithmetic wraps. The corresponding interpreter trap is
# checked independently in tests/miri_fail/signed_negation.derp.
with tempfile.TemporaryDirectory() as work:
    probe = Path(work) / "negation.derp"
    probe.write_text("@test fn negation() { let m = i64.MIN; assert(-m == i64.MIN); }\n")
    for mode in ("--release", "--sanitize"):
        subprocess.run([derp, "test", mode, probe], check=True, timeout=30)


# Each trap is a separate program so the parent process can compare the
# native terminating signal with the interpreter diagnostic for the same MIR.
with tempfile.TemporaryDirectory() as work:
    source = (root / "tests/ffi/arithmetic_traps.derp").read_text()
    probe = Path(work) / "arithmetic.derp"
    binary = Path(work) / "arithmetic"
    errors = ["division by zero"] + ["signed division overflow"] * 2 + ["shift count out of range"] * 3
    for case, reason in enumerate(errors, 1):
        probe.write_text(source + f"fn main() -> i32 {{ return trigger_trap_case({case}u32) as i32; }}\n")
        result = subprocess.run([derp, "miri", probe], capture_output=True, timeout=10)
        assert result.returncode == 1 and result.stderr.splitlines()[0] == f"MIRI-UB: {reason}".encode(), result
        for mode in ("--release", "--sanitize"):
            subprocess.run([derp, "build", mode, probe, "-o", binary], check=True, timeout=30)
            result = subprocess.run([binary], capture_output=True, timeout=5)
            assert result.returncode == -signal.SIGABRT and b"derplang trap:" in result.stderr, result
            assert b"runtime error:" not in result.stderr and b"Sanitizer" not in result.stderr, result


# Stop before signature checking or MIR can emit errors for incomplete instances.
for case, line, chain in (("generic_instantiation_runaway", 10, [10, 15]),
                          ("comptime_type_recursion_runaway", 139, [149, 142, 400])):
    issue, = check(root / f"tests/fail/{case}.derp", ok=False)[0]
    assert issue["code"] == "DL2008" and issue["line"] == line, issue
    assert "limit exceeded" in issue["message"], issue
    assert [r["line"] for r in issue["related"] if r["role"] == "instantiation"] == chain, issue


# Every distinct source use survives even when multiple MIR reads project
# back to one source match or two calls share a line.
uninitialized, = check(root / "tests/fail/uninitialized_match.derp", ok=False)[0]
assert (uninitialized["code"], uninitialized["line"], uninitialized["column"]) == ("DL3001", 4, 5)
discarded, _ = check(root / "tests/fail/discard_tail.derp", ok=False)
assert [(d["code"], d["line"], d["column"]) for d in discarded] == [
    ("DL2011", 3, 13), ("DL2011", 4, 29), ("DL2011", 5, 24), ("DL2011", 6, 45), ("DL2011", 6, 59)]


# Machine diagnostics must round-trip arbitrary Linux paths, even in replay argv.
with tempfile.TemporaryDirectory() as work:
    name = os.fsencode(work) + b"/bytes-\xff.derp"
    with open(name, "wb") as stream:
        stream.write(b"fn read() -> u32 {}\n")
    (diag,), _ = check(name, ok=False)
    assert diag["code"] == "DL2003"
    assert bytes.fromhex(diag["file"]["hex"]) == name
    assert "\ufffd" in diag["file"]["display"]
    assert diag["recheck"][-1] == diag["file"]
    replay = [bytes.fromhex(a["hex"]) if isinstance(a, dict) else a for a in diag["recheck"]]
    result = subprocess.run(replay, capture_output=True, timeout=15)
    assert result.returncode == 1 and json.loads(result.stdout) == diag
    with open(name, "wb") as stream:
        stream.write(b"fn main(x: u32) -> u32 { return x; }\n")
    inspected = subprocess.check_output([derp, "inspect", name, "--line", "1", "--column", "5"])
    assert json.loads(inspected)["file"] == diag["file"]

# Use a private directory so the alias checks also exercise real hard links.
with tempfile.TemporaryDirectory() as work:
    folder = Path(work)
    source = folder / "source"
    source.write_bytes(b"sample")
    (folder / "symbolic").symlink_to(source)
    os.link(source, folder / "hard")
    (folder / "longer").write_bytes(b"more than six bytes")
    program = folder / "copy.derp"
    program.write_text('''import std.linux.fs.{copy_file};
import std.linux.posix.{EINVAL};
@test
fn copies() can(Alloc, Ffi, Block, Panic) {
    assert(copy_file("source", "source") == Err(EINVAL));
    assert(copy_file("source", "symbolic") == Err(EINVAL));
    assert(copy_file("source", "hard") == Err(EINVAL));
    assert(copy_file("source", "longer") == Ok(6u64));
    assert(copy_file("source", "new") == Ok(6u64));
}
''')
    subprocess.run([derp, "test", "--sanitize", program], check=True, cwd=folder, timeout=30)
    assert all((folder / f).read_bytes() == b"sample" for f in ("source", "symbolic", "hard", "longer", "new"))


def lsp_replies(main, source, *requests):
    messages = [
        dict(id=1, method="initialize", params={}),
        dict(method="textDocument/didOpen", params=dict(textDocument=dict(
            uri=main.as_uri(), languageId="derp", version=1, text=source))),
        *requests,
        dict(id=2, method="shutdown", params=None), dict(method="exit"),
    ]
    frames = bytearray()
    for message in messages:
        body = json.dumps(dict(jsonrpc="2.0", **message), ensure_ascii=False).encode()
        frames.extend(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
    response = subprocess.run([derp, "lsp"], input=frames, capture_output=True, timeout=10, check=True).stdout
    replies = []
    while response:
        header, data = response.split(b"\r\n\r\n", 1)
        size = int(header.split(b":")[1])
        replies.append(json.loads(data[:size]))
        response = data[size:]
    return replies


def lsp_diagnostic(main, source):
    replies = lsp_replies(main, source)
    item = next(m for m in replies if m.get("method") == "textDocument/publishDiagnostics")
    return item["params"]["diagnostics"][0]


keys = root / "tests/pass/w2c_effect_keys.derp"
source = keys.read_text()
line, text = next((i, t) for i, t in enumerate(source.splitlines()) if t.startswith("fn read()"))
params = dict(textDocument=dict(uri=keys.as_uri()), position=dict(line=line, character=text.index("First.get") + 1))
responses = lsp_replies(keys, source, dict(id=3, method="textDocument/hover", params=params),
                       dict(id=4, method="textDocument/definition", params=params))
info = next(r["result"]["serverInfo"] for r in responses if r.get("id") == 1)
assert info == {"name": "derp-lsp", "version": "0.26.0"}, info
answers = {r["id"]: r["result"] for r in responses if r.get("id") in (3, 4)}
assert "pub effect First = Value[u64]" in answers[3]["contents"]["value"]
assert answers[4]["uri"] == (keys.parent / "w2c/source.derp").as_uri()
assert answers[4]["range"]["start"]["line"] == 1
assert check("--no-alloc", keys.parent / "w2c_private.derp", ok=False)[0][0]["code"] == "DL4007"

with tempfile.TemporaryDirectory() as temp:
    folder = Path(temp)
    manifest = folder / "derp.toml"
    manifest.write_text('[package]\nname = "effects"\nentry = "main.derp"\n[policy]\nforbid_caps = ["Ffi"]\n')
    (folder / "main.derp").write_text("""import std.core.effect.{Clock};
import std.linux.effect.{SystemClock};
fn main() -> i32 can(Ffi) {
    with Clock = SystemClock {};
    let _ = Clock.monotonic_ns();
    return 0i32;
}
""")
    errors, _ = check(manifest, ok=False)
    assert any(e["code"] == "DL4006" and "in effect handler" in e["message"] for e in errors), errors


for flags in ([], ["--sanitize"], ["--release", "--single-unit"], ["--release", "--modular"]):
    subprocess.run([derp, "test", *flags, root / "tests/pass/integer_semantics.derp"],
                   timeout=30, check=True)

with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    probe = folder / "stack.derp"
    obj = folder / "stack.o"
    # Lexical resolution survives specialization into a module that has its
    # own identically named type. No fallback by short owner name.
    (folder / "left.derp").write_text("""pub distinct type Index = u64;
impl Index {
    pub fn new(v: u64) -> Index { return Index(v + 1u64); }
    pub fn foreign(self) -> u64 { return self.0; }
    pub fn wrap[T](v: T) -> T { return v; }
    pub subscript at(self, n: usize) -> u64 { yield self.0; }
}
pub fn make[T](v: T) -> u64 { return Index.new(41u64).get(); }
pub enum Pair { Entry(Index, Index) }
""")
    owner_case = """import left.{Index as Foreign, make, Pair};
distinct type Index = u64;
@test fn check_owner() {
    let own_index = Index.new(41u64);
    assert_eq(own_index.get(), 41u64);
    assert_eq(Foreign.new(41u64).foreign(), 42u64);
    assert_eq(make::[u8](0u8), 42u64);
    let pair = Pair.Entry(Foreign.new(8u64), Foreign.new(9u64));
    match pair { Pair.Entry(a, b) => assert_eq(a.get() + b.get(), 19u64) }
}
"""
    probe.write_text(owner_case)
    subprocess.run([derp, "test", "--sanitize", probe], check=True, timeout=30)
    for value in ("8u64", "9u64"):
        probe.write_text(owner_case.replace(f"Foreign.new({value})", "own_index"))
        errors, _ = check(probe, ok=False)
        assert errors[0]["code"] == "DL2002" and "left.derp:" in errors[0]["expected"], errors
        assert "stack.derp:" in errors[0]["actual"], errors
    for expression, code in (
        ("own_index.foreign()", "DL2001"), ("own_index.at[0usize]", "DL2001"),
        ("Index.wrap::[u64](1u64)", "DL2006"), ("Index.new()", "DL2002"),
        ("Index.new(true)", "DL2002"), ("own_index.get(1u8)", "DL2002"),
        ("Foreign.new()", "DL2002"), ("Foreign.new(1u64, 2u64)", "DL2002"),
        ("[0u8].len(3usize)", "DL2002"), ("AtomicU32.new()", "DL2002"),
    ):
        probe.write_text(owner_case.replace("assert_eq(own_index.get(), 41u64);", f"let z = {expression};"))
        errors, _ = check(probe, ok=False)
        assert errors[0]["code"] == code, (expression, errors)
    # Generic fields, arguments and methods keep their own lexical scopes.
    # A constructor result unwrapped by match or try is a valid receiver.
    (folder / "envelope.derp").write_text("""pub struct Event { pub counter: u32 }
pub struct Envelope[T] { pub local: Event, pub remote: T }
impl[T] Envelope[T] {
    pub fn new(t: T) -> Result[Envelope[T], u32] {
        return Ok(Envelope::[T] { local: Event { counter: 7u32 }, remote: t });
    }
    pub fn echo[V](self, other: V) -> V { return other; }
}
""")
    probe.write_text("""import envelope.{Envelope};
struct Event { value: u64 }
fn load() -> Result[u32, u32] {
    let v = try Envelope::[Event].new(Event { value: 9u64 });
    return Ok(v.echo::[u32](v.local.counter));
}
@test fn lexical() can(Panic) {
    let v = match Envelope::[Event].new(Event { value: 9u64 }) { Ok(m) => move m, Err(_) => panic("new") };
    assert(v.echo::[u64](v.remote.value) == 9u64 && load() == Ok(7u32));
}
""")
    for mode in (["test", "--sanitize"], ["miri", "--test"]):
        subprocess.run([derp, *mode, probe], check=True, timeout=30)
    for name, field in (("first", "a"), ("second", "b")):
        (folder / f"{name}.derp").write_text("""pub struct Same[T] { pub FIELD: T }
impl[T] Same[T] {
    pub fn new(t: T) -> Same[T] { return Same::[T] { FIELD: t }; }
    pub fn get(self) -> T { return self.FIELD; }
}
""".replace("FIELD", field))
    two = """import first.{Same};
import second.{Same as Other};
@test fn both() {
    let a = Same::[u32].new(1u32);
    let b = Other::[u32].new(2u32);
    assert(a.get() == 1u32 && b.get() == 2u32 && b.b == 2u32);
}
"""
    probe.write_text(two)
    for mode in (["test", "--sanitize"], ["miri", "--test"]):
        subprocess.run([derp, *mode, probe], check=True, timeout=30)
    probe.write_text(two.replace("let b =", "let b: Same[u32] ="))
    errors, _ = check(probe, ok=False)
    assert errors[0]["code"] == "DL2002", errors
    for expr, code in (("Frame {}", "DL2002"), ("Frame { ctx: null_mut::[u8]() }", "DL2001")):
        probe.write_text("import rune.{Frame};\nfn forge() -> Frame { return " + expr + "; }")
        errors, _ = check(probe, "-I", root / "libs/rune", "-I", root / "libs/image",
                          "-I", root / "libs/unicode", "-I", root / "libs/input",
                          "-I", root / "libs/dbus", "-I", root / "libs/wayland", ok=False)
        assert errors[0]["code"] == code, errors
    # All order pairs, including the incomparable Release / Acquire case.
    orders = ("Relaxed", "Acquire", "Release", "AcqRel", "SeqCst")
    for success in orders:
        for failure in orders:
            valid = failure == "Relaxed" or (
                failure == "Acquire" and success in ("Acquire", "AcqRel", "SeqCst")
            ) or failure == success == "SeqCst"
            probe.write_text(
                "fn cas(a: AtomicU32) -> Result[u32, u32] {\n"
                f"    return a.compare_exchange(0u32, 1u32, Ordering.{success}, Ordering.{failure});\n}}"
            )
            errors, _ = check(probe, ok=valid)
            if not valid:
                assert [(e["code"], e["line"]) for e in errors] == [("DL2002", 2)], errors
                assert "failure order" in errors[0]["message"], errors
    for count in (256, 257):
        branches = " else ".join(f"if i == {n}u32 {{ return {n}u32; }}" for n in range(count))
        probe.write_text("fn dispatch(i: u32) -> u32 { " + branches + " return 0u32; }")
        diagnostics, _ = check(probe, ok=count <= 256)
        if count > 256:
            assert diagnostics[0]["code"].startswith("DL1"), diagnostics
    probe.write_text("fn example() {}")
    errors, _ = check(probe, "--freestanding", "--target", "i686-unknown-none-elf", ok=False)
    assert errors[0]["code"] == "DL1003", errors
    probe.write_text('''@export("C")
fn stack_probe(i: usize, n: u64) -> u64 can(Asm) {
    asm("nop");
    var a: [u64; 8] = [0u64; 8];
    a[i & 7usize] = n;
    return a[0usize];
}
''')
    for arch in ("x86_64", "aarch64"):
        triple = arch + "-unknown-none-elf"
        subprocess.run([derp, "build", "--freestanding", "--target", triple, "--release", "--obj",
                        "--cflag", "-mred-zone", probe, "-o", obj], check=True, timeout=15)
        asm = subprocess.check_output(["llvm-objdump", "-d", "--no-show-raw-insn", obj], text=True)
        assert "<stack_probe>:" in asm and re.search(r"\bnop\b", asm), asm
        if arch == "x86_64":
            frame = re.search(r"subq\s+\$(0x[0-9a-f]+|[0-9]+), %rsp", asm)
            assert frame and int(frame[1], 0) >= 64, asm
        else:
            assert not re.search(r"\b[qvd][0-9]+\b", asm), asm
    for fixture in ("early_boot", "http_stream", "flow_and_fmt"):
        early = root / f"tests/pass/{fixture}.derp"
        for arch in ("x86_64", "aarch64"):
            triple = arch + "-unknown-none-elf"
            subprocess.run([derp, "build", "--no-alloc", "--freestanding", "--target", triple,
                            "--release", "--obj", early, "-o", obj], check=True, timeout=15)
            imports = subprocess.check_output(["llvm-nm", "-u", "--format=posix", obj], text=True)
            assert all(row.split()[0] in {"memset", "memcpy", "memmove", "derp_trap"}
                       for row in imports.splitlines()), imports

    # A real freestanding object must pass its exact message through the platform ABI.
    probe.write_text('@export("C") fn stop() can(Panic) { panic("early boot failure"); }')
    subprocess.run([derp, "build", "--freestanding", "--target", "x86_64-unknown-none-elf",
                    "--release", "--obj", probe, "-o", obj], check=True)
    exe = folder / "stop"
    subprocess.run(["clang", "-no-pie", obj, root / "tests/ffi/trap.c", "-x", "c", "-", "-o", exe],
                   input=b"extern void stop(void); int main(void) { stop(); }", check=True)
    trapped = subprocess.run([exe], capture_output=True, timeout=5)
    assert trapped.returncode == 101 and trapped.stderr == b"early boot failure\n", trapped
    # The profile is checked across imported modules even on warm graph-cache hits.
    child = folder / "dep.derp"
    probe.write_text("import dep.{f}; fn run() { f(); }")
    cached = [probe, "--target-dir", folder / "noalloc"]
    for dependency in ("import std.alloc.vec.{Vec};", "fn unused[T](x: T) can(Alloc) {}"):
        child.write_text(dependency + " pub fn f() {}")
        check(*cached, "--freestanding")
        diags, _ = check(*cached, "--freestanding", "--no-alloc", ok=False)
        assert diags[0]["code"] == "DL4007", diags

    probe.write_text('@abi("win64")\nfn f() {}\n')
    cache = folder / "abi-cache"
    check(probe, "--target", "x86_64-unknown-none-elf", "--target-dir", cache)
    errors, _ = check(probe, "--target", "aarch64-unknown-none-elf", "--target-dir", cache, ok=False)
    assert [(d["code"], d["line"]) for d in errors] == [("DL1003", 2)], errors

    mismatches, _ = check(root / "tests/fail/return_value_type.derp", ok=False)
    assert [(d["code"], d["line"]) for d in mismatches] == [
        ("DL2002", n) for n in (2, 3, 4, 5, 7, 7, 8, 9, 11, 12, 13, 14, 15)
    ], mismatches
    lines = (root / "tests/fail/return_value_type.derp").read_bytes().splitlines()
    spans = [lines[d["line"] - 1][d["column"] - 1:d["end_column"] - 1].decode() for d in mismatches]
    assert spans == ["4294967296u64", "return;", "false", '"no"', "1u8", "b", "false",
                     "0u64", "2u64", "false", "false", "0u8", "n"], spans
    assert [(d["expected"], d["actual"]) for d in mismatches] == [
        ("u32", "u64"), ("u32", "()"), ("u32", "bool"), ("u32", "Slice[u8]"),
        ("bool", "u8"), ("u32", "bool"), ("u32", "bool"), ("u8", "u64"),
        ("u32", "u64"), ("u32", "bool"), ("u32", "bool"), ("bool", "u8"), ("bool", "u32")]
    named = root / "tests/pass/inferred_views.derp"
    contract = json.loads(subprocess.check_output([derp, "inspect", named, "--line", "10", "--column", "17"]))
    assert contract["signature"].startswith("fn cut("), contract
    assert contract["borrow_source"] == "input" and not contract["independent_of_inputs"], contract
    for name, origin in [("forward", "a"), ("independent", None), ("odd", "b")]:
        line = next(i for i, row in enumerate(named.read_text().splitlines(), 1) if row.startswith(f"fn {name}("))
        info = json.loads(subprocess.check_output([derp, "inspect", named, "--line", str(line), "--column", "4"]))
        assert info["borrow_source"] == origin and info["independent_of_inputs"] == (origin is None), info
    assert contract["result_contains_view"]
    watch = root / "tests/fail/watch_after_close.derp"
    conflict, = check(watch, ok=False)[0]
    assert (conflict["code"], conflict["line"], conflict["column"], conflict["end_column"]) == (
        "DL3002", 5, 13, 33), conflict
    site, last = conflict["related"]
    assert last == dict(role="last_use", file=str(watch), line=6, column=11, end_line=6, end_column=19), last
    assert site == dict(role="borrow", file=str(watch), line=4, column=5, end_line=4, end_column=48), site
    live = lsp_diagnostic(watch, watch.read_text().replace("    let ", "    /*😺*/ let "))
    assert live["range"] == dict(start=dict(line=4, character=19), end=dict(line=4, character=39)), live
    related, use = live["relatedInformation"]
    assert use["message"] == "last_use" and use["location"]["range"] == dict(
        start=dict(line=5, character=10), end=dict(line=5, character=18)), use
    loop = root / "tests/fail/mir_slice_live_across_continue.derp"
    conflict, = check(loop, ok=False)[0]
    assert conflict["line"] == 13 and [(s["role"], s["line"]) for s in conflict["related"]] == [
        ("borrow", 6), ("last_use", 10)], conflict
    assert related["message"] == "borrow" and related["location"]["range"] == dict(
        start=dict(line=3, character=11), end=dict(line=3, character=54)), related
    moved, = check(root / "tests/fail/double_move_linear.derp", ok=False)[0]
    assert (moved["code"], moved["line"], moved["column"], moved["end_column"]) == (
        "DL3102", 11, 5, 20), moved
    for name, code, cause, line in (
        ("proof_cap_after_release", "DL4001", "IrqMasked in bad_after_release -> needs_irq_masked", 4),
        ("cpu_local_unpinned", "DL4001", "PinnedCpu in read_bad -> @cpu_local access", None),
        ("irq_masked_missing", "DL4001", "IrqMasked in main -> needs_irqs_off", 2),
        ("across_yield_irq_masked", "DL4003", "Block forbidden while holding IrqMasked in bad_block_under_irq_masked -> may_block", 4),
    ):
        proof = check(root / f"tests/fail/{name}.derp", ok=False)[0][0]
        assert proof["code"] == code and cause in proof["message"] and proof["column"], proof
        if line:
            assert [(r["role"], r["line"]) for r in proof["related"]] == [("declaration", line)], proof
    discard = check(root / "tests/fail/result_discard.derp", ok=False)[0][0]
    assert discard["code"] == "DL2011" and discard["end_column"] - discard["column"] == 3, discard
    tails = check(root / "tests/fail/discard_tail.derp", ok=False)[0]
    assert [(d["code"], d["line"]) for d in tails] == [
        ("DL2011", 3), ("DL2011", 4), ("DL2011", 5), ("DL2011", 6), ("DL2011", 6)], tails
    assert all("try expr" not in d["suggestions"] and not d.get("edits") for d in tails)
    missing = check(root / "tests/fail/missing_return.derp", ok=False)[0]
    assert [(d["code"], d["line"]) for d in missing] == [
        ("DL2003", 2), ("DL2003", 5), ("DL2003", 6)], missing
    info = subprocess.check_output([derp, "inspect", root / "tests/pass/lex_propagation.derp",
                                    "--line", "3", "--column", "5"])
    assert json.loads(info)["signature"] == "fn propagate(inout cleanup: u32) -> Result[u64, Fault]"
    owned = json.loads(subprocess.check_output([derp, "inspect", root / "tests/pass/owned_thread.derp",
                                                 "--line", "5", "--column", "5"]))
    assert owned["effects"] == ["Alloc"] and owned["parameters"][0]["must_consume"]
    assert any("dispose(own self" in c["signature"] for c in owned["direct_calls"])
    def inspect(path, line, token):
        row = path.read_text().splitlines()[line - 1]
        prefix = row[:row.index(token)]
        col = len(prefix.encode("utf-16-le")) // 2 + 1
        return json.loads(subprocess.check_output([derp, "inspect", path, "--line", str(line),
                                                    "--column", str(col)], timeout=15))

    def public(path):
        result = subprocess.check_output([derp, "inspect", path, "--public"], text=True, timeout=15)
        return [json.loads(row) for row in result.splitlines()]

    sample = root / "tests/pass/specialize.derp"
    ident = inspect(sample, 1, "identity")
    assert [s["arguments"] for s in ident["specializations"]] == [["u32"], ["u64"]]
    assert ident["generic_parameters"] == [dict(name="T", kind="type", accepts_linear=False, bounds=[])]
    assert "result_non_copy" not in ident
    choice = inspect(sample, 17, "choose")
    assert choice["specializations"][0]["arguments"] == ["4096", "u64"]
    effect = inspect(root / "tests/pass/closures.derp", 38, "run")
    assert effect["signature"].count("can(E)") == 2, effect
    assert effect["generic_parameters"] == [dict(name="E", kind="effect", propagated=True)]

    def register_get(path):
        item, = (r for r in public(path) if r.get("owner") == "StridedRegArray" and r["name"] == "get")
        use, = item["member_uses"]
        row, = (i for i, line in enumerate(Path(item["file"]).read_text().splitlines(), 1)
                if "return Reg.bind(part)" in line)
        assert use == dict(parameter="Reg", member="bind", static=True, arguments=1, line=row), item
        return item

    decl = register_get(root / "std/kernel/mmio.derp")
    assert decl["specializations"] == []
    checked = register_get(root / "tests/pass/mmio_registers.derp")
    assert checked["specializations"][0]["arguments"][-1] == "4"

    vec = public(root / "std/alloc/vec.derp")
    assert {r["parameters"][0]["mode"] for r in vec
            if r.get("owner") == "Vec" and r["name"] == "at"} == {"in", "inout"}
    push, = (r for r in vec if r.get("owner") == "LinearVec" and r["name"] == "push")
    assert push["generic_parameters"][0]["accepts_linear"] and push["parameters"][1]["mode"] == "own"
    assert push["result_type"] == "Result[(), Unstored[T]]" and push["error_type"] == "Unstored[T]"
    heap = root / "tests/pass/heap_client.derp"
    calls = [json.loads(row) for row in subprocess.check_output([derp, "inspect", heap, "--calls"]).splitlines()]
    pushes = [r for r in calls if r["caller_file"] == str(heap) and r["name"] == "push" and r["file"].endswith("/alloc/vec.derp")]
    assert {r["declaration_line"] for r in pushes} == {v["line"] for v in vec if v["name"] == "push"}
    assert all(r["caller_file"] == str(heap) and ".push(" in heap.read_text().splitlines()[r["line"]-1] for r in pushes)
    assert all(r["source_version"] == version(Path(r["file"])) for r in pushes)

    # SpanOptions defaults come from telemetry.derp. A dynamic call belongs
    # to the caller's source line, even after expanding these defaults.
    cache = root / "tests/pass/cache_keys_upstream.derp"
    calls = map(json.loads, subprocess.check_output([derp, "inspect", cache, "--calls"]).splitlines())
    dispatches = [r for r in calls if r["caller_file"] == str(cache) and r["caller"] == "context"
                  and r["name"] == "TracerIface" and r["operation"] == "dispatch"]
    lines = cache.read_text().splitlines()
    assert dispatches and all("Tracer." in lines[r["line"] - 1] for r in dispatches), dispatches

    browser = root / "tests/pass/log_browser.derp"
    calls = map(json.loads, subprocess.check_output([derp, "inspect", browser, "--calls"]).splitlines())
    defaults = [r for r in calls if r["caller_file"] == str(browser) and r["name"] == "PrettyMode"
                and r["operation"] == "construct"]
    lines = browser.read_text().splitlines()
    assert defaults and all("PrettyOptions {" in lines[r["line"] - 1] for r in defaults), defaults

    boot = root / "tests/pass/early_boot.derp"
    arena = root / "std/core/arena.derp"
    calls = [json.loads(row) for row in subprocess.check_output([derp, "inspect", boot, "--calls"]).splitlines()]
    access, = (r for r in calls if r["operation"] == "subscript" and r["file"] == str(arena))
    nested, = (r for r in calls if r["name"] == "is_valid" and r["caller"] == "at")
    for record, path, token in ((access, boot, "records.at["), (nested, arena, "is_valid(")):
        assert record["caller_file"] == str(path) and record["caller_version"] == version(path)
        assert token in path.read_text().splitlines()[record["line"] - 1]
        assert record["test"] and not record["direct"] and record["entry"] == "log_record"
        assert "fn log_record(" in boot.read_text().splitlines()[record["entry_line"] - 1]

    def state(path, line, col=5):
        row = json.loads(subprocess.check_output([derp, "inspect", path, "--state", "--line", str(line),
                                                  "--column", str(col)]))
        assert (row["encoding"], row["base"], row["source_version"]) == ("utf-8", 1, version(path))
        assert row["has_errors"] is False and row["error_count"] == 0
        (point,) = row["points"]
        assert point["range"]["line"] == line
        return point

    partial = root / "tests/pass/partial_inputs.derp"
    partial_lines = partial.read_text().splitlines()
    at_finish = partial_lines.index("    try finish(move inner, stop == 2u32, inout log);") + 1
    armed = state(partial, at_finish)
    spent = state(partial, at_finish + 1)
    assert len(armed["cleanups"]) == 2
    assert all(c["error_only"] and "owner" in c for c in armed["cleanups"])
    assert armed["cleanups"][0]["owner"] != armed["cleanups"][1]["owner"]
    assert spent["cleanups"] == armed["cleanups"][1:]

    locks = root / "tests/pass/ordered_locks.derp"
    lock_lines = locks.read_text().splitlines()
    outside = lock_lines.index("    let mutex = OrderedMutex::[u32, 1].new(7u32);") + 1
    inside = lock_lines.index("        value += 1u32;") + 1
    assert state(locks, outside)["lock_bound"] == {"maximum": 1}
    assert state(locks, inside, 9)["lock_bound"] == {"maximum": 0}
    ordered, = (r for r in public(root / "std/core/sync.derp")
                if r.get("owner") == "OrderedMutex" and r["name"] == "with")
    assert ordered["lock_bound"] == {"parameter": "LEVEL", "strict": False}
    assert "LockLevel < LEVEL" in ordered["parameters"][1]["type"]

    point_file = folder / "point.derp"
    point_file.write_text("""linear struct Token { id: u32 }
fn spend(own t: Token) { let Token { id: _ } = move t; }

fn f(own first: Token, own second: Token, inout n: u32) -> Result[u32, u32] {
    var base = [42u32; 4];
    let view = base[..];
    defer spend(move second);
    errdefer { n += 1u32; }
    let slot = inout n;
    spend(move first);
    let at = view[0];
    slot += at;
    return Ok(at);
}
""")
    point = state(point_file, 11)
    slots = {v["name"]: v for v in point["bindings"]}
    assert slots["first"]["state"] == "moved" and not slots["first"]["must_consume"]
    assert slots["second"]["state"] == "live" and slots["second"]["must_consume"]
    assert point["cleanups"] == [dict(line=8, error_only=True), dict(line=7, error_only=False)]
    view, alias = sorted(point["loans"], key=lambda loan: loan["exclusive"])
    assert view["alias"] == slots["view"]["id"] and view["owner"] == slots["base"]["id"]
    assert view["last_use"]["line"] == 11 and view["origin"]["line"] == 6 and not view["lexical"]
    assert alias["owner"] == slots["n"]["id"] and alias["lexical"] and alias["last_use"] is None
    assert state(point_file, 12)["loans"] == [alias]
    point_file.write_text(point_file.read_text().replace("let at = view[0];", "n += 1u32; let at = view[0];"))
    conflict = json.loads(subprocess.check_output([derp, "inspect", point_file, "--state", "--line", "11", "--column", "5"]))
    assert conflict["has_errors"] and conflict["error_count"] >= 1, conflict
    (failed_point,) = conflict["points"]
    assert failed_point["cleanups"] == point["cleanups"] and len(failed_point["loans"]) == 2, failed_point
    assert any(v["must_consume"] and v["name"] == "second" for v in failed_point["bindings"])
    diag = next(d for d in check(point_file, ok=False)[0] if d["code"] == "DL3002")
    assert diag["state_hint"]["name"] == "n" and diag["state_hint"]["borrow_line"] == 9, diag
    owned = root / "tests/pass/owned_array.derp"
    loop = owned.read_text().splitlines().index("        let n = inspect(value);") + 1
    assert state(owned, loop, 9)["function"] == "each_ticket_once"
    irq = root / "tests/pass/systems_features.derp"
    lock = next(i for i, row in enumerate(irq.read_text().splitlines(), 1) if "var ig = GLOBAL_IRQLOCK.lock()" in row)
    held = state(irq, lock)
    assert held["bindings"][0]["proof"] == "IrqMasked" and "IrqMasked" in held["effects"]
    assert "IrqMasked" not in state(irq, lock - 1)["effects"]
    irq_lines = irq.read_text().splitlines()
    release = irq_lines.index("    (move irq).release();", lock) + 1
    after = irq_lines.index("    let pin = trust(Assume) { CpuPin.assume_pinned(0) };", release) + 1
    assert "IrqMasked" in state(irq, release)["effects"]
    assert "IrqMasked" not in state(irq, after)["effects"]
    pre = 'fn f(x: u32) -> bool { if x == 0u32 { let x = true; /*猫🌍*/ '
    point_file.write_text(pre + 'return x; } return false; }')
    shadow = state(point_file, 1, 1 + len(pre.encode("utf-16-le")) // 2)
    assert shadow["range"]["column"] == 1 + len(pre.encode())
    assert [(b["type"], b["visible"]) for b in shadow["bindings"] if b["name"] == "x"] == [
        ("u32", False), ("bool", True)]
    for flags in (["--state"], ["--public", "--calls"], ["--public", "--line", "1", "--column", "1"]):
        assert subprocess.run([derp, "inspect", point_file, *flags], capture_output=True).returncode == 2

    # A caller's local function must never capture a template's imported function.
    (folder / "helper.derp").write_text("pub fn resize(n: u32) -> u32 { return n; }")
    (folder / "template.derp").write_text("import helper.{resize}; pub fn fill[T](v: T) -> u32 { return resize(4u32); }")
    point_file.write_text("import template.{fill}; fn resize(x: bool) -> bool { return x; } fn use_it() -> u32 { return fill::[bool](false); }")
    check(point_file)
    types = folder / "kinds.derp"
    types.write_text("""pub struct Resource { pair: (Nested, u32) }
pub struct Nested { token: Token }
pub linear struct Token {}
pub enum Counter { Value(AtomicU32), None }
pub fn read(r: Resource, dst: MutSlice[u8]) { }
""")
    kinds = {r["name"]: r for r in public(types)}
    for t in ("Resource", "Nested", "Token"):
        assert kinds[t]["non_copy"] and kinds[t]["must_consume"], kinds[t]
    assert kinds["Counter"]["non_copy"] and not kinds["Counter"]["must_consume"]
    assert all(p["non_copy"] and not p["must_consume"] for p in kinds["read"]["parameters"])

    symbols = folder / "symbols.derp"
    symbols.write_text("""struct One { n: u32 }
struct Two { n: bool }
impl One { fn get(self) -> u32 { return self.n; } }
impl Two { fn get(self) -> bool { return self.n; } }
fn x() -> u32 { return 1u32; }
fn run(t: Two) -> bool {
    let x = One { n: 1u32 };
    if t.get() { let x = false; return x; }
    let z = x.get();
    return t.n;
}
fn choose(flag: bool) -> u8 {
    let a = [1u8];
    let b = [2u8];
    let bytes = if flag { a[..] } else { b[..] };
    return bytes[0];
}
fn payload(inout data: [u8; 4]) -> MutSlice[u8] { return data.as_mut_slice(); }
fn annotated() -> u32 { let s = "猫🌍 x"; return x(); }
fn len() -> bool { return false; }
fn builtin(s: Slice[u8]) -> usize { return s.len(); }
""")
    first = inspect(symbols, 7, "x =")
    assert first["type"] == "One" and first["line"] == 7 and first["kind"] == "local", first
    assert first["methods"] == ["fn get(self: One) -> u32"]
    assert inspect(symbols, 9, "x.get") == first
    assert inspect(symbols, 8, "x;")["type"] == "bool"
    assert inspect(symbols, 8, "get")["line"] == 4
    assert inspect(symbols, 9, "get")["line"] == 3
    assert inspect(symbols, 3, "get")["line"] == 3
    assert inspect(symbols, 6, "t:") == inspect(symbols, 10, "t.n")
    assert inspect(symbols, 18, "payload")["borrow_source"] == "data"
    assert inspect(symbols, 19, 'x"') is None
    assert inspect(symbols, 19, "x()")["line"] == 5
    assert inspect(symbols, 21, "len") is None
    chosen = inspect(symbols, 16, "bytes")
    assert chosen["local_origins"] == [dict(name="a", line=13), dict(name="b", line=14)], chosen
    assert [b["source"] for b in chosen["borrows"]] == ["a", "b"]
    parts = inspect(root / "tests/pass/read_view.derp", 14, "parts")
    assert parts["local_origins"] == [dict(name="buf", line=13)], parts
    data = inspect(root / "tests/pass/owned_thread.derp", 6, "data")
    assert data["linear"] and data["non_copy"] and data["mode"] == "own" and data["must_consume"]
    call = inspect(root / "tests/pass/owned_thread.derp", 16, "start")
    assert call["file"].endswith("/std/linux/thread.derp") and "own item: StrBuf" in call["signature"], call
    assert call["result_non_copy"] and call["result_linear"]
    # Unsaved editor text changes the shadowed binding and shifts the method token.
    edited = symbols.read_text().replace("if t.get()", "if !t.get()").replace("let x = false", "let x = 1u32").replace("return x;", "return x == 1u32;")
    def query(i, method, line, token):
        row = edited.splitlines()[line - 1]
        col = len(row[:row.index(token)].encode("utf-16-le")) // 2
        return dict(id=i, method="textDocument/"+method, params=dict(
            textDocument=dict(uri=symbols.as_uri()), position=dict(line=line-1, character=col)))
    answers = lsp_replies(symbols, edited, query(3, "hover", 8, "x =="), query(4, "definition", 8, "get"),
                          query(5, "definition", 9, "x.get"), query(6, "hover", 9, "get"))
    results = {m["id"]: m["result"] for m in answers if "result" in m}
    assert "x: u32" in results[3]["contents"]["value"], results
    assert results[4]["range"]["start"]["line"] == 3 and results[5]["range"]["start"]["line"] == 6, results
    assert "fn get(self: One)" in results[6]["contents"]["value"], results

    graph = folder / "graph.derp"
    graph.write_text("""fn entry() can(Block) { middle(); middle(); }
fn middle() can(Block) { leaf(); }
fn leaf() can(Block) { entry(); }
""")
    def inspect_graph():
        return json.loads(subprocess.check_output([derp, "inspect", graph, "--line", "1",
                                                   "--column", "5"], timeout=10))

    info = inspect_graph()
    assert not info["effect_paths_truncated"]
    assert [(e["parent"], e["call_line"], e["line"], e["effects"]) for e in
            info["effect_paths"]] == [(0, 1, 2, ["Block"]), (1, 2, 3, ["Block"])], info
    graph.write_text("fn entry() can(Block) { f0(); }\n" + "".join(
        f"fn f{i}() can(Block) {{ f{i+1}(); }}\n" for i in range(65)) + "fn f65() can(Block) {}")
    info = inspect_graph()
    assert info["effect_paths_truncated"] and len(info["effect_paths"]) == 64
    # A generic definition alone has no proof for an instance.
    queue = folder / "queue.derp"
    queue.write_text("""pub struct Queue[const N: usize] { pub data: [u32; N] }
impl[const N: usize] Queue[N] {
    pub fn first(self) -> u32 ensures(result == self.data[0]) { return self.data[0]; }
}
""")
    entry = folder / "instance.derp"
    entry.write_text("import queue.{Queue}; pub fn front(q: Queue[2]) -> u32 { return q.first(); }")
    required = folder / "proofs.toml"
    coverage = folder / "report.json"

    def gate(source, owner, minimum, succeeds):
        required.write_text(f'''[[proof]]
entry = "{source.name}"
module = "queue.derp"
owner = "{owner}"
[proof.require.first]
conditions."array index out of bounds" = {minimum}
''')
        p = subprocess.run([sys.executable, root / "tools/proof_coverage.py", required,
                            "--out", coverage, "--derp", derp], capture_output=True, timeout=15)
        assert p.returncode == (0 if succeeds else 1), p
        data = json.loads(coverage.read_text())
        assert data["summary"]["passed"] == succeeds, (data, p)
        return data["reports"][0]["errors"]

    gate(entry, "Queue__2", 1, True)
    assert "missing specialization" in gate(queue, "Queue__2", 1, False)[0]
    assert "missing specialization" in gate(entry, "Queue__3", 1, False)[0]
    assert "needs 99" in gate(entry, "Queue__2", 99, False)[0]

    proof = folder / "proof.derp"
    for clauses in ("requires(x == 0u8 && x == 1u8)", "requires(x == 0u8) requires(x == 1u8)"):
        proof.write_text(f"fn impossible(x: u8) -> u8 {clauses} ensures(result != x) {{ return x; }}")
        result = subprocess.run([derp, "verify", "--json", "--no-verify-cache", proof],
                                capture_output=True, timeout=10)
        rows = list(map(json.loads, result.stdout.splitlines()))
        assert result.returncode == 1 and rows[-1]["kind"] == "entry", result
        assert rows[-1]["status"] == "infeasible" and not any(r["status"] == "proved" for r in rows), rows
    proof.write_text("fn possible(x: u8) -> u8 requires(x == 0u8) ensures(result != x) { return x; }")
    result = subprocess.run([derp, "verify", "--json", proof], capture_output=True, timeout=10)
    rows = list(map(json.loads, result.stdout.splitlines()))
    assert result.returncode == 1 and [r["status"] for r in rows] == [
        "assumed", "satisfiable", "counterexample"], result
    assert rows[-1]["counterexample"] == "x = 0", rows
    proof.write_text("fn div(x: u64) -> u64 can(Assume) { assume(x != 0u64); return 1u64 / x; }\nfn empty() {}")
    records = [json.loads(line) for line in subprocess.check_output(
        [derp, "verify", "--json", proof], timeout=10).splitlines()]
    assert [(r["kind"], r["status"]) for r in records] == [
        ("builtin", "assumed"), ("condition", "conditional"), ("body", "unknown")]
    bad = subprocess.run([derp, "verify", "--json", root / "tests/verify_fail/div_by_zero.derp"],
                         capture_output=True, timeout=10)
    assert bad.returncode == 1 and json.loads(bad.stdout)["status"] == "counterexample"
    assert "b = 0" in json.loads(bad.stdout)["counterexample"], bad.stdout
    errors, _ = check(root / "tests/fail/dma_mmio.derp", ok=False)
    assert errors[0]["related"][0]["file"].endswith("/std/kernel/hw.derp")
    assert errors[0]["related"][0]["line"] > 0
    assert [r["enforcement"] for r in records] == ["assumption", "runtime", "unknown"]
    emitted = folder / "conditional.c"
    subprocess.run([derp, "emit-c", "--verify-elide-checks", proof, "-o", emitted],
                   check=True, capture_output=True, timeout=10)
    assert "= dl_div_u64(" in emitted.read_text()
    proof.write_text("fn independent(x: u64) -> u64 can(Assume) { assume(x != 0u64); return x / 2u64; }")
    conditions = [json.loads(line) for line in subprocess.check_output(
        [derp, "verify", "--json", proof], timeout=10).splitlines()]
    assert conditions[-1]["status"] == "proved", conditions
    view = json.loads(subprocess.check_output([derp, "inspect", root / "tests/pass/read_view.derp",
                                              "--line", "3", "--column", "5"]))
    assert view["borrow_source"] == "s" and view["static_possible"]
    assert "Assume in bad -> identity_dma" in errors[0]["message"]
    dep = folder / "deps"
    dep.mkdir()
    main = folder / "main.derp"
    child = dep / "child.derp"
    main.write_text("import child.{f}; fn main() -> i32 { return f(); }")
    valid = "pub fn f() -> i32 { return 1i32; }"
    child.write_text(valid)
    args = [main, "-I", dep, "--stats", "--target-dir", folder / "cache"]
    assert "MISS" in check(*args)[1]
    assert "HIT" in check(*args)[1]
    stamp = child.stat().st_mtime_ns
    child.write_text(valid.replace("1i32", "oops"))
    os.utime(child, ns=(stamp, stamp))
    broken, stats = check(*args, ok=False)
    assert "HIT" not in stats and broken == check(main, "-I", dep, ok=False)[0]
    child.write_text(valid)
    local = folder / "child.derp"
    local.write_text(valid)
    assert "MISS" in check(*args)[1]
    local.write_text("import std.linux.fs.{File}; pub fn f() -> i32 { return 0i32; }")
    assert not check(*args)[0]
    assert check(*args, "--freestanding", ok=False)[0][0]["code"] == "DL4007"
    local.write_text("import std.core.text.{SmallStr}; pub fn f() -> i32 { return 0i32; }")
    assert not check(*args, "--freestanding")[0]
    local.write_text("""import std.alloc.str.{StrBuf};
fn unused[T](x: T) can(Block) { trust(RawPtr) {} }
pub fn f() -> i32 { let arr = [1u64; 8]; let copy = arr; return copy[0] as i32; }
""")
    manifest = folder / "derp.toml"
    package = '[package]\nname = "probe"\nentry = "main.derp"\n[policy]\n'
    manifest.write_text(package + 'allow_imports = ["child"]\nforbid_caps = ["Block", "RawPtr"]\nwarn_large_copy_bytes = 16\n')
    diags, _ = check(manifest, ok=False)
    assert [d["code"] for d in diags] == ["DL4006", "DL4006", "DL2010", "DL5003"], diags
    assert all(d["file"] == str(local) for d in diags)
    assert diags[-1]["severity"] == "warning" and "64 bytes" in diags[-1]["message"]
    manifest.write_text(package + 'allow_imports = ["child", "std.*"]\nallow_caps = ["Block", "RawPtr"]\n')
    assert not check(manifest)[0]
    manifest.write_text(package + 'allow_caps = ["Unknown"]\n')
    assert "unknown capability" in check(manifest, ok=False)[0][0]["message"]
    manifest.write_text(package + "max_trust_per_file = 0\n")
    assert "trust count 1" in check(manifest, ok=False)[0][0]["message"]
    local.write_text("""@extern("C") fn external();
fn task() -> Result[(), u32] { return Ok(()); }
pub fn f() -> i32 { let _ = task(); return 2i32; }
""")
    manifest.write_text(package + "max_extern_per_file = 0\nmax_discarded_results_per_file = 0\n")
    errors, _ = check(manifest, ok=False)
    assert len(errors) == 2 and "extern count 1" in errors[0]["message"] and "Result count 1" in errors[1]["message"]
    manifest.write_text(package + "max_extern_per_file = 1\nmax_discarded_results_per_file = 1\n")
    assert not check(manifest)[0]
    for v in ("-1", "3xyz", "4294967296", "1\nmax_trust_per_file = 2"):
        manifest.write_text(package + f"max_trust_per_file = {v}\n")
        assert "invalid or duplicate" in check(manifest, ok=False)[0][0]["message"]
    manifest.unlink()
    # One live process sees edits to the same interned signature and a
    # recovery. The input on disk deliberately differs from every buffer.
    def changed(text):
        return dict(method="textDocument/didChange", params=dict(
            textDocument=dict(uri=main.as_uri()), contentChanges=[dict(text=text)]))

    typed = ("fn take(x: Option[u32]) -> Option[u32] { return x; }\n"
             "fn wrap(x: Option[u32]) -> Option[u32] { return take(x); }")
    bad = typed.replace("Option[u32]", "Option[bool]", 2)
    replies = lsp_replies(main, typed, changed(bad), changed(typed), changed(typed + " // same"))
    batches = [msg["params"]["diagnostics"] for msg in replies
               if msg.get("method") == "textDocument/publishDiagnostics"]
    assert len(batches) == 4 and batches[0] == batches[2] == batches[3] == [], batches
    assert batches[1] and all(d["code"] == "DL2002" for d in batches[1]), batches

    # No signature or call site changes. Only the return in the leaf selects another input.
    good = ("fn leaf(x: Slice[u8], y: Slice[u8]) -> Slice[u8] { return x; }\n"
            "fn mid(a: Slice[u8], b: Slice[u8]) -> Slice[u8] { return leaf(b, a); }\n"
            'fn outer() { var buf = [1u8]; let v = mid(buf[..], "x"); buf[0] = 2u8; let _ = v[0]; }')
    wrong = good.replace("return x;", "return y;")
    def hover_mid(i):
        return dict(id=i, method="textDocument/hover", params=dict(
            textDocument=dict(uri=main.as_uri()), position=dict(line=1, character=3)))
    replies = lsp_replies(main, good, hover_mid(3), changed(wrong), hover_mid(4), changed(good))
    batches = [msg["params"]["diagnostics"] for msg in replies
               if msg.get("method") == "textDocument/publishDiagnostics"]
    assert len(batches) == 3 and batches[0] == batches[2] == [], batches
    assert [d["code"] for d in batches[1]] == ["DL3002"], batches
    results = {m["id"]: m["result"] for m in replies if "result" in m}
    for i, name in [(3, "b"), (4, "a")]:
        assert f"result borrows from {name}" in results[i]["contents"]["value"], results

    source = 'fn main() -> i32 { let x = "é🌍"; return 0i32?; }'
    main.write_text(source)
    diag = check(main, ok=False)[0][0]
    assert diag["end_column"] == diag["column"] + 1 and "try expr" in diag["suggestions"]
    assert "edits" not in diag and diag["source_version"] == version(main)
    assert (diag["encoding"], diag["base"]) == ("utf-8", 1)
    assert diag["column"] == len(source.split("?")[0].encode()) + 1 and diag["line"] == 1
    diagnostic = lsp_diagnostic(main, source)
    start = len(source.split("?")[0].encode("utf-16-le")) // 2
    assert diagnostic["range"]["start"] == dict(line=0, character=start), diagnostic
    assert diagnostic["code"] == diag["code"]
    change = changed("fn good() {}")
    change["params"]["textDocument"]["version"] = 44
    replies = lsp_replies(main, source, change)
    assert replies[0]["result"]["capabilities"]["positionEncoding"] == "utf-16"
    versions = [m["params"]["version"] for m in replies if m.get("method") == "textDocument/publishDiagnostics"]
    assert versions == [1, 44]
    main.write_text('fn get() -> Result[u32, u32] { return Ok(4u32); }\n'
                    'fn f() -> Result[u32,u32] { let s = "é🌍"; let n = get()?; return Ok(n); }')
    diag, = check(main, "--freestanding", "--no-alloc", "-I", folder, ok=False)[0]
    assert diag["recheck"] == [str(derp), "check", "--json", str(main), "--freestanding", "--no-alloc", "-I", str(folder)]
    assert diag["source_version"] == version(main)
    edit, = diag["edits"]
    lines = main.read_bytes().splitlines(keepends=True)
    row = edit["line"] - 1
    begin, end = edit["column"] - 1, edit["end_column"] - 1
    assert lines[row][begin:end] == edit["original"].encode() == b"get()?"
    assert edit["replacement"] == "try get()"
    lines[row] = lines[row][:begin] + edit["replacement"].encode() + lines[row][end:]
    main.write_bytes(b"".join(lines))
    assert diag["source_version"] != version(main)
    subprocess.run(diag["recheck"], check=True, timeout=15)

    source = 'fn pick(b: bool) -> bool { return b; }\nfn f() -> u32 { let s = "é🌍"; return pick(\n    false); }'
    main.write_text(source)
    diag = check(main, ok=False)[0][0]
    prefix = source.splitlines()[1].split("pick(")[0]
    assert (diag["line"], diag["column"], diag["end_line"], diag["end_column"]) == (
        2, len(prefix.encode()) + 1, 3, 11), diag
    diagnostic = lsp_diagnostic(main, source)
    assert diagnostic["range"] == dict(start=dict(line=1, character=len(prefix.encode("utf-16-le")) // 2),
                                       end=dict(line=2, character=10)), diagnostic
    assert diagnostic["data"] == dict(actual="bool", expected="u32"), diagnostic

    child = folder / "child.derp"
    child.write_text("pub fn convert[T](x: T) -> u32 {\n    return x;\n}\n")
    main.write_text("import child.{convert};\nfn value() -> u32 {\n    return convert::[bool](true);\n}\n")
    errors, _ = check(main, ok=False)
    assert len(errors) == 1 and errors[0]["file"] == str(child) and errors[0]["line"] == 2, errors
    assert (errors[0]["column"], errors[0]["end_column"]) == (12, 13), errors
    assert errors[0]["expected"] == "u32" and errors[0]["actual"] == "bool", errors
    assert errors[0]["source_version"] == version(child) and "edits" not in errors[0]
    assert errors[0]["related"] == [dict(role="instantiation", file=str(main),
                                          line=3, name="convert__in_1__fn_bool")], errors
    assert check(main, "--modular", "--target-dir", folder / "body", ok=False)[0] == errors
    diagnostic = lsp_diagnostic(main, main.read_text())
    assert diagnostic["range"]["start"]["line"] == 2, diagnostic
    related = diagnostic["relatedInformation"][0]["location"]
    assert related["uri"] == child.as_uri() and related["range"]["start"]["line"] == 1, related
    assert related["range"] == dict(start=dict(line=1, character=11), end=dict(line=1, character=12))
    prefix = '    let s = "猫🌍"; return '
    child.write_text("pub fn convert[T](x: T) -> u32 {\n" + prefix + "x;\n}\n")
    diagnostic = lsp_diagnostic(main, main.read_text())
    related = diagnostic["relatedInformation"][0]["location"]
    units = len(prefix.encode("utf-16-le")) // 2
    assert related["range"] == dict(start=dict(line=1, character=units),
                                    end=dict(line=1, character=units+1)), related
    child.write_text("pub fn convert[T](x: T) -> u32 {\n    return x;\n}\n")
    main.write_text(main.read_text().replace("bool](true)", "u32](1u32)"))
    info = json.loads(subprocess.check_output([derp, "inspect", main, "--line", "2", "--column", "5"]))
    assert info["direct_calls"][0]["origins"][0]["line"] == 3, info
    c_src = folder / "unit.c"
    subprocess.run([derp, "emit-c", main, "-o", c_src], check=True)
    assert f'#line 1 "{child}"' in c_src.read_text()
    # Clang must report the original line on the second instruction too.
    generated = c_src.read_text()
    where = generated.index(f'#line 1 "{child}"')
    broken = generated[:where] + generated[where:].replace("return _m_0;", "return missing_in_template;", 1)
    proc = subprocess.run(["clang", "-std=c23", "-fsyntax-only", "-x", "c", "-"], input=broken,
                          capture_output=True, text=True, timeout=15)
    assert proc.returncode and f"{child}:2:" in proc.stderr and "missing_in_template" in proc.stderr, proc.stderr
    main.write_text("""fn convert[T](x: T) -> u32 {
    return x;
}
fn nested[T](x: T) -> u32 {
    return convert::[T](x);
}
fn value() -> u32 {
    return nested::[bool](true);
}
""")
    diag = check(main, ok=False)[0][0]
    assert diag["line"] == 2 and [s["line"] for s in diag["related"]] == [5, 8], diag
    generator = folder / "generator.derp"
    generator.write_text("""pub comptime impl[T] Size {
    pub fn size(self) -> u32 {
        var total = 0u32;
        comptime for f in fields_of::[T]() {
            total = field(self, f);
        }
        return total;
    }
}
""")
    main.write_text("""@derive(generator.Size)
struct Pair {
    good: u32,
    bad: bool,
}
fn value() -> u32 {
    return Pair { good: 1u32, bad: true }.size();
}
""")
    errors, _ = check(main, ok=False)
    assert len(errors) == 1 and errors[0]["file"] == str(generator) and errors[0]["line"] == 5, errors
    assert errors[0]["related"] == [
        dict(role="field", file=str(main), line=4, name="bad"),
        dict(role="derive", file=str(main), line=1, name="size"),
    ], errors
    diagnostic = lsp_diagnostic(main, main.read_text())
    assert diagnostic["range"]["start"]["line"] == 3, diagnostic
    assert [(r["message"], r["location"]["range"]["start"]["line"]) for r in
            diagnostic["relatedInformation"]] == [("definition", 4), ("derive", 0)], diagnostic
    errors, _ = check(root / "tests/fail/wire_overlap_derive.derp", ok=False)
    assert len(errors) == 1 and errors[0]["code"] == "DL2008", errors
    assert [(r["role"], r["line"]) for r in errors[0]["related"]] == [
        ("field", 6), ("field", 7), ("derive", 2)], errors

    budget = check(root / "tests/fail/expansion_budget.derp", ok=False)[0]
    assert len(budget) == 1 and "expansion exceeds" in budget[0]["message"], budget
    _, trace = check(root / "tests/pass/wire_cached.derp", "--stats")
    for phase in ("lower", "cache", "linearity", "borrows", "escape", "origins"):
        assert re.search(rf"\[derp phase\] mir_{phase}=\d+ns", trace), trace
    assert re.search(r"\[derp comptime\] hits=[1-9]\d* misses=[1-9]", trace), trace

# A cross-module call must see the same CLI state and the same mutable static.
# The same-length body edit changes the exit code in exactly one object.
with tempfile.TemporaryDirectory() as temp:
    folder = Path(temp)
    main = folder / "main.derp"
    child = folder / "child.derp"
    main.write_text("""import child.{step};
fn main() -> i32 {
    let a = step();
    return a + step();
}
""")
    template = """static COUNT: AtomicU32 = AtomicU32.new(0u32);
pub fn step() -> i32 {
    let n = COUNT.fetch_add(1u32, Ordering.Relaxed);
    return (n as i32) + (arg_count() as i32) + VALUE;
}
"""
    child.write_text(template.replace("VALUE", "2i32"))

    def compile_and_run(cache, extra=()):
        exe = folder / "program"
        args = [derp, "build", main, "--stats", "-o", exe, *extra]
        if cache:
            args.extend(["--modular", "--target-dir", folder / cache])
        result = subprocess.run(args, capture_output=True, text=True)
        assert not result.returncode, result.stderr
        run = subprocess.run([exe, "one"], capture_output=True)
        m = re.search(r"units=(\d+) hits=(\d+)", result.stderr)
        return run.returncode, tuple(map(int, m.groups())) if m else None

    assert compile_and_run("objects") == (9, (2, 0))
    assert compile_and_run("objects") == (9, (2, 2))
    child.write_text(template.replace("VALUE", "3i32"))
    assert compile_and_run("objects") == (11, (2, 1))
    assert compile_and_run("clean") == (11, (2, 0))
    assert compile_and_run(None) == (11, None)
    assert compile_and_run("objects", ["--release"]) == (11, (2, 0))
    hdr = folder / "platform.h"
    hdr.write_text("#define TEST_VERSION 1\n")
    flags = ["--cflag", "-include", "--cflag", hdr]
    assert compile_and_run("objects", flags) == (11, (2, 0))
    assert compile_and_run("objects", flags) == (11, (2, 2))
    hdr.write_text("#define TEST_VERSION 2\n")
    assert compile_and_run("objects", flags) == (11, (2, 0))
    (folder / "derp.toml").write_text('[package]\nentry="main.derp"\n[build]\nmodular=true\n')
    assert compile_and_run(None, ["--target-dir", folder / "manifest"]) == (11, (2, 0))
    assert compile_and_run(None, ["--single-unit"]) == (11, None)
    broken = folder / "broken"
    result = subprocess.run([derp, "build", main, "--modular", "--target-dir", broken,
                             "--cflag", "-fderp-invalid-option", "-o", folder / "failed"],
                            capture_output=True, text=True)
    assert result.returncode and "derp-invalid-option" in result.stderr, result.stderr
    assert not list(broken.glob("*.tmp")) and not list(broken.glob("*.c"))
    assert not list(broken.glob("*.o")) and not (folder / "failed").exists()


with tempfile.TemporaryDirectory() as work:
    source = Path(work) / "progress.derp"
    for branches in (1, 2, 4, 8):
        arms = "".join(f"        if n == {i}u32 {{ continue; }}\n" for i in range(1, branches))
        code = f"""pub fn progress(n: u32) {{
    var left = n;
    while left > 0u32 decreases(left) {{
        left -= 1u32;
{arms}    }}
}}
"""
        source.write_text(code)
        records = [json.loads(row) for row in subprocess.check_output(
            [derp, "verify", "--json", source], timeout=15).splitlines()]
        steps = [r for r in records if r.get("check") == "decrease"]
        assert len(steps) == branches and all(r["status"] == "proved" for r in steps), records
    formatted = subprocess.check_output([derp, "fmt", source], text=True)
    assert formatted == code, formatted
    pos = dict(line=2, character=code.splitlines()[2].index("(left)") + 1)
    replies = lsp_replies(source, code, dict(id=3, method="textDocument/definition",
        params=dict(textDocument=dict(uri=source.as_uri()), position=pos)))
    definition = next(m["result"] for m in replies if m.get("id") == 3)
    assert definition["range"]["start"]["line"] == 1, definition
    bad = subprocess.run([derp, "verify", "--json", root / "tests/verify_fail/decreases_defer.derp"],
                         capture_output=True, timeout=15)
    step, = [r for r in map(json.loads, bad.stdout.splitlines()) if r.get("check") == "decrease"]
    assert bad.returncode == 1 and step["line"] == 7 and step["measure_line"] == 4, step
    assert re.search(r"previous = (\d+), next = \1\b", step["counterexample"]), step

    source.write_text("fn walk(n: u32) { while (n > 0u32)invariant(true)decreases(n){ break; } }\n")
    formatted = subprocess.check_output([derp, "fmt", source], text=True)
    assert ") invariant(true) decreases(n) {" in formatted, formatted
    source.write_text(formatted)
    subprocess.run([derp, "fmt", "--check", source], check=True)

    # Inject a real allocation failure at the StrBuf write, outside the compiler.
    source.write_text("""import std.core.storage.{MemErr};
import std.alloc.str.{StrBuf};
import std.codec.url.{percent_decode, PercentMode, PercentError};
pub fn main() -> i32 can(Alloc) {
    var out = StrBuf.new();
    defer (move out).dispose();
    return match percent_decode("%41", PercentMode.Literal, inout out) {
        Err(PercentError.Storage(MemErr.OutOfMemory)) => 0i32,
        _ => 1i32,
    };
}
""")
    obj = source.with_suffix(".o")
    exe = source.with_suffix(".out")
    subprocess.run([derp, "build", "--obj", source, "-o", obj], check=True, timeout=30)
    subprocess.run(["clang", "-Wl,--wrap=realloc", obj, "-x", "c", "-", "-lm", "-o", exe],
                   input=b"#include <stddef.h>\nvoid *__wrap_realloc(void *ptr, size_t n) { return NULL; }\n",
                   check=True, timeout=15)
    subprocess.run([exe], check=True, timeout=5)

    # A failed table append must stop before an invalid index can be used.
    # Wrap abort to distinguish this path from a crash without writing a core.
    source.write_text("""import frontend.ast.{require_storage};
import std.alloc.vec.{Vec};
pub fn main() -> i32 can(Alloc) {
    var globals = Vec::[u64].new();
    defer (move globals).dispose();
    require_storage(globals.push(0u64));
    return 0i32;
}
""")
    subprocess.run([derp, "build", "--obj", source, "-I", root / "compiler", "-o", obj],
                   check=True, timeout=30)
    subprocess.run(["clang", "-Wl,--wrap=realloc,--wrap=abort", obj, "-x", "c", "-", "-lm", "-o", exe],
                   input=b"""#include <stdlib.h>
void *__wrap_realloc(void *ptr, size_t n) { return NULL; }
void __wrap_abort(void) { _Exit(77); }
""", check=True, timeout=15)
    failure = subprocess.run([exe], capture_output=True, timeout=5)
    assert failure.returncode == 77 and b"error[DL1005]" in failure.stderr, failure

    # A partial traversal can fail independently of closing its directory.
    source.write_text("""import std.linux.fs.{read_dir};
pub fn main() -> i32 can(Alloc, Ffi, Block, Panic) {
    var dir = match read_dir(".") { Ok(d) => move d, Err(_) => panic("open") };
    var seen = 0usize;
    let iter = dir.for_each(|_name| { seen = seen + 1usize; });
    let closed = (move dir).close();
    assert_eq(seen, 1usize);
    assert(iter == Err(5i32));
    assert(closed == Err(9i32));
    return 0i32;
}
""")
    subprocess.run([derp, "build", "--obj", source, "-o", obj], check=True, timeout=30)
    subprocess.run(["clang", "-Wl,--wrap=readdir,--wrap=closedir", obj, "-x", "c", "-", "-lm", "-o", exe],
                   input=b"""#include <dirent.h>
#include <stddef.h>
#include <errno.h>
struct dirent *__wrap_readdir(DIR *dir) {
    static struct dirent first = {.d_name = "entry"};
    static int calls;
    if (!calls++) return &first;
    errno = EIO;
    return NULL;
}
int __real_closedir(DIR *);
int __wrap_closedir(DIR *dir) {
    if (__real_closedir(dir)) return -1;
    errno = EBADF;
    return -1;
}
""", check=True, timeout=15)
    subprocess.run([exe], check=True, timeout=5)

# A transaction borrows its connection through the final call, including Result extraction.
with tempfile.TemporaryDirectory() as work:
    source = Path(work) / "early.derp"
    for package, connection, close, column in (
        ("sqlite", "SqliteDb", 'if let Err(_) = (move db).close() { panic("close"); }', 21),
        ("postgres", "PgConn", "(move db).dispose();", 5),
    ):
        source.write_text(f"""import {package}.{{{connection}}};
fn bad(own db: {connection}) can(Ffi, Block, Alloc, Panic) {{
    let tx = match db.begin_tx() {{ Ok(v) => move v, Err(_) => panic("begin") }};
    {close}
    if let Err(_) = (move tx).rollback() {{ panic("rollback"); }}
}}
""")
        errors, _ = check(source, "-I", root / "libs" / package, ok=False)
        assert len(errors) == 1, errors
        error = errors[0]
        assert (error["code"], error["line"], error["column"]) == ("DL3002", 4, column), error
        assert [(d["role"], d["line"], d["column"]) for d in error["related"]] == [
            ("borrow", 3, 5), ("last_use", 5, 21)], error

    for pkg, col, borrow, last, program in [
        ("postgres", 13, (3, 5), 29, """import postgres.{PgConn};
fn test(own db:PgConn) can(Alloc,Ffi,Block,Panic) {
    match db.begin_tx() {
        Ok(tx) => {
            (move db).dispose();
            if let Err(_) = (move tx).rollback() { panic("rollback"); }
        }
        Err(_) => (move db).dispose(),
    }
}
"""),
        ("sqlite", 25, (4, 9), 25, """import sqlite.{SqliteDb};
fn test(own db:SqliteDb) can(Alloc,Ffi,Block,Panic) {
    if let Ok(tx) = db.begin_tx() {
        let t = move tx;
        if let Err(_) = (move db).close() { panic("close"); }
        if let Err(_) = (move t).rollback() { panic("rollback"); }
    } else { if let Err(_) = (move db).close() { panic("close"); } }
}
"""),
    ]:
        source.write_text(program)
        errors, _ = check(source, "-I", root / "libs" / pkg, ok=False)
        assert len(errors) == 1, errors
        error = errors[0]
        assert (error["code"], error["line"], error["column"]) == ("DL3002", 5, col), error
        assert [(d["role"], d["line"], d["column"]) for d in error["related"]] == [
            ("borrow", *borrow), ("last_use", 6, last)], error
        lines = program.splitlines()
        lines[4], lines[5] = lines[5], lines[4]
        source.write_text("\n".join(lines))
        assert not check(source, "-I", root / "libs" / pkg)[0]

print("CLI contract passed")
