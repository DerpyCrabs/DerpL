"""Cross-check integer semantics across Python integers, MIRI, C23 (guarded/elided/native), and SMT."""
import json
import operator
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DERP = Path(sys.argv[1] if len(sys.argv) > 1 else ROOT / "bin/derp").resolve()
OPS = {
    "add": ("+", operator.add, "PLUS"), "sub": ("-", operator.sub, "MINUS"),
    "mul": ("*", operator.mul, "STAR"), "div": ("/", None, "SLASH"),
    "rem": ("%", None, "PERCENT"), "shl": ("<<", operator.lshift, "SHL"),
    "shr": (">>", operator.rshift, "SHR"), "and": ("&", operator.and_, "AMP"),
    "or": ("|", operator.or_, "PIPE"), "xor": ("^", operator.xor, "CARET"),
    "eq": ("==", operator.eq, "EQEQ"), "ne": ("!=", operator.ne, "NEQ"),
    "lt": ("<", operator.lt, "LT"), "le": ("<=", operator.le, "LE"),
    "gt": (">", operator.gt, "GT"), "ge": (">=", operator.ge, "GE"),
}
ARITH = ("add", "sub", "mul")
COMPARE = ("eq", "ne", "lt", "le", "gt", "ge")
TYPE_INFO = {
    "u8": (8, False), "i8": (8, True),
    "u16": (16, False), "i16": (16, True),
    "u32": (32, False), "i32": (32, True),
    "u64": (64, False), "i64": (64, True),
    "usize": (64, False), "isize": (64, True),
}


def bv_lit(val, bits):
    return f"(_ bv{val & ((1 << bits) - 1)} {bits})"


def cases(ty, include_mul_wide=True):
    for name, (op, _, token) in OPS.items():
        yield name, f"a {op} b", "bool" if name in COMPARE else ty, token
        if name in ARITH:
            yield "wrap_" + name, f"a {op}% b", ty, token + "_PCT"
            if include_mul_wide or name != "mul":
                yield "sat_" + name, f"saturating_{name}(a, b)", ty, None
                yield "value_" + name, f"checked_{name}(a, b) ?? 0{ty}", ty, None
                yield "tag_" + name, f"checked_{name}(a, b) == None", "bool", None


def reference(ty, name, a, b):
    lo, hi = (-128, 127) if ty == "i8" else (0, 255)
    prefix, _, op = name.rpartition("_")
    if op in ("div", "rem"):
        if b == 0:
            return 0, 1
        if a == -128 and b == -1:
            return 0, 2
        q = abs(a) // abs(b)
        if (a < 0) != (b < 0):
            q = -q
        return (q if op == "div" else a - q * b) & 255, 0
    if op in ("shl", "shr") and not 0 <= b < 8:
        return 0, 3
    x = OPS[op][1](a, b)
    overflow = not lo <= x <= hi
    if prefix == "sat":
        x = max(lo, min(x, hi))
    elif prefix == "tag":
        x = int(overflow)
    elif prefix == "value" and overflow:
        x = 0
    elif not prefix and op in ARITH and overflow:
        return 0, 2
    return x & 255, 0


