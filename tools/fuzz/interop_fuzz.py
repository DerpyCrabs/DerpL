#!/usr/bin/env python3
"""End-to-End Interop & Compiler-Subsystem Fuzzer for DerpLang (Mode 5).

For each seed S .. S + count - 1, deterministically cycles across 5 real
end-to-end interop & compiler-subsystem test families:
  0. multi_module_and_privacy : 3-file package (pub struct/enum/fn/const/
     interface, generic Box[T]/combine[T], cross-module `with` effects,
     cross-module `@derive(Eq, Clone, Debug)`) + 4-way differential oracle +
     paired negative privacy checks (private fn & private struct field).
  1. c_ffi_and_emit_h         : `@repr(C)` / nested / `@align(16)` structs,
     `@export("C")` fns, `@extern("C")` callbacks, `derpc emit-h` + `emit-c`,
     C23 harness verifying `sizeof`/`_Alignof`/`offsetof` & exact checksum
     under Clang ASan/UBSan/LSan (`-Wall -Wextra -Werror`) and GCC `-O2`.
  2. rust_ffi_roundtrip       : `@repr(C)` structs/enums/PODs + `@export("C")`
     fns, `derpc emit-rust-ffi`, static `.o`/`.a` archive, Rust 2024 consumer
     verifying `size_of`/`align_of`/`offset_of!` and exact checksum (`-D warnings`).
  3. bindgen_roundtrip        : randomized C header + C implementation,
     `derpc bindgen` (libclang) + `derpc check`, DerpLang caller linked
     against C object under Clang ASan/UBSan/LSan verifying exact checksum.
  4. comptime_and_fmt         : randomized `comptime fn` (arith/bitwise/loops/
     recursion), `comptime if`, `comptime for` over `fields_of[T]()`, const
     arrays sized by `comptime fn`, `static_assert`, 4-way differential oracle,
     plus `derpc fmt` strict idempotency (`fmt(fmt(s)) == fmt(s)`) and
     semantic preservation (`miri(fmt(s)) == miri(s)`).

Saves reproducers and detailed reports under `--fail-dir` on any failure.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent

FAMILIES: Tuple[str, ...] = (
    "multi_module_and_privacy",
    "c_ffi_and_emit_h",
    "rust_ffi_roundtrip",
    "bindgen_roundtrip",
    "comptime_and_fmt",
)

SANITIZER_MARKERS = (
    "AddressSanitizer",
    "LeakSanitizer",
    "UndefinedBehaviorSanitizer",
    "runtime error:",
    "SUMMARY: Sanitizer",
    "MIRI-UB:",
    "derplang trap:",
)

COMMON_DERP_C_FLAGS = [
    "-fwrapv",
    "-fno-strict-aliasing",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-Wno-unused-parameter",
    "-Wno-unused-variable",
    "-Wno-unused-function",
]

STRICT_C_FLAGS = [
    "-fwrapv",
    "-fno-strict-aliasing",
    "-Wall",
    "-Wextra",
    "-Werror",
]

MASK64 = (1 << 64) - 1
MASK32 = (1 << 32) - 1
MASK16 = (1 << 16) - 1
MASK8 = (1 << 8) - 1
FNV_PRIME = 1099511628211


def u64(x: int) -> int:
    return x & MASK64


def s16(x: int) -> int:
    x &= MASK16
    return x - (1 << 16) if x >= (1 << 15) else x


def s32(x: int) -> int:
    x &= MASK32
    return x - (1 << 32) if x >= (1 << 31) else x


def s64(x: int) -> int:
    x &= MASK64
    return x - (1 << 64) if x >= (1 << 63) else x


def fnv_mix(h: int, v: int) -> int:
    return ((h ^ (v & MASK64)) * FNV_PRIME) & MASK64


def detect_c23_flag(cc: str) -> str:
    """Return '-std=c23' if supported by cc, else '-std=c2x'."""
    try:
        p = subprocess.run(
            [cc, "-std=c23", "-x", "c", "-fsyntax-only", "-"],
            input="int x = 0;\n",
            capture_output=True,
            text=True,
            timeout=5,
        )
        if p.returncode == 0:
            return "-std=c23"
    except Exception:
        pass
    return "-std=c2x"


def detect_libclang() -> bool:
    try:
        p = subprocess.run(
            [sys.executable, "-c", "import clang.cindex"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return p.returncode == 0
    except Exception:
        return False


GCC_BIN: Optional[str] = (
    "gcc-14" if shutil.which("gcc-14") else ("gcc" if shutil.which("gcc") else None)
)
CLANG_STD_FLAG = detect_c23_flag("clang") if shutil.which("clang") else "-std=c23"
GCC_STD_FLAG = detect_c23_flag(GCC_BIN) if GCC_BIN else "-std=c23"
RUSTC_BIN: Optional[str] = shutil.which("rustc")
AR_BIN: str = shutil.which("ar") or "ar"
HAS_LIBCLANG: bool = detect_libclang()


@dataclass
class RunResult:
    name: str
    rc: int
    stdout: str
    stderr: str


@dataclass
class SeedOutcome:
    seed: int
    family: str
    ok: bool
    reason: str
    checksum: str
    report: str
    primary_source: str
    extra_files: Dict[str, str]


def has_sanitizer_error(text: str) -> Optional[str]:
    for m in SANITIZER_MARKERS:
        if m in text:
            return m
    return None


def run_cmd(
    cmd: List[str],
    env: dict[str, str],
    timeout: float,
    cwd: Optional[str] = None,
) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout,
            cwd=cwd,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -999, out, f"TIMEOUT ({timeout}s)\n{err}"


def make_envs(std_dir: str) -> Tuple[dict[str, str], dict[str, str], dict[str, str]]:
    base_env = dict(os.environ)
    base_env["DERP_STD_DIR"] = std_dir
    miri_env = {"PATH": "", "DERP_STD_DIR": std_dir}
    san_env = dict(base_env)
    san_env["ASAN_OPTIONS"] = "detect_leaks=1:abort_on_error=1"
    san_env["UBSAN_OPTIONS"] = "halt_on_error=1:print_stacktrace=1"
    return base_env, miri_env, san_env


def round_up(n: int, align: int) -> int:
    if align <= 1:
        return n
    return (n + align - 1) & ~(align - 1)


PRIM_META: Dict[str, Tuple[int, int, str, str]] = {
    # derp_ty: (size, align, c_ty, rust_ty)
    "u8": (1, 1, "uint8_t", "u8"),
    "i16": (2, 2, "int16_t", "i16"),
    "u32": (4, 4, "uint32_t", "u32"),
    "i32": (4, 4, "int32_t", "i32"),
    "i64": (8, 8, "int64_t", "i64"),
    "u64": (8, 8, "uint64_t", "u64"),
    "bool": (1, 1, "bool", "bool"),
}


def compute_struct_layout(
    fields: Sequence[Tuple[str, int, int, Optional[int]]],
    struct_align: int = 0,
) -> Tuple[int, int, Dict[str, int]]:
    """Compute C/DerpLang struct layout: (size, align, {field: offset}).

    Each field entry is (name, field_size, field_align, explicit_offset_or_None).
    """
    cur = 0
    max_al = max(1, struct_align)
    offsets: Dict[str, int] = {}
    for fname, fsz, fal, explicit_off in fields:
        if explicit_off is not None:
            cur = max(cur, explicit_off)
        cur = round_up(cur, fal)
        offsets[fname] = cur
        max_al = max(max_al, fal)
        cur += fsz
    total = round_up(max(cur, 1), max_al)
    return total, max_al, offsets


def rand_prim_val(rng: random.Random, ty: str) -> int:
    if ty == "u8":
        return rng.randint(1, 250)
    if ty == "i16":
        return rng.randint(-15000, 15000)
    if ty == "u32":
        return rng.randint(1, 1_000_000_000)
    if ty == "i32":
        return rng.randint(-500_000_000, 500_000_000)
    if ty == "i64":
        return rng.randint(-5_000_000_000_000, 5_000_000_000_000)
    if ty == "u64":
        return rng.randint(1, (1 << 62) - 1)
    if ty == "bool":
        return rng.choice([0, 1])
    raise ValueError(f"unsupported prim type: {ty}")


def derp_lit(ty: str, val: int) -> str:
    if ty == "bool":
        return "true" if val else "false"
    return f"{val}{ty}"


def c_lit(ty: str, val: int) -> str:
    if ty == "bool":
        return "true" if val else "false"
    if ty == "u8":
        return f"(uint8_t){val}u"
    if ty == "i16":
        return f"(int16_t)({val})"
    if ty == "u32":
        return f"(uint32_t){val}u"
    if ty == "i32":
        return f"(int32_t)({val})"
    if ty == "i64":
        return f"(int64_t)({val}LL)"
    if ty == "u64":
        return f"(uint64_t){val}ULL"
    raise ValueError(f"unsupported C lit type: {ty}")


def rust_lit(ty: str, val: int) -> str:
    if ty == "bool":
        return "true" if val else "false"
    return f"{val}{ty}"


def derp_to_u64_expr(expr: str, ty: str) -> str:
    if ty == "bool":
        return f"(if {expr} {{ 1u64 }} else {{ 0u64 }})"
    if ty in ("i16", "i32", "i64"):
        return f"(({expr} as i64) as u64)"
    return f"({expr} as u64)"


def c_to_u64_expr(expr: str, ty: str) -> str:
    if ty == "bool":
        return f"(uint64_t)({expr} ? 1ULL : 0ULL)"
    if ty in ("i16", "i32", "i64"):
        return f"(uint64_t)(int64_t)({expr})"
    return f"(uint64_t)({expr})"


def rust_to_u64_expr(expr: str, ty: str) -> str:
    if ty == "bool":
        return f"if {expr} {{ 1u64 }} else {{ 0u64 }}"
    if ty in ("i16", "i32", "i64"):
        return f"({expr} as i64) as u64"
    return f"{expr} as u64"


def py_val_to_u64(val: int, ty: str) -> int:
    if ty == "bool":
        return 1 if val else 0
    if ty == "u8":
        return val & MASK8
    if ty == "i16":
        return s16(val) & MASK64
    if ty == "u32":
        return val & MASK32
    if ty == "i32":
        return s32(val) & MASK64
    if ty == "i64":
        return s64(val) & MASK64
    return val & MASK64


def run_four_way(
    seed: int,
    family: str,
    derp_path: str,
    tmp: str,
    derpc: str,
    base_env: dict[str, str],
    miri_env: dict[str, str],
    san_env: dict[str, str],
    has_gcc: bool,
    timeout: float,
    expected_checksum: Optional[int] = None,
) -> Tuple[bool, str, str, str]:
    """Run 4-way differential oracle on derp_path.

    Returns (ok, reason, checksum, report).
    """
    miri_rc, miri_out, miri_err = run_cmd([derpc, "miri", derp_path], miri_env, timeout)
    miri_res = RunResult("derpc-miri", miri_rc, miri_out, miri_err)

    c_path = os.path.join(tmp, f"prog_{seed}.c")
    ec_rc, ec_out, ec_err = run_cmd([derpc, "emit-c", derp_path, "-o", c_path], base_env, timeout)
    if ec_rc != 0:
        report = (
            f"seed={seed} family={family}\n"
            f"STAGE: emit-c failed (rc={ec_rc})\n"
            f"emit-c stdout:\n{ec_out}\nemit-c stderr:\n{ec_err}\n"
            f"miri rc={miri_rc} stdout={miri_out!r} stderr={miri_err!r}\n"
        )
        return False, f"emit-c failed (rc={ec_rc})", "", report

    backends: List[Tuple[str, List[str], dict[str, str]]] = [
        (
            "clang-O0-asan-ubsan-lsan",
            [
                "clang",
                CLANG_STD_FLAG,
                "-O0",
                "-fsanitize=address,undefined,leak",
                "-fno-sanitize-recover=all",
                *COMMON_DERP_C_FLAGS,
            ],
            san_env,
        ),
        (
            "clang-O3",
            ["clang", CLANG_STD_FLAG, "-O3", *COMMON_DERP_C_FLAGS],
            base_env,
        ),
    ]
    if has_gcc and GCC_BIN is not None:
        backends.append(
            (
                f"{GCC_BIN}-O2",
                [GCC_BIN, GCC_STD_FLAG, "-O2", *COMMON_DERP_C_FLAGS],
                base_env,
            )
        )

    results: List[RunResult] = [miri_res]
    for bname, cc_cmd, run_env in backends:
        bin_path = os.path.join(tmp, f"bin_{bname}")
        cc_rc, cc_out, cc_err = run_cmd([*cc_cmd, c_path, "-o", bin_path], base_env, timeout)
        if cc_rc != 0:
            report = (
                f"seed={seed} family={family}\n"
                f"STAGE: C compile failed for {bname} (rc={cc_rc})\n"
                f"cmd: {' '.join(cc_cmd)}\n"
                f"stdout:\n{cc_out}\nstderr:\n{cc_err}\n"
            )
            return False, f"{bname} compile failed (rc={cc_rc})", "", report
        r_rc, r_out, r_err = run_cmd([bin_path], run_env, timeout)
        results.append(RunResult(bname, r_rc, r_out, r_err))

    issues: List[str] = []
    for r in results:
        if r.rc != 0:
            issues.append(f"{r.name} exited with rc={r.rc}")
        marker = has_sanitizer_error(r.stderr) or has_sanitizer_error(r.stdout)
        if marker:
            issues.append(f"{r.name} triggered diagnostic '{marker}'")
        if not r.stdout.strip():
            issues.append(f"{r.name} produced empty stdout")

    unique_outs = {r.stdout.strip() for r in results}
    if len(unique_outs) != 1:
        summary = ", ".join(f"{r.name}={r.stdout.strip()!r}" for r in results)
        issues.append(f"checksum mismatch ({summary})")
    elif expected_checksum is not None and results[0].stdout.strip() != str(expected_checksum):
        issues.append(
            f"checksum != expected (got {results[0].stdout.strip()!r}, expected {str(expected_checksum)!r})"
        )

    if issues:
        lines = [f"seed={seed} family={family}", f"ISSUES: {'; '.join(issues)}", ""]
        for r in results:
            lines.append(f"=== {r.name} (rc={r.rc}) ===")
            lines.append(f"stdout: {r.stdout!r}")
            if r.stderr:
                lines.append(f"stderr:\n{r.stderr}")
            lines.append("")
        return False, "; ".join(issues), "", "\n".join(lines)

    return True, "ok", results[0].stdout.strip(), ""


# =============================================================================
# Family 0: multi_module_and_privacy
# =============================================================================


def eval_multi_module_and_privacy(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    family = "multi_module_and_privacy"
    rng = random.Random(seed * 10007 + 11)
    base_env, miri_env, san_env = make_envs(std_dir)

    base_magic = rng.randint(100, 999_999)
    scale_factor = rng.randint(3, 97)
    secret_salt = rng.randint(1000, 1_000_000)

    px1, py1, ptag1, pflag1 = rng.randint(-500, 500), rng.randint(-500, 500), rng.randint(1, 200), rng.choice([True, False])
    px2, py2, ptag2, pflag2 = rng.randint(-500, 500), rng.randint(-500, 500), rng.randint(1, 200), rng.choice([True, False])
    cmd_add = rng.randint(-120, 120)
    cmd_mul = rng.randint(2, 19)
    cmd_tag = rng.randint(1, 250)
    init_acc = rng.randint(1, 10000)
    inner_acc = rng.randint(1, 10000)
    outer_mult = rng.randint(3, 31)
    inner_mult = rng.randint(5, 37)
    box_w1 = rng.randint(10, 500)
    box_w2 = rng.randint(10, 500)
    choose_first = rng.choice([True, False])
    vault_id = rng.randint(1, 5000)
    vault_sec = rng.randint(100, 999_999)

    mod_a = f"""// mod_a.derp (seed={seed})
