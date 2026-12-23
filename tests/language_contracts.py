"""Generate equivalent programs across control-flow shapes and check an independent oracle."""
from decimal import Decimal, localcontext
import itertools
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def run(cmd, ok=0):
    proc = subprocess.run(cmd, capture_output=True, timeout=90)
    if proc.returncode != ok:
        raise RuntimeError((cmd, proc.returncode, proc.stderr[-2500:], proc.stdout[-2000:]))
    return proc.stdout


def rounding_cases():
    # Build exact decimal midpoints between adjacent binary32 values, plus
    # neighbors too close to distinguish after an intermediate binary64 cast.
    with localcontext() as ctx:
        ctx.prec = 240
        for exponent in (0, 1, 2, 10, 57, 125, 126, 127, 128, 160, 253, 254):
            name = f"rounding_{exponent}"
            lines = [f"@test fn {name}() {{"]
            step = Decimal(2) ** (max(exponent, 1) - 150)
            for fraction in (0, 1, 0x2367da, 0x7ffffe, 0x7fffff):
                bits = (exponent << 23) | fraction
                if bits == 0x7f7fffff:
                    continue  # no finite successor
                significand = fraction + ((1 << 23) if exponent else 0)
                mid = step * (significand + Decimal("0.5"))
                for direction, expected in ((-1, bits), (0, bits + (bits & 1)), (1, bits + 1)):
                    value = mid + direction * step / (1 << 60)
                    lines.append(f"    assert(f32_to_bits({value:f}f32) == {expected}u32);")
            yield name, "\n".join(lines + ["}"])


def cases():
    yield "", "import std.core.float.{f32_to_bits};"
    yield from rounding_cases()
    yield "", "fn mark(inout log: u32, digit: u32) { log = log * 10u32 + digit; }"
    for kind, ty, good, bad, ctor in (
        ("result", "Result[u32, u32]", "Ok(7u32)", "Err(4u32)", "Ok"),
        ("option", "Option[u32]", "Some(7u32)", "None", "Some"),
    ):
        yield "", f"""
fn read_{kind}(inout log: u32, ok: bool) -> {ty} {{
    mark(inout log, 1u32);
    if ok {{ return {good}; }}
    return {bad};
}}
fn invoke_{kind}(cb: inout scoped fn() -> {ty}) -> {ty} {{ return cb(); }}
"""
        for shape, route, exit_mode in itertools.product(
                ("plain", "block", "branch", "match", "local"),
                ("forward", "propagate"), ("return", "closure", "tail")):
            name = f"{kind}_{shape}_{route}_{exit_mode}"
            call = f"read_{kind}(inout log, ok)"
            if route == "propagate":
                call = f"{ctor}(try {call})"
            value = {
                "plain": call,
                "block": f"{{ {call} }}",
                "branch": f"if ok {{ {call} }} else {{ {call} }}",
                "match": f"match ok {{ true => {call}, false => {call} }}",
                "local": f"{{ let v: {ty} = {call}; v }}",
            }[shape]
            body = """defer mark(inout log, 5u32);
    errdefer mark(inout log, 4u32);
    defer { defer mark(inout log, 3u32); mark(inout log, 2u32); }
    """ + (value if exit_mode == "tail" else f"return {value};")
            if exit_mode != "return":
                body = f"return invoke_{kind}(|| {{ {body} }});"
            yield name, f"""
fn run_{name}(inout log: u32, ok: bool) -> {ty} {{
    {body}
}}
@test fn {name}() {{
    var log = 0u32;
    assert(run_{name}(inout log, true) == {good});
    assert(log == 1235u32);
    log = 0u32;
    assert(run_{name}(inout log, false) == {bad});
    assert(log == 12345u32);
}}
"""
    for ty in ("u8", "u16", "u32", "i32", "u64"):
        name = "tag_" + ty
        yield name, f"""
@repr({ty}) enum Tag_{ty} {{ A, B }}
@repr({ty}) enum Value_{ty} {{ Empty, Pair(u8, u64) }}
@test fn {name}() {{
    let tags = [Tag_{ty}.A, Tag_{ty}.B];
    assert(tags[1] as u64 == 1u64 && tags[0] != tags[1]);
    let v = Value_{ty}.Pair(3u8, 41u64);
    assert(v == Value_{ty}.Pair(3u8, 41u64));
    assert(v != Value_{ty}.Empty);
    match v {{
        Value_{ty}.Empty => assert(false),
        Value_{ty}.Pair(a, b) => assert(a == 3u8 && b == 41u64),
    }}
}}
"""