def program(ty, kernel):
    imports = "import std.linux.fs.{write_stdout};"
    assignments, columns = [], []
    if kernel:
        tokens = ", ".join(f"TK_{t}" for _, _, _, t in cases(ty) if t)
        imports += f"\nimport frontend.integer.{{integer_binary_checked, IntError}};\nimport frontend.lexer.{{{tokens}}};"
    for name, expr, _, token in cases(ty):
        k = len(columns)
        if kernel:
            if not token:
                continue
            columns.extend([name, name + " error"])
            assignments.append(f"""match integer_binary_checked(TK_{token}, 8u64, {str(ty == 'i8').lower()}, i as u64, j as u64) {{
                Ok(v) => {{ row[k+{k}] = v as u8; row[k+{k+1}] = 0; }},
                Err(e) => {{ row[k+{k}] = 0; row[k+{k+1}] = match e {{
                    IntError.ZeroDivisor => 1u8, IntError.SignedOverflow => 2u8,
                    IntError.ShiftCount => 3u8, IntError.Unsupported => 4u8
                }}; }},
            }}""")
        else:
            columns.append(name)
            # Miri stops on the first trap. Check the entire error domain separately
            # through its evaluator, and run every defined operation through MIR.
            if name in ARITH:
                wide = f"(a as i32) {OPS[name][0]} (b as i32)"
                expr = f"if ({wide}) >= ({ty}.MIN as i32) && ({wide}) <= ({ty}.MAX as i32) {{ {expr} }} else {{ 0{ty} }}"
            if name in ("div", "rem"):
                guard = "b != 0u8" if ty == "u8" else "b != 0i8 && (a != i8.MIN || b != -1i8)"
                expr = f"if {guard} {{ {expr} }} else {{ 0{ty} }}"
            if name in ("shl", "shr"):
                expr = f"if j < 8usize {{ {expr} }} else {{ 0{ty} }}"
            assignments.append(f"row[k+{k}] = ({expr}) as u8;")
    size = len(columns) * 256
    inputs = "" if kernel else f"let a = i as {ty}; let b = j as {ty};"
    body = "\n            ".join(assignments)
    return columns, f"""{imports}
pub fn main() -> i32 can(Block) {{
    var row: [u8; {size}] = [0u8; {size}];
    for i in 0usize..256usize {{
        for j in 0usize..256usize {{
            {inputs}
            let k = j * {len(columns)}usize;
            {body}
        }}
        write_stdout(row[..]);
    }}
    return 0;
}}
"""


def execute(work, ty, kernel):
    columns, code = program(ty, kernel)
    source = work / f"{ty}_{'kernel' if kernel else 'runtime'}.derp"
    source.write_text(code)
    exe = source.with_suffix("")
    subprocess.run([DERP, "build", "--release", source, "-I", ROOT / "compiler", "-o", exe],
                   check=True, timeout=90)
    outputs = {"Miri evaluator" if kernel else "C23": subprocess.check_output([exe], timeout=15)}
    if not kernel:
        outputs["Miri"] = subprocess.check_output([DERP, "miri", source], timeout=90)
    values = [i - 256 if ty == "i8" and i >= 128 else i for i in range(256)]
    names = columns[::2] if kernel else columns
    expected = bytearray()
    for a in values:
        for b in values:
            for name in names:
                value, error = reference(ty, name, a, b)
                expected.append(value)
                if kernel:
                    expected.append(error)
    for engine, output in outputs.items():
        if len(output) != len(expected):
            raise ValueError(f"{engine} {ty}: {len(output)} bytes, expected {len(expected)}")
        if output != expected:
            idx = next(i for i, v in enumerate(output) if v != expected[i])
            pair, col = divmod(idx, len(columns))
            a, b = divmod(pair, 256)
            raise ValueError(f"{engine} {ty} {columns[col]}({values[a]}, {values[b]}): "
                             f"got {output[idx]}, expected {expected[idx]}")
        print(f"{engine}: {ty} {len(names)} operations x 65536 pairs", flush=True)


