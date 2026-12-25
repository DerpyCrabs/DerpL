"""Differential verification: validate Z3 counterexamples in MIRI & C23 and test check elision soundness."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DERP = Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / "bin/derp").resolve()


def parse_counterexample(text):
    values = {}
    for part in text.split(","):
        part = part.strip()
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        values[k.strip()] = v.strip()
    return values


def lit(val_str, ty):
    if ty == "bool":
        return val_str
    n = int(val_str)
    if ty == "i8" and n == -128:
        return "i8.MIN"
    if ty == "i16" and n == -32768:
        return "i16.MIN"
    if ty == "i32" and n == -2147483648:
        return "i32.MIN"
    if ty == "i64" and n == -9223372036854775808:
        return "i64.MIN"
    return f"{n}{ty}"


def run_counterexample_validation(work):
    """For each buggy program, take Z3's exact counterexample and prove it traps in MIRI & C23."""
    cases = [
        (
            "div_by_zero",
            "pub fn f(a: u64, b: u64) -> u64 { return a / b; }",
            [("a", "u64"), ("b", "u64")],
            True,
        ),
        (
            "signed_div_min_neg1",
            "pub fn f(a: i64, b: i64) -> i64 requires(b != 0i64) { return a / b; }",
            [("a", "i64"), ("b", "i64")],
            True,
        ),
        (
            "signed_rem_min_neg1",
            "pub fn f(a: i32, b: i32) -> i32 requires(b != 0i32) { return a % b; }",
            [("a", "i32"), ("b", "i32")],
            True,
        ),
        (
            "shift_oob",
            "pub fn f(x: u64, sh: u32) -> u64 { return x << sh; }",
            [("x", "u64"), ("sh", "u32")],
            True,
        ),
        (
            "array_oob",
            "pub fn f(i: usize) -> u32 { let arr: [u32; 4] = [1u32, 2u32, 3u32, 4u32]; return arr[i]; }",
            [("i", "usize")],
            True,
        ),
        (
            "deep_alias_oob",
            """pub struct Cursor { pub idx: usize }
pub fn f(bad: usize) -> u32 {
    var arr: [u32; 4] = [1u32, 2u32, 3u32, 4u32];
    var c = Cursor { idx: 0usize };
    {
        let r0 = inout c; let r1 = inout r0; let r2 = inout r1; let r3 = inout r2;
        let r4 = inout r3; let r5 = inout r4; let r6 = inout r5; let r7 = inout r6;
        let r8 = inout r7; let r9 = inout r8; let r10 = inout r9; let r11 = inout r10;
        let r12 = inout r11; let r13 = inout r12; let r14 = inout r13; let r15 = inout r14;
        let r16 = inout r15; let r17 = inout r16; let r18 = inout r17;
        r18.idx = bad;
    }
    return arr[c.idx];
}""",
            [("bad", "usize")],
            True,
        ),
        (
            "mut_slice_alias_oob",
            """pub fn f(val: u32) -> u32 requires(val >= 4u32) {
    var arr: [u32; 4] = [0u32; 4];
    var ms = (inout arr).as_mut_slice();
    ms[0usize] = val;
    return arr[arr[0usize] as usize];
}""",
            [("val", "u32")],
            True,
        ),
        (
            "ensures_violated",
            "pub fn f(x: u32) -> u32 requires(x < 100u32) ensures(result > x) { return x; }",
            [("x", "u32")],
            True,
        ),
        (
            "old_violated",
            "pub fn f(x: u32) -> u32 requires(x < 100u32) ensures(result == old(x) + 1u32) { return x + 2u32; }",
            [("x", "u32")],
            True,
        ),
        (
            "loop_inv_violated",
            """pub fn f(n: u32) -> u32 requires(n < 10u32) {
    var i: u32 = 0u32;
    while i < n invariant(i < 2u32) {
        i = i + 1u32;
    }
    return i;
}""",
            [("n", "u32")],
            True,
        ),
        (
            "u8_add_overflow",
            "pub fn f(x: u8) -> u8 { return x + 1u8; }",
            [("x", "u8")],
            False,  # Native C23 wraps +, MIRI traps on overflow
        ),
        (
            "signed_neg_overflow",
            "pub fn f(x: i8) -> i8 { return -x; }",
            [("x", "i8")],
            False,  # Native C23 wraps unary -, MIRI traps on overflow
        ),
    ]

    for name, body, params, check_c23_trap in cases:
        src = work / f"ce_{name}.derp"
        src.write_text(body + "\n")
        ver = subprocess.run([DERP, "verify", "--json", "--no-verify-cache", src],
                             capture_output=True, text=True, timeout=30)
        if ver.returncode != 1:
            raise AssertionError(f"{name}: expected verify failure, got {ver.returncode}: {ver.stdout}")
        rows = [json.loads(line) for line in ver.stdout.splitlines() if line.strip()]
        ce_row = next((r for r in rows if r["status"] == "counterexample"), None)
        if ce_row is None:
            raise AssertionError(f"{name}: no counterexample record in {rows}")
        model = parse_counterexample(ce_row["counterexample"])
        args = []
        for pname, pty in params:
            if pname not in model:
                raise AssertionError(f"{name}: param {pname} missing from counterexample {model}")
            args.append(lit(model[pname], pty))
        driver = work / f"ce_{name}_run.derp"
        driver.write_text(body + f"\npub fn main() -> i32 {{ let _ = f({', '.join(args)}); return 0; }}\n")

        # 1. Confirm Z3's counterexample actually traps under MIRI.
        miri = subprocess.run([DERP, "miri", driver], capture_output=True, text=True, timeout=30)
        if miri.returncode == 0:
            raise AssertionError(f"{name}: MIRI succeeded on Z3 counterexample {model}!")

        # 2. Confirm Z3's counterexample actually traps in compiled C23 (for runtime-checked traps).
        if check_c23_trap:
            exe = driver.with_suffix("")
            subprocess.run([DERP, "build", "--sanitize", driver, "-o", exe],
                           check=True, capture_output=True, timeout=30)
            run = subprocess.run([exe], capture_output=True, text=True, timeout=15)
            if run.returncode == 0:
                raise AssertionError(f"{name}: C23 binary succeeded on Z3 counterexample {model}!")
        print(f"Counterexample validated ({'MIRI+C23' if check_c23_trap else 'MIRI'}): {name} -> {model}", flush=True)


