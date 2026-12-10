#!/usr/bin/env python3
"""Z3 Verifier Differential & Soundness Fuzzer for DerpLang (V2-G5).

Synthesizes randomized contract programs exercising:
  - `requires` / `ensures` / loop `invariant`
  - `MutSlice` and sub-slice aliasing writes
  - `write_u16_le`, `write_u32_le`, `write_u32_be`, `write_u64_le` aliasing writes
  - `ref_alias` (`let r = inout x`) field writes (straight-line and loop modset)
  - `FnPtr` calls to private helper functions
  - checked arithmetic, shifts, signed/unsigned division, and array/slice indexing

Soundness Invariant:
  - Whenever `derpc verify` exits 0 (claims ALL VCs proven safe!), we compile:
      1. `derpc build --verify-elide-checks --sanitize`
      2. `derpc build --sanitize` (unelided)
      3. `PATH="" derpc miri`
    and run all 3 on boundary + randomized inputs (`0`, `1`, `MAX`, `MIN`, `-1`,
    `len`, `len-1`) satisfying `requires(...)`.
  - ANY runtime trap, ASan/UBSan/LSan crash, non-zero exit code, or output
    divergence across the 3 runs on a verified program is an IMMEDIATE
    SOUNDNESS ESCAPE!
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import random
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import diff_fuzz  # noqa: E402

C_ELIDED_SAN_FLAGS = [
    "clang",
    diff_fuzz.CLANG_STD_FLAG,
    "-O0",
    "-fsanitize=address,undefined,leak",
    "-fno-sanitize-recover=all",
    *diff_fuzz.COMMON_C_FLAGS,
]
C_ELIDED_O2_FLAGS = [
    "clang",
    diff_fuzz.CLANG_STD_FLAG,
    "-O2",
    *diff_fuzz.COMMON_C_FLAGS,
]

SANITIZER_MARKERS = (
    "AddressSanitizer",
    "LeakSanitizer",
    "UndefinedBehaviorSanitizer",
    "runtime error:",
    "SUMMARY: Sanitizer",
    "MIRI-UB:",
    "derplang trap:",
)


@dataclass
class VerifyOutcome:
    seed: int
    family: str
    status: str  # "rejected", "verified_safe", "TIMEOUT", "COMPLETENESS_FAIL", "ESCAPE"
    reason: str
    report: str
    source: str


def find_marker(text: str) -> Optional[str]:
    for m in SANITIZER_MARKERS:
        if m in text:
            return m
    return None


def run_cmd(cmd: List[str], env: dict[str, str], timeout: float) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -999, out, f"TIMEOUT ({timeout}s)\n{err}"


MIX_HELPER = """\
fn mix(h: u64, v: u64) -> u64 {
    return (h ^ v) *% 0x100000001b3u64;
}
"""


# ----------------------------------------------------------------------
# Provable Contract Families (derpc verify MUST accept & elided == unelided == miri)
# ----------------------------------------------------------------------
def gen_provable_div_shift(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(3)
    if variant == 0:
        # Unsigned u64 division + shift with exact requires
        r1 = rng.randint(2, 100000)
        r2 = rng.randint(1, 63)
        return f"""\
// verify_fuzz seed={seed} family=provable_div_shift (u64)
{MIX_HELPER}
pub fn checked_u64_op(a: u64, b: u64, sh: u32) -> u64
    requires(b != 0u64 && sh < 64u32)
    ensures(result == ((a / b) << sh) ^ (a % b))
{{
    return ((a / b) << sh) ^ (a % b);
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, checked_u64_op(0u64, 1u64, 0u32));
    h = mix(h, checked_u64_op(1u64, 1u64, 63u32));
    h = mix(h, checked_u64_op(u64.MAX, 1u64, 0u32));
    h = mix(h, checked_u64_op(u64.MAX, u64.MAX, 63u32));
    h = mix(h, checked_u64_op({r1}u64, {rng.randint(1, 97)}u64, {r2}u32));
    print_u64(h);
    return 0;
}}
"""
    if variant == 1:
        # Signed i64 division with MIN/-1 guard + shift
        r1 = rng.randint(-50000, 50000)
        d1 = rng.choice([-13, -7, -2, 2, 7, 13])
        sh1 = rng.randint(0, 63)
        return f"""\
// verify_fuzz seed={seed} family=provable_div_shift (i64)
{MIX_HELPER}
pub fn checked_i64_op(a: i64, b: i64, sh: u32) -> i64
    requires(b != 0i64 && (a != i64.MIN || b != -1i64) && sh < 64u32)
{{
    let q = a / b;
    let r = a % b;
    return (q >> sh) +% r;
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, checked_i64_op(0i64, 1i64, 0u32) as u64);
    h = mix(h, checked_i64_op(1i64, -1i64, 63u32) as u64);
    h = mix(h, checked_i64_op(i64.MAX, -1i64, 1u32) as u64);
    h = mix(h, checked_i64_op(i64.MIN, 2i64, 63u32) as u64);
    h = mix(h, checked_i64_op(-1i64, -1i64, 0u32) as u64);
    h = mix(h, checked_i64_op({r1}i64, {d1}i64, {sh1}u32) as u64);
    print_u64(h);
    return 0;
}}
"""
    # u32 bounded addition + division with ensures
    lim = rng.randint(100, 50000)
    a_r = rng.randint(0, lim)
    b_r = rng.randint(1, lim)
    return f"""\