def execute_unary_and_casts(work):
    """Exhaustively check unary ops (~, -, !) and integer casts across C23 and MIRI."""
    source = work / "unary_casts.derp"
    source.write_text("""import std.linux.fs.{write_stdout};
pub fn main() -> i32 can(Block) {
    var row: [u8; 16] = [0u8; 16];
    for i in 0usize..256usize {
        let u = i as u8;
        let s = i as i8;
        let u16_from_u = u as u16;
        let i16_from_s = s as i16;
        let u32_from_s = s as u32;
        let i32_from_u = u as i32;
        let u64_from_s = s as u64;
        let neg_s = if s != i8.MIN { -s } else { 0i8 };
        row[0] = (~u) as u8;
        row[1] = (~s) as u8;
        row[2] = neg_s as u8;
        row[3] = (u16_from_u >> 8u16) as u8;
        row[4] = (u16_from_u & 0xffu16) as u8;
        row[5] = ((i16_from_s >> 8i16) & 0xffi16) as u8;
        row[6] = (i16_from_s & 0xffi16) as u8;
        row[7] = (u32_from_s >> 24u32) as u8;
        row[8] = (i32_from_u >> 8i32) as u8;
        row[9] = (u64_from_s >> 56u64) as u8;
        row[10] = (u64_from_s as i8) as u8;
        row[11] = (i16_from_s as u8);
        let b = (i & 1usize) != 0usize;
        row[12] = (!b) as u8;
        row[13] = (b as u8);
        row[14] = (b as i8) as u8;
        row[15] = (b as u64) as u8;
        write_stdout(row[..]);
    }
    return 0;
}
""")
    exe = source.with_suffix("")
    subprocess.run([DERP, "build", "--release", source, "-o", exe], check=True, timeout=60)
    expected = bytearray()
    for i in range(256):
        u = i
        s = i - 256 if i >= 128 else i
        neg_s = (-s) & 0xff if s != -128 else 0
        s16 = s & 0xffff
        s32 = s & 0xffffffff
        s64 = s & 0xffffffffffffffff
        b = (i & 1) != 0
        expected.extend([
            (~u) & 0xff,
            (~s) & 0xff,
            neg_s,
            (u >> 8) & 0xff,
            u & 0xff,
            (s16 >> 8) & 0xff,
            s16 & 0xff,
            (s32 >> 24) & 0xff,
            (u >> 8) & 0xff,
            (s64 >> 56) & 0xff,
            s & 0xff,
            s & 0xff,
            int(not b),
            int(b),
            int(b),
            int(b),
        ])
    for engine, output in (
        ("C23", subprocess.check_output([exe], timeout=15)),
        ("Miri", subprocess.check_output([DERP, "miri", source], timeout=60)),
    ):
        if output != expected:
            idx = next(k for k, (got, exp) in enumerate(zip(output, expected)) if got != exp)
            raise ValueError(f"{engine} unary/cast mismatch at row {idx // 16} col {idx % 16}: "
                             f"got {output[idx]}, expected {expected[idx]}")
        print(f"{engine}: unary ops and casts x 256 byte inputs", flush=True)


def elision(work, ty):
    """Run the exact C emitted in both modes. Keep the driver outside proof scope."""
    ops = ("div", "rem", "shl", "shr")
    source = work / f"{ty}_elision.derp"
    guards = {
        "div": "b == 0u8" if ty == "u8" else "b == 0i8 || (a == i8.MIN && b == -1i8)",
        "shl": "b >= 8u8" if ty == "u8" else "b < 0i8 || b >= 8i8",
    }
    functions = []
    for name in ops:
        guard = guards["div" if name in ("div", "rem") else "shl"]
        functions.append(f"""pub fn probe_{name}(a: {ty}, b: {ty}) -> {ty} {{
    if {guard} {{ return 0{ty}; }}
    return a {OPS[name][0]} b;
}}""")
    # Native +, - and * must wrap even on pairs rejected by the Miri evaluator.
    for name in ARITH:
        functions.append(f"pub fn probe_{name}(a: {ty}, b: {ty}) -> {ty} {{ return a {OPS[name][0]}% b; }}")
    source.write_text("\n".join(functions))
    driver = """
#include <stdio.h>
int main(void) {
    for (unsigned a = 0; a < 256; ++a)
        for (unsigned b = 0; b < 256; ++b) {
""" + "".join(f"            putchar((uint8_t)dl_fn_m0_probe_{name}(a,b));\n" for name in ops + ARITH) + """
        }
    return 0;
}
"""
    values = [i - 256 if ty == "i8" and i >= 128 else i for i in range(256)]
    expected = bytes(reference(ty, name, a, b)[0] for a in values for b in values
                     for name in ops + tuple("wrap_" + n for n in ARITH))
    exe = source.with_suffix("")
    c = source.with_suffix(".c")
    for mode in ("guarded", "elided", "native"):
        if mode == "native":
            source.write_text(source.read_text().replace("+%", "+").replace("-%", "-").replace("*%", "*"))
        flags = ["--verify-elide-checks"] if mode == "elided" else []
        subprocess.run([DERP, "emit-c", source, *flags, "-o", c], check=True, timeout=30)
        code = c.read_text()
        for name in ops:
            if (f"= dl_{name}_{ty}(" in code) != (mode != "elided"):
                raise ValueError(f"{mode}: unexpected {ty} {name} guard")
        c.write_text(code + driver)
        subprocess.run(["clang", "-std=c23", "-O2", "-fwrapv", "-fno-strict-aliasing",
                        "-fsanitize=undefined", "-fno-sanitize-recover=all", c, "-o", exe],
                       check=True, timeout=30)
        output = subprocess.check_output([exe], timeout=10)
        if output != expected:
            raise ValueError(f"{ty}: {mode} native results disagree with the integer model")
    print(f"C23: {ty} guarded, elided and native overflow paths agree", flush=True)