def positive(compiler, path):
    programs = list(cases())
    path.write_text("\n".join(s for _, s in programs))
    names = {name for name, _ in programs if name}
    run([compiler, "check", path])
    for args in (["test", "--sanitize"], ["test", "--release"], ["miri", "--test"]):
        rows = [json.loads(row) for row in run([compiler, *args, "--json", path]).splitlines()]
        summary = rows.pop()
        if (summary["kind"] != "summary" or summary["passed"] != len(names) or summary["failed"] != 0
                or len(rows) != len(names) or {r["name"] for r in rows} != names
                or any(r["status"] != "pass" for r in rows)):
            raise ValueError((args, summary, names - {r["name"] for r in rows}))
    print(f"{len(names)} generated cases passed under sanitizers, optimization and Miri")


def reflected_disposal(compiler, path):
    source = Path(__file__).parent / "pass" / "derive_dispose.derp"
    mir = run([compiler, "dump-mir", source]).decode()
    body = mir.split("fn Batch.dispose(", 1)[1].split("\n}", 1)[0]
    for field in (".id;", ".active;"):
        if field in body:
            raise ValueError(f"unnecessary read of {field} in {body}")
    if ".tickets;" not in body or "call Marker.dispose(" not in body:
        raise ValueError(f"lost an owned field or Copy hook in {body}")


def negative(compiler, path):
    # Compile each context separately. A failure in a sibling must not mask
    # a missing diagnostic for the expression under test.
    prefix = "fn read() -> Result[u32, u32] { return Err(4u32); }\n"
    contexts = ["@", "{ @ }", "if flag { @ }", "if flag { @ } else { () }",
                "if flag { () } else { @ }", "match flag { true => @, false => () }",
                "match flag { true => (), false => @ }", "defer { @ }",
                "while flag { @ }", "for i in 0u32..2u32 { @ }"]
    for context, end in itertools.product(contexts, ("", ";")):
        if context.startswith(("for ", "while ")):
            context, end = context.replace("@", "@" + end), ""
        line = "fn f(flag: bool) { " + context.replace("@", "read()") + end + " }"
        path.write_text(prefix + line + "\n")
        result = subprocess.run([compiler, "check", "--json", path], capture_output=True, timeout=10)
        rows = [json.loads(s) for s in (result.stdout + result.stderr).splitlines()]
        diagnostics = [(r["code"], r["line"], r["column"]) for r in rows if r.get("severity") == "error"]
        if result.returncode != 1 or diagnostics != [("DL2011", 2, line.index("read()") + 1)]:
            raise ValueError((line, diagnostics))
    print(f"{2 * len(contexts)} discarded result contexts rejected at the call")