def run_elision_soundness(work):
    """Verify positive elision removes proven checks cleanly and negative cases fail closed."""
    # Positive: bounds, subslice, div/rem/shl/shr, and private callee requires are elided.
    pos = work / "elide_pos.derp"
    pos.write_text("""fn private_helper(x: u32) -> u32
    requires(x < 100u32)
    ensures(result == x + 1u32)
{
    return x + 1u32;
}

pub fn kernel_work(s: Slice[u32], idx: usize, a: u32, b: u32, sh: u32) -> u32
    requires(idx < s.len() && s.len() >= 4usize)
    requires(b != 0u32 && sh < 32u32 && a < 50u32)
{
    let arr: [u32; 4] = [10u32, 20u32, 30u32, 40u32];
    let sub = s[0usize..4usize];
    let v0 = sub[idx & 3usize];
    let v1 = arr[idx & 3usize];
    let q = (a / b) +% (a % b);
    let r = (a << sh) ^ (a >> sh);
    let h = private_helper(a);
    return v0 +% v1 +% q +% r +% h;
}

pub fn main() -> i32 {
    let data: [u32; 5] = [5u32, 15u32, 25u32, 35u32, 45u32];
    var acc: u32 = 0u32;
    for i in 0usize..5usize {
        acc = acc +% kernel_work(data[..], i, (i as u32) * 7u32, (i as u32) + 1u32, (i as u32) * 5u32);
    }
    return (acc & 127u32) as i32;
}
""")
    c_guard = work / "elide_pos_guard.c"
    c_elide = work / "elide_pos_elide.c"
    subprocess.run([DERP, "emit-c", pos, "-o", c_guard], check=True, timeout=30)
    subprocess.run([DERP, "emit-c", "--verify-elide-checks", pos, "-o", c_elide], check=True, timeout=30)
    guard_txt = c_guard.read_text()
    elide_txt = c_elide.read_text()

    # Slice the emitted function bodies to inspect checks inside kernel_work and private_helper.
    def fn_body(code, fn_name):
        m = re.search(rf"dl_fn_m0_{fn_name}\([^)]*\)\s*\{{.*?\n\}}", code, re.S)
        if not m:
            raise AssertionError(f"missing {fn_name} in emitted C")
        return m.group(0)

    kw_guard = fn_body(guard_txt, "kernel_work")
    kw_elide = fn_body(elide_txt, "kernel_work")
    ph_guard = fn_body(guard_txt, "private_helper")
    ph_elide = fn_body(elide_txt, "private_helper")

    for needle in ("dl_bounds_check", "dl_subslice_check", "dl_div_u32", "dl_rem_u32", "dl_shl_u32", "dl_shr_u32"):
        assert needle in kw_guard, f"expected {needle} in guarded kernel_work"
        assert needle not in kw_elide, f"expected {needle} elided in verified kernel_work"
    assert "contract violated: requires" in ph_guard
    assert "contract violated: requires" not in ph_elide

    # Compile both under UBSan+ASan and confirm identical exit code.
    exes = []
    for tag, cpath in (("guard", c_guard), ("elide", c_elide)):
        exe = work / f"elide_pos_{tag}"
        subprocess.run(["clang", "-std=c23", "-O2", "-fwrapv", "-fno-strict-aliasing",
                        "-fsanitize=undefined,address", "-fno-sanitize-recover=all", cpath, "-o", exe],
                       check=True, timeout=30)
        exes.append(subprocess.run([exe], capture_output=True, timeout=10).returncode)
    assert exes[0] == exes[1], f"guarded vs elided mismatch: {exes}"
    print("Elision positive: bounds, subslice, div/rem/shl/shr, and private requires elided safely", flush=True)

    # Negative 1: Raw pointer write in body must keep runtime bounds checks (fail closed).
    raw_src = work / "elide_raw.derp"
    raw_src.write_text("""pub fn with_raw_write(i: usize) -> u32 can(RawPtr)
    requires(i < 4usize)
{
    var x: u32 = 1u32;
    let p = raw_mut(inout x);
    *p = 2u32;
    let arr: [u32; 4] = [1u32, 2u32, 3u32, 4u32];
    return arr[i];
}
""")
    c_raw = work / "elide_raw.c"
    subprocess.run([DERP, "emit-c", "--verify-elide-checks", raw_src, "-o", c_raw], check=True, timeout=30)
    assert "dl_bounds_check" in fn_body(c_raw.read_text(), "with_raw_write"), \
        "raw-pointer write body must retain runtime bounds checks"
    print("Elision fail-closed: raw-pointer write retained bounds checks", flush=True)

    # Negative 2: Private function escaping through a static struct literal must retain `requires`.
    esc_src = work / "elide_escape.derp"
    esc_src.write_text("""struct Handler { cb: fn(u32) -> u32 }

fn secret(x: u32) -> u32
    requires(x > 0u32)
{
    return 100u32 / x;
}

static TABLE: Handler = Handler { cb: secret };

pub fn caller() -> u32 {
    return secret(5u32);
}

pub fn indirect(x: u32) -> u32 {
    let f = TABLE.cb;
    return f(x);
}
""")
    c_esc = work / "elide_escape.c"
    subprocess.run([DERP, "emit-c", "--verify-elide-checks", esc_src, "-o", c_esc], check=True, timeout=30)
    assert "contract violated: requires" in fn_body(c_esc.read_text(), "secret"), \
        "private callee escaping in static struct literal must retain requires check"
    print("Elision fail-closed: static struct-literal fn escape retained requires check", flush=True)

    # Negative 3: Infeasible requires disables elision in the offending function
    # while independent cleanly-verified functions still elide checks (per-function elision).
    inf_src = work / "elide_infeasible.derp"
    inf_src.write_text("""pub fn bogus(x: u32) -> u32 requires(x == 0u32 && x == 1u32) { return 10u32 / x; }
pub fn safe_div(a: u32, b: u32) -> u32 requires(b != 0u32) { return a / b; }
""")
    c_inf = work / "elide_infeasible.c"
    subprocess.run([DERP, "emit-c", "--verify-elide-checks", inf_src, "-o", c_inf], check=True, timeout=30)
    assert "dl_div_u32" in fn_body(c_inf.read_text(), "bogus"), \
        "infeasible requires must retain runtime checks in the offending function"
    assert "dl_div_u32" not in fn_body(c_inf.read_text(), "safe_div"), \
        "independent cleanly-verified function should still elide proven checks"
    print("Elision per-function fail-closed: infeasible requires retained checks in bogus only", flush=True)

    # Negative 4: Assume-dependent proof disables elision in the assuming function only.
    asm_src = work / "elide_assume.derp"
    asm_src.write_text("""pub fn assumed_div(x: u32) -> u32 can(Assume) { assume(x != 0u32); return 10u32 / x; }
pub fn safe_div(a: u32, b: u32) -> u32 requires(b != 0u32) { return a / b; }
""")
    c_asm = work / "elide_assume.c"
    subprocess.run([DERP, "emit-c", "--verify-elide-checks", asm_src, "-o", c_asm], check=True, timeout=30)
    assert "dl_div_u32" in fn_body(c_asm.read_text(), "assumed_div"), \
        "assume-dependent proof must retain runtime checks in the assuming function"
    assert "dl_div_u32" not in fn_body(c_asm.read_text(), "safe_div"), \
        "independent cleanly-verified function should still elide proven checks"
    print("Elision per-function fail-closed: assume-dependent proof retained checks in assumed_div only", flush=True)

    # Negative 5: Extern C call mutating an addr_taken local must havoc it and block unsound elision.
    ext_src = work / "elide_extern_havoc.derp"
    ext_src.write_text("""@extern("C") fn mutate_u32(p: *mut u32) can(Ffi);

pub fn ext_div() -> u32 can(Ffi) {
    var d: u32 = 2u32;
    let p = trust(RawPtr) { raw_mut(inout d) };
    mutate_u32(p);
    return 10u32 / d;
}
""")
    c_ext = work / "elide_extern_havoc.c"
    subprocess.run([DERP, "emit-c", "--verify-elide-checks", ext_src, "-o", c_ext], check=True, timeout=30)
    assert "dl_div_u32" in fn_body(c_ext.read_text(), "ext_div"), \
        "extern C call taking raw_mut(&d) must havoc d and retain dl_div_u32"
    print("Elision soundness: extern C addr_taken mutation retained dl_div_u32", flush=True)


def main():
    os.environ.setdefault("DERP_STD_DIR", str(ROOT / "std"))
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        run_counterexample_validation(work)
        run_elision_soundness(work)
    print("Differential and check-elision checks passed")


if __name__ == "__main__":
    main()