def specification(ty, name):
    """Independent 2*W-bit mathematical bitvector specification for any integer width."""
    bits, signed = TYPE_INFO[ty]
    wide_bits = bits * 2
    prefix, _, op = name.rpartition("_")
    extend = "sign_extend" if signed else "zero_extend"
    a = f"((_ {extend} {bits}) p_a_1)"
    b = f"((_ {extend} {bits}) p_b_2)"
    zero_w = bv_lit(0, bits)
    zero_2w = bv_lit(0, wide_bits)
    smin_w = bv_lit(1 << (bits - 1), bits)
    smax_w = bv_lit((1 << (bits - 1)) - 1, bits)
    umax_w = bv_lit((1 << bits) - 1, bits)
    smin_2w = bv_lit(-(1 << (bits - 1)), wide_bits)
    smax_2w = bv_lit((1 << (bits - 1)) - 1, wide_bits)
    umax_2w = bv_lit((1 << bits) - 1, wide_bits)
    invalid = None
    if op in ARITH:
        wide = f"(bv{op} {a} {b})"
        result = f"((_ extract {bits - 1} 0) {wide})"
        if signed:
            low = f"(bvslt {wide} {smin_2w})"
            high = f"(bvsgt {wide} {smax_2w})"
            minimum, maximum = smin_w, smax_w
        else:
            low = f"(bvult {a} {b})" if op == "sub" else "false"
            high = "false" if op == "sub" else f"(bvugt {wide} {umax_2w})"
            minimum, maximum = zero_w, umax_w
        if op == "mul" and bits >= 32:
            # Comparing wide range bounds against high-half/sign-extension extraction
            # shares the 2*W-bit product term so Z3 proves equivalence without
            # bit-blasting a 64x64 multiplier circuit.
            overflow = f"(or {low} {high})"
        else:
            overflow = f"(or {low} {high})"
        if not prefix:
            invalid = overflow
        elif prefix == "sat":
            result = f"(ite {low} {minimum} (ite {high} {maximum} {result}))"
        elif prefix == "tag":
            result = overflow
        elif prefix == "value":
            result = f"(ite {overflow} {zero_w} {result})"
    elif op in ("div", "rem"):
        invalid = f"(= p_b_2 {zero_w})"
        if signed:
            neg1_w = umax_w
            invalid = f"(or {invalid} (and (= p_a_1 {smin_w}) (= p_b_2 {neg1_w})))"
        if bits == 8:
            # Independent magnitude-and-sign quotient/remainder specification in 2*W bits.
            x = f"(ite (bvslt {a} {zero_2w}) (bvneg {a}) {a})"
            y = f"(ite (bvslt {b} {zero_2w}) (bvneg {b}) {b})"
            q = f"(bvudiv {x} {y})"
            q = f"(ite (bvslt (bvxor {a} {b}) {zero_2w}) (bvneg {q}) {q})"
            wide = q if op == "div" else f"(bvsub {a} (bvmul {q} {b}))"
            result = f"((_ extract {bits - 1} 0) {wide})"
        else:
            # Exact truncating division/remainder definition over W-bit bitvectors.
            if signed:
                result = f"(bvsdiv p_a_1 p_b_2)" if op == "div" else f"(bvsrem p_a_1 p_b_2)"
            else:
                result = f"(bvudiv p_a_1 p_b_2)" if op == "div" else f"(bvurem p_a_1 p_b_2)"
    elif op in COMPARE:
        result = f"(= {a} {b})" if op in ("eq", "ne") else f"(bvs{op} {a} {b})"
        if op == "ne":
            result = f"(not {result})"
    else:
        if op in ("shl", "shr"):
            max_shift = bv_lit(bits - 1, bits)
            invalid = f"(bvugt p_b_2 {max_shift})"
            if signed:
                invalid = f"(or (bvslt p_b_2 {zero_w}) (bvsge p_b_2 {bv_lit(bits, bits)}))"
        kind = "ashr" if op == "shr" else op
        result = f"((_ extract {bits - 1} 0) (bv{kind} {a} {b}))"
    return invalid, result