def allocation_failure(compiler, path):
    path.write_text("""
import std.core.storage.{MemErr as Failure};
interface Reader { fn read(self) -> u64; }
static DROPS: AtomicU64 = AtomicU64.new(0u64);
linear struct Resource { value: u64 }
impl Reader for Resource { fn read(self) -> u64 { return self.value; } }
impl Resource {
    fn dispose(own self) {
        let Resource { value } = move self;
        let _ = DROPS.fetch_add(value, Ordering.Relaxed);
    }
}
pub fn main() -> i32 can(Alloc) {
    match box_dyn::[Reader](Resource { value: 7u64 }) {
        Ok(box) => { (move box).dispose(); return 2i32; },
        Err(Failure.OutOfMemory) => {},
        Err(_) => return 3i32,
    }
    return if DROPS.load(Ordering.Relaxed) == 7u64 { 0i32 } else { 4i32 };
}
""")
    unit = path.with_suffix(".c")
    run([compiler, "emit-c", path, "-o", unit])
    binary = path.with_suffix("")
    with unit.open("a") as out:
        out.write("\nvoid *__wrap_malloc(size_t n) { (void)n; return NULL; }\n")
    run(["clang", "-std=c23", "-fwrapv", "-fno-strict-aliasing", "-Wl,--wrap=malloc", unit, "-o", binary])
    run([binary])
    print("Box allocation failure consumed its linear input once")


def runner_controls(runner, stub):
    def probe(profile, name, output, child_status, should_pass):
        rows = "\n".join(row if isinstance(row, str) else json.dumps(row) for row in output)
        stub.write_text(f"#!/bin/sh\ncat <<'EOF'\n{rows}\nEOF\nexit {child_status}\n")
        stub.chmod(0o700)
        failures = int(not should_pass)
        result = run([runner, "--tag", profile.removeprefix("--"), "--filter", name, "--json", "--derp", stub], failures)
        job, totals = map(json.loads, result.splitlines())
        if job["status"] != ("pass" if should_pass else "fail") or totals["failed"] != failures:
            raise ValueError((job, totals))

    test = dict(schema=1, kind="test", status="pass", name="probe")
    summary = dict(schema=1, kind="summary", passed=1, failed=0)
    duplicate = json.dumps(test).replace('"pass"', '"pass", "status": "fail"')
    for output, ok in (([], False), ([dict(summary, passed=0)], False), ([test], False),
                       ([test, dict(summary, passed=2)], False), ([test, summary, test], False),
                       ([test, test, dict(summary, passed=2)], False), ([duplicate, summary], False),
                       ([test, dict(test, name="other"), dict(summary, passed=2)], True)):
        probe("--pass", "pass:sdk_boundaries.derp", output, 0, ok)
    probe("--verify", "verify-elide:binary_search", [], 0, False)
    probe("--miri", "miri-fail:overshift.derp", ["shift count out of range"], 1, False)
    probe("--miri", "miri-fail:overshift.derp", ["MIRI-UB: shift count out of range"], 2, False)
    error = "MIRI-UB: shift count out of range"
    failure = dict(schema=1, kind="miri", name="main", status="fail", error=error + "\n  at main:4")
    totals = dict(summary, passed=0, failed=1)
    for output, ok in (([failure, totals], True), ([failure], False), ([failure, summary], False),
                       ([dict(failure, error="other\n" + error), totals], False),
                       ([dict(failure, status="pass"), totals], False), ([failure, failure, totals], False)):
        probe("--miri", "miri-fail:overshift.derp", output, 1, ok)
    run([runner, "--tag", "pass", "--filter", "pass:missing-fixture.derp", "--json", "--derp", stub], 1)

    # Each source case must be checked, even when the remaining diagnostics
    # are valid, repeated or out of order.
    errors = [dict(schema=1, severity="error", code="DL2005", related=[], line=line, column=None)
              for line in (10, 20, 30, 40, 41)]
    probe("--fail", "fail:tuple_array_view_escape.derp", errors[::-1], 1, True)
    for i in range(len(errors)):
        incomplete = errors[:i] + errors[i+1:]
        probe("--fail", "fail:tuple_array_view_escape.derp", incomplete + incomplete[:1], 1, False)
    print("Runner rejects incomplete or ambiguous reports and checks every required diagnostic")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as work:
        for suite in (positive, negative, allocation_failure, reflected_disposal):
            suite(sys.argv[1], Path(work) / (suite.__name__ + ".derp"))
        runner = Path(sys.argv[1]).resolve().with_name("derp-test")
        if runner.exists():
            runner_controls(runner, Path(work) / "stub")