pub const BASE_MAGIC: u64 = {base_magic}u64;
pub const SCALE_FACTOR: u64 = {scale_factor}u64;

@derive(Eq, Clone, Debug)
pub struct Rec {{
    pub x: i32,
    pub y: i32,
    pub tag: u8,
    pub ok: bool,
}}

pub struct Vault {{
    pub id: u32,
    secret: u64,
}}

fn hidden_mix(a: u64, b: u64) -> u64 {{
    return ((a ^ b) *% 1099511628211u64) +% {secret_salt}u64;
}}

pub fn make_vault(id: u32, secret: u64) -> Vault {{
    return Vault {{ id: id, secret: secret }};
}}

pub fn read_vault(v: Vault) -> u64 {{
    return hidden_mix(v.id as u64, v.secret);
}}

pub fn public_mix(a: u64, b: u64) -> u64 {{
    return hidden_mix(a, b ^ BASE_MAGIC);
}}

pub enum Action {{
    Add(i32),
    Scale(u32),
    Tag(u8),
    Flip,
}}

pub interface Meter {{
    fn sample(self, v: u64) -> u64;
    fn bump(inout self, delta: u64);
}}

pub struct LiveMeter {{
    pub acc: u64,
    pub mult: u64,
}}

impl Meter for LiveMeter {{
    fn sample(self, v: u64) -> u64 {{
        return (self.acc +% v) *% self.mult;
    }}

    fn bump(inout self, delta: u64) {{
        self.acc = (self.acc ^ delta) *% 1099511628211u64 +% self.mult;
    }}
}}

pub struct Box[T] {{
    pub value: T,
    pub weight: u64,
}}

pub fn combine[T](a: Box[T], b: Box[T], pick_first: bool) -> Box[T] {{
    let w = a.weight +% b.weight +% SCALE_FACTOR;
    if pick_first {{
        return Box[T] {{ value: a.value, weight: w }};
    }}
    return Box[T] {{ value: b.value, weight: w }};
}}

pub fn box_score[T](b: Box[T], salt: u64) -> u64 {{
    return hidden_mix(b.weight, salt);
}}
"""

    mod_b = f"""// mod_b.derp (seed={seed})
import std.fmt.{{FixedWriter}};
import mod_a.{{
    BASE_MAGIC, SCALE_FACTOR, Rec, Vault, make_vault, read_vault, public_mix,
    Action, Meter, Box, combine, box_score
}};

fn mix_b(h: u64, v: u64) -> u64 {{
    return (h ^ v) *% 1099511628211u64;
}}

pub fn apply_action(r: Rec, act: Action) -> Rec {{
    return match act {{
        Action.Add(d) => Rec {{ x: r.x +% d, y: r.y -% d, tag: r.tag, ok: r.ok }},
        Action.Scale(k) => Rec {{ x: r.x *% (k as i32), y: r.y *% (k as i32), tag: r.tag, ok: r.ok }},
        Action.Tag(t) => Rec {{ x: r.x, y: r.y, tag: r.tag ^ t, ok: r.ok }},
        Action.Flip => Rec {{ x: r.y, y: r.x, tag: r.tag, ok: !r.ok }},
    }};
}}

pub fn score_rec(r: Rec) -> u64 {{
    var h: u64 = BASE_MAGIC;
    h = mix_b(h, (r.x as i64) as u64);
    h = mix_b(h, (r.y as i64) as u64);
    h = mix_b(h, r.tag as u64);
    h = mix_b(h, if r.ok {{ 1u64 }} else {{ 0u64 }});
    return h;
}}

pub fn compose_and_measure(r1: Rec, r2: Rec, act: Action, pick_first: bool) -> u64 can(Meter) {{
    let cloned = r1.clone();
    var h: u64 = if r1.eq(cloned) {{ 11u64 }} else {{ 99u64 }};
    let flipped = apply_action(r1, Action.Flip);
    h = mix_b(h, if r1.eq(flipped) {{ 3u64 }} else {{ 7u64 }});

    let updated = apply_action(r2, act);
    var fw = FixedWriter[128].new();
    fmt_into(inout fw, "{{:?}}", updated);
    for i in 0usize..fw.len {{
        h = mix_b(h, fw.bytes[i] as u64);
    }}

    let b1 = Box[Rec] {{ value: cloned, weight: {box_w1}u64 }};
    let b2 = Box[Rec] {{ value: updated, weight: {box_w2}u64 }};
    let merged = combine[Rec](b1, b2, pick_first);
    h = mix_b(h, score_rec(merged.value));
    h = mix_b(h, box_score[Rec](merged, SCALE_FACTOR));

    let v = make_vault({vault_id}u32, {vault_sec}u64);
    h = mix_b(h, read_vault(v));
    h = mix_b(h, public_mix(h, v.id as u64));

    let s = Meter.sample(h);
    Meter.bump(s ^ h);
    return mix_b(h, s);
}}
"""

    main_src = f"""// main.derp (seed={seed})
import mod_a.{{Rec, Action, Meter, LiveMeter, Box, combine, BASE_MAGIC}};
import mod_b.{{compose_and_measure, score_rec}};

fn mix(h: u64, v: u64) -> u64 {{
    return (h ^ v) *% 1099511628211u64;
}}

fn main() -> i32 can(Block) {{
    let r1 = Rec {{ x: {px1}i32, y: {py1}i32, tag: {ptag1}u8, ok: {"true" if pflag1 else "false"} }};
    let r2 = Rec {{ x: {px2}i32, y: {py2}i32, tag: {ptag2}u8, ok: {"true" if pflag2 else "false"} }};
    var outer = LiveMeter {{ acc: {init_acc}u64, mult: {outer_mult}u64 }};
    var inner = LiveMeter {{ acc: {inner_acc}u64, mult: {inner_mult}u64 }};

    var h: u64 = BASE_MAGIC;
    with Meter = inout outer {{
        let a = compose_and_measure(r1, r2, Action.Add({cmd_add}i32), {"true" if choose_first else "false"});
        h = mix(h, a);
        let b = with Meter = inout inner {{
            compose_and_measure(r2, r1, Action.Scale({cmd_mul}u32), {"false" if choose_first else "true"})
        }};
        h = mix(h, b);
        let c = compose_and_measure(r1, r2, Action.Tag({cmd_tag}u8), true);
        h = mix(h, c);
    }}

    let bx = combine[u64](Box[u64] {{ value: outer.acc, weight: 3u64 }}, Box[u64] {{ value: inner.acc, weight: 5u64 }}, {"true" if choose_first else "false"});
    h = mix(h, bx.value);
    h = mix(h, bx.weight);
    h = mix(h, outer.acc ^ inner.acc);
    h = mix(h, score_rec(r1.clone()));
    print_u64(h);
    return 0;
}}
"""

    bad_priv_fn = """// Negative privacy check: calling private fn from mod_a
import mod_a.{hidden_mix};

fn main() -> i32 {
    let x = hidden_mix(1u64, 2u64);
    return (x & 1u64) as i32;
}
"""

    bad_priv_field = """// Negative privacy check: accessing private struct field from mod_a
import mod_a.{Vault, make_vault};