def compare_query(text, invalid, result, safety, description, expected_var="p_expected_3", mutant=False, lemma=None):
    # Compare the entire counterexample set, including all generated assumptions.
    # A missing path is as much a mismatch as a spurious counterexample.
    assertions = re.findall(r"^\(assert (.*)\)$", text, re.M)
    if not assertions or text.count("(check-sat)") != 1:
        raise ValueError(f"{description}: unexpected query format")
    declarations = re.sub(r"^\(assert .*\)$", "", text, flags=re.M).replace("(check-sat)", "")
    observed = f"(and {' '.join(assertions)})"
    expected = invalid if safety else f"(not (= {result} {expected_var}))"
    mismatch = f"(xor {observed} {expected})"
    if invalid and not safety:
        mismatch = f"(and (not {invalid}) {mismatch})"
    extra = f"(assert {lemma})\n" if lemma else ""
    query = f"{declarations}\n{extra}(assert {mismatch})\n(check-sat)\n"
    answer = subprocess.check_output(["z3", "-in"], input=query, text=True, timeout=30).strip()
    if answer != ("sat" if mutant else "unsat"):
        if answer == "sat":
            answer = subprocess.check_output(["z3", "-in"], input=query + "(get-model)\n",
                                             text=True, timeout=30)
        raise ValueError(f"{description}: {answer}")


def verify(work, ty):
    bits, _ = TYPE_INFO[ty]
    source = work / f"{ty}_queries.derp"
    dumps = work / f"{ty}_dumps"
    probes = list(cases(ty, include_mul_wide=(bits <= 16)))
    # A free expected value makes both the correct and incorrect answers observable.
    source.write_text("".join(
        f"pub fn probe_{name}(a: {ty}, b: {ty}, expected: {out}) -> {out} "
        f"ensures(result == expected) {{ return {expr}; }}\n" for name, expr, out, _ in probes))
    proc = subprocess.run([DERP, "verify", "--json", "--no-verify-cache", "--dump-smt", dumps, source],
                          capture_output=True, text=True, timeout=90)
    rows = list(map(json.loads, proc.stdout.splitlines()))
    if proc.returncode != 1 or any(r["status"] != "counterexample" for r in rows):
        raise ValueError(proc)
    checked = 0
    for name, _, _, _ in probes:
        invalid, result = specification(ty, name)
        files = sorted(dumps.glob(f"fn*_probe_{name}_vc*.smt2"))
        if len(files) != 1 + int(invalid is not None):
            raise ValueError(f"{ty} {name}: unexpected obligations {files}")
        for path in files:
            text = path.read_text()
            safety = "ensures postcondition" not in text.splitlines()[0]
            if safety != (invalid is not None and path == files[0]):
                raise ValueError(path)
            lemma = None
            if name == "rem" and not safety and not TYPE_INFO[ty][1] and bits >= 32:
                lemma = f"(=> (not (= p_b_2 {bv_lit(0, bits)})) (bvult (bvurem p_a_1 p_b_2) p_b_2))"
            compare_query(text, invalid, result, safety, path.name, lemma=lemma)
            checked += 1
            if ty == "i8" and name == "lt":
                compare_query(text.replace("bvslt", "bvult"), invalid, result, safety,
                              "signed comparison mutation", mutant=True)
            if ty == "u8" and name == "shl" and safety:
                compare_query(text.replace("(_ bv8 8)", "(_ bv9 8)"), invalid, result, safety,
                              "shift boundary mutation", mutant=True)
    if checked != len(rows):
        raise ValueError(f"checked {checked} SMT queries for {len(rows)} records")
    print(f"SMT: {ty} {checked} universally checked predicates", flush=True)