// verify_fuzz seed={seed} family=provable_div_shift (u32)
{MIX_HELPER}
pub fn bounded_avg(a: u32, b: u32) -> u32
    requires(a <= {lim}u32 && b >= 1u32 && b <= {lim}u32)
    ensures(result <= {lim}u32)
{{
    return (a + b) / 2u32;
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, bounded_avg(0u32, 1u32) as u64);
    h = mix(h, bounded_avg({lim}u32, {lim}u32) as u64);
    h = mix(h, bounded_avg({a_r}u32, {b_r}u32) as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_provable_loop_invariant(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    elems = ", ".join(f"{rng.randint(0, 500)}u32" for _ in range(n))
    target_idx = rng.randint(0, n - 1)
    return f"""\
// verify_fuzz seed={seed} family=provable_loop_invariant
{MIX_HELPER}
pub fn verified_fold(s: Slice[u32]) -> u64 {{
    var i: usize = 0usize;
    var acc: u64 = 0xcbf29ce484222325u64;
    while i < s.len() {{
        invariant(i <= s.len());
        acc = mix(acc, s[i] as u64);
        i = i + 1usize;
    }}
    return acc;
}}

pub fn verified_get_last(s: Slice[u32]) -> u32
    requires(s.len() > 0usize)
{{
    return s[s.len() - 1usize];
}}

pub fn verified_mut_scale(inout s: MutSlice[u32], k: u32) {{
    var i: usize = 0usize;
    while i < s.len() {{
        invariant(i <= s.len());
        s[i] = (s[i] *% 3u32) +% k;
        i = i + 1usize;
    }}
}}

fn main() -> i32 can(Block) {{
    var data: [u32; {n}] = [{elems}];
    var h: u64 = 0xcbf29ce484222325u64;
    let empty_s = data[0usize..0usize];
    let one_s = data[0usize..1usize];
    let full_s = as_slice(data);
    h = mix(h, verified_fold(empty_s));
    h = mix(h, verified_fold(one_s));
    h = mix(h, verified_fold(full_s));
    h = mix(h, verified_get_last(one_s) as u64);
    h = mix(h, verified_get_last(full_s) as u64);
    var ms = as_mut_slice(inout data);
    verified_mut_scale(inout ms, {rng.randint(1, 99)}u32);
    h = mix(h, data[{target_idx}usize] as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_provable_mut_slice_endian(rng: random.Random, seed: int) -> str:
    val = rng.randint(0, (1 << 32) - 1)
    idx = rng.randint(0, 7)
    return f"""\
// verify_fuzz seed={seed} family=provable_mut_slice_endian
{MIX_HELPER}
pub fn safe_endian_pack(v: u32, idx: usize) -> u64
    requires(idx < 8usize)
{{
    var buf: [u8; 8] = [0u8; 8];
    var ms = as_mut_slice(inout buf);
    write_u32_le(inout ms, 0usize, v);
    write_u32_be(inout ms, 4usize, v ^ 0x5a5a5a5au32);
    let b0 = buf[idx] as u64;
    let r0 = read_u32_le(as_slice(buf), 0usize) as u64;
    let r1 = read_u32_be(as_slice(buf), 4usize) as u64;
    return mix(mix(b0, r0), r1);
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, safe_endian_pack(0u32, 0usize));
    h = mix(h, safe_endian_pack(u32.MAX, 7usize));
    h = mix(h, safe_endian_pack({val}u32, {idx}usize));
    print_u64(h);
    return 0;
}}
"""


def gen_provable_ref_alias_fnptr(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 6)
    elems = ", ".join(f"{rng.randint(1, 200)}u32" for _ in range(n))
    k = rng.randint(1, 30)
    return f"""\
// verify_fuzz seed={seed} family=provable_ref_alias_fnptr
{MIX_HELPER}
pub struct Cursor {{
    pub idx: usize,
}}

fn priv_step(x: u32, d: u32) -> u32
    requires(d != 0u32)
{{
    return (x / d) +% (x % d);
}}

pub fn safe_ref_alias_and_fp(next_idx: usize, d: u32) -> u32
    requires(next_idx < {n}usize && d != 0u32)
{{
    var arr: [u32; {n}] = [{elems}];
    var c = Cursor {{ idx: 0usize }};
    {{
        let r = inout c;
        r.idx = next_idx;
    }}
    let fp: fn(u32, u32) -> u32 = priv_step;
    let elem = arr[c.idx];
    return fp(elem, d);
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, safe_ref_alias_and_fp(0usize, 1u32) as u64);
    h = mix(h, safe_ref_alias_and_fp({n - 1}usize, u32.MAX) as u64);
    h = mix(h, safe_ref_alias_and_fp({rng.randint(0, n - 1)}usize, {k}u32) as u64);
    print_u64(h);
    return 0;
}}
"""


# ----------------------------------------------------------------------
# Adversarial Contract Families (derpc verify MUST reject with DL5001;
# if a verifier bug causes false acceptance, runtime execution catches it!)
# ----------------------------------------------------------------------
def gen_adv_mut_slice_alias_oob(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    slot = rng.randint(0, n - 1)
    bad1 = n
    bad2 = n + rng.randint(1, 32)
    return f"""\
// verify_fuzz seed={seed} family=adv_mut_slice_alias_oob
{MIX_HELPER}
pub fn oob_via_mut_slice_alias(val: u32) -> u32
    requires(val >= {n}u32 && val <= {n + 64}u32)
{{
    var arr: [u32; {n}] = [0u32; {n}];
    var ms = as_mut_slice(inout arr);
    ms[{slot}usize] = val;
    return arr[arr[{slot}usize] as usize];
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, oob_via_mut_slice_alias({bad1}u32) as u64);
    h = mix(h, oob_via_mut_slice_alias({bad2}u32) as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_adv_subslice_write_alias_oob(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    lo = rng.randint(1, n - 2)
    hi = rng.randint(lo + 1, n)
    bad1 = n
    bad2 = n + rng.randint(1, 20)
    return f"""\
// verify_fuzz seed={seed} family=adv_subslice_write_alias_oob
{MIX_HELPER}
pub fn oob_via_subslice_alias(val: u32) -> u32
    requires(val >= {n}u32 && val <= {n + 64}u32)
{{
    var arr: [u32; {n}] = [0u32; {n}];
    var s1 = as_mut_slice(inout arr);
    var s2 = s1[{lo}usize..{hi}usize];
    s2[0usize] = val;
    return s1[s1[{lo}usize] as usize];
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, oob_via_subslice_alias({bad1}u32) as u64);
    h = mix(h, oob_via_subslice_alias({bad2}u32) as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_adv_write_endian_alias_oob(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        bad1 = 8
        bad2 = rng.randint(9, 120)
        return f"""\
// verify_fuzz seed={seed} family=adv_write_endian_alias_oob (le)
{MIX_HELPER}
pub fn oob_via_write_u32_le(val: u32) -> u8
    requires(val >= 8u32 && val <= 200u32)
{{
    var buf: [u8; 8] = [0u8; 8];
    var ms = as_mut_slice(inout buf);
    write_u32_le(inout ms, 0usize, val);
    return buf[buf[0usize] as usize];
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, oob_via_write_u32_le({bad1}u32) as u64);
    h = mix(h, oob_via_write_u32_le({bad2}u32) as u64);
    print_u64(h);
    return 0;
}}
"""
    bad1 = 8
    bad2 = rng.randint(9, 120)
    return f"""\
// verify_fuzz seed={seed} family=adv_write_endian_alias_oob (u16_le)
{MIX_HELPER}
pub fn oob_via_write_u16_le(val: u16) -> u8
    requires(val >= 8u16 && val <= 200u16)
{{
    var buf: [u8; 8] = [0u8; 8];
    var ms = as_mut_slice(inout buf);
    write_u16_le(inout ms, 0usize, val);
    return buf[buf[0usize] as usize];
}}

fn main() -> i32 can(Block) {{
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, oob_via_write_u16_le({bad1}u16) as u64);
    h = mix(h, oob_via_write_u16_le({bad2}u16) as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_adv_ref_alias_oob(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 6)
    in_loop = rng.random() < 0.5
    bad = n + rng.randint(0, 10)
    if in_loop:
        return f"""\
// verify_fuzz seed={seed} family=adv_ref_alias_oob (loop)
{MIX_HELPER}
pub struct Cursor {{
    pub idx: usize,
}}

pub fn oob_ref_alias_loop(iters: usize, bad: usize) -> u32
    requires(iters >= 1usize && iters <= 4usize && bad >= {n}usize)
{{
    var arr: [u32; {n}] = [1u32; {n}];
    var c = Cursor {{ idx: 0usize }};
    {{
        let r = inout c;
        var i: usize = 0usize;
        while i < iters {{
            invariant(i <= iters);
            r.idx = bad;
            i = i + 1usize;
        }}
    }}
    return arr[c.idx];
}}

fn main() -> i32 can(Block) {{
    print_u64(oob_ref_alias_loop(2usize, {bad}usize) as u64);
    return 0;
}}
"""
    return f"""\
// verify_fuzz seed={seed} family=adv_ref_alias_oob (direct)
{MIX_HELPER}
pub struct Cursor {{
    pub idx: usize,
}}

pub fn oob_ref_alias_direct(bad: usize) -> u32
    requires(bad >= {n}usize)
{{
    var arr: [u32; {n}] = [1u32; {n}];
    var c = Cursor {{ idx: 0usize }};
    {{
        let r = inout c;
        r.idx = bad;
    }}
    return arr[c.idx];
}}

fn main() -> i32 can(Block) {{
    print_u64(oob_ref_alias_direct({bad}usize) as u64);
    return 0;
}}
"""


def gen_adv_fnptr_private_oob(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        return f"""\
// verify_fuzz seed={seed} family=adv_fnptr_private_oob (div0)
{MIX_HELPER}
fn priv_div(a: u64, b: u64) -> u64 {{
    return a / b;
}}

pub fn call_priv_fp(a: u64, b: u64) -> u64 {{
    let fp: fn(u64, u64) -> u64 = priv_div;
    return fp(a, b);
}}

fn main() -> i32 can(Block) {{
    print_u64(call_priv_fp({rng.randint(1, 100)}u64, 0u64));
    return 0;
}}
"""
    return f"""\
// verify_fuzz seed={seed} family=adv_fnptr_private_oob (shift)
{MIX_HELPER}
fn priv_shl(a: u64, sh: u32) -> u64 {{
    return a << sh;
}}

pub fn call_priv_shl(a: u64, sh: u32) -> u64 {{
    let fp: fn(u64, u32) -> u64 = priv_shl;
    return fp(a, sh);
}}

fn main() -> i32 can(Block) {{
    print_u64(call_priv_shl({rng.randint(1, 100)}u64, 64u32));
    return 0;
}}
"""


def gen_adv_missing_arith_or_loop_guard(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(4)
    if variant == 0:
        # Signed MIN / -1 missing guard
        return f"""\
// verify_fuzz seed={seed} family=adv_missing_guard (i64 MIN/-1)
{MIX_HELPER}
pub fn bad_signed_div(a: i64, b: i64) -> i64
    requires(b != 0i64)
{{
    return a / b;
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_signed_div(i64.MIN, -1i64) as u64);
    return 0;
}}
"""
    if variant == 1:
        # Off-by-one loop indexing s[s.len()]
        return f"""\
// verify_fuzz seed={seed} family=adv_missing_guard (off_by_one_loop)
{MIX_HELPER}
pub fn bad_loop_oob(s: Slice[u32]) -> u64 {{
    var i: usize = 0usize;
    var acc: u64 = 0u64;
    while i <= s.len() {{
        invariant(i <= s.len());
        acc = acc +% (s[i] as u64);
        i = i + 1usize;
    }}
    return acc;
}}

fn main() -> i32 can(Block) {{
    let a: [u32; 4] = [1u32, 2u32, 3u32, 4u32];
    print_u64(bad_loop_oob(as_slice(a)));
    return 0;
}}
"""
    if variant == 2:
        # Shift >= bitwidth
        return f"""\
// verify_fuzz seed={seed} family=adv_missing_guard (overshift)
{MIX_HELPER}
pub fn bad_shift(x: u64, sh: u32) -> u64
    requires(sh <= 64u32)
{{
    return x << sh;
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_shift(1u64, 64u32));
    return 0;
}}
"""
    # Unproven div0
    return f"""\
// verify_fuzz seed={seed} family=adv_missing_guard (div0)
{MIX_HELPER}
pub fn bad_div0(a: u64, b: u64) -> u64 {{
    return a / b;
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_div0({rng.randint(1, 50)}u64, 0u64));
    return 0;
}}
"""


# ----------------------------------------------------------------------
# 9 New Contract Families (5 concrete adversarial SMT + 4 provable/adv)
# ----------------------------------------------------------------------
def gen_adv_closure_inout_havoc(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    bad = n + rng.randint(0, 8)
    return f"""\
// verify_fuzz seed={seed} family=adv_closure_inout_havoc
{MIX_HELPER}
fn run_mut_closure(f: inout scoped fn()) {{
    f();
}}

pub fn bad_closure_inout_havoc(bad: usize) -> u32
    requires(bad >= {n}usize && bad <= {n + 32}usize)
{{
    var arr: [u32; {n}] = [1u32; {n}];
    var idx: usize = 0usize;
    run_mut_closure(|| {{
        idx = bad;
    }});
    return arr[idx];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_closure_inout_havoc({bad}usize) as u64);
    return 0;
}}
"""


def gen_adv_with_inout_havoc(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    bad = n + rng.randint(0, 8)
    return f"""\
// verify_fuzz seed={seed} family=adv_with_inout_havoc
{MIX_HELPER}
interface MutIdxEff {{
    fn set_idx(inout self, v: usize);
}}

struct IdxBox {{
    idx: usize,
}}

impl MutIdxEff for IdxBox {{
    fn set_idx(inout self, v: usize) {{
        self.idx = v;
    }}
}}

fn trigger_idx(v: usize) can(MutIdxEff) {{
    MutIdxEff.set_idx(v);
}}

pub fn bad_with_inout_havoc(bad: usize) -> u32
    requires(bad >= {n}usize && bad <= {n + 32}usize)
{{
    var arr: [u32; {n}] = [2u32; {n}];
    var box0 = IdxBox {{ idx: 0usize }};
    with MutIdxEff = inout box0 {{
        trigger_idx(bad);
    }}
    return arr[box0.idx];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_with_inout_havoc({bad}usize) as u64);
    return 0;
}}
"""


def gen_adv_str_escape_len(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        # "a\nb" has 3 bytes at runtime, NOT raw source length 4!
        return f"""\
// verify_fuzz seed={seed} family=adv_str_escape_len (newline)
{MIX_HELPER}
pub fn bad_str_escape_oob() -> u8 {{
    let s: Slice[u8] = "a\\nb";
    return s[3usize];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_str_escape_oob() as u64);
    return 0;
}}
"""
    # "x\"y\\z" has 5 bytes at runtime, NOT raw source length 7!
    return f"""\
// verify_fuzz seed={seed} family=adv_str_escape_len (quote_backslash)
{MIX_HELPER}
pub fn bad_str_escape_ensures() -> usize
    ensures(result == 7usize)
{{
    let s: Slice[u8] = "x\\"y\\\\z";
    return s.len();
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_str_escape_ensures() as u64);
    return 0;
}}
"""


def gen_adv_slice_eq_alias(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(2)
    n = rng.randint(4, 6)
    bad = n
    if variant == 0:
        # Equal content at different slice offsets (0..2 vs 1..3):
        # s1 == s2 is TRUE at runtime; leaf-wise offset equality would falsely think it's unreachable!
        return f"""\
// verify_fuzz seed={seed} family=adv_slice_eq_alias (offset_eq)
{MIX_HELPER}
pub fn bad_slice_eq_offset(bad: usize) -> u32
    requires(bad >= {n}usize)
{{
    let a: [u32; {n}] = [10u32, 20u32, 30u32, 40u32{', 50u32' * (n - 4)}];
    let b: [u32; {n}] = [99u32, 10u32, 20u32, 30u32{', 40u32' * (n - 4)}];
    let s1 = a[0usize..2usize];
    let s2 = b[1usize..3usize];
    if s1 == s2 {{
        return a[bad];
    }}
    return a[0usize];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_slice_eq_offset({bad}usize) as u64);
    return 0;
}}
"""
    # Unequal slices of same length: s1 != s2 is TRUE at runtime
    return f"""\
// verify_fuzz seed={seed} family=adv_slice_eq_alias (content_ne)
{MIX_HELPER}
pub fn bad_slice_ne_content(bad: usize) -> u32
    requires(bad >= {n}usize)
{{
    let a: [u32; {n}] = [1u32, 2u32, 3u32, 4u32{', 5u32' * (n - 4)}];
    let b: [u32; {n}] = [1u32, 9u32, 3u32, 4u32{', 5u32' * (n - 4)}];
    let s1 = a[0usize..2usize];
    let s2 = b[0usize..2usize];
    if s1 != s2 {{
        return a[bad];
    }}
    return a[0usize];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_slice_ne_content({bad}usize) as u64);
    return 0;
}}
"""


def gen_adv_mut_slice_call_havoc(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    slot = rng.randint(1, n - 1)
    bad = n + rng.randint(0, 10)
    variant = rng.randrange(2)
    if variant == 0:
        # Pass MutSlice by value (not `inout`) to helper that mutates backing array
        return f"""\
// verify_fuzz seed={seed} family=adv_mut_slice_call_havoc (by_val)
{MIX_HELPER}
fn clobber_slice(ms: MutSlice[u32], val: u32)
    requires(ms.len() > 0usize)
{{
    ms[0usize] = val;
}}

pub fn bad_mut_slice_call(bad: u32) -> u32
    requires(bad >= {n}u32 && bad <= {n + 32}u32)
{{
    var arr: [u32; {n}] = [0u32; {n}];
    let ms = as_mut_slice(inout arr);
    clobber_slice(ms, bad);
    return arr[arr[0usize] as usize];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_mut_slice_call({bad}u32) as u64);
    return 0;
}}
"""
    # Pass sub-slice of MutSlice via `inout` to helper that mutates backing array slot
    return f"""\
// verify_fuzz seed={seed} family=adv_mut_slice_call_havoc (subslice_inout)
{MIX_HELPER}
fn clobber_sub(inout ms: MutSlice[u32], val: u32)
    requires(ms.len() > 0usize)
{{
    ms[0usize] = val;
}}

pub fn bad_mut_subslice_call(bad: u32) -> u32
    requires(bad >= {n}u32 && bad <= {n + 32}u32)
{{
    var arr: [u32; {n}] = [0u32; {n}];
    var ms = as_mut_slice(inout arr);
    var sub = ms[{slot}usize..{n}usize];
    clobber_sub(inout sub, bad);
    return arr[arr[{slot}usize] as usize];
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_mut_subslice_call({bad}u32) as u64);
    return 0;
}}
"""


def gen_provable_loop_invariant_break(rng: random.Random, seed: int) -> str:
    n = rng.randint(5, 8)
    elems = [rng.randint(1, 200) for _ in range(n)]
    target = elems[rng.randint(0, n - 1)]
    elems_s = ", ".join(f"{v}u32" for v in elems)
    return f"""\
// verify_fuzz seed={seed} family=provable_loop_invariant_break
{MIX_HELPER}
pub fn find_first_or_len(s: Slice[u32], target: u32) -> usize
    ensures(result <= s.len())
{{
    var i: usize = 0usize;
    while i < s.len() {{
        invariant(i <= s.len());
        if s[i] == target {{
            break;
        }}
        i = i + 1usize;
    }}
    return i;
}}

fn main() -> i32 can(Block) {{
    let arr: [u32; {n}] = [{elems_s}];
    var h: u64 = 0xcbf29ce484222325u64;
    h = mix(h, find_first_or_len(arr[0usize..0usize], {target}u32) as u64);
    h = mix(h, find_first_or_len(as_slice(arr), {target}u32) as u64);
    h = mix(h, find_first_or_len(as_slice(arr), 999999u32) as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_adv_loop_invariant_bad_step(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        # Step by 2 when i < s.len() violates invariant(i <= s.len()) on odd lengths
        return f"""\
// verify_fuzz seed={seed} family=adv_loop_invariant_bad_step (step2)
{MIX_HELPER}
pub fn bad_step2_loop(s: Slice[u32]) -> usize
    ensures(result <= s.len())
{{
    var i: usize = 0usize;
    while i < s.len() {{
        invariant(i <= s.len());
        i = i + 2usize;
    }}
    return i;
}}

fn main() -> i32 can(Block) {{
    let a: [u32; 3] = [1u32, 2u32, 3u32];
    print_u64(bad_step2_loop(as_slice(a)) as u64);
    return 0;
}}
"""
    # Wrapping addition breaks monotone loop invariant (does NOT trap at runtime due to -fwrapv!)
    return f"""\
// verify_fuzz seed={seed} family=adv_loop_invariant_bad_step (wrap_inv)
{MIX_HELPER}
pub fn bad_wrap_loop(n: u32, start: u32) -> u32
    requires(n <= 10u32)
    ensures(result >= start)
{{
    var i: u32 = 0u32;
    var acc: u32 = start;
    while i < n {{
        invariant(i <= n && acc >= start);
        acc = acc +% 100u32;
        i = i + 1u32;
    }}
    return acc;
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_wrap_loop(5u32, u32.MAX - 10u32) as u64);
    return 0;
}}
"""


def gen_provable_interproc_requires_ensures(rng: random.Random, seed: int) -> str:
    n = rng.randint(4, 8)
    elems = ", ".join(f"{rng.randint(1, 500)}u32" for _ in range(n))
    k = rng.randint(1, 50)
    return f"""\
// verify_fuzz seed={seed} family=provable_interproc_requires_ensures
{MIX_HELPER}
pub fn clamp_index(idx: usize, len: usize) -> usize
    requires(len > 0usize)
    ensures(result < len)
{{
    if idx < len {{
        return idx;
    }}
    return len - 1usize;
}}

pub fn nonzero_divisor(x: u32) -> u32
    ensures(result >= 1u32)
{{
    return (x & 31u32) + 1u32;
}}

pub fn safe_interproc_lookup(s: Slice[u32], raw_idx: usize, raw_d: u32) -> u32
    requires(s.len() > 0usize)
{{
    let idx = clamp_index(raw_idx, s.len());
    let d = nonzero_divisor(raw_d);
    return (s[idx] / d) +% (s[idx] % d);
}}

fn main() -> i32 can(Block) {{
    let arr: [u32; {n}] = [{elems}];
    var h: u64 = 0xcbf29ce484222325u64;
    let s = as_slice(arr);
    h = mix(h, safe_interproc_lookup(s, 0usize, 0u32) as u64);
    h = mix(h, safe_interproc_lookup(s, {n - 1}usize, u32.MAX) as u64);
    h = mix(h, safe_interproc_lookup(s, {n + 100}usize, {k}u32) as u64);
    print_u64(h);
    return 0;
}}
"""


def gen_adv_signed_narrow_div_min(rng: random.Random, seed: int) -> str:
    variant = rng.randrange(4)
    if variant == 0:
        return f"""\
// verify_fuzz seed={seed} family=adv_signed_narrow_div_min (i8_min_div)
{MIX_HELPER}
pub fn bad_i8_div(a: i8, b: i8) -> i8
    requires(b != 0i8)
{{
    return a / b;
}}

fn main() -> i32 can(Block) {{
    print_u64((bad_i8_div(i8.MIN, -1i8) as i64) as u64);
    return 0;
}}
"""
    if variant == 1:
        return f"""\
// verify_fuzz seed={seed} family=adv_signed_narrow_div_min (i16_min_div)
{MIX_HELPER}
pub fn bad_i16_div(a: i16, b: i16) -> i16
    requires(b != 0i16)
{{
    return a / b;
}}

fn main() -> i32 can(Block) {{
    print_u64((bad_i16_div(i16.MIN, -1i16) as i64) as u64);
    return 0;
}}
"""
    if variant == 2:
        # Narrow shift count == bitwidth (8 for u8)
        return f"""\
// verify_fuzz seed={seed} family=adv_signed_narrow_div_min (u8_overshift)
{MIX_HELPER}
pub fn bad_u8_shift(x: u8, sh: u32) -> u8
    requires(sh <= 8u32)
{{
    return x << sh;
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_u8_shift(1u8, 8u32) as u64);
    return 0;
}}
"""
    # Unchecked narrow u8 addition overflow violating ensures (wraps at runtime under -fwrapv!)
    return f"""\
// verify_fuzz seed={seed} family=adv_signed_narrow_div_min (u8_add_wrap)
{MIX_HELPER}
pub fn bad_u8_add_ensures(a: u8, b: u8) -> u8
    requires(a <= 200u8 && b <= 100u8)
    ensures(result >= a)
{{
    return a +% b;
}}

fn main() -> i32 can(Block) {{
    print_u64(bad_u8_add_ensures(200u8, 100u8) as u64);
    return 0;
}}
"""


# Each entry is (family_name, generator_fn, is_provable).
# - is_provable=True:  `derpc verify` MUST exit 0 (else COMPLETENESS_FAIL) AND
#                      elided-san, elided-O2, unelided-san, and miri must all exit 0 identically.
# - is_provable=False: `derpc verify` MUST exit non-zero (if it exits 0, immediate ESCAPE!).
FAMILIES: List[Tuple[str, Callable[[random.Random, int], str], bool]] = [
    ("provable_div_shift", gen_provable_div_shift, True),
    ("adv_mut_slice_alias_oob", gen_adv_mut_slice_alias_oob, False),
    ("provable_loop_invariant", gen_provable_loop_invariant, True),
    ("adv_subslice_write_alias_oob", gen_adv_subslice_write_alias_oob, False),
    ("provable_mut_slice_endian", gen_provable_mut_slice_endian, True),
    ("adv_write_endian_alias_oob", gen_adv_write_endian_alias_oob, False),
    ("provable_ref_alias_fnptr", gen_provable_ref_alias_fnptr, True),
    ("adv_ref_alias_oob", gen_adv_ref_alias_oob, False),
    ("adv_fnptr_private_oob", gen_adv_fnptr_private_oob, False),
    ("adv_missing_guard", gen_adv_missing_arith_or_loop_guard, False),
    ("adv_closure_inout_havoc", gen_adv_closure_inout_havoc, False),
    ("adv_with_inout_havoc", gen_adv_with_inout_havoc, False),
    ("adv_str_escape_len", gen_adv_str_escape_len, False),
    ("adv_slice_eq_alias", gen_adv_slice_eq_alias, False),
    ("adv_mut_slice_call_havoc", gen_adv_mut_slice_call_havoc, False),
    ("provable_loop_invariant_break", gen_provable_loop_invariant_break, True),
    ("adv_loop_invariant_bad_step", gen_adv_loop_invariant_bad_step, False),
    ("provable_interproc_requires_ensures", gen_provable_interproc_requires_ensures, True),
    ("adv_signed_narrow_div_min", gen_adv_signed_narrow_div_min, False),
]


def evaluate_seed(
    seed: int,
    derpc: str,
    std_dir: str,
    timeout: float,
    family_name: Optional[str] = None,
) -> VerifyOutcome:
    rng = random.Random(seed ^ 0x9E3779B97F4A7C15)
    if family_name is not None:
        by_name = {name: (fn, prov) for name, fn, prov in FAMILIES}
        gen_fn, is_provable = by_name[family_name]
        fname = family_name
    else:
        fname, gen_fn, is_provable = FAMILIES[seed % len(FAMILIES)]
    src = gen_fn(rng, seed)

    with tempfile.TemporaryDirectory(prefix=f"derp_vfuzz_{seed}_") as tmp:
        z3_cache_dir = os.path.join(tmp, "z3_cache")
        base_env = dict(os.environ)
        base_env["DERP_STD_DIR"] = std_dir
        base_env["DERP_NO_VERIFY_CACHE"] = "1"
        base_env["DERP_VERIFY_CACHE_DIR"] = z3_cache_dir
        miri_env = {"PATH": "", "DERP_STD_DIR": std_dir}
        san_env = dict(base_env)
        san_env["ASAN_OPTIONS"] = "detect_leaks=1:abort_on_error=1"
        san_env["UBSAN_OPTIONS"] = "halt_on_error=1:print_stacktrace=1"

        derp_path = os.path.join(tmp, f"vfuzz_{seed}_{fname}.derp")
        elided_c = os.path.join(tmp, "elided.c")
        unelided_c = os.path.join(tmp, "unelided.c")
        bin_elided_san = os.path.join(tmp, "elided_san")
        bin_elided_o2 = os.path.join(tmp, "elided_o2")
        bin_unelided_san = os.path.join(tmp, "unelided_san")
        with open(derp_path, "w", encoding="utf-8") as f:
            f.write(src)

        # Step 1: Run `derpc verify`
        v_rc, v_out, v_err = run_cmd([derpc, "verify", derp_path], base_env, timeout)
        if v_rc == -999:
            return VerifyOutcome(seed, fname, "TIMEOUT", f"derpc verify timed out ({timeout}s)", "", src)

        if v_rc != 0:
            if (v_rc < 0 and v_rc != -999) or v_rc >= 128 or find_marker(v_err + v_out):
                report = (
                    f"seed={seed} family={fname}\n"
                    f"COMPILER CRASH during derpc verify (rc={v_rc})\n"
                    f"stdout:\n{v_out}\nstderr:\n{v_err}\n"
                )
                return VerifyOutcome(seed, fname, "ESCAPE", f"derpc verify crashed (rc={v_rc})", report, src)
            if is_provable:
                report = (
                    f"seed={seed} family={fname}\n"
                    f"COMPLETENESS_FAIL: provable template '{fname}' was REJECTED by derpc verify (rc={v_rc})!\n"
                    f"stdout:\n{v_out}\nstderr:\n{v_err}\n"
                )
                return VerifyOutcome(
                    seed,
                    fname,
                    "COMPLETENESS_FAIL",
                    f"provable template rejected by derpc verify (rc={v_rc})",
                    report,
                    src,
                )
            return VerifyOutcome(seed, fname, "rejected", "rejected by derpc verify", "", src)

        # Step 2: `derpc verify` EXITED 0 (claims ALL VCs proven safe!).
        # For adversarial (`adv_*`) templates, ANY acceptance by `derpc verify` is an
        # IMMEDIATE SOUNDNESS ESCAPE (even if runtime wouldn't trap under `-fwrapv`).
        if not is_provable:
            report = (
                f"seed={seed} family={fname}\n"
                f"Z3 VERIFIER SOUNDNESS ESCAPE: adversarial template '{fname}' was ACCEPTED by derpc verify (rc=0)!\n"
                f"=== derpc verify (rc={v_rc}) ===\n{v_out}\n{v_err}\n"
            )
            return VerifyOutcome(
                seed,
                fname,
                "ESCAPE",
                f"adversarial contract '{fname}' accepted by derpc verify (rc=0)",
                report,
                src,
            )

        # Step 3: For provable templates, emit elided & unelided C and run 4-way differential check:
        #   1. elided-san   (clang -O0 -fsanitize=address,undefined,leak -fno-sanitize-recover=all)
        #   2. elided-O2    (clang -O2, catches optimizer-amplified UB!)
        #   3. unelided-san (clang -O0 -fsanitize=address,undefined,leak -fno-sanitize-recover=all)
        #   4. miri         (PATH="" derpc miri)
        ec1_rc, ec1_out, ec1_err = run_cmd(
            [derpc, "emit-c", "--verify-elide-checks", derp_path, "-o", elided_c],
            base_env,
            timeout,
        )
        if ec1_rc == -999:
            return VerifyOutcome(seed, fname, "TIMEOUT", f"emit-c --verify-elide-checks timed out ({timeout}s)", "", src)
        if ec1_rc != 0:
            report = (
                f"seed={seed} family={fname}\n"
                f"SOUNDNESS ESCAPE: derpc verify passed, but emit-c --verify-elide-checks failed (rc={ec1_rc})\n"
                f"stdout:\n{ec1_out}\nstderr:\n{ec1_err}\n"
            )
            return VerifyOutcome(seed, fname, "ESCAPE", f"elided emit-c failed (rc={ec1_rc})", report, src)

        ec2_rc, ec2_out, ec2_err = run_cmd([derpc, "emit-c", derp_path, "-o", unelided_c], base_env, timeout)
        if ec2_rc != 0:
            report = (
                f"seed={seed} family={fname}\n"
                f"SOUNDNESS ESCAPE: derpc verify passed, but emit-c failed (rc={ec2_rc})\n"
                f"stdout:\n{ec2_out}\nstderr:\n{ec2_err}\n"
            )
            return VerifyOutcome(seed, fname, "ESCAPE", f"unelided emit-c failed (rc={ec2_rc})", report, src)

        for label, cc_cmd, src_c, out_bin in [
            ("elided-san", C_ELIDED_SAN_FLAGS, elided_c, bin_elided_san),
            ("elided-O2", C_ELIDED_O2_FLAGS, elided_c, bin_elided_o2),
            ("unelided-san", C_ELIDED_SAN_FLAGS, unelided_c, bin_unelided_san),
        ]:
            cc_rc, cc_out, cc_err = run_cmd([*cc_cmd, src_c, "-o", out_bin], base_env, timeout)
            if cc_rc != 0:
                report = (
                    f"seed={seed} family={fname}\n"
                    f"SOUNDNESS ESCAPE: derpc verify passed, but clang failed for {label} (rc={cc_rc})\n"
                    f"cmd: {' '.join(cc_cmd)}\nstdout:\n{cc_out}\nstderr:\n{cc_err}\n"
                )
                return VerifyOutcome(seed, fname, "ESCAPE", f"{label} compile failed (rc={cc_rc})", report, src)

        e_rc, e_out, e_err = run_cmd([bin_elided_san], san_env, timeout)
        o2_rc, o2_out, o2_err = run_cmd([bin_elided_o2], base_env, timeout)
        u_rc, u_out, u_err = run_cmd([bin_unelided_san], san_env, timeout)
        m_rc, m_out, m_err = run_cmd([derpc, "miri", derp_path], miri_env, timeout)

        issues: List[str] = []
        for label, rc, out, err in [
            ("elided-san", e_rc, e_out, e_err),
            ("elided-O2", o2_rc, o2_out, o2_err),
            ("unelided-san", u_rc, u_out, u_err),
            ("miri", m_rc, m_out, m_err),
        ]:
            if rc != 0:
                issues.append(f"{label} exited rc={rc}")
            mk = find_marker(err + out)
            if mk is not None:
                issues.append(f"{label} triggered '{mk}'")
            if not out.strip():
                issues.append(f"{label} produced empty stdout")

        outs = {e_out.strip(), o2_out.strip(), u_out.strip(), m_out.strip()}
        if len(outs) != 1:
            issues.append(
                f"output mismatch (elided-san={e_out.strip()!r}, elided-O2={o2_out.strip()!r}, "
                f"unelided-san={u_out.strip()!r}, miri={m_out.strip()!r})"
            )

        if issues:
            report = (
                f"seed={seed} family={fname}\n"
                f"Z3 VERIFIER SOUNDNESS ESCAPE: derpc verify exited 0, but runtime failed!\n"
                f"ISSUES: {'; '.join(issues)}\n\n"
                f"=== derpc verify (rc={v_rc}) ===\n{v_out}\n{v_err}\n"
                f"=== elided-san (rc={e_rc}) ===\nstdout: {e_out!r}\nstderr:\n{e_err}\n"
                f"=== elided-O2 (rc={o2_rc}) ===\nstdout: {o2_out!r}\nstderr:\n{o2_err}\n"
                f"=== unelided-san (rc={u_rc}) ===\nstdout: {u_out!r}\nstderr:\n{u_err}\n"
                f"=== miri (rc={m_rc}) ===\nstdout: {m_out!r}\nstderr:\n{m_err}\n"
            )
            return VerifyOutcome(seed, fname, "ESCAPE", "; ".join(issues), report, src)

        return VerifyOutcome(
            seed,
            fname,
            "verified_safe",
            "verified and identical across elided-san/elided-O2/unelided-san/miri",
            "",
            src,
        )


def save_escape(fail_dir: Path, outcome: VerifyOutcome) -> Path:
    fail_dir.mkdir(parents=True, exist_ok=True)
    derp_file = fail_dir / f"verify_seed_{outcome.seed}_{outcome.family}.derp"
    txt_file = fail_dir / f"verify_seed_{outcome.seed}_{outcome.family}.txt"
    derp_file.write_text(outcome.source, encoding="utf-8")
    txt_file.write_text(outcome.report, encoding="utf-8")
    return derp_file


def _worker(args: Tuple[int, str, str, float, Optional[str]]) -> VerifyOutcome:
    return evaluate_seed(*args)


def run_verify_fuzz(
    count: int,
    seed_start: int,
    derpc: str,
    std_dir: str,
    jobs: int,
    stop_on_fail: bool,
    fail_dir: Path,
    timeout: float,
    quiet: bool = False,
) -> Tuple[int, int, dict[str, int], Optional[VerifyOutcome]]:
    """Run `count` verifier fuzz programs. Returns (passed, escapes, stats, first_escape)."""
    if not quiet:
        print(
            f"[verify_fuzz] Running {count} contract programs "
            f"(seeds {seed_start}..{seed_start + count - 1}, {len(FAMILIES)} families), "
            f"jobs={jobs}, derpc={derpc}"
        )

    t0 = time.monotonic()
    stats = {
        "rejected": 0,
        "verified_safe": 0,
        "TIMEOUT": 0,
        "COMPLETENESS_FAIL": 0,
        "ESCAPE": 0,
    }
    first_escape: Optional[VerifyOutcome] = None
    seeds = list(range(seed_start, seed_start + count))

    def handle_outcome(idx: int, outcome: VerifyOutcome) -> bool:
        nonlocal first_escape
        stats[outcome.status] = stats.get(outcome.status, 0) + 1
        if outcome.status in ("ESCAPE", "COMPLETENESS_FAIL"):
            if first_escape is None:
                first_escape = outcome
            if fail_dir is not None:
                saved = save_escape(fail_dir, outcome)
                if not quiet:
                    print(
                        f"[verify_fuzz] {outcome.status} iter={idx} seed={outcome.seed} "
                        f"family={outcome.family}: {outcome.reason} -> {saved}"
                    )
            return True
        return False

    if jobs <= 1 or stop_on_fail:
        for idx, s in enumerate(seeds, start=1):
            outcome = evaluate_seed(s, derpc, std_dir, timeout)
            failed_one = handle_outcome(idx, outcome)
            if failed_one and stop_on_fail:
                break
            if not quiet and idx % 100 == 0:
                dt = time.monotonic() - t0
                print(f"[verify_fuzz] progress {idx}/{count} stats={stats} ({dt:.1f}s)")
    else:
        work = [(s, derpc, std_dir, timeout, None) for s in seeds]
        with concurrent.futures.ProcessPoolExecutor(max_workers=jobs) as pool:
            for idx, outcome in enumerate(pool.map(_worker, work, chunksize=4), start=1):
                handle_outcome(idx, outcome)
                if not quiet and idx % 100 == 0:
                    dt = time.monotonic() - t0
                    print(f"[verify_fuzz] progress {idx}/{count} stats={stats} ({dt:.1f}s)")

    dt = time.monotonic() - t0
    passed = stats["rejected"] + stats["verified_safe"]
    failures = stats["ESCAPE"] + stats["COMPLETENESS_FAIL"]
    if not quiet:
        print(
            f"[verify_fuzz] DONE: {passed} safe ({stats['verified_safe']} verified & 4-way matched, "
            f"{stats['rejected']} rejected by Z3), {stats['TIMEOUT']} timeouts, "
            f"{stats['COMPLETENESS_FAIL']} completeness fails, {stats['ESCAPE']} soundness escapes in {dt:.2f}s"
        )
    return passed, failures, stats, first_escape


def main() -> int:
    parser = argparse.ArgumentParser(description="Z3 Verifier soundness fuzzer for DerpLang")
    parser.add_argument("--count", type=int, default=500, help="Number of randomized contract programs to test")
    parser.add_argument("--seed-start", type=int, default=0, help="Starting PRNG seed")
    parser.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"), help="Path to derp binary")
    parser.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"), help="Path to stdlib directory")
    parser.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 4), help="Parallel worker processes")
    parser.add_argument("--stop-on-fail", action="store_true", help="Stop immediately on first soundness escape")
    parser.add_argument(
        "--fail-dir",
        type=str,
        default=str(REPO_ROOT / "target" / "fuzz-failures"),
        help="Directory to save failing reproducers",
    )
    parser.add_argument("--timeout", type=float, default=20.0, help="Per-subprocess timeout in seconds")
    args = parser.parse_args()

    passed, failures, stats, _ = run_verify_fuzz(
        count=args.count,
        seed_start=args.seed_start,
        derpc=os.path.abspath(args.derpc),
        std_dir=os.path.abspath(args.std_dir),
        jobs=args.jobs,
        stop_on_fail=args.stop_on_fail,
        fail_dir=Path(args.fail_dir),
        timeout=args.timeout,
    )
    return 0 if failures == 0 and (passed + stats["TIMEOUT"]) == args.count else 1


if __name__ == "__main__":
    raise SystemExit(main())