fn main() -> i32 {
    let v = make_vault(7u32, 42u64);
    return (v.secret & 1u64) as i32;
}
"""

    extra_files = {
        "mod_a.derp": mod_a,
        "mod_b.derp": mod_b,
        "bad_priv_fn.derp": bad_priv_fn,
        "bad_priv_field.derp": bad_priv_field,
    }

    with tempfile.TemporaryDirectory(prefix=f"derp_interop_mm_{seed}_") as tmp:
        for fname, content in extra_files.items():
            Path(tmp, fname).write_text(content, encoding="utf-8")
        main_path = os.path.join(tmp, "main.derp")
        Path(main_path).write_text(main_src, encoding="utf-8")

        ok, reason, checksum, report = run_four_way(
            seed, family, main_path, tmp, derpc, base_env, miri_env, san_env, has_gcc, timeout
        )
        if not ok:
            return SeedOutcome(seed, family, False, reason, "", report, main_src, extra_files)

        # Paired negative privacy checks: BOTH private fn and private field MUST be rejected
        for neg_name in ("bad_priv_fn.derp", "bad_priv_field.derp"):
            neg_path = os.path.join(tmp, neg_name)
            nrc, nout, nerr = run_cmd([derpc, "check", neg_path], base_env, timeout)
            if nrc == 0:
                neg_report = (
                    f"seed={seed} family={family}\n"
                    f"PRIVACY SOUNDNESS BUG: `derpc check {neg_name}` unexpectedly succeeded (rc=0)!\n"
                    f"stdout:\n{nout}\nstderr:\n{nerr}\n"
                )
                return SeedOutcome(
                    seed, family, False, f"privacy check unexpectedly accepted {neg_name}", "", neg_report, main_src, extra_files
                )
            marker = has_sanitizer_error(nout) or has_sanitizer_error(nerr)
            if marker:
                neg_report = (
                    f"seed={seed} family={family}\n"
                    f"COMPILER DIAGNOSTIC during negative privacy check {neg_name}: {marker}\n"
                    f"stdout:\n{nout}\nstderr:\n{nerr}\n"
                )
                return SeedOutcome(
                    seed, family, False, f"compiler diagnostic {marker} on {neg_name}", "", neg_report, main_src, extra_files
                )

    return SeedOutcome(seed, family, True, "ok", checksum, "", main_src, extra_files)


# =============================================================================
# Family 1: c_ffi_and_emit_h
# =============================================================================


def eval_c_ffi_and_emit_h(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    family = "c_ffi_and_emit_h"
    rng = random.Random(seed * 10009 + 23)
    base_env, _, san_env = make_envs(std_dir)

    prim_pool = ["u8", "i16", "u32", "i64"]
    inner_tys = prim_pool[:]
    rng.shuffle(inner_tys)
    n_inner = rng.randint(3, 4)
    inner_fields = [(f"in_{i}", inner_tys[i]) for i in range(n_inner)]

    inner_layout_spec = [(fn, PRIM_META[ft][0], PRIM_META[ft][1], None) for fn, ft in inner_fields]
    inner_sz, inner_al, inner_offs = compute_struct_layout(inner_layout_spec)

    outer_prim_tys = [rng.choice(prim_pool) for _ in range(rng.randint(3, 4))]
    outer_entries: List[Tuple[str, str]] = [(f"out_{i}", t) for i, t in enumerate(outer_prim_tys)]
    nested_pos = rng.randint(0, len(outer_entries))
    outer_entries.insert(nested_pos, ("nested", "InnerRec"))

    outer_align_attr = rng.choice([0, 16])
    outer_layout_spec: List[Tuple[str, int, int, Optional[int]]] = []
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            outer_layout_spec.append((fn, inner_sz, inner_al, None))
        else:
            outer_layout_spec.append((fn, PRIM_META[ft][0], PRIM_META[ft][1], None))
    outer_sz, outer_al, outer_offs = compute_struct_layout(outer_layout_spec, struct_align=outer_align_attr)

    # Randomized input values
    in_vals = {fn: rand_prim_val(rng, ft) for fn, ft in inner_fields}
    out_vals = {fn: rand_prim_val(rng, ft) for fn, ft in outer_entries if ft != "InnerRec"}
    salt = rng.randint(1, (1 << 50) - 1)
    delta = rng.randint(1, 50000)
    cb_k1 = rng.randint(17, 9999)
    cb_k2 = rng.randint(3, 97)

    # Python reference semantics for c_host_callback
    def py_cb(a: int, b: int) -> int:
        return u64(((a ^ (s32(b) & MASK64)) * cb_k1) + cb_k2)

    # Compute exact expected checksum matching DerpLang + C harness
    def py_eval_outer(cur_in: Dict[str, int], cur_out: Dict[str, int], s: int) -> int:
        h = u64(s)
        for fn, ft in outer_entries:
            if ft == "InnerRec":
                for ifn, ift in inner_fields:
                    h = fnv_mix(h, py_val_to_u64(cur_in[ifn], ift))
            else:
                h = fnv_mix(h, py_val_to_u64(cur_out[fn], ft))
        cb_arg_b = s32(cur_in[inner_fields[0][0]])
        h = fnv_mix(h, py_cb(h, cb_arg_b))
        return h

    h1 = py_eval_outer(in_vals, out_vals, salt)

    # Mutate step in derp_mutate_outer
    mut_in = dict(in_vals)
    mut_out = dict(out_vals)
    for fn, ft in inner_fields:
        if ft == "u8":
            mut_in[fn] = (mut_in[fn] + (delta & 0xFF)) & MASK8
        elif ft == "i16":
            mut_in[fn] = s16(mut_in[fn] + (delta & 0x7FFF))
        elif ft == "u32":
            mut_in[fn] = (mut_in[fn] + delta) & MASK32
        elif ft == "i64":
            mut_in[fn] = s64(mut_in[fn] + delta)
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            continue
        if ft == "u8":
            mut_out[fn] = (mut_out[fn] ^ (delta & 0xFF)) & MASK8
        elif ft == "i16":
            mut_out[fn] = s16(mut_out[fn] - (delta & 0x3FFF))
        elif ft == "u32":
            mut_out[fn] = (mut_out[fn] ^ delta) & MASK32
        elif ft == "i64":
            mut_out[fn] = s64(mut_out[fn] - delta)

    h2 = py_eval_outer(mut_in, mut_out, u64(salt ^ delta))
    expected_final = fnv_mix(h1, h2)
    # Also mix mutated field reads from C side to verify C reads the exact same offsets
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            for ifn, ift in inner_fields:
                expected_final = fnv_mix(expected_final, py_val_to_u64(mut_in[ifn], ift))
        else:
            expected_final = fnv_mix(expected_final, py_val_to_u64(mut_out[fn], ft))

    # Build DerpLang module
    dlines: List[str] = [
        f"// ffi_mod.derp (seed={seed})",
        '@extern("C") fn c_host_callback(a: u64, b: i32) -> u64;',
        "",
        "@repr(C)",
        "pub struct InnerRec {",
    ]
    for fn, ft in inner_fields:
        dlines.append(f"    pub {fn}: {ft},")
    dlines.append("}")
    dlines.append("")
    dlines.append("@repr(C)")
    if outer_align_attr:
        dlines.append(f"@align({outer_align_attr})")
    dlines.append("pub struct OuterRec {")
    for fn, ft in outer_entries:
        dlines.append(f"    pub {fn}: {ft},")
    dlines.append("}")
    dlines.append("")
    dlines.append("fn mix(h: u64, v: u64) -> u64 { return (h ^ v) *% 1099511628211u64; }")
    dlines.append("")
    # Layout query exports
    dlines.append('@export("C") pub fn derp_inner_size() -> usize { return size_of[InnerRec](); }')
    dlines.append('@export("C") pub fn derp_inner_align() -> usize { return align_of[InnerRec](); }')
    dlines.append('@export("C") pub fn derp_outer_size() -> usize { return size_of[OuterRec](); }')
    dlines.append('@export("C") pub fn derp_outer_align() -> usize { return align_of[OuterRec](); }')
    for fn, _ in inner_fields:
        dlines.append(f'@export("C") pub fn derp_inner_off_{fn}() -> usize {{ return offset_of[InnerRec, {fn}](); }}')
    for fn, _ in outer_entries:
        dlines.append(f'@export("C") pub fn derp_outer_off_{fn}() -> usize {{ return offset_of[OuterRec, {fn}](); }}')
    dlines.append("")

    # Build OuterRec constructor export
    dlines.append('@export("C")')
    dlines.append("pub fn derp_build_outer() -> OuterRec {")
    in_init = ", ".join(f"{fn}: {derp_lit(ft, in_vals[fn])}" for fn, ft in inner_fields)
    dlines.append(f"    let inner = InnerRec {{ {in_init} }};")
    out_init_parts = []
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            out_init_parts.append(f"{fn}: inner")
        else:
            out_init_parts.append(f"{fn}: {derp_lit(ft, out_vals[fn])}")
    dlines.append(f"    return OuterRec {{ {', '.join(out_init_parts)} }};")
    dlines.append("}")
    dlines.append("")

    # Eval export (calls extern "C" callback!)
    dlines.append('@export("C")')
    dlines.append("pub fn derp_eval_outer(rec: OuterRec, salt: u64) -> u64 can(Ffi) {")
    dlines.append("    var h: u64 = salt;")
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            for ifn, ift in inner_fields:
                dlines.append(f"    h = mix(h, {derp_to_u64_expr(f'rec.nested.{ifn}', ift)});")
        else:
            dlines.append(f"    h = mix(h, {derp_to_u64_expr(f'rec.{fn}', ft)});")
    first_in_fn, first_in_ft = inner_fields[0]
    dlines.append(f"    let cb_v = c_host_callback(h, rec.nested.{first_in_fn} as i32);")
    dlines.append("    h = mix(h, cb_v);")
    dlines.append("    return h;")
    dlines.append("}")
    dlines.append("")

    # Mutate export (inout struct pointer + callback)
    dlines.append('@export("C")')
    dlines.append("pub fn derp_mutate_outer(inout rec: OuterRec, delta: u32, salt: u64) -> u64 can(Ffi) {")
    for fn, ft in inner_fields:
        if ft == "u8":
            dlines.append(f"    rec.nested.{fn} = rec.nested.{fn} +% ((delta & 255u32) as u8);")
        elif ft == "i16":
            dlines.append(f"    rec.nested.{fn} = rec.nested.{fn} +% ((delta & 32767u32) as i16);")
        elif ft == "u32":
            dlines.append(f"    rec.nested.{fn} = rec.nested.{fn} +% delta;")
        elif ft == "i64":
            dlines.append(f"    rec.nested.{fn} = rec.nested.{fn} +% (delta as i64);")
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            continue
        if ft == "u8":
            dlines.append(f"    rec.{fn} = rec.{fn} ^ ((delta & 255u32) as u8);")
        elif ft == "i16":
            dlines.append(f"    rec.{fn} = rec.{fn} -% ((delta & 16383u32) as i16);")
        elif ft == "u32":
            dlines.append(f"    rec.{fn} = rec.{fn} ^ delta;")
        elif ft == "i64":
            dlines.append(f"    rec.{fn} = rec.{fn} -% (delta as i64);")
    dlines.append("    return derp_eval_outer(rec, salt ^ (delta as u64));")
    dlines.append("}")
    derp_src = "\n".join(dlines) + "\n"

    # Build C23 harness
    clines: List[str] = [
        f"/* harness.c (seed={seed}) */",
        "#include <assert.h>",
        "#include <inttypes.h>",
        "#include <stdbool.h>",
        "#include <stddef.h>",
        "#include <stdint.h>",
        "#include <stdio.h>",
        '#include "ffi_mod.h"',
        "",
        f'_Static_assert(sizeof(InnerRec) == {inner_sz}, "InnerRec size mismatch");',
        f'_Static_assert(_Alignof(InnerRec) == {inner_al}, "InnerRec align mismatch");',
        f'_Static_assert(sizeof(OuterRec) == {outer_sz}, "OuterRec size mismatch");',
        f'_Static_assert(_Alignof(OuterRec) == {outer_al}, "OuterRec align mismatch");',
    ]
    for fn, _ in inner_fields:
        clines.append(f'_Static_assert(offsetof(InnerRec, {fn}) == {inner_offs[fn]}, "InnerRec.{fn} offset mismatch");')
    for fn, _ in outer_entries:
        clines.append(f'_Static_assert(offsetof(OuterRec, {fn}) == {outer_offs[fn]}, "OuterRec.{fn} offset mismatch");')

    clines.extend(
        [
            "",
            "static uint64_t c_mix(uint64_t h, uint64_t v) {",
            "    return (h ^ v) * 1099511628211ULL;",
            "}",
            "",
            "uint64_t c_host_callback(uint64_t a, int32_t b) {",
            f"    return ((a ^ (uint64_t)(int64_t)b) * {cb_k1}ULL) + {cb_k2}ULL;",
            "}",
            "",
            "int main(void) {",
            "    if (sizeof(InnerRec) != derp_inner_size()) return 10;",
            "    if (_Alignof(InnerRec) != derp_inner_align()) return 11;",
            "    if (sizeof(OuterRec) != derp_outer_size()) return 12;",
            "    if (_Alignof(OuterRec) != derp_outer_align()) return 13;",
        ]
    )
    for idx, (fn, _) in enumerate(inner_fields, start=20):
        clines.append(f"    if (offsetof(InnerRec, {fn}) != derp_inner_off_{fn}()) return {idx};")
    for idx, (fn, _) in enumerate(outer_entries, start=40):
        clines.append(f"    if (offsetof(OuterRec, {fn}) != derp_outer_off_{fn}()) return {idx};")

    clines.extend(
        [
            "    OuterRec rec = derp_build_outer();",
            f"    uint64_t h1 = derp_eval_outer(rec, {salt}ULL);",
            f"    uint64_t h2 = derp_mutate_outer(&rec, {delta}u, {salt}ULL);",
            "    uint64_t final_h = c_mix(h1, h2);",
        ]
    )
    for fn, ft in outer_entries:
        if ft == "InnerRec":
            for ifn, ift in inner_fields:
                clines.append(f"    final_h = c_mix(final_h, {c_to_u64_expr(f'rec.nested.{ifn}', ift)});")
        else:
            clines.append(f"    final_h = c_mix(final_h, {c_to_u64_expr(f'rec.{fn}', ft)});")
    clines.extend(
        [
            f"    if (final_h != {expected_final}ULL) {{",
            f'        fprintf(stderr, "checksum mismatch: got=%" PRIu64 " expected={expected_final}\\n", final_h);',
            "        return 99;",
            "    }",
            '    printf("%" PRIu64 "\\n", final_h);',
            "    return 0;",
            "}",
        ]
    )
    harness_src = "\n".join(clines) + "\n"
    extra_files = {"harness.c": harness_src}

    with tempfile.TemporaryDirectory(prefix=f"derp_interop_cffi_{seed}_") as tmp:
        derp_path = os.path.join(tmp, "ffi_mod.derp")
        h_path = os.path.join(tmp, "ffi_mod.h")
        c_path = os.path.join(tmp, "ffi_mod.c")
        harness_path = os.path.join(tmp, "harness.c")
        Path(derp_path).write_text(derp_src, encoding="utf-8")
        Path(harness_path).write_text(harness_src, encoding="utf-8")

        eh_rc, eh_out, eh_err = run_cmd([derpc, "emit-h", derp_path, "-o", h_path], base_env, timeout)
        if eh_rc != 0 or not os.path.exists(h_path):
            report = f"seed={seed} family={family}\nSTAGE: emit-h failed (rc={eh_rc})\nstdout:\n{eh_out}\nstderr:\n{eh_err}\n"
            return SeedOutcome(seed, family, False, f"emit-h failed (rc={eh_rc})", "", report, derp_src, extra_files)
        extra_files["ffi_mod.h"] = Path(h_path).read_text(encoding="utf-8", errors="replace")

        ec_rc, ec_out, ec_err = run_cmd([derpc, "emit-c", derp_path, "-o", c_path], base_env, timeout)
        if ec_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: emit-c failed (rc={ec_rc})\nstdout:\n{ec_out}\nstderr:\n{ec_err}\n"
            return SeedOutcome(seed, family, False, f"emit-c failed (rc={ec_rc})", "", report, derp_src, extra_files)

        compilers: List[Tuple[str, List[str], List[str], List[str], dict[str, str]]] = [
            (
                "clang-asan",
                [
                    "clang",
                    CLANG_STD_FLAG,
                    "-O0",
                    "-fsanitize=address,undefined,leak",
                    "-fno-sanitize-recover=all",
                    *COMMON_DERP_C_FLAGS,
                ],
                [
                    "clang",
                    CLANG_STD_FLAG,
                    "-O0",
                    "-fsanitize=address,undefined,leak",
                    "-fno-sanitize-recover=all",
                    *STRICT_C_FLAGS,
                ],
                ["clang", "-fsanitize=address,undefined,leak", "-fno-sanitize-recover=all"],
                san_env,
            )
        ]
        if has_gcc and GCC_BIN is not None:
            compilers.append(
                (
                    f"{GCC_BIN}-O2",
                    [GCC_BIN, GCC_STD_FLAG, "-O2", *COMMON_DERP_C_FLAGS],
                    [GCC_BIN, GCC_STD_FLAG, "-O2", *STRICT_C_FLAGS],
                    [GCC_BIN, "-O2"],
                    base_env,
                )
            )

        for label, derp_cc, harness_cc, link_cc, run_env in compilers:
            mod_o = os.path.join(tmp, f"ffi_mod_{label}.o")
            har_o = os.path.join(tmp, f"harness_{label}.o")
            bin_p = os.path.join(tmp, f"run_{label}")

            rc, out, err = run_cmd([*derp_cc, "-c", c_path, "-o", mod_o], base_env, timeout)
            if rc != 0:
                report = f"seed={seed} family={family}\nSTAGE: {label} compile ffi_mod.c failed (rc={rc})\nstdout:\n{out}\nstderr:\n{err}\n"
                return SeedOutcome(seed, family, False, f"{label} compile ffi_mod.c failed", "", report, derp_src, extra_files)

            rc, out, err = run_cmd([*harness_cc, "-I", tmp, "-c", harness_path, "-o", har_o], base_env, timeout)
            if rc != 0:
                report = f"seed={seed} family={family}\nSTAGE: {label} compile harness.c failed (rc={rc})\nstdout:\n{out}\nstderr:\n{err}\n"
                return SeedOutcome(seed, family, False, f"{label} compile harness.c failed", "", report, derp_src, extra_files)

            rc, out, err = run_cmd([*link_cc, mod_o, har_o, "-o", bin_p], base_env, timeout)
            if rc != 0:
                report = f"seed={seed} family={family}\nSTAGE: {label} link failed (rc={rc})\nstdout:\n{out}\nstderr:\n{err}\n"
                return SeedOutcome(seed, family, False, f"{label} link failed", "", report, derp_src, extra_files)

            rrc, rout, rerr = run_cmd([bin_p], run_env, timeout)
            marker = has_sanitizer_error(rerr) or has_sanitizer_error(rout)
            if rrc != 0 or marker or rout.strip() != str(expected_final):
                report = (
                    f"seed={seed} family={family}\n"
                    f"STAGE: {label} run failed (rc={rrc}, marker={marker})\n"
                    f"expected={expected_final}\nstdout={rout!r}\nstderr:\n{rerr}\n"
                )
                return SeedOutcome(
                    seed, family, False, f"{label} execution mismatch/error (rc={rrc})", "", report, derp_src, extra_files
                )

    return SeedOutcome(seed, family, True, "ok", str(expected_final), "", derp_src, extra_files)


# =============================================================================
# Family 2: rust_ffi_roundtrip
# =============================================================================


def eval_rust_ffi_roundtrip(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    family = "rust_ffi_roundtrip"
    rng = random.Random(seed * 10037 + 31)
    base_env, _, _ = make_envs(std_dir)

    enum_variants = ["Idle", "Active", "Burst", "Done"][: rng.randint(3, 4)]
    chosen_var_idx = rng.randrange(len(enum_variants))
    chosen_var = enum_variants[chosen_var_idx]

    prim_pool = ["u8", "i16", "u32", "i64", "bool"]
    sub_tys = rng.sample(prim_pool, rng.randint(3, 4))
    sub_fields = [(f"sf_{i}", sub_tys[i]) for i in range(len(sub_tys))]
    sub_sz, sub_al, sub_offs = compute_struct_layout(
        [(fn, PRIM_META[ft][0], PRIM_META[ft][1], None) for fn, ft in sub_fields]
    )

    main_prim_tys = [rng.choice(["u8", "i16", "u32", "i64"]) for _ in range(rng.randint(2, 3))]
    main_entries: List[Tuple[str, str]] = [(f"mf_{i}", t) for i, t in enumerate(main_prim_tys)]
    main_entries.insert(rng.randint(0, len(main_entries)), ("sub", "SubPod"))
    main_entries.insert(rng.randint(0, len(main_entries)), ("mode", "OpMode"))

    main_align_attr = rng.choice([0, 16])
    main_spec: List[Tuple[str, int, int, Optional[int]]] = []
    for fn, ft in main_entries:
        if ft == "SubPod":
            main_spec.append((fn, sub_sz, sub_al, None))
        elif ft == "OpMode":
            main_spec.append((fn, 4, 4, None))
        else:
            main_spec.append((fn, PRIM_META[ft][0], PRIM_META[ft][1], None))
    main_sz, main_al, main_offs = compute_struct_layout(main_spec, struct_align=main_align_attr)

    sub_vals = {fn: rand_prim_val(rng, ft) for fn, ft in sub_fields}
    main_vals = {fn: rand_prim_val(rng, ft) for fn, ft in main_entries if ft not in ("SubPod", "OpMode")}
    salt = rng.randint(1, (1 << 50) - 1)
    delta = rng.randint(1, 30000)
    xor_key = rng.randint(1, 254)
    buf_bytes = [rng.randint(0, 255) for _ in range(rng.randint(4, 12))]
    out_seed = rng.randint(1, 100000)

    def py_hash_pod(svals: Dict[str, int], mvals: Dict[str, int], m_idx: int, s: int) -> int:
        h = u64(s)
        for fn, ft in main_entries:
            if ft == "SubPod":
                for sfn, sft in sub_fields:
                    h = fnv_mix(h, py_val_to_u64(svals[sfn], sft))
            elif ft == "OpMode":
                h = fnv_mix(h, m_idx)
            else:
                h = fnv_mix(h, py_val_to_u64(mvals[fn], ft))
        return h

    h1 = py_hash_pod(sub_vals, main_vals, chosen_var_idx, salt)

    # Mutated values in derp_update_pod
    mut_sub = dict(sub_vals)
    mut_main = dict(main_vals)
    for fn, ft in sub_fields:
        if ft == "u8":
            mut_sub[fn] = (mut_sub[fn] + (delta & 0xFF)) & MASK8
        elif ft == "i16":
            mut_sub[fn] = s16(mut_sub[fn] + (delta & 0x3FFF))
        elif ft == "u32":
            mut_sub[fn] = (mut_sub[fn] + delta) & MASK32
        elif ft == "i64":
            mut_sub[fn] = s64(mut_sub[fn] + delta)
        elif ft == "bool":
            mut_sub[fn] = 0 if mut_sub[fn] else 1
    for fn, ft in main_entries:
        if ft in ("SubPod", "OpMode"):
            continue
        if ft == "u8":
            mut_main[fn] = (mut_main[fn] ^ (delta & 0xFF)) & MASK8
        elif ft == "i16":
            mut_main[fn] = s16(mut_main[fn] - (delta & 0x1FFF))
        elif ft == "u32":
            mut_main[fn] = (mut_main[fn] ^ delta) & MASK32
        elif ft == "i64":
            mut_main[fn] = s64(mut_main[fn] - delta)
    next_mode_idx = (chosen_var_idx + 1) % len(enum_variants)
    h2 = py_hash_pod(mut_sub, mut_main, next_mode_idx, u64(salt ^ delta))

    # Out-param builder derp_build_checked(out_seed, inout out) -> returns base pod with salt mix
    h3 = py_hash_pod(sub_vals, main_vals, chosen_var_idx, out_seed)

    expected_final = fnv_mix(fnv_mix(h1, h2), h3)
    for b in buf_bytes:
        expected_final = fnv_mix(expected_final, b ^ xor_key)
    for fn, ft in main_entries:
        if ft == "SubPod":
            for sfn, sft in sub_fields:
                expected_final = fnv_mix(expected_final, py_val_to_u64(mut_sub[sfn], sft))
        elif ft == "OpMode":
            expected_final = fnv_mix(expected_final, next_mode_idx)
        else:
            expected_final = fnv_mix(expected_final, py_val_to_u64(mut_main[fn], ft))

    # Generate DerpLang module
    dlines: List[str] = [
        f"// rs_mod.derp (seed={seed})",
        "@repr(C)",
        "pub enum OpMode {",
    ]
    for v in enum_variants:
        dlines.append(f"    {v},")
    dlines.append("}")
    dlines.append("")
    dlines.append("@repr(C)")
    dlines.append("pub struct SubPod {")
    for fn, ft in sub_fields:
        dlines.append(f"    pub {fn}: {ft},")
    dlines.append("}")
    dlines.append("")
    dlines.append("@repr(C)")
    if main_align_attr:
        dlines.append(f"@align({main_align_attr})")
    dlines.append("pub struct MainPod {")
    for fn, ft in main_entries:
        dlines.append(f"    pub {fn}: {ft},")
    dlines.append("}")
    dlines.append("")
    dlines.append("fn mix(h: u64, v: u64) -> u64 { return (h ^ v) *% 1099511628211u64; }")
    dlines.append("")
    dlines.append("fn mode_tag(m: OpMode) -> u64 {")
    dlines.append("    return match m {")
    for idx, v in enumerate(enum_variants):
        dlines.append(f"        OpMode.{v} => {idx}u64,")
    dlines.append("    };")
    dlines.append("}")
    dlines.append("")
    dlines.append("fn next_mode(m: OpMode) -> OpMode {")
    dlines.append("    return match m {")
    for idx, v in enumerate(enum_variants):
        nv = enum_variants[(idx + 1) % len(enum_variants)]
        dlines.append(f"        OpMode.{v} => OpMode.{nv},")
    dlines.append("    };")
    dlines.append("}")
    dlines.append("")

    # Layout query exports
    dlines.append('@export("C") pub fn derp_sub_size() -> usize { return size_of[SubPod](); }')
    dlines.append('@export("C") pub fn derp_sub_align() -> usize { return align_of[SubPod](); }')
    dlines.append('@export("C") pub fn derp_main_size() -> usize { return size_of[MainPod](); }')
    dlines.append('@export("C") pub fn derp_main_align() -> usize { return align_of[MainPod](); }')
    for fn, _ in sub_fields:
        dlines.append(f'@export("C") pub fn derp_sub_off_{fn}() -> usize {{ return offset_of[SubPod, {fn}](); }}')
    for fn, _ in main_entries:
        dlines.append(f'@export("C") pub fn derp_main_off_{fn}() -> usize {{ return offset_of[MainPod, {fn}](); }}')
    dlines.append("")

    sub_init = ", ".join(f"{fn}: {derp_lit(ft, sub_vals[fn])}" for fn, ft in sub_fields)
    main_init_parts = []
    for fn, ft in main_entries:
        if ft == "SubPod":
            main_init_parts.append(f"{fn}: sub")
        elif ft == "OpMode":
            main_init_parts.append(f"{fn}: OpMode.{chosen_var}")
        else:
            main_init_parts.append(f"{fn}: {derp_lit(ft, main_vals[fn])}")

    dlines.append('@export("C")')
    dlines.append("pub fn derp_make_pod() -> MainPod {")
    dlines.append(f"    let sub = SubPod {{ {sub_init} }};")
    dlines.append(f"    return MainPod {{ {', '.join(main_init_parts)} }};")
    dlines.append("}")
    dlines.append("")

    dlines.append('@export("C")')
    dlines.append("pub fn derp_hash_pod(p: MainPod, salt: u64) -> u64 {")
    dlines.append("    var h: u64 = salt;")
    for fn, ft in main_entries:
        if ft == "SubPod":
            for sfn, sft in sub_fields:
                dlines.append(f"    h = mix(h, {derp_to_u64_expr(f'p.sub.{sfn}', sft)});")
        elif ft == "OpMode":
            dlines.append("    h = mix(h, mode_tag(p.mode));")
        else:
            dlines.append(f"    h = mix(h, {derp_to_u64_expr(f'p.{fn}', ft)});")
    dlines.append("    return h;")
    dlines.append("}")
    dlines.append("")

    dlines.append('@export("C")')
    dlines.append("pub fn derp_update_pod(inout p: MainPod, delta: u32, salt: u64) -> u64 {")
    for fn, ft in sub_fields:
        if ft == "u8":
            dlines.append(f"    p.sub.{fn} = p.sub.{fn} +% ((delta & 255u32) as u8);")
        elif ft == "i16":
            dlines.append(f"    p.sub.{fn} = p.sub.{fn} +% ((delta & 16383u32) as i16);")
        elif ft == "u32":
            dlines.append(f"    p.sub.{fn} = p.sub.{fn} +% delta;")
        elif ft == "i64":
            dlines.append(f"    p.sub.{fn} = p.sub.{fn} +% (delta as i64);")
        elif ft == "bool":
            dlines.append(f"    p.sub.{fn} = !p.sub.{fn};")
    for fn, ft in main_entries:
        if ft == "SubPod":
            continue
        if ft == "OpMode":
            dlines.append("    p.mode = next_mode(p.mode);")
        elif ft == "u8":
            dlines.append(f"    p.{fn} = p.{fn} ^ ((delta & 255u32) as u8);")
        elif ft == "i16":
            dlines.append(f"    p.{fn} = p.{fn} -% ((delta & 8191u32) as i16);")
        elif ft == "u32":
            dlines.append(f"    p.{fn} = p.{fn} ^ delta;")
        elif ft == "i64":
            dlines.append(f"    p.{fn} = p.{fn} -% (delta as i64);")
    dlines.append("    return derp_hash_pod(p, salt ^ (delta as u64));")
    dlines.append("}")
    dlines.append("")

    dlines.append('@export("C")')
    dlines.append("pub fn derp_xor_bytes(buf: *mut u8, len: usize, key: u8) -> i32 {")
    dlines.append("    if ptr_is_null(buf) && len > 0usize { return 1i32; }")
    dlines.append("    trust(RawPtr) {")
    dlines.append("        for i in 0..len {")
    dlines.append("            let p = ptr_add(buf, i);")
    dlines.append("            *p = *p ^ key;")
    dlines.append("        }")
    dlines.append("    }")
    dlines.append("    return 0i32;")
    dlines.append("}")
    dlines.append("")

    dlines.append('@export("C")')
    dlines.append("pub fn derp_build_checked(flag: u32, inout out: MainPod) -> i32 {")
    dlines.append("    if flag == 0u32 { return -1i32; }")
    dlines.append("    out = derp_make_pod();")
    dlines.append("    return 0i32;")
    dlines.append("}")
    derp_src = "\n".join(dlines) + "\n"

    # Generate Rust driver
    rlines: List[str] = [
        f"// driver.rs (seed={seed})",
        "#![forbid(unsafe_code)]",
        "use gen_ffi as ffi;",
        "",
        "fn r_mix(h: u64, v: u64) -> u64 {",
        "    (h ^ v).wrapping_mul(1099511628211u64)",
        "}",
        "",
        "fn main() {",
        f"    assert_eq!(std::mem::size_of::<ffi::SubPod>(), {sub_sz});",
        f"    assert_eq!(std::mem::align_of::<ffi::SubPod>(), {sub_al});",
        f"    assert_eq!(std::mem::size_of::<ffi::MainPod>(), {main_sz});",
        f"    assert_eq!(std::mem::align_of::<ffi::MainPod>(), {main_al});",
        "    assert_eq!(std::mem::size_of::<ffi::SubPod>(), ffi::derp_sub_size());",
        "    assert_eq!(std::mem::align_of::<ffi::SubPod>(), ffi::derp_sub_align());",
        "    assert_eq!(std::mem::size_of::<ffi::MainPod>(), ffi::derp_main_size());",
        "    assert_eq!(std::mem::align_of::<ffi::MainPod>(), ffi::derp_main_align());",
    ]
    for fn, _ in sub_fields:
        rlines.append(f"    assert_eq!(std::mem::offset_of!(ffi::SubPod, {fn}), {sub_offs[fn]});")
        rlines.append(f"    assert_eq!(std::mem::offset_of!(ffi::SubPod, {fn}), ffi::derp_sub_off_{fn}());")
    for fn, _ in main_entries:
        rlines.append(f"    assert_eq!(std::mem::offset_of!(ffi::MainPod, {fn}), {main_offs[fn]});")
        rlines.append(f"    assert_eq!(std::mem::offset_of!(ffi::MainPod, {fn}), ffi::derp_main_off_{fn}());")

    buf_init = ", ".join(f"{b}u8" for b in buf_bytes)
    rlines.extend(
        [
            "    let mut pod = ffi::derp_make_pod();",
            f"    let h1 = ffi::derp_hash_pod(pod, {salt}u64);",
            f"    let h2 = ffi::derp_update_pod(&mut pod, {delta}u32, {salt}u64);",
            "    assert!(ffi::derp_build_checked(0u32).is_err());",
            "    let pod2 = ffi::derp_build_checked(1u32).expect(\"build_checked ok\");",
            f"    let h3 = ffi::derp_hash_pod(pod2, {out_seed}u64);",
            f"    let mut bytes = [{buf_init}];",
            f"    ffi::derp_xor_bytes(&mut bytes, {xor_key}u8).expect(\"xor ok\");",
            "    let mut final_h = r_mix(r_mix(h1, h2), h3);",
            "    for &b in &bytes {",
            "        final_h = r_mix(final_h, b as u64);",
            "    }",
        ]
    )
    for fn, ft in main_entries:
        if ft == "SubPod":
            for sfn, sft in sub_fields:
                rlines.append(f"    final_h = r_mix(final_h, {rust_to_u64_expr(f'pod.sub.{sfn}', sft)});")
        elif ft == "OpMode":
            rlines.append("    final_h = r_mix(final_h, pod.mode as u64);")
        else:
            rlines.append(f"    final_h = r_mix(final_h, {rust_to_u64_expr(f'pod.{fn}', ft)});")
    rlines.extend(
        [
            f"    assert_eq!(final_h, {expected_final}u64);",
            '    println!("{}", final_h);',
            "}",
        ]
    )
    driver_src = "\n".join(rlines) + "\n"
    extra_files: Dict[str, str] = {"driver.rs": driver_src}

    with tempfile.TemporaryDirectory(prefix=f"derp_interop_rsffi_{seed}_") as tmp:
        derp_path = os.path.join(tmp, "rs_mod.derp")
        rs_bind_path = os.path.join(tmp, "bindings.rs")
        c_path = os.path.join(tmp, "rs_mod.c")
        obj_path = os.path.join(tmp, "rs_mod.o")
        lib_path = os.path.join(tmp, "librs_mod.a")
        driver_path = os.path.join(tmp, "driver.rs")
        rlib_path = os.path.join(tmp, "libgen_ffi.rlib")
        bin_path = os.path.join(tmp, "driver")

        Path(derp_path).write_text(derp_src, encoding="utf-8")
        Path(driver_path).write_text(driver_src, encoding="utf-8")

        rc, out, err = run_cmd([derpc, "emit-rust-ffi", derp_path, "-o", rs_bind_path], base_env, timeout)
        if rc != 0 or not os.path.exists(rs_bind_path):
            report = f"seed={seed} family={family}\nSTAGE: emit-rust-ffi failed (rc={rc})\nstdout:\n{out}\nstderr:\n{err}\n"
            return SeedOutcome(seed, family, False, f"emit-rust-ffi failed (rc={rc})", "", report, derp_src, extra_files)

        bindings_txt = Path(rs_bind_path).read_text(encoding="utf-8", errors="replace")
        extra_files["bindings.rs"] = bindings_txt
        if not bindings_txt.strip() or 'unsafe extern "C"' not in bindings_txt:
            report = f"seed={seed} family={family}\nSTAGE: emit-rust-ffi produced empty or malformed output\n{bindings_txt}\n"
            return SeedOutcome(seed, family, False, "emit-rust-ffi malformed output", "", report, derp_src, extra_files)

        ec_rc, ec_out, ec_err = run_cmd([derpc, "emit-c", derp_path, "-o", c_path], base_env, timeout)
        if ec_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: emit-c failed (rc={ec_rc})\nstdout:\n{ec_out}\nstderr:\n{ec_err}\n"
            return SeedOutcome(seed, family, False, f"emit-c failed (rc={ec_rc})", "", report, derp_src, extra_files)

        cc_rc, cc_out, cc_err = run_cmd(
            ["clang", CLANG_STD_FLAG, "-O2", *COMMON_DERP_C_FLAGS, "-c", c_path, "-o", obj_path],
            base_env,
            timeout,
        )
        if cc_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: clang -c failed (rc={cc_rc})\nstdout:\n{cc_out}\nstderr:\n{cc_err}\n"
            return SeedOutcome(seed, family, False, f"clang -c failed (rc={cc_rc})", "", report, derp_src, extra_files)

        ar_rc, ar_out, ar_err = run_cmd([AR_BIN, "rcs", lib_path, obj_path], base_env, timeout)
        if ar_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: ar rcs failed (rc={ar_rc})\nstdout:\n{ar_out}\nstderr:\n{ar_err}\n"
            return SeedOutcome(seed, family, False, f"ar rcs failed (rc={ar_rc})", "", report, derp_src, extra_files)

        if RUSTC_BIN is None:
            return SeedOutcome(seed, family, True, "ok (rustc absent; emit-rust-ffi verified)", "no-rustc", "", derp_src, extra_files)

        rc1, out1, err1 = run_cmd(
            [
                RUSTC_BIN,
                "--edition",
                "2024",
                "-D",
                "warnings",
                "--crate-type",
                "lib",
                "--crate-name",
                "gen_ffi",
                rs_bind_path,
                "-o",
                rlib_path,
            ],
            base_env,
            timeout,
        )
        if rc1 != 0:
            report = f"seed={seed} family={family}\nSTAGE: rustc bindings.rs failed (rc={rc1})\nstdout:\n{out1}\nstderr:\n{err1}\n"
            return SeedOutcome(seed, family, False, f"rustc bindings.rs failed (rc={rc1})", "", report, derp_src, extra_files)

        rc2, out2, err2 = run_cmd(
            [
                RUSTC_BIN,
                "--edition",
                "2024",
                "-D",
                "warnings",
                "--extern",
                f"gen_ffi={rlib_path}",
                "-L",
                f"native={tmp}",
                "-l",
                "static=rs_mod",
                driver_path,
                "-o",
                bin_path,
            ],
            base_env,
            timeout,
        )
        if rc2 != 0:
            report = f"seed={seed} family={family}\nSTAGE: rustc driver.rs failed (rc={rc2})\nstdout:\n{out2}\nstderr:\n{err2}\n"
            return SeedOutcome(seed, family, False, f"rustc driver.rs failed (rc={rc2})", "", report, derp_src, extra_files)

        rrc, rout, rerr = run_cmd([bin_path], base_env, timeout)
        if rrc != 0 or rout.strip() != str(expected_final):
            report = (
                f"seed={seed} family={family}\n"
                f"STAGE: rust driver run failed (rc={rrc})\n"
                f"expected={expected_final}\nstdout={rout!r}\nstderr:\n{rerr}\n"
            )
            return SeedOutcome(seed, family, False, f"rust driver failed (rc={rrc})", "", report, derp_src, extra_files)

    return SeedOutcome(seed, family, True, "ok", str(expected_final), "", derp_src, extra_files)


# =============================================================================
# Family 3: bindgen_roundtrip
# =============================================================================


def eval_bindgen_roundtrip(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    family = "bindgen_roundtrip"
    if not HAS_LIBCLANG:
        return SeedOutcome(seed, family, True, "skipped (libclang unavailable)", "skipped", "", "", {})

    rng = random.Random(seed * 10061 + 47)
    base_env, _, san_env = make_envs(std_dir)

    prim_pool = ["u8", "i32", "u32", "u64"]
    in_tys = rng.sample(prim_pool, rng.randint(3, 4))
    in_fields = [(f"gi_{i}", in_tys[i]) for i in range(len(in_tys))]

    pkt_tys = [rng.choice(["u8", "i32", "u64"]) for _ in range(rng.randint(3, 4))]
    pkt_entries: List[Tuple[str, str]] = [(f"gp_{i}", t) for i, t in enumerate(pkt_tys)]
    pkt_entries.insert(rng.randint(0, len(pkt_entries)), ("inner", "GenInner"))

    op_a = rng.randint(1, 7)
    op_b = op_a + rng.randint(2, 9)
    op_c = op_b + rng.randint(2, 9)
    macro_a = rng.randint(10, 500)
    macro_b = rng.randint(1, 15)

    in_vals = {fn: rand_prim_val(rng, ft) for fn, ft in in_fields}
    pkt_vals = {fn: rand_prim_val(rng, ft) for fn, ft in pkt_entries if ft != "GenInner"}
    salt = rng.randint(1, (1 << 50) - 1)
    delta = rng.randint(1, 50000)
    xor_key = rng.randint(1, 254)
    buf_bytes = [rng.randint(0, 255) for _ in range(rng.randint(4, 10))]
    chosen_op = rng.choice([op_a, op_b, op_c])

    # Python reference semantics
    def py_eval_pkt(iv: Dict[str, int], pv: Dict[str, int], op: int, s: int) -> int:
        h = u64(s ^ op)
        for fn, ft in pkt_entries:
            if ft == "GenInner":
                for ifn, ift in in_fields:
                    h = fnv_mix(h, py_val_to_u64(iv[ifn], ift))
            else:
                h = fnv_mix(h, py_val_to_u64(pv[fn], ft))
        if op == op_a:
            h = u64(h + macro_a)
        elif op == op_b:
            h = u64(h ^ (macro_a << macro_b))
        else:
            h = u64(h * (macro_b + 3))
        return h

    h1 = py_eval_pkt(in_vals, pkt_vals, chosen_op, salt)

    mut_in = dict(in_vals)
    mut_pkt = dict(pkt_vals)
    for fn, ft in in_fields:
        if ft == "u8":
            mut_in[fn] = (mut_in[fn] + (delta & 0xFF)) & MASK8
        elif ft == "i32":
            mut_in[fn] = s32(mut_in[fn] + delta)
        elif ft == "u32":
            mut_in[fn] = (mut_in[fn] + delta) & MASK32
        elif ft == "u64":
            mut_in[fn] = u64(mut_in[fn] + delta)
    for fn, ft in pkt_entries:
        if ft == "GenInner":
            continue
        if ft == "u8":
            mut_pkt[fn] = (mut_pkt[fn] ^ (delta & 0xFF)) & MASK8
        elif ft == "i32":
            mut_pkt[fn] = s32(mut_pkt[fn] - delta)
        elif ft == "u64":
            mut_pkt[fn] = u64(mut_pkt[fn] ^ delta)

    h2 = py_eval_pkt(mut_in, mut_pkt, op_b, u64(salt + delta))
    xored = [b ^ xor_key for b in buf_bytes]
    bsum = u64(salt)
    for b in xored:
        bsum = fnv_mix(bsum, b)

    expected_final = fnv_mix(fnv_mix(h1, h2), bsum)
    expected_final = fnv_mix(expected_final, (macro_a + macro_b + op_a + op_b + op_c) & MASK64)
    for fn, ft in pkt_entries:
        if ft == "GenInner":
            for ifn, ift in in_fields:
                expected_final = fnv_mix(expected_final, py_val_to_u64(mut_in[ifn], ift))
        else:
            expected_final = fnv_mix(expected_final, py_val_to_u64(mut_pkt[fn], ft))

    # Generate gen_api.h
    hlines = [
        "#pragma once",
        "#include <stddef.h>",
        "#include <stdint.h>",
        "",
        f"#define GEN_API_MAGIC {macro_a}u",
        f"#define GEN_API_SHIFT {macro_b}u",
        "",
        "typedef enum GenOp {",
        f"    GEN_OP_A = {op_a},",
        f"    GEN_OP_B = {op_b},",
        f"    GEN_OP_C = {op_c},",
        "} GenOp;",
        "",
        "typedef struct GenInner {",
    ]
    for fn, ft in in_fields:
        hlines.append(f"    {PRIM_META[ft][2]} {fn};")
    hlines.append("} GenInner;")
    hlines.append("")
    hlines.append("typedef struct GenPacket {")
    for fn, ft in pkt_entries:
        cty = "GenInner" if ft == "GenInner" else PRIM_META[ft][2]
        hlines.append(f"    {cty} {fn};")
    hlines.append("} GenPacket;")
    hlines.append("")
    hlines.append("GenPacket gen_make_packet(void);")
    hlines.append("uint64_t gen_eval_packet(const GenPacket *pkt, GenOp op, uint64_t salt);")
    hlines.append("uint64_t gen_mutate_packet(GenPacket *pkt, uint32_t delta, uint64_t salt);")
    hlines.append("void gen_xor_bytes(uint8_t *data, size_t len, uint8_t key);")
    hlines.append("uint64_t gen_hash_bytes(const uint8_t *data, size_t len, uint64_t seed);")
    header_src = "\n".join(hlines) + "\n"

    # Generate gen_api.c
    clines = [
        '#include "gen_api.h"',
        "",
        "static uint64_t api_mix(uint64_t h, uint64_t v) {",
        "    return (h ^ v) * 1099511628211ULL;",
        "}",
        "",
        "GenPacket gen_make_packet(void) {",
        "    GenPacket p;",
    ]
    for fn, ft in in_fields:
        clines.append(f"    p.inner.{fn} = {c_lit(ft, in_vals[fn])};")
    for fn, ft in pkt_entries:
        if ft == "GenInner":
            continue
        clines.append(f"    p.{fn} = {c_lit(ft, pkt_vals[fn])};")
    clines.append("    return p;")
    clines.append("}")
    clines.append("")
    clines.append("uint64_t gen_eval_packet(const GenPacket *pkt, GenOp op, uint64_t salt) {")
    clines.append("    uint64_t h = salt ^ (uint64_t)op;")
    for fn, ft in pkt_entries:
        if ft == "GenInner":
            for ifn, ift in in_fields:
                clines.append(f"    h = api_mix(h, {c_to_u64_expr(f'pkt->inner.{ifn}', ift)});")
        else:
            clines.append(f"    h = api_mix(h, {c_to_u64_expr(f'pkt->{fn}', ft)});")
    clines.extend(
        [
            "    if (op == GEN_OP_A) {",
            "        h = h + (uint64_t)GEN_API_MAGIC;",
            "    } else if (op == GEN_OP_B) {",
            "        h = h ^ ((uint64_t)GEN_API_MAGIC << GEN_API_SHIFT);",
            "    } else {",
            "        h = h * ((uint64_t)GEN_API_SHIFT + 3ULL);",
            "    }",
            "    return h;",
            "}",
            "",
            "uint64_t gen_mutate_packet(GenPacket *pkt, uint32_t delta, uint64_t salt) {",
        ]
    )
    for fn, ft in in_fields:
        if ft == "u8":
            clines.append(f"    pkt->inner.{fn} = (uint8_t)(pkt->inner.{fn} + (uint8_t)(delta & 0xFFu));")
        elif ft == "i32":
            clines.append(f"    pkt->inner.{fn} = (int32_t)((uint32_t)pkt->inner.{fn} + delta);")
        elif ft == "u32":
            clines.append(f"    pkt->inner.{fn} = pkt->inner.{fn} + delta;")
        elif ft == "u64":
            clines.append(f"    pkt->inner.{fn} = pkt->inner.{fn} + (uint64_t)delta;")
    for fn, ft in pkt_entries:
        if ft == "GenInner":
            continue
        if ft == "u8":
            clines.append(f"    pkt->{fn} = (uint8_t)(pkt->{fn} ^ (uint8_t)(delta & 0xFFu));")
        elif ft == "i32":
            clines.append(f"    pkt->{fn} = (int32_t)((uint32_t)pkt->{fn} - delta);")
        elif ft == "u64":
            clines.append(f"    pkt->{fn} = pkt->{fn} ^ (uint64_t)delta;")
    clines.extend(
        [
            "    return gen_eval_packet(pkt, GEN_OP_B, salt + (uint64_t)delta);",
            "}",
            "",
            "void gen_xor_bytes(uint8_t *data, size_t len, uint8_t key) {",
            "    for (size_t i = 0; i < len; ++i) {",
            "        data[i] = (uint8_t)(data[i] ^ key);",
            "    }",
            "}",
            "",
            "uint64_t gen_hash_bytes(const uint8_t *data, size_t len, uint64_t seed) {",
            "    uint64_t h = seed;",
            "    for (size_t i = 0; i < len; ++i) {",
            "        h = api_mix(h, (uint64_t)data[i]);",
            "    }",
            "    return h;",
            "}",
        ]
    )
    impl_src = "\n".join(clines) + "\n"

    op_name = "GEN_OP_A" if chosen_op == op_a else ("GEN_OP_B" if chosen_op == op_b else "GEN_OP_C")
    buf_lit = ", ".join(f"{b}u8" for b in buf_bytes)

    # Generate DerpLang caller
    dlines = [
        f"// caller.derp (seed={seed})",
        "import gen_api.{",
        "    GenInner, GenPacket, GEN_API_MAGIC, GEN_API_SHIFT,",
        "    GEN_OP_A, GEN_OP_B, GEN_OP_C,",
        "    gen_make_packet, gen_eval_packet, gen_mutate_packet,",
        "    gen_xor_bytes, gen_hash_bytes",
        "};",
        "",
        "fn mix(h: u64, v: u64) -> u64 { return (h ^ v) *% 1099511628211u64; }",
        "",
        "fn main() -> i32 can(Ffi, Block) {",
        "    var pkt = gen_make_packet();",
        f"    let h1 = gen_eval_packet(trust(RawPtr) {{ raw_ptr(pkt) }}, {op_name} as u32, {salt}u64);",
        f"    let h2 = gen_mutate_packet(trust(RawPtr) {{ raw_mut(inout pkt) }}, {delta}u32, {salt}u64);",
        f"    var bytes: [u8; {len(buf_bytes)}] = [{buf_lit}];",
        f"    gen_xor_bytes(trust(RawPtr) {{ raw_mut(inout bytes[0]) }}, {len(buf_bytes)}u64, {xor_key}u8);",
        f"    let bsum = gen_hash_bytes(trust(RawPtr) {{ raw_ptr(bytes[0]) }}, {len(buf_bytes)}u64, {salt}u64);",
        "    var final_h = mix(mix(h1, h2), bsum);",
        "    final_h = mix(final_h, GEN_API_MAGIC +% GEN_API_SHIFT +% GEN_OP_A +% GEN_OP_B +% GEN_OP_C);",
    ]
    for fn, ft in pkt_entries:
        if ft == "GenInner":
            for ifn, ift in in_fields:
                dlines.append(f"    final_h = mix(final_h, {derp_to_u64_expr(f'pkt.inner.{ifn}', ift)});")
        else:
            dlines.append(f"    final_h = mix(final_h, {derp_to_u64_expr(f'pkt.{fn}', ft)});")
    dlines.extend(
        [
            "    print_u64(final_h);",
            f"    if final_h != {expected_final}u64 {{ return 1; }}",
            "    return 0;",
            "}",
        ]
    )
    caller_src = "\n".join(dlines) + "\n"
    extra_files: Dict[str, str] = {"gen_api.h": header_src, "gen_api.c": impl_src}

    with tempfile.TemporaryDirectory(prefix=f"derp_interop_bindgen_{seed}_") as tmp:
        h_path = os.path.join(tmp, "gen_api.h")
        c_impl_path = os.path.join(tmp, "gen_api.c")
        bind_derp_path = os.path.join(tmp, "gen_api.derp")
        caller_path = os.path.join(tmp, "caller.derp")
        caller_c_path = os.path.join(tmp, "caller.c")
        api_o_path = os.path.join(tmp, "gen_api.o")
        caller_o_path = os.path.join(tmp, "caller.o")
        bin_path = os.path.join(tmp, "caller_bin")

        Path(h_path).write_text(header_src, encoding="utf-8")
        Path(c_impl_path).write_text(impl_src, encoding="utf-8")
        Path(caller_path).write_text(caller_src, encoding="utf-8")

        bg_rc, bg_out, bg_err = run_cmd([derpc, "bindgen", h_path, "-o", bind_derp_path], base_env, timeout)
        if bg_rc != 0 or not os.path.exists(bind_derp_path):
            report = f"seed={seed} family={family}\nSTAGE: derpc bindgen failed (rc={bg_rc})\nstdout:\n{bg_out}\nstderr:\n{bg_err}\n"
            return SeedOutcome(seed, family, False, f"bindgen failed (rc={bg_rc})", "", report, caller_src, extra_files)
        extra_files["gen_api.derp"] = Path(bind_derp_path).read_text(encoding="utf-8", errors="replace")

        ck_rc, ck_out, ck_err = run_cmd([derpc, "check", bind_derp_path], base_env, timeout)
        if ck_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: derpc check gen_api.derp failed (rc={ck_rc})\nstdout:\n{ck_out}\nstderr:\n{ck_err}\n"
            return SeedOutcome(seed, family, False, f"check gen_api.derp failed (rc={ck_rc})", "", report, caller_src, extra_files)

        ec_rc, ec_out, ec_err = run_cmd([derpc, "emit-c", caller_path, "-o", caller_c_path], base_env, timeout)
        if ec_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: emit-c caller.derp failed (rc={ec_rc})\nstdout:\n{ec_out}\nstderr:\n{ec_err}\n"
            return SeedOutcome(seed, family, False, f"emit-c caller.derp failed (rc={ec_rc})", "", report, caller_src, extra_files)

        san_flags = ["-O0", "-fsanitize=address,undefined,leak", "-fno-sanitize-recover=all"]
        rc1, out1, err1 = run_cmd(
            ["clang", CLANG_STD_FLAG, *san_flags, *STRICT_C_FLAGS, "-I", tmp, "-c", c_impl_path, "-o", api_o_path],
            base_env,
            timeout,
        )
        if rc1 != 0:
            report = f"seed={seed} family={family}\nSTAGE: clang compile gen_api.c failed (rc={rc1})\nstdout:\n{out1}\nstderr:\n{err1}\n"
            return SeedOutcome(seed, family, False, f"compile gen_api.c failed (rc={rc1})", "", report, caller_src, extra_files)

        rc2, out2, err2 = run_cmd(
            ["clang", CLANG_STD_FLAG, *san_flags, *COMMON_DERP_C_FLAGS, "-c", caller_c_path, "-o", caller_o_path],
            base_env,
            timeout,
        )
        if rc2 != 0:
            report = f"seed={seed} family={family}\nSTAGE: clang compile caller.c failed (rc={rc2})\nstdout:\n{out2}\nstderr:\n{err2}\n"
            return SeedOutcome(seed, family, False, f"compile caller.c failed (rc={rc2})", "", report, caller_src, extra_files)

        rc3, out3, err3 = run_cmd(
            ["clang", *san_flags, caller_o_path, api_o_path, "-o", bin_path],
            base_env,
            timeout,
        )
        if rc3 != 0:
            report = f"seed={seed} family={family}\nSTAGE: clang link failed (rc={rc3})\nstdout:\n{out3}\nstderr:\n{err3}\n"
            return SeedOutcome(seed, family, False, f"link caller+gen_api failed (rc={rc3})", "", report, caller_src, extra_files)

        rrc, rout, rerr = run_cmd([bin_path], san_env, timeout)
        marker = has_sanitizer_error(rerr) or has_sanitizer_error(rout)
        if rrc != 0 or marker or rout.strip() != str(expected_final):
            report = (
                f"seed={seed} family={family}\n"
                f"STAGE: bindgen caller run failed (rc={rrc}, marker={marker})\n"
                f"expected={expected_final}\nstdout={rout!r}\nstderr:\n{rerr}\n"
            )
            return SeedOutcome(seed, family, False, f"bindgen run mismatch/error (rc={rrc})", "", report, caller_src, extra_files)

    return SeedOutcome(seed, family, True, "ok", str(expected_final), "", caller_src, extra_files)


# =============================================================================
# Family 4: comptime_and_fmt
# =============================================================================


def eval_comptime_and_fmt(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    family = "comptime_and_fmt"
    rng = random.Random(seed * 10079 + 61)
    base_env, miri_env, san_env = make_envs(std_dir)

    loop_n = rng.randint(5, 18)
    loop_salt = rng.randint(17, 4096)
    loop_shift = rng.randint(1, 5)
    rec_n = rng.randint(6, 11)
    rec_a = rng.randint(1, 13)
    rec_b = rng.randint(2, 17)
    arr_base = rng.randint(3, 9)
    arr_extra = rng.randint(1, 6)
    arr_fill = rng.randint(11, 999)

    prim_pool = ["u8", "i16", "u32", "i32", "u64", "i64", "bool"]
    n_fields = rng.randint(4, 6)
    rec_fields: List[Tuple[str, str, bool]] = []
    for i in range(n_fields):
        ft = rng.choice(prim_pool)
        tagged = rng.choice([True, False])
        rec_fields.append((f"f_{i}", ft, tagged))
    if not any(t for _, _, t in rec_fields):
        fn0, ft0, _ = rec_fields[0]
        rec_fields[0] = (fn0, ft0, True)

    rec_vals = {fn: rand_prim_val(rng, ft) for fn, ft, _ in rec_fields}
    _, _, rec_offs = compute_struct_layout(
        [(fn, PRIM_META[ft][0], PRIM_META[ft][1], None) for fn, ft, _ in rec_fields]
    )
    expected_off_sum = sum(rec_offs.values())
    expected_tagged = sum(1 for _, _, t in rec_fields if t)

    # Exact Python mirrors of comptime fns
    def py_ct_loop(n: int, salt: int) -> int:
        acc = u64(salt ^ 0x5A5A)
        for i in range(1, n + 1):
            term = u64((i * 37) ^ ((acc >> loop_shift) & 0xFFFF))
            acc = u64(((acc + term) ^ (i * 13)) & 0xFFFFFFFFFFFF)
        return acc

    def py_ct_rec(n: int, a: int, b: int) -> int:
        if n == 0:
            return u64(a)
        if n == 1:
            return u64(b)
        return u64((py_ct_rec(n - 1, a, b) + py_ct_rec(n - 2, a, b) + n) & 0xFFFFFFFF)

    def py_ct_len(base: int, extra: int) -> int:
        return base + extra + (1 if (base & 1) == 0 else 2)

    exp_loop = py_ct_loop(loop_n, loop_salt)
    exp_rec = py_ct_rec(rec_n, rec_a, rec_b)
    exp_len = py_ct_len(arr_base, arr_extra)
    exp_branch = 1001 if n_fields >= 5 else 2002

    # Compute expected runtime checksum
    h = u64(0xCBF29CE484222325)
    h = fnv_mix(h, exp_loop)
    h = fnv_mix(h, exp_rec)
    h = fnv_mix(h, exp_len)
    h = fnv_mix(h, expected_off_sum)
    h = fnv_mix(h, expected_tagged)
    h = fnv_mix(h, exp_branch)
    for i in range(exp_len):
        h = fnv_mix(h, u64(arr_fill + i * 7))
    # hash_fields[MetaRec](rec, h)
    for idx, (fn, ft, _) in enumerate(rec_fields):
        h = fnv_mix(h, rec_offs[fn])
        h = fnv_mix(h, py_val_to_u64(rec_vals[fn], ft))
        h = fnv_mix(h, idx)
    expected_final = h

    # Intentionally include minor non-canonical formatting (extra blank lines, tabs, `if cond{`)
    # so `derpc fmt` performs real normalization and we test strict idempotency `fmt(fmt(s)) == fmt(s)`.
    lines: List[str] = [
        f"// comptime_and_fmt (seed={seed})",
        "",
        "",
        "comptime fn ct_loop_mix(n: u64, salt: u64) -> u64{",
        "\tvar acc: u64 = salt ^ 23130u64;",
        "    var i: u64 = 1u64;",
        "    while i <= n {",
        f"        let term: u64 = (i *% 37u64) ^ ((acc >> {loop_shift}u64) & 65535u64);",
        "        acc = ((acc +% term) ^ (i *% 13u64)) & 281474976710655u64;",
        "        i = i +% 1u64;",
        "    }",
        "    return acc;",
        "}",
        "",
        "comptime fn ct_rec_seq(n: u64, a: u64, b: u64) -> u64{",
        "    if n == 0u64{ return a; }",
        "    if n == 1u64{ return b; }",
        "    return (ct_rec_seq(n -% 1u64, a, b) +% ct_rec_seq(n -% 2u64, a, b) +% n) & 4294967295u64;",
        "}",
        "",
        "comptime fn ct_buf_len(base: usize, extra: usize) -> usize {",
        "    let bonus: usize = if (base & 1usize) == 0usize { 1usize } else { 2usize };",
        "    return base + extra + bonus;",
        "}",
        "",
        "comptime fn ct_sum_offsets[T]() -> usize {",
        "    var total: usize = 0usize;",
        "    comptime for f in fields_of[T]() {",
        "        total = total + f.offset;",
        "    }",
        "    return total;",
        "}",
        "",
        "comptime fn ct_count_tagged[T]() -> usize {",
        "    var cnt: usize = 0usize;",
        "    comptime for f in fields_of[T]() {",
        '        if f.has_attr("json") {',
        "            cnt = cnt + 1usize;",
        "        }",
        "    }",
        "    return cnt;",
        "}",
        "",
        "struct MetaRec {",
    ]
    for fn, ft, tagged in rec_fields:
        if tagged:
            lines.append(f'    @json(rename = "tag_{fn}")')
        lines.append(f"    {fn}: {ft},")
    lines.extend(
        [
            "}",
            "",
            f"const CT_LOOP: u64 = ct_loop_mix({loop_n}u64, {loop_salt}u64);",
            f"const CT_REC: u64 = ct_rec_seq({rec_n}u64, {rec_a}u64, {rec_b}u64);",
            f"const CT_LEN: usize = ct_buf_len({arr_base}usize, {arr_extra}usize);",
            "const CT_OFF_SUM: usize = ct_sum_offsets[MetaRec]();",
            "const CT_TAGGED: usize = ct_count_tagged[MetaRec]();",
            f"const CT_TABLE: [u64; ct_buf_len({arr_base}usize, {arr_extra}usize)] = [{arr_fill}u64; ct_buf_len({arr_base}usize, {arr_extra}usize)];",
            "",
            f'static_assert(CT_LOOP == {exp_loop}u64, "ct_loop_mix mismatch");',
            f'static_assert(CT_REC == {exp_rec}u64, "ct_rec_seq mismatch");',
            f'static_assert(CT_LEN == {exp_len}usize, "ct_buf_len mismatch");',
            f'static_assert(field_count[MetaRec]() == {n_fields}usize, "field_count mismatch");',
            f'static_assert(CT_OFF_SUM == {expected_off_sum}usize, "offset sum mismatch");',
            f'static_assert(CT_TAGGED == {expected_tagged}usize, "tagged count mismatch");',
            "",
            "fn mix(h: u64, v: u64) -> u64 { return (h ^ v) *% 1099511628211u64; }",
            "",
            "fn val_to_u64[T](v: T) -> u64 {",
            "    comptime if is_bool[T]() {",
            "        return if v { 1u64 } else { 0u64 };",
            "    } else if is_signed[T]() {",
            "        return (v as i64) as u64;",
            "    } else {",
            "        return v as u64;",
            "    }",
            "}",
            "",
            "fn hash_fields[T](val: T, seed: u64) -> u64 {",
            "    var h: u64 = seed;",
            "    comptime if is_struct[T]() {",
            "        comptime for f in fields_of[T]() {",
            "            h = mix(h, f.offset as u64);",
            "            h = mix(h, val_to_u64[f.type](field(val, f)));",
            "            h = mix(h, f.index as u64);",
            "        }",
            "    }",
            "    return h;",
            "}",
            "",
            "fn main() -> i32 can(Block) {",
            f"    let rt_loop = ct_loop_mix({loop_n}u64, {loop_salt}u64);",
            f"    let rt_rec = ct_rec_seq({rec_n}u64, {rec_a}u64, {rec_b}u64);",
            f"    let rt_len = ct_buf_len({arr_base}usize, {arr_extra}usize);",
            "    if rt_loop != CT_LOOP { return 1; }",
            "    if rt_rec != CT_REC { return 2; }",
            "    if rt_len != CT_LEN { return 3; }",
            f"    if (comptime ct_rec_seq({rec_n}u64, {rec_a}u64, {rec_b}u64)) != rt_rec {{ return 4; }}",
            "",
            "    let branch_v: u64 = comptime if field_count[MetaRec]() >= 5usize { 1001u64 } else { 2002u64 };",
            "    var h: u64 = 14695981039346656037u64;",
            "    h = mix(h, rt_loop);",
            "    h = mix(h, rt_rec);",
            "    h = mix(h, rt_len as u64);",
            "    h = mix(h, CT_OFF_SUM as u64);",
            "    h = mix(h, CT_TAGGED as u64);",
            "    h = mix(h, branch_v);",
            "",
            f"    var work: [u64; ct_buf_len({arr_base}usize, {arr_extra}usize)] = CT_TABLE;",
            "    for i in 0usize..CT_LEN {",
            "        work[i] = work[i] +% ((i as u64) *% 7u64);",
            "        h = mix(h, work[i]);",
            "    }",
            "",
            "    let rec = MetaRec {",
        ]
    )
    for fn, ft, _ in rec_fields:
        lines.append(f"        {fn}: {derp_lit(ft, rec_vals[fn])},")
    lines.extend(
        [
            "    };",
            "    h = hash_fields[MetaRec](rec, h);",
            "    print_u64(h);",
            "    return 0;",
            "}",
        ]
    )
    src = "\n".join(lines) + "\n"
    extra_files: Dict[str, str] = {}

    with tempfile.TemporaryDirectory(prefix=f"derp_interop_ctfmt_{seed}_") as tmp:
        src_path = os.path.join(tmp, "comptime_prog.derp")
        Path(src_path).write_text(src, encoding="utf-8")

        # 1. 4-way differential oracle + exact expected checksum
        ok, reason, checksum, report = run_four_way(
            seed,
            family,
            src_path,
            tmp,
            derpc,
            base_env,
            miri_env,
            san_env,
            has_gcc,
            timeout,
            expected_checksum=expected_final,
        )
        if not ok:
            return SeedOutcome(seed, family, False, reason, "", report, src, extra_files)

        # 2. `derpc fmt` strict idempotency & semantic preservation
        f1_rc, fmt1, f1_err = run_cmd([derpc, "fmt", src_path], base_env, timeout)
        if f1_rc != 0 or not fmt1.strip():
            report = f"seed={seed} family={family}\nSTAGE: derpc fmt (pass 1) failed (rc={f1_rc})\nstderr:\n{f1_err}\n"
            return SeedOutcome(seed, family, False, f"fmt pass 1 failed (rc={f1_rc})", "", report, src, extra_files)

        fmt1_path = os.path.join(tmp, "fmt1.derp")
        Path(fmt1_path).write_text(fmt1, encoding="utf-8")
        extra_files["fmt1.derp"] = fmt1

        f2_rc, fmt2, f2_err = run_cmd([derpc, "fmt", fmt1_path], base_env, timeout)
        if f2_rc != 0:
            report = f"seed={seed} family={family}\nSTAGE: derpc fmt (pass 2) failed (rc={f2_rc})\nstderr:\n{f2_err}\n"
            return SeedOutcome(seed, family, False, f"fmt pass 2 failed (rc={f2_rc})", "", report, src, extra_files)

        if fmt1 != fmt2:
            extra_files["fmt2.derp"] = fmt2
            report = (
                f"seed={seed} family={family}\n"
                f"STAGE: derpc fmt NOT IDEMPOTENT (len(fmt1)={len(fmt1)}, len(fmt2)={len(fmt2)})\n"
            )
            return SeedOutcome(seed, family, False, "derpc fmt not idempotent", "", report, src, extra_files)

        chk_rc, chk_out, chk_err = run_cmd([derpc, "fmt", "--check", fmt1_path], base_env, timeout)
        if chk_rc != 0:
            report = (
                f"seed={seed} family={family}\n"
                f"STAGE: derpc fmt --check failed on formatted file (rc={chk_rc})\n"
                f"stdout:\n{chk_out}\nstderr:\n{chk_err}\n"
            )
            return SeedOutcome(seed, family, False, f"fmt --check failed (rc={chk_rc})", "", report, src, extra_files)

        fm_rc, fm_out, fm_err = run_cmd([derpc, "miri", fmt1_path], miri_env, timeout)
        if fm_rc != 0 or fm_out.strip() != checksum:
            report = (
                f"seed={seed} family={family}\n"
                f"STAGE: miri(fmt1) != miri(src) (rc={fm_rc})\n"
                f"miri(src)={checksum!r} miri(fmt1)={fm_out.strip()!r}\nstderr:\n{fm_err}\n"
            )
            return SeedOutcome(seed, family, False, "miri(fmt1) != miri(src)", "", report, src, extra_files)

    return SeedOutcome(seed, family, True, "ok", checksum, "", src, extra_files)


# =============================================================================
# Dispatcher, Failure Archiver & Parallel Runner
# =============================================================================


def evaluate_seed(
    seed: int,
    derpc: str,
    std_dir: str,
    has_gcc: bool,
    timeout: float,
) -> SeedOutcome:
    family = FAMILIES[seed % len(FAMILIES)]
    if family == "multi_module_and_privacy":
        return eval_multi_module_and_privacy(seed, derpc, std_dir, has_gcc, timeout)
    if family == "c_ffi_and_emit_h":
        return eval_c_ffi_and_emit_h(seed, derpc, std_dir, has_gcc, timeout)
    if family == "rust_ffi_roundtrip":
        return eval_rust_ffi_roundtrip(seed, derpc, std_dir, has_gcc, timeout)
    if family == "bindgen_roundtrip":
        return eval_bindgen_roundtrip(seed, derpc, std_dir, has_gcc, timeout)
    return eval_comptime_and_fmt(seed, derpc, std_dir, has_gcc, timeout)


def save_failure(fail_dir: Path, outcome: SeedOutcome) -> Path:
    fail_dir.mkdir(parents=True, exist_ok=True)
    stem = f"interop_seed_{outcome.seed}_{outcome.family}"
    derp_file = fail_dir / f"{stem}.derp"
    txt_file = fail_dir / f"{stem}.txt"
    derp_file.write_text(outcome.primary_source, encoding="utf-8")
    txt_file.write_text(outcome.report, encoding="utf-8")
    if outcome.extra_files:
        bundle_dir = fail_dir / stem
        bundle_dir.mkdir(parents=True, exist_ok=True)
        for fname, content in outcome.extra_files.items():
            (bundle_dir / fname).write_text(content, encoding="utf-8")
    return derp_file


def _worker(args: Tuple[int, str, str, bool, float]) -> SeedOutcome:
    return evaluate_seed(*args)


def run_interop_fuzz(
    count: int,
    seed_start: int,
    derpc: str,
    std_dir: str,
    jobs: int,
    stop_on_fail: bool,
    fail_dir: Path,
    timeout: float,
    quiet: bool = False,
) -> Tuple[int, int, Optional[SeedOutcome]]:
    """Run `count` seeds across all 5 interop families. Returns (passed, failed, first_failure)."""
    has_gcc = GCC_BIN is not None
    if not quiet:
        print(
            f"[interop_fuzz] Running {count} seeds ({seed_start}..{seed_start + count - 1}) "
            f"across {len(FAMILIES)} families (clang={CLANG_STD_FLAG}, "
            f"gcc={GCC_BIN or 'none'}, rustc={'yes' if RUSTC_BIN else 'no'}, "
            f"libclang={'yes' if HAS_LIBCLANG else 'no'}), jobs={jobs}, derpc={derpc}"
        )

    t0 = time.monotonic()
    passed = 0
    failed = 0
    first_fail: Optional[SeedOutcome] = None
    fam_pass: Dict[str, int] = {f: 0 for f in FAMILIES}
    fam_fail: Dict[str, int] = {f: 0 for f in FAMILIES}

    seeds = list(range(seed_start, seed_start + count))

    def handle_outcome(idx: int, outcome: SeedOutcome) -> None:
        nonlocal passed, failed, first_fail
        if outcome.ok:
            passed += 1
            fam_pass[outcome.family] += 1
        else:
            failed += 1
            fam_fail[outcome.family] += 1
            if first_fail is None:
                first_fail = outcome
            if fail_dir is not None:
                saved = save_failure(fail_dir, outcome)
                if not quiet:
                    print(
                        f"[interop_fuzz] FAIL iter={idx} seed={outcome.seed} "
                        f"family={outcome.family}: {outcome.reason} -> {saved}"
                    )

    if jobs <= 1 or stop_on_fail:
        for idx, s in enumerate(seeds, start=1):
            outcome = evaluate_seed(s, derpc, std_dir, has_gcc, timeout)
            handle_outcome(idx, outcome)
            if not outcome.ok and stop_on_fail:
                break
            if not quiet and idx % 50 == 0:
                dt = time.monotonic() - t0
                print(f"[interop_fuzz] progress {idx}/{count} ({passed} pass, {failed} fail, {dt:.1f}s)")
    else:
        work = [(s, derpc, std_dir, has_gcc, timeout) for s in seeds]
        with concurrent.futures.ProcessPoolExecutor(max_workers=jobs) as pool:
            for idx, outcome in enumerate(pool.map(_worker, work, chunksize=2), start=1):
                handle_outcome(idx, outcome)
                if not quiet and idx % 50 == 0:
                    dt = time.monotonic() - t0
                    print(f"[interop_fuzz] progress {idx}/{count} ({passed} pass, {failed} fail, {dt:.1f}s)")

    dt = time.monotonic() - t0
    if not quiet:
        breakdown = ", ".join(f"{f}={fam_pass[f]}/{fam_pass[f] + fam_fail[f]}" for f in FAMILIES)
        print(
            f"[interop_fuzz] DONE: {passed} passed, {failed} failed "
            f"(total {passed + failed}/{count}) in {dt:.2f}s | {breakdown}"
        )
    return passed, failed, first_fail


def main() -> int:
    parser = argparse.ArgumentParser(description="End-to-end interop & subsystem fuzzer for DerpLang")
    parser.add_argument("--count", type=int, default=200, help="Number of randomized interop cases to test")
    parser.add_argument("--seed-start", type=int, default=0, help="Starting PRNG seed")
    parser.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"), help="Path to derp binary")
    parser.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"), help="Path to stdlib directory")
    parser.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 4), help="Parallel worker processes")
    parser.add_argument("--stop-on-fail", action="store_true", help="Stop immediately on first failure")
    parser.add_argument(
        "--fail-dir",
        type=str,
        default=str(REPO_ROOT / "target" / "fuzz-failures"),
        help="Directory to save failing reproducers",
    )
    parser.add_argument("--timeout", type=float, default=30.0, help="Per-subprocess timeout in seconds")
    args = parser.parse_args()

    passed, failed, _ = run_interop_fuzz(
        count=args.count,
        seed_start=args.seed_start,
        derpc=os.path.abspath(args.derpc),
        std_dir=os.path.abspath(args.std_dir),
        jobs=args.jobs,
        stop_on_fail=args.stop_on_fail,
        fail_dir=Path(args.fail_dir),
        timeout=args.timeout,
    )
    return 0 if failed == 0 and passed == args.count else 1


if __name__ == "__main__":
    raise SystemExit(main())