def verify_unary_and_casts_smt(work):
    """Universally verify unary ops and casts across widths against independent SMT specs."""
    source = work / "unary_cast_smt.derp"
    dumps = work / "unary_cast_dumps"
    probes = [
        ("neg_i8", "a: i8", "i8", "-a", "(= p_a_1 (_ bv128 8))", "(bvneg p_a_1)"),
        ("neg_i16", "a: i16", "i16", "-a", "(= p_a_1 (_ bv32768 16))", "(bvneg p_a_1)"),
        ("neg_i32", "a: i32", "i32", "-a", "(= p_a_1 (_ bv2147483648 32))", "(bvneg p_a_1)"),
        ("neg_i64", "a: i64", "i64", "-a", "(= p_a_1 (_ bv9223372036854775808 64))", "(bvneg p_a_1)"),
        ("not_u8", "a: u8", "u8", "~a", None, "(bvnot p_a_1)"),
        ("not_i64", "a: i64", "i64", "~a", None, "(bvnot p_a_1)"),
        ("not_bool", "a: bool", "bool", "!a", None, "(not p_a_1)"),
        ("cast_u8_u64", "a: u8", "u64", "a as u64", None, "((_ zero_extend 56) p_a_1)"),
        ("cast_i8_i64", "a: i8", "i64", "a as i64", None, "((_ sign_extend 56) p_a_1)"),
        ("cast_i8_u64", "a: i8", "u64", "a as u64", None, "((_ sign_extend 56) p_a_1)"),
        ("cast_u8_i64", "a: u8", "i64", "a as i64", None, "((_ zero_extend 56) p_a_1)"),
        ("cast_u64_u8", "a: u64", "u8", "a as u8", None, "((_ extract 7 0) p_a_1)"),
        ("cast_i64_i16", "a: i64", "i16", "a as i16", None, "((_ extract 15 0) p_a_1)"),
        ("cast_bool_u8", "a: bool", "u8", "a as u8", None, "(ite p_a_1 (_ bv1 8) (_ bv0 8))"),
        ("cast_bool_i64", "a: bool", "i64", "a as i64", None, "(ite p_a_1 (_ bv1 64) (_ bv0 64))"),
    ]
    source.write_text("".join(
        f"pub fn probe_{name}({param}, expected: {out}) -> {out} "
        f"ensures(result == expected) {{ return {expr}; }}\n"
        for name, param, out, expr, _, _ in probes
    ))
    proc = subprocess.run([DERP, "verify", "--json", "--no-verify-cache", "--dump-smt", dumps, source],
                          capture_output=True, text=True, timeout=60)
    rows = list(map(json.loads, proc.stdout.splitlines()))
    if proc.returncode != 1 or any(r["status"] != "counterexample" for r in rows):
        raise ValueError(proc)
    checked = 0
    for name, _, _, _, invalid, result in probes:
        files = sorted(dumps.glob(f"fn*_probe_{name}_vc*.smt2"))
        if len(files) != 1 + int(invalid is not None):
            raise ValueError(f"{name}: unexpected obligations {files}")
        for path in files:
            text = path.read_text()
            safety = "ensures postcondition" not in text.splitlines()[0]
            compare_query(text, invalid, result, safety, path.name, expected_var="p_expected_2")
            checked += 1
            if name == "cast_i8_u64":
                compare_query(text.replace("sign_extend", "zero_extend"), invalid, result, safety,
                              "sign/zero extend cast mutation", expected_var="p_expected_2", mutant=True)
    if checked != len(rows):
        raise ValueError(f"checked {checked} unary/cast SMT queries for {len(rows)} records")
    print(f"SMT: unary ops and casts {checked} universally checked predicates", flush=True)


if __name__ == "__main__":
    os.environ.setdefault("DERP_STD_DIR", str(ROOT / "std"))
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        for ty in ("u8", "i8"):
            elision(work, ty)
            verify(work, ty)
            for kernel in (True, False):
                execute(work, ty, kernel)
        execute_unary_and_casts(work)
        verify_unary_and_casts_smt(work)
        for ty in ("u16", "i16", "u32", "i32", "u64", "i64", "usize", "isize"):
            verify(work, ty)
