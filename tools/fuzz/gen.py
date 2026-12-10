#!/usr/bin/env python3
"""Deterministic valid DerpLang program generator (YARPGen/Rustlantis-inspired).

Synthesizes nontrivial, type-valid, UB-free DerpLang programs exercising:
  - nested if/else/while/for/match with break/continue
  - signed/unsigned arithmetic (i8..i64, isize, u8..u64, usize), shifts,
    wrapping/saturating/checked ops, bit ops, bitfields
  - structs, nested structs, tuples, enums with payloads, inherent impls
  - fixed arrays, Slice[T], MutSlice[T], safe sub-slicing (s[lo..hi], s[lo..],
    s[..hi], s[..]), for-in / for-i-x iteration
  - linear structs (including heap-backed linear buffers with zero leaks),
    conditional init/moves across branches and loops, defer/errdefer,
    try / try..else / try..map / ensure
  - generics (1-4 type/const/linear/bounded params)
  - inout parameters (including disjoint struct-field inout borrows)
  - function pointers (first-class fn values & higher-order calls)
  - interface & dyn Interface dynamic dispatch

Every generated program computes and prints a deterministic 64-bit FNV-1a
checksum over all mutated state via `print_u64(h)` and exits 0.
"""

from __future__ import annotations

import argparse
import random
import sys
from typing import List, Tuple


INT_TYPES = [
    ("i8", 8, True, -128, 127),
    ("i16", 16, True, -32768, 32767),
    ("i32", 32, True, -2147483648, 2147483647),
    ("i64", 64, True, -9223372036854775808, 9223372036854775807),
    ("isize", 64, True, -9223372036854775808, 9223372036854775807),
    ("u8", 8, False, 0, 255),
    ("u16", 16, False, 0, 65535),
    ("u32", 32, False, 0, 4294967295),
    ("u64", 64, False, 0, (1 << 64) - 1),
    ("usize", 64, False, 0, (1 << 64) - 1),
]

INT_META = {name: (bits, signed, lo, hi) for name, bits, signed, lo, hi in INT_TYPES}


def lit(ty: str, val: int) -> str:
    bits, signed, lo, hi = INT_META[ty]
    if signed:
        mask = (1 << bits) - 1
        v = val & mask
        if v >= (1 << (bits - 1)):
            v -= 1 << bits
        if v == lo:
            # Avoid literal negation edge cases like -9223372036854775808i64
            return f"{ty}.MIN"
        if v < 0:
            return f"({v}{ty})"
        return f"{v}{ty}"
    else:
        mask = (1 << bits) - 1
        v = val & mask
        return f"{v}{ty}"


def rand_int_val(rng: random.Random, ty: str) -> int:
    bits, signed, lo, hi = INT_META[ty]
    choice = rng.randrange(10)
    if choice == 0:
        return 0
    if choice == 1:
        return 1
    if choice == 2:
        return -1 if signed else hi
    if choice == 3:
        return lo if signed else 0
    if choice == 4:
        return hi
    if choice == 5:
        return rng.randint(-64, 64) if signed else rng.randint(0, min(hi, 128))
    if signed:
        span = min(hi, (1 << min(bits - 1, 30)) - 1)
        return rng.randint(-span, span)
    span = min(hi, (1 << min(bits, 31)) - 1)
    return rng.randint(0, span)


class DerpGenerator:
    def __init__(self, seed: int) -> None:
        self.seed = seed
        self.rng = random.Random(seed)
        self.lines: List[str] = []
        self._tmp_id = 0

    def emit(self, line: str = "") -> None:
        self.lines.append(line)

    def fresh(self, prefix: str = "v") -> str:
        self._tmp_id += 1
        return f"{prefix}_{self._tmp_id}"

    # ------------------------------------------------------------------
    # Expression generator (guaranteed type-valid & UB-free)
    # ------------------------------------------------------------------
    def gen_int_expr(
        self,
        ty: str,
        vars_of_ty: List[str],
        depth: int,
    ) -> str:
        bits, signed, _, _ = INT_META[ty]
        if depth <= 0 or (not vars_of_ty and self.rng.random() < 0.6):
            if vars_of_ty and self.rng.random() < 0.65:
                return self.rng.choice(vars_of_ty)
            return lit(ty, rand_int_val(self.rng, ty))

        kind = self.rng.choice(
            [
                "bin_wrap",
                "bin_arith",
                "bin_bit",
                "div_rem",
                "shift",
                "wshift",
                "method",
                "unary",
                "cast",
                "if_expr",
                "minmax",
            ]
        )

        if kind == "bin_wrap":
            op = self.rng.choice(["+%", "-%", "*%"])
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            b = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            return f"({a} {op} {b})"

        if kind == "bin_arith":
            op = self.rng.choice(["+", "-", "*"])
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            b = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            return f"({a} {op} {b})"

        if kind == "bin_bit":
            op = self.rng.choice(["&", "|", "^"])
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            b = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            return f"({a} {op} {b})"

        if kind == "div_rem":
            op = self.rng.choice(["/", "%"])
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            if signed:
                # Non-zero divisor != -1 avoids both /0 and MIN/-1 while
                # exercising positive and negative signed division/remainder!
                mag = self.rng.randint(2, min(120, (1 << (bits - 1)) - 2))
                sign = -1 if self.rng.random() < 0.5 else 1
                d_const = sign * mag
                if vars_of_ty and self.rng.random() < 0.5:
                    # Dynamic non-zero, non-(-1) divisor via bitwise construction:
                    # ((x & 7) + 2) or -((x & 7) + 2) -> always in [2..9] or [-9..-2]
                    v = self.rng.choice(vars_of_ty)
                    if sign < 0:
                        d_expr = f"(0{ty} - (({v} & 7{ty}) + 2{ty}))"
                    else:
                        d_expr = f"(({v} & 7{ty}) + 2{ty})"
                else:
                    d_expr = lit(ty, d_const)
            else:
                if vars_of_ty and self.rng.random() < 0.5:
                    v = self.rng.choice(vars_of_ty)
                    d_expr = f"(({v} & 15{ty}) | 1{ty})"
                else:
                    d_expr = lit(ty, self.rng.randint(1, min(250, (1 << bits) - 1)))
            return f"({a} {op} {d_expr})"

        if kind == "shift":
            op = self.rng.choice(["<<", ">>"])
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            sh_mask = bits - 1
            if vars_of_ty and self.rng.random() < 0.5:
                v = self.rng.choice(vars_of_ty)
                sh_expr = f"(({v} as u32) & {sh_mask}u32)"
            else:
                sh_expr = f"{self.rng.randint(0, sh_mask)}u32"
            return f"({a} {op} {sh_expr})"

        if kind == "wshift":
            meth = self.rng.choice(["wrapping_shl", "wrapping_shr"])
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            # Deliberately include out-of-range shift counts to exercise masking!
            sh_val = self.rng.choice([0, 1, bits - 1, bits, bits + 3, bits * 2 + 5, 137])
            return f"({a}).{meth}({sh_val}u32)"

        if kind == "method":
            sub = self.rng.choice(
                [
                    "wrapping_add",
                    "wrapping_sub",
                    "wrapping_mul",
                    "saturating_add",
                    "saturating_sub",
                    "saturating_mul",
                    "count_ones",
                    "trailing_zeros",
                    "leading_zeros",
                ]
            )
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            if sub in ("count_ones", "trailing_zeros", "leading_zeros"):
                if bits >= 32:
                    return f"(({a}).{sub}() as {ty})"
                return f"(({a}).{sub}() as {ty})"
            b = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            return f"({a}).{sub}({b})"

        if kind == "unary":
            a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            if signed and self.rng.random() < 0.5:
                return f"(0{ty} -% ({a}))"
            return f"(~({a}))"

        if kind == "cast":
            other_ty = self.rng.choice([t[0] for t in INT_TYPES])
            sub = lit(other_ty, rand_int_val(self.rng, other_ty))
            if vars_of_ty and self.rng.random() < 0.5:
                v = self.rng.choice(vars_of_ty)
                sub = f"(({v} as {other_ty}) ^ {sub})"
            return f"(({sub}) as {ty})"

        if kind == "if_expr":
            c = self.gen_bool_expr(ty, vars_of_ty)
            t_br = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            f_br = self.gen_int_expr(ty, vars_of_ty, depth - 1)
            return f"(if {c} {{ {t_br} }} else {{ {f_br} }})"

        # minmax / clamp
        a = self.gen_int_expr(ty, vars_of_ty, depth - 1)
        b = self.gen_int_expr(ty, vars_of_ty, depth - 1)
        fn = self.rng.choice(["min", "max"])
        return f"{fn}({a}, {b})"

    def gen_bool_expr(self, ty: str, vars_of_ty: List[str]) -> str:
        op = self.rng.choice(["==", "!=", "<", "<=", ">", ">="])
        a = self.rng.choice(vars_of_ty) if vars_of_ty else lit(ty, rand_int_val(self.rng, ty))
        b = (
            self.rng.choice(vars_of_ty)
            if (vars_of_ty and self.rng.random() < 0.4)
            else lit(ty, rand_int_val(self.rng, ty))
        )
        base = f"({a} {op} {b})"
        if self.rng.random() < 0.3:
            op2 = self.rng.choice(["&&", "||"])
            c2 = f"(({a} & 1{ty}) == 0{ty})"
            return f"({base} {op2} {c2})"
        return base

    # ------------------------------------------------------------------
    # Top-level program synthesis
    # ------------------------------------------------------------------
    def generate(self) -> str:
        rng = self.rng

        # Pick randomized types for this seed
        arith_tys = rng.sample([t[0] for t in INT_TYPES], 4)
        # Always include at least one signed type and one unsigned type
        if not any(INT_META[t][1] for t in arith_tys):
            arith_tys[0] = rng.choice(["i8", "i16", "i32", "i64", "isize"])
        if not any(not INT_META[t][1] for t in arith_tys):
            arith_tys[1] = rng.choice(["u8", "u16", "u32", "u64", "usize"])

        bf_base = rng.choice(["u8", "u16", "u32", "u64"])
        bf_bits = INT_META[bf_base][0]
        # Partition bitfield into 1 single-bit flag + 2 multi-bit ranges
        if bf_bits == 8:
            b0 = 0
            lo1, hi1 = 1, 3
            lo2, hi2 = 3, 7
            w1, w2 = 2, 4
            b_hi = 7
        else:
            b0 = rng.randint(0, 2)
            lo1 = b0 + 1
            w1 = rng.randint(2, min(6, bf_bits // 4))
            hi1 = lo1 + w1
            lo2 = hi1 + rng.randint(0, 2)
            w2 = rng.randint(3, min(10, bf_bits - lo2 - 2))
            hi2 = lo2 + w2
            b_hi = bf_bits - 1

        arr_len = rng.randint(5, 10)
        gen_const_n = rng.randint(2, 5)
        gen_arity = rng.choice([1, 2, 3, 4])
        use_heap_linear = rng.random() < 0.75

        self.emit(f"// Generated by tools/fuzz/gen.py --seed {self.seed}")
        self.emit("import std.fmt.{FixedWriter};")
        self.emit("import std.str.{StrBuf, parse_i64, parse_u64, slice_trim, slice_split};")
        self.emit("import std.float.{parse_f64, f64_to_bits};")
        self.emit("import std.json_dom.{JsonDoc, JsonWriter};")
        self.emit("import std.map.{StrSet, LinearStrMap};")
        self.emit("import std.vec.{LinearVec};")
        self.emit("import std.url.{percent_encode, percent_decode, parse_url};")
        self.emit("import std.time.{DateTime};")
        self.emit("import std.sync.{SpinMutex, OnceLock};")
        if use_heap_linear:
            self.emit("import std.mem.{alloc_bytes, free_bytes};")
        self.emit("")

        # FNV-1a 64-bit checksum mixer
        self.emit("fn mix(h: u64, v: u64) -> u64 {")
        self.emit("    return (h ^ v) *% 0x100000001b3u64;")
        self.emit("}")
        self.emit("")

        # Bitfield declaration
        self.emit(f"bitfield RegWord({bf_base}) {{")
        self.emit(f"    en: {b0},")
        self.emit(f"    mode: {lo1}..{hi1},")
        self.emit(f"    tag: {lo2}..{hi2},")
        self.emit(f"    hi_flag: {b_hi},")
        self.emit("}")
        self.emit("")

        # Copy structs + inherent impl
        s_t0 = arith_tys[0]
        s_t1 = arith_tys[1]
        self.emit("struct PairData {")
        self.emit(f"    a: {s_t0},")
        self.emit(f"    b: {s_t1},")
        self.emit("    reg: RegWord,")
        self.emit("}")
        self.emit("")
        self.emit("impl PairData {")
        self.emit("    fn digest(self) -> u64 {")
        self.emit("        var h: u64 = 0xcbf29ce484222325u64;")
        self.emit("        h = mix(h, self.a as u64);")
        self.emit("        h = mix(h, self.b as u64);")
        self.emit("        h = mix(h, self.reg.raw() as u64);")
        self.emit("        return h;")
        self.emit("    }")
        self.emit(f"    fn step(inout self, da: {s_t0}, db: {s_t1}) {{")
        self.emit(f"        self.a = self.a +% da;")
        self.emit(f"        self.b = self.b ^ db;")
        self.emit(f"        self.reg.set_mode(((self.a as {bf_base}) ^ (self.b as {bf_base})));")
        self.emit(f"        self.reg.set_en(((self.a as u64) & 1u64) == 0u64);")
        self.emit("    }")
        self.emit("}")
        self.emit("")

        # Nested struct with disjoint fields for inout borrow tests
        self.emit("struct TwinState {")
        self.emit("    left: i64,")
        self.emit("    right: i64,")
        self.emit("    pair: PairData,")
        self.emit("}")
        self.emit("")
        self.emit("fn swap_and_mix(inout x: i64, inout y: i64, salt: i64) {")
        self.emit("    let t = x;")
        self.emit("    x = (y +% salt) ^ (t >> 1u32);")
        self.emit("    y = (t -% salt) +% (x & 255i64);")
        self.emit("}")
        self.emit("")

        # Tagged enum with payloads
        self.emit("enum Packet {")
        self.emit("    Empty,")
        self.emit(f"    Scalar({s_t0}),")
        self.emit("    Dual(i64, u32),")
        self.emit("    Wrapped(PairData),")
        self.emit("}")
        self.emit("")
        self.emit("fn eval_packet(pkt: Packet, salt: u64) -> u64 {")
        self.emit("    return match pkt {")
        self.emit("        Packet.Empty => mix(salt, 0x55aa1122u64),")
        self.emit("        Packet.Scalar(v) => mix(salt, (v as u64) ^ 0x13579bdfu64),")
        self.emit("        Packet.Dual(x, y) => mix(mix(salt, x as u64), y as u64),")
        self.emit("        Packet.Wrapped(p) => mix(salt, p.digest()),")
        self.emit("    };")
        self.emit("}")
        self.emit("")

        # Interface & dyn Interface
        self.emit("interface Reducer {")
        self.emit("    fn reduce(self, acc: u64) -> u64;")
        self.emit("    fn weight(self) -> u32;")
        self.emit("}")
        self.emit("")
        self.emit("struct LinearReducer {")
        self.emit("    mul: u64,")
        self.emit("    add: u64,")
        self.emit("}")
        self.emit("")
        self.emit("impl Reducer for LinearReducer {")
        self.emit("    fn reduce(self, acc: u64) -> u64 {")
        self.emit("        return (acc *% self.mul) +% self.add;")
        self.emit("    }")
        self.emit("    fn weight(self) -> u32 {")
        self.emit("        return ((self.mul ^ self.add) as u32) | 1u32;")
        self.emit("    }")
        self.emit("}")
        self.emit("")
        self.emit("struct XorReducer {")
        self.emit("    mask: u64,")
        self.emit("    rot: u32,")
        self.emit("}")
        self.emit("")
        self.emit("impl Reducer for XorReducer {")
        self.emit("    fn reduce(self, acc: u64) -> u64 {")
        self.emit("        let r = self.rot & 63u32;")
        self.emit("        return (acc ^ self.mask) +% acc.wrapping_shr(r);")
        self.emit("    }")
        self.emit("    fn weight(self) -> u32 {")
        self.emit("        return (self.rot +% 17u32);")
        self.emit("    }")
        self.emit("}")
        self.emit("")
        self.emit("fn apply_dyn(r: dyn Reducer, acc: u64) -> u64 {")
        self.emit("    let v = r.reduce(acc);")
        self.emit("    return mix(v, r.weight() as u64);")
        self.emit("}")
        self.emit("")

        # Generics (1-4 params, including const param, interface bound, and linear param)
        self.emit("struct GenTuple4[A, B, C, const N: usize] {")
        self.emit("    a: A,")
        self.emit("    b: B,")
        self.emit("    c: C,")
        self.emit("    buf: [A; N],")
        self.emit("}")
        self.emit("")
        self.emit("impl[A, B, C, const N: usize] GenTuple4[A, B, C, N] {")
        self.emit("    fn make(a: A, b: B, c: C) -> GenTuple4[A, B, C, N] {")
        self.emit("        return GenTuple4 { a: a, b: b, c: c, buf: [a; N] };")
        self.emit("    }")
        self.emit("    fn count(self) -> usize { return N; }")
        self.emit("}")
        self.emit("")
        if gen_arity == 1:
            self.emit("fn gen_dispatch[R: Reducer](r: R, acc: u64) -> u64 {")
            self.emit("    return mix(r.reduce(acc), r.weight() as u64);")
            self.emit("}")
        elif gen_arity == 2:
            self.emit("fn gen_dispatch[A, R: Reducer](a: A, r: R, acc: u64) -> u64 {")
            self.emit("    let _ = a;")
            self.emit("    return mix(r.reduce(acc), r.weight() as u64);")
            self.emit("}")
        elif gen_arity == 3:
            self.emit("fn gen_dispatch[A, B, R: Reducer](a: A, b: B, r: R, acc: u64) -> u64 {")
            self.emit("    let _ = a; let _ = b;")
            self.emit("    return mix(r.reduce(acc), r.weight() as u64);")
            self.emit("}")
        else:
            self.emit("fn gen_dispatch[A, B, C, R: Reducer](a: A, b: B, c: C, r: R, acc: u64) -> u64 {")
            self.emit("    let _ = a; let _ = b; let _ = c;")
            self.emit("    return mix(r.reduce(acc), r.weight() as u64);")
            self.emit("}")
        self.emit("")

        # Linear structs (value linear + optional heap-backed linear)
        self.emit("linear struct LinToken {")
        self.emit("    id: u64,")
        self.emit("    val: i64,")
        self.emit("}")
        self.emit("")
        self.emit("fn make_tok(id: u64, val: i64) -> LinToken {")
        self.emit("    return LinToken { id: id, val: val };")
        self.emit("}")
        self.emit("")
        self.emit("fn consume_tok(own t: LinToken) -> u64 {")
        self.emit("    let LinToken { id, val } = move t;")
        self.emit("    return mix(id, val as u64);")
        self.emit("}")
        self.emit("")
        self.emit("fn forward_linear[A, linear L](a: A, own item: L) -> L {")
        self.emit("    let _ = a;")
        self.emit("    return move item;")
        self.emit("}")
        self.emit("")

        # Nested linear struct and enum containing linear structs
        self.emit("linear struct LinBox {")
        self.emit("    a: LinToken,")
        self.emit("    b: LinToken,")
        self.emit("    tag: u64,")
        self.emit("}")
        self.emit("")
        self.emit("fn make_lin_box(id: u64, v1: i64, v2: i64) -> LinBox {")
        self.emit("    return LinBox { a: make_tok(id, v1), b: make_tok(id ^ 0x55aau64, v2), tag: id +% 3u64 };")
        self.emit("}")
        self.emit("")
        self.emit("fn consume_lin_box(own bx: LinBox) -> u64 {")
        self.emit("    let LinBox { a, b, tag } = move bx;")
        self.emit("    let ca = consume_tok(move a);")
        self.emit("    let cb = consume_tok(move b);")
        self.emit("    return mix(mix(ca, cb), tag);")
        self.emit("}")
        self.emit("")
        self.emit("enum LinPkg {")
        self.emit("    Pair(LinToken, LinToken),")
        self.emit("    Single(LinToken, u64),")
        self.emit("    Empty(u64),")
        self.emit("}")
        self.emit("")
        self.emit("fn eval_lin_pkg(own pkg: LinPkg, acc: u64) -> u64 {")
        self.emit("    return match move pkg {")
        self.emit("        LinPkg.Pair(x, y) => mix(acc, mix(consume_tok(move x), consume_tok(move y))),")
        self.emit("        LinPkg.Single(x, k) => mix(acc, mix(consume_tok(move x), k)),")
        self.emit("        LinPkg.Empty(k) => mix(acc, k ^ 0x7711u64),")
        self.emit("    };")
        self.emit("}")
        self.emit("")

        if use_heap_linear:
            self.emit("linear struct HeapHandle {")
            self.emit("    ptr: *mut u8,")
            self.emit("    len: usize,")
            self.emit("    salt: u64,")
            self.emit("}")
            self.emit("")
            self.emit("fn alloc_handle(len: usize, fill: u8, salt: u64) -> HeapHandle can(Alloc) {")
            self.emit("    let p = alloc_bytes(len);")
            self.emit("    var i: usize = 0usize;")
            self.emit("    while i < len {")
            self.emit("        trust(RawPtr) { *ptr_add(p, i) = fill +% (i as u8); }")
            self.emit("        i = i + 1usize;")
            self.emit("    }")
            self.emit("    return HeapHandle { ptr: p, len: len, salt: salt };")
            self.emit("}")
            self.emit("")
            self.emit("fn free_handle(own h: HeapHandle) -> u64 can(Alloc) {")
            self.emit("    let HeapHandle { ptr, len, salt } = move h;")
            self.emit("    var acc: u64 = salt;")
            self.emit("    var i: usize = 0usize;")
            self.emit("    while i < len {")
            self.emit("        let b = trust(RawPtr) { *ptr_add(ptr, i) };")
            self.emit("        acc = mix(acc, b as u64);")
            self.emit("        i = i + 1usize;")
            self.emit("    }")
            self.emit("    free_bytes(ptr);")
            self.emit("    return acc;")
            self.emit("}")
            self.emit("")
            self.emit("linear struct HeapBox {")
            self.emit("    a: HeapHandle,")
            self.emit("    b: HeapHandle,")
            self.emit("    tag: u64,")
            self.emit("}")
            self.emit("")
            self.emit("fn alloc_heap_box(len: usize, fill: u8, salt: u64) -> HeapBox can(Alloc) {")
            self.emit("    return HeapBox {")
            self.emit("        a: alloc_handle(len, fill, salt),")
            self.emit("        b: alloc_handle(len + 1usize, fill +% 3u8, salt ^ 0x99u64),")
            self.emit("        tag: salt +% 11u64,")
            self.emit("    };")
            self.emit("}")
            self.emit("")
            self.emit("fn free_heap_box(own hb: HeapBox) -> u64 can(Alloc) {")
            self.emit("    let HeapBox { a, b, tag } = move hb;")
            self.emit("    let ca = free_handle(move a);")
            self.emit("    let cb = free_handle(move b);")
            self.emit("    return mix(mix(ca, cb), tag);")
            self.emit("}")
            self.emit("")

        # Subscript projection struct (read, inout, post-yield defer, branch-yield defer)
        self.emit("struct SubTable {")
        self.emit("    cells: [i64; 6],")
        self.emit("    defers: u32,")
        self.emit("    posts: u32,")
        self.emit("}")
        self.emit("")
        self.emit("impl SubTable {")
        self.emit("    fn make(seed_v: i64) -> SubTable {")
        self.emit("        return SubTable {")
        self.emit("            cells: [seed_v, seed_v +% 11i64, seed_v ^ 0x55i64, seed_v -% 7i64, seed_v +% 31i64, seed_v ^ 0xaai64],")
        self.emit("            defers: 0u32,")
        self.emit("            posts: 0u32,")
        self.emit("        };")
        self.emit("    }")
        self.emit("    pub subscript at(self, idx: usize) -> i64 requires(idx < 6usize) {")
        self.emit("        yield self.cells[idx];")
        self.emit("    }")
        self.emit("    pub subscript at(inout self, idx: usize) -> inout i64 requires(idx < 6usize) {")
        self.emit("        defer { self.defers = self.defers +% 1u32; }")
        self.emit("        yield inout self.cells[idx];")
        self.emit("        self.posts = self.posts +% 1u32;")
        self.emit("    }")
        self.emit("    pub subscript pick(inout self, flag: bool) -> inout i64 {")
        self.emit("        if flag {")
        self.emit("            defer { self.defers = self.defers +% 2u32; }")
        self.emit("            yield inout self.cells[0usize];")
        self.emit("        } else {")
        self.emit("            yield inout self.cells[1usize];")
        self.emit("        }")
        self.emit("    }")
        self.emit("    fn digest(self) -> u64 {")
        self.emit("        var h: u64 = 0xcbf29ce484222325u64;")
        self.emit("        var i: usize = 0usize;")
        self.emit("        while i < 6usize {")
        self.emit("            h = mix(h, self.cells[i] as u64);")
        self.emit("            i = i + 1usize;")
        self.emit("        }")
        self.emit("        h = mix(h, self.defers as u64);")
        self.emit("        h = mix(h, self.posts as u64);")
        self.emit("        return h;")
        self.emit("    }")
        self.emit("}")
        self.emit("")

        # Error enums + fallible functions exercising try / try..else / try..map / ensure / defer / errdefer
        self.emit("enum SubErr {")
        self.emit("    Neg(i64),")
        self.emit("    Limit,")
        self.emit("}")
        self.emit("")
        self.emit("enum TopErr {")
        self.emit("    Wrapped(SubErr),")
        self.emit("    GuardFail(u64),")
        self.emit("}")
        self.emit("")
        self.emit("fn map_sub_err(e: SubErr) -> TopErr {")
        self.emit("    return TopErr.Wrapped(e);")
        self.emit("}")
        self.emit("")
        self.emit("fn sub_step(x: i64, fail_flag: bool) -> Result[u64, SubErr] {")
        self.emit("    if fail_flag {")
        self.emit("        if (x & 1i64) == 0i64 {")
        self.emit("            return Err(SubErr.Neg(x));")
        self.emit("        }")
        self.emit("        return Err(SubErr.Limit);")
        self.emit("    }")
        self.emit("    return Ok((x as u64) +% 0x9e3779b97f4a7c15u64);")
        self.emit("}")
        self.emit("")
        self.emit("fn fallible_pipeline(x: i64, fail_mode: u32, inout trace: u64) -> Result[u64, TopErr] {")
        self.emit("    defer { trace = mix(trace, 0x1111u64); }")
        self.emit("    errdefer { trace = mix(trace, 0x2222u64); }")
        self.emit("    var tok = make_tok(trace ^ 0x33u64, x);")
        self.emit("    errdefer { trace = mix(trace, consume_tok(move tok)); }")
        self.emit("    if fail_mode == 1u32 { return Err(TopErr.GuardFail(trace)); }")
        self.emit("    let a = match sub_step(x, fail_mode == 2u32) { Ok(v) => v, Err(e) => return Err(map_sub_err(e)) };")
        self.emit("    let b = match sub_step(x +% 7i64, fail_mode == 3u32) { Ok(v) => v, Err(e) => return Err(TopErr.Wrapped(e)) };")
        self.emit("    defer { trace = mix(trace, 0x4444u64); }")
        self.emit("    let c = consume_tok(move tok);")
        self.emit("    return Ok(mix(mix(a, b), c));")
        self.emit("}")
        self.emit("")

        self.emit("fn sub_try_step(fail: bool, inout x: i64) -> Result[i64, SubErr] {")
        self.emit("    x = x +% 5i64;")
        self.emit("    if fail {")
        self.emit("        return Err(SubErr.Neg(x));")
        self.emit("    }")
        self.emit("    return Ok(x ^ 0x13i64);")
        self.emit("}")
        self.emit("")
        self.emit("fn run_sub_try(fail: bool, idx: usize, inout tbl: SubTable) -> Result[i64, SubErr] requires(idx < 6usize) {")
        self.emit("    let r = try sub_try_step(fail, inout tbl.at[idx]);")
        self.emit("    return Ok(r +% 1i64);")
        self.emit("}")
        self.emit("")

        # Distinct newtype with inherent impl
        self.emit("distinct type CheckTag = u64;")
        self.emit("")
        self.emit("impl CheckTag {")
        self.emit("    fn new(v: u64) -> CheckTag { return CheckTag(v); }")
        self.emit("    fn raw(self) -> u64 { return self.0; }")
        self.emit("    fn blend(self, other: CheckTag) -> CheckTag {")
        self.emit("        return CheckTag(mix(self.0, bswap(other.0)));")
        self.emit("    }")
        self.emit("}")
        self.emit("")

        # Option-returning try helper + linear Option/Result helper
        self.emit("fn opt_step(v: u64, ok: bool) -> Option[u64] {")
        self.emit("    if ok { return Some(v +% 19u64); }")
        self.emit("    return None;")
        self.emit("}")
        self.emit("")
        self.emit("fn opt_chain(v: u64, a_ok: bool, b_ok: bool) -> Option[u64] {")
        self.emit("    let x = try opt_step(v, a_ok);")
        self.emit("    let y = try opt_step(x ^ 0x5au64, b_ok);")
        self.emit("    return Some(mix(x, y));")
        self.emit("}")
        self.emit("")
        self.emit("fn maybe_make_tok(flag: bool, id: u64, val: i64) -> Option[LinToken] {")
        self.emit("    if flag { return Some(make_tok(id, val)); }")
        self.emit("    return None;")
        self.emit("}")
        self.emit("")

        # Byte-slice endianness & sub_slice helper
        self.emit("fn endian_roundtrip(seed_v: u64) -> u64 {")
        self.emit("    var buf: [u8; 16] = [0u8; 16];")
        self.emit("    var ms = as_mut_slice(inout buf);")
        self.emit("    write_u16_le(inout ms, 0usize, seed_v as u16);")
        self.emit("    write_u32_le(inout ms, 2usize, (seed_v >> 16u32) as u32);")
        self.emit("    write_u64_le(inout ms, 6usize, bswap(seed_v));")
        self.emit("    let ro = as_slice(ms);")
        self.emit("    let sub = sub_slice(ro, 2usize, 14usize);")
        self.emit("    let a = read_u16_le(ro, 0usize) as u64;")
        self.emit("    let b = read_u32_le(sub, 0usize) as u64;")
        self.emit("    let c = read_u64_le(sub, 4usize);")
        self.emit("    return mix(mix(a, b), c);")
        self.emit("}")
        self.emit("")

        # Recursive bounded helper with inout + defer + empty slice check
        self.emit("fn rec_step(depth: u32, inout acc: u64, salt: u64) -> u64 {")
        self.emit("    defer { acc = mix(acc, (depth as u64) ^ 0x55u64); }")
        self.emit("    if depth == 0u32 {")
        self.emit("        return mix(acc, salt);")
        self.emit("    }")
        self.emit("    let sub = rec_step(depth - 1u32, inout acc, salt +% 13u64);")
        self.emit("    acc = mix(acc, sub);")
        self.emit("    return sub ^ (depth as u64);")
        self.emit("}")
        self.emit("")

        # Function pointer helpers
        fp_k1 = lit("i64", rand_int_val(rng, "i64"))
        fp_k2 = lit("i64", rand_int_val(rng, "i64"))
        fp_d1 = rng.choice([-7, -5, -3, 3, 5, 7, 11])
        self.emit("fn fp_op_a(a: i64, b: i64) -> i64 {")
        self.emit(f"    let d: i64 = {fp_d1}i64;")
        self.emit(f"    return ((a / d) +% (b % d)) ^ {fp_k1};")
        self.emit("}")
        self.emit("")
        self.emit("fn fp_op_b(a: i64, b: i64) -> i64 {")
        self.emit(f"    let sh: u32 = ((a as u32) ^ (b as u32)) & 63u32;")
        self.emit(f"    return (a >> sh) -% (b << (sh & 15u32)) +% {fp_k2};")
        self.emit("}")
        self.emit("")
        self.emit("fn invoke_fp(f: fn(i64, i64) -> i64, x: i64, y: i64) -> i64 {")
        self.emit("    return f(x, y);")
        self.emit("}")
        self.emit("")

        # Slice & MutSlice helper functions
        self.emit("fn slice_fold(s: Slice[u32], init: u64) -> u64 {")
        self.emit("    var h: u64 = init;")
        self.emit("    for i, x in s {")
        self.emit("        h = mix(h, ((i as u64) << 32u32) ^ (x as u64));")
        self.emit("    }")
        self.emit("    return h;")
        self.emit("}")
        self.emit("")
        self.emit("fn mut_slice_twist(inout s: MutSlice[u32], k: u32) {")
        self.emit("    var i: usize = 0usize;")
        self.emit("    while i < s.len() {")
        self.emit("        s[i] = (s[i] *% 1664525u32) +% (k ^ (i as u32));")
        self.emit("        i = i + 1usize;")
        self.emit("    }")
        self.emit("}")
        self.emit("")

        # Randomized arithmetic kernel function
        self.emit_arith_kernel(arith_tys)

        # Randomized nested control-flow + linear + defer kernel
        self.emit_cfg_linear_kernel(use_heap_linear)

        # True recursive CFG/block/statement/expression synthesizer kernel
        self.emit_recursive_cfg_kernel(use_heap_linear)

        # V2-G2 closures + V2-G3 flow/fmt_into + V2-G7 unified contextual effects kernel
        self.emit_v2_features_kernel(use_heap_linear)

        # Systems, comptime, derives, atomics, narrow signed rotates, BE endian, f64 & layout kernel
        self.emit_systems_and_comptime_kernel(use_heap_linear)

        # Main orchestrating all subsystems and printing final FNV-1a checksum
        self.emit("fn main() -> i32 can(Alloc, Block) {")
        init_h = rng.randrange(1, 1 << 64)
        self.emit(f"    var h: u64 = {init_h}u64;")

        # 1. Arithmetic kernel
        k_args = ", ".join(lit(t, rand_int_val(rng, t)) for t in arith_tys)
        self.emit(f"    h = mix(h, arith_kernel({k_args}));")

        # 2. Bitfield & Struct & Tuple & Disjoint inout
        raw0 = lit(bf_base, rand_int_val(rng, bf_base))
        v_a = lit(s_t0, rand_int_val(rng, s_t0))
        v_b = lit(s_t1, rand_int_val(rng, s_t1))
        self.emit(f"    var bf = RegWord.from_raw({raw0});")
        self.emit(f"    bf = bf.with_tag({lit(bf_base, rng.randint(0, (1 << w2) - 1))});")
        self.emit(f"    bf = bf.with_hi_flag({'true' if rng.random() < 0.5 else 'false'});")
        self.emit("    h = mix(h, bf.raw() as u64);")
        self.emit("    h = mix(h, bf.mode() as u64);")
        self.emit("    h = mix(h, bf.tag() as u64);")
        self.emit("    h = mix(h, if bf.en() { 1u64 } else { 0u64 });")
        self.emit("    h = mix(h, if bf.hi_flag() { 3u64 } else { 2u64 });")
        self.emit(f"    var twin = TwinState {{ left: {lit('i64', rand_int_val(rng, 'i64'))}, right: {lit('i64', rand_int_val(rng, 'i64'))}, pair: PairData {{ a: {v_a}, b: {v_b}, reg: bf }} }};")
        self.emit(f"    twin.pair.step({lit(s_t0, rand_int_val(rng, s_t0))}, {lit(s_t1, rand_int_val(rng, s_t1))});")
        self.emit(f"    swap_and_mix(inout twin.left, inout twin.right, {lit('i64', rand_int_val(rng, 'i64'))});")
        self.emit("    let tup: (i64, u64) = (twin.left +% twin.right, twin.pair.digest());")
        self.emit("    let (t_lo, t_hi) = tup;")
        self.emit("    h = mix(h, t_lo as u64);")
        self.emit("    h = mix(h, t_hi);")

        # 3. Enums & Match
        self.emit("    let p0 = Packet.Empty;")
        self.emit(f"    let p1 = Packet.Scalar({lit(s_t0, rand_int_val(rng, s_t0))});")
        self.emit(f"    let p2 = Packet.Dual(twin.left, {lit('u32', rand_int_val(rng, 'u32'))});")
        self.emit("    let p3 = Packet.Wrapped(twin.pair);")
        self.emit("    h = eval_packet(p0, h);")
        self.emit("    h = eval_packet(p1, h);")
        self.emit("    h = eval_packet(p2, h);")
        self.emit("    h = eval_packet(p3, h);")

        # 4. Arrays, Slices, Sub-slices, MutSlice, Slice/MutSlice reassignments (`=`), for-in
        arr_elems = ", ".join(lit("u32", rand_int_val(rng, "u32")) for _ in range(arr_len))
        arr2_elems = ", ".join(lit("u32", rand_int_val(rng, "u32")) for _ in range(arr_len))
        self.emit(f"    var arr: [u32; {arr_len}] = [{arr_elems}];")
        self.emit(f"    var arr2: [u32; {arr_len}] = [{arr2_elems}];")
        lo_s = rng.randint(0, arr_len - 2)
        hi_s = rng.randint(lo_s + 1, arr_len)
        self.emit(f"    let s_mid = arr[{lo_s}usize..{hi_s}usize];")
        self.emit("    h = slice_fold(s_mid, h);")
        self.emit(f"    let s_tail = arr[{lo_s}usize..];")
        self.emit(f"    let s_head = arr[..{hi_s}usize];")
        self.emit("    let s_all = arr[..];")
        self.emit("    let s_empty = arr[2usize..2usize];")
        self.emit("    if s_empty.is_empty() { h = mix(h, 0x3333u64); }")
        self.emit("    let s_branch: Slice[u32] = if (h & 1u64) == 0u64 { s_head } else { s_tail };")
        self.emit("    h = slice_fold(s_branch, h);")
        self.emit("    h = slice_fold(s_tail, h);")
        self.emit("    h = slice_fold(s_head, h);")
        self.emit("    h = slice_fold(s_all, h);")
        # Slice reassignment via `=` across branches
        self.emit("    var sl_re = as_slice(arr);")
        self.emit("    h = slice_fold(sl_re, h);")
        self.emit("    if (h & 4u64) == 0u64 {")
        self.emit("        sl_re = as_slice(arr2);")
        self.emit("    } else {")
        self.emit(f"        sl_re = arr2[{lo_s}usize..{hi_s}usize];")
        self.emit("    }")
        self.emit("    h = slice_fold(sl_re, h);")
        # NLL releases s_mid/s_tail/s_head/s_all/sl_re before MutSlice borrow!
        self.emit("    var ms = as_mut_slice(inout arr);")
        self.emit(f"    var ms_sub = ms[{lo_s}usize..{hi_s}usize];")
        self.emit(f"    mut_slice_twist(inout ms_sub, {lit('u32', rand_int_val(rng, 'u32'))});")
        # MutSlice reassignment via `=`
        self.emit("    ms = as_mut_slice(inout arr2);")
        self.emit(f"    mut_slice_twist(inout ms, {lit('u32', rand_int_val(rng, 'u32'))});")
        self.emit("    for x in arr { h = mix(h, x as u64); }")
        self.emit("    for x in arr2 { h = mix(h, x as u64); }")

        # 5. Interface & dyn Interface + Generics (1-4 params)
        self.emit(f"    let r1 = LinearReducer {{ mul: {lit('u64', rand_int_val(rng, 'u64') | 1)}, add: {lit('u64', rand_int_val(rng, 'u64'))} }};")
        self.emit(f"    let r2 = XorReducer {{ mask: {lit('u64', rand_int_val(rng, 'u64'))}, rot: {rng.randint(0, 100)}u32 }};")
        self.emit("    let d1: dyn Reducer = r1 as dyn Reducer;")
        self.emit("    let d2: dyn Reducer = r2 as dyn Reducer;")
        self.emit("    h = apply_dyn(d1, h);")
        self.emit("    h = apply_dyn(d2, h);")
        self.emit(f"    let gt = GenTuple4[u32, i64, bool, {gen_const_n}].make(arr[0usize], twin.left, (h & 1u64) == 0u64);")
        self.emit("    h = mix(h, gt.count() as u64);")
        self.emit("    h = mix(h, gt.a as u64);")
        self.emit("    h = mix(h, gt.b as u64);")
        self.emit(f"    h = mix(h, gt.buf[{gen_const_n - 1}usize] as u64);")
        if gen_arity == 1:
            self.emit("    h = gen_dispatch(r1, h);")
            self.emit("    h = gen_dispatch(r2, h);")
        elif gen_arity == 2:
            self.emit("    h = gen_dispatch(arr[0usize], r1, h);")
            self.emit("    h = gen_dispatch(twin.left, r2, h);")
        elif gen_arity == 3:
            self.emit("    h = gen_dispatch(arr[0usize], twin.left, r1, h);")
            self.emit("    h = gen_dispatch(twin.right, true, r2, h);")
        else:
            self.emit("    h = gen_dispatch(arr[0usize], twin.left, true, r1, h);")
            self.emit("    h = gen_dispatch(twin.right, false, arr[1usize], r2, h);")

        # 6. Function pointers
        self.emit("    let fp0: fn(i64, i64) -> i64 = if (h & 1u64) == 0u64 { fp_op_a } else { fp_op_b };")
        self.emit("    let fp1: fn(i64, i64) -> i64 = if (h & 2u64) == 0u64 { fp_op_b } else { fp_op_a };")
        self.emit("    h = mix(h, invoke_fp(fp0, twin.left, twin.right) as u64);")
        self.emit("    h = mix(h, invoke_fp(fp1, twin.right, twin.left) as u64);")

        # 7. Fallible pipeline (exercise all 4 modes: Ok, ensure fail, try..map fail, try..else fail)
        self.emit("    var mode_i: u32 = 0u32;")
        self.emit("    while mode_i < 4u32 {")
        self.emit("        match fallible_pipeline(twin.left +% (mode_i as i64), mode_i, inout h) {")
        self.emit("            Ok(v) => { h = mix(h, v); },")
        self.emit("            Err(te) => {")
        self.emit("                match te {")
        self.emit("                    TopErr.GuardFail(code) => { h = mix(h, code ^ 0xaa01u64); },")
        self.emit("                    TopErr.Wrapped(se) => {")
        self.emit("                        match se {")
        self.emit("                            SubErr.Neg(n) => { h = mix(h, (n as u64) ^ 0xbb02u64); },")
        self.emit("                            SubErr.Limit => { h = mix(h, 0xcc03u64); },")
        self.emit("                        }")
        self.emit("                    },")
        self.emit("                }")
        self.emit("            },")
        self.emit("        }")
        self.emit("        mode_i = mode_i + 1u32;")
        self.emit("    }")

        # 8. Nested CFG + linear + defer kernel + recursive CFG + subscript + nested linear
        self.emit("    h = mix(h, cfg_linear_kernel(h));")
        self.emit("    var sub_tbl = SubTable.make(twin.left);")
        self.emit(f"    h = mix(h, sub_tbl.at[{rng.randint(0, 5)}usize] as u64);")
        self.emit(f"    sub_tbl.at[{rng.randint(0, 5)}usize] = sub_tbl.at[{rng.randint(0, 5)}usize] +% 17i64;")
        self.emit("    sub_tbl.pick[(h & 1u64) == 0u64] += 9i64;")
        self.emit("    match run_sub_try(false, 2usize, inout sub_tbl) {")
        self.emit("        Ok(v) => { h = mix(h, v as u64); },")
        self.emit("        Err(_) => { h = mix(h, 0x9101u64); },")
        self.emit("    }")
        self.emit("    match run_sub_try(true, 3usize, inout sub_tbl) {")
        self.emit("        Ok(v) => { h = mix(h, v as u64); },")
        self.emit("        Err(SubErr.Neg(v)) => { h = mix(h, (v as u64) ^ 0x9102u64); },")
        self.emit("        Err(SubErr.Limit) => { h = mix(h, 0x9103u64); },")
        self.emit("    }")
        self.emit("    h = mix(h, recursive_cfg_kernel(h, inout sub_tbl));")
        self.emit("    h = mix(h, sub_tbl.digest());")
        self.emit("    let main_lbox = make_lin_box(h, twin.left, twin.right);")
        self.emit("    h = mix(h, consume_lin_box(move main_lbox));")
        if use_heap_linear:
            self.emit(f"    let main_hbox = alloc_heap_box({rng.randint(3, 8)}usize, {rng.randint(1, 200)}u8, h);")
            self.emit("    h = mix(h, free_heap_box(move main_hbox));")
        self.emit(f"    h = mix(h, rec_step({rng.randint(2, 4)}u32, inout h, {lit('u64', rand_int_val(rng, 'u64'))}));")
        self.emit("    h = mix(h, endian_roundtrip(h));")
        self.emit("    let ct1 = CheckTag.new(h);")
        self.emit(f"    let ct2 = CheckTag.new({lit('u64', rand_int_val(rng, 'u64'))});")
        self.emit("    h = mix(h, ct1.blend(ct2).raw());")
        self.emit("    match opt_chain(h, true, (h & 1u64) == 0u64) {")
        self.emit("        Some(v) => { h = mix(h, v); },")
        self.emit("        None => { h = mix(h, 0x7777u64); },")
        self.emit("    }")
        self.emit("    match maybe_make_tok((h & 2u64) == 0u64, h, twin.left) {")
        self.emit("        Some(t) => { h = mix(h, consume_tok(move t)); },")
        self.emit("        None => { h = mix(h, 0x8888u64); },")
        self.emit("    }")
        self.emit("    var eq_flags: u64 = 0u64;")
        self.emit("    if tup == (t_lo, t_hi) { eq_flags |= 1u64; }")
        self.emit("    if twin.pair == twin.pair { eq_flags |= 2u64; }")
        self.emit("    if p0 == Packet.Empty { eq_flags |= 4u64; }")
        self.emit("    if p1 != Packet.Empty { eq_flags |= 8u64; }")
        self.emit("    let clamped = clamp(twin.left, -1000i64, 1000i64);")
        self.emit("    h = mix(h, eq_flags ^ (clamped as u64));")
        self.emit("    h = mix(h, v2_features_kernel(h));")
        self.emit("    h = mix(h, systems_comptime_kernel(h));")

        self.emit("    print_u64(h);")
        self.emit("    return 0;")
        self.emit("}")

        return "\n".join(self.lines) + "\n"

    def emit_arith_kernel(self, tys: List[str]) -> None:
        rng = self.rng
        params = ", ".join(f"p{i}: {t}" for i, t in enumerate(tys))
        self.emit(f"fn arith_kernel({params}) -> u64 {{")
        self.emit("    var h: u64 = 0xcbf29ce484222325u64;")
        # Declare mutable locals for each type
        type_vars: dict[str, List[str]] = {}
        for i, t in enumerate(tys):
            v0 = f"x{i}_0"
            v1 = f"x{i}_1"
            self.emit(f"    var {v0}: {t} = p{i};")
            self.emit(f"    var {v1}: {t} = {lit(t, rand_int_val(rng, t))};")
            type_vars[t] = [v0, v1]

        # Generate randomized statements with expression trees, checked ops, and branches
        n_stmts = rng.randint(6, 12)
        for step in range(n_stmts):
            t = rng.choice(tys)
            vs = type_vars[t]
            dst = rng.choice(vs)
            kind = rng.choice(["assign", "assign", "if_branch", "checked_op", "short_circuit"])
            if kind == "assign":
                expr = self.gen_int_expr(t, vs, rng.randint(2, 3))
                self.emit(f"    {dst} = {expr};")
            elif kind == "if_branch":
                cond = self.gen_bool_expr(t, vs)
                e1 = self.gen_int_expr(t, vs, 2)
                e2 = self.gen_int_expr(t, vs, 2)
                self.emit(f"    if {cond} {{")
                self.emit(f"        {dst} = {e1};")
                self.emit("    } else {")
                self.emit(f"        {dst} = {e2};")
                self.emit("    }")
            elif kind == "checked_op":
                cm = rng.choice(["checked_add", "checked_sub", "checked_mul"])
                a = self.gen_int_expr(t, vs, 1)
                b = self.gen_int_expr(t, vs, 1)
                self.emit(f"    match ({a}).{cm}({b}) {{")
                self.emit(f"        Some(v) => {{ {dst} = {dst} ^ v; }},")
                self.emit(f"        None => {{ h = mix(h, {step + 1}u64); }},")
                self.emit("    }")
            else:
                # Short-circuit boolean evaluation
                c1 = self.gen_bool_expr(t, vs)
                c2 = self.gen_bool_expr(t, vs)
                op = rng.choice(["&&", "||"])
                self.emit(f"    if ({c1}) {op} ({c2}) {{")
                self.emit(f"        h = mix(h, {dst} as u64);")
                self.emit("    }")

        # Fold all locals into checksum
        for t in tys:
            for v in type_vars[t]:
                self.emit(f"    h = mix(h, {v} as u64);")
        self.emit("    return h;")
        self.emit("}")
        self.emit("")

    def emit_cfg_linear_kernel(self, use_heap_linear: bool) -> None:
        rng = self.rng
        can_clause = " can(Alloc)" if use_heap_linear else ""
        self.emit(f"fn cfg_linear_kernel(seed_h: u64) -> u64{can_clause} {{")
        self.emit("    var acc: u64 = seed_h;")
        self.emit("    defer { acc = mix(acc, 0xdeadbeefu64); }")

        # 1. Conditional init of linear local across if/else
        self.emit("    var cond_tok: LinToken;")
        self.emit("    if (acc & 1u64) == 0u64 {")
        self.emit("        cond_tok = make_tok(acc +% 1u64, 17i64);")
        self.emit("    } else {")
        self.emit("        cond_tok = make_tok(acc +% 2u64, -29i64);")
        self.emit("    }")
        self.emit("    let fwd_tok = forward_linear(acc, move cond_tok);")
        self.emit("    acc = mix(acc, consume_tok(move fwd_tok));")

        # 2. Loop moving & re-initializing linear local + nested loop break/continue + defers
        outer_iters = rng.randint(2, 4)
        inner_iters = rng.randint(3, 6)
        break_at = rng.randint(1, inner_iters - 1)
        cont_at = rng.randint(0, inner_iters - 1)
        self.emit("    var loop_tok = make_tok(acc, 100i64);")
        self.emit("    var outer: u32 = 0u32;")
        self.emit(f"    while outer < {outer_iters}u32 {{")
        self.emit("        defer { acc = mix(acc, 0x100u64 +% (outer as u64)); }")
        self.emit("        acc = mix(acc, consume_tok(move loop_tok));")
        self.emit("        loop_tok = make_tok(acc ^ (outer as u64), (outer as i64) *% 13i64);")
        self.emit("        var inner: u32 = 0u32;")
        self.emit(f"        while inner < {inner_iters}u32 {{")
        self.emit("            defer { acc = mix(acc, 0x200u64 +% (inner as u64)); }")
        self.emit(f"            if inner == {cont_at}u32 {{")
        self.emit("                inner = inner + 1u32;")
        self.emit("                continue;")
        self.emit("            }")
        self.emit("            match inner {")
        self.emit(f"                {break_at}u32 => {{")
        self.emit("                    defer { acc = mix(acc, 0x300u64); }")
        self.emit("                    break;")
        self.emit("                },")
        self.emit("                _ => {")
        self.emit("                    acc = mix(acc, ((outer as u64) << 8u32) ^ (inner as u64));")
        self.emit("                },")
        self.emit("            }")
        self.emit("            inner = inner + 1u32;")
        self.emit("        }")
        self.emit("        outer = outer + 1u32;")
        self.emit("    }")
        self.emit("    acc = mix(acc, consume_tok(move loop_tok));")

        # 2b. Explicit `loop` with OR-pattern & guard match + compound assignments
        self.emit("    var lp: u32 = 0u32;")
        self.emit("    loop {")
        self.emit("        defer { acc = mix(acc, (lp as u64) ^ 0x99u64); }")
        self.emit("        match lp {")
        self.emit("            0u32 | 2u32 => { acc ^= 0x1010u64; },")
        self.emit("            v if v >= 4u32 => { break; },")
        self.emit("            _ => { acc = acc +% (lp as u64); },")
        self.emit("        }")
        self.emit("        lp += 1u32;")
        self.emit("    }")

        # 3. Heap-backed linear handle with defer consumption & loop reinit
        if use_heap_linear:
            hlen = rng.randint(4, 16)
            hfill = rng.randint(1, 200)
            self.emit(f"    let h_def = alloc_handle({hlen}usize, {hfill}u8, acc);")
            self.emit("    defer { acc = mix(acc, free_handle(move h_def)); }")
            self.emit(f"    var h_loop = alloc_handle({rng.randint(2, 8)}usize, {rng.randint(1, 200)}u8, acc ^ 7u64);")
            self.emit(f"    for k in 0usize..{rng.randint(2, 4)}usize {{")
            self.emit("        acc = mix(acc, free_handle(move h_loop));")
            self.emit("        h_loop = alloc_handle(k + 2usize, (k as u8) +% 5u8, acc);")
            self.emit("    }")
            self.emit("    acc = mix(acc, free_handle(move h_loop));")

        self.emit("    return acc;")
        self.emit("}")
        self.emit("")

    def emit_recursive_cfg_kernel(self, use_heap_linear: bool) -> None:
        """Synthesize a recursively nested CFG function exercising arbitrary nesting of
        if/else, while/for/loop with break/continue, match, defer, nested linear structs/enums,
        subscript projections, and slice/MutSlice reassignments."""
        rng = self.rng
        can_clause = " can(Alloc)" if use_heap_linear else ""
        self.emit(f"fn recursive_cfg_kernel(seed_h: u64, inout tbl: SubTable) -> u64{can_clause} {{")
        self.emit("    var acc: u64 = seed_h;")
        self.emit(f"    var r_i64: i64 = {lit('i64', rand_int_val(rng, 'i64'))};")
        self.emit(f"    var r_u64: u64 = {lit('u64', rand_int_val(rng, 'u64'))};")
        self.emit("    var la: [u32; 4] = [11u32, 22u32, 33u32, 44u32];")
        self.emit("    var lb: [u32; 4] = [55u32, 66u32, 77u32, 88u32];")
        self.emit("    defer { acc = mix(acc, r_u64 ^ (r_i64 as u64)); }")

        max_depth = rng.randint(2, 3)
        self.emit_cfg_block(
            depth=max_depth,
            indent="    ",
            in_loop=False,
            while_cnt_var=None,
            use_heap_linear=use_heap_linear,
        )

        self.emit("    for x in la { acc = mix(acc, x as u64); }")
        self.emit("    for x in lb { acc = mix(acc, x as u64); }")
        self.emit("    return acc;")
        self.emit("}")
        self.emit("")

    def emit_cfg_block(
        self,
        depth: int,
        indent: str,
        in_loop: bool,
        while_cnt_var: str | None,
        use_heap_linear: bool,
    ) -> None:
        rng = self.rng
        n_stmts = rng.randint(2, 3) if depth > 0 else rng.randint(1, 2)
        for _ in range(n_stmts):
            if depth <= 0:
                kind = rng.choice(
                    [
                        "arith",
                        "subscript",
                        "lin_box",
                        "lin_pkg",
                        "slice_reassign",
                        "defer_stmt",
                    ]
                )
            else:
                choices = [
                    "if_else",
                    "while_loop",
                    "for_loop",
                    "loop_stmt",
                    "match_stmt",
                    "lin_box",
                    "lin_pkg",
                    "subscript",
                    "slice_reassign",
                    "arith",
                ]
                if in_loop:
                    choices.append("loop_ctrl")
                kind = rng.choice(choices)

            if kind == "arith":
                e_i64 = self.gen_int_expr("i64", ["r_i64"], 2)
                e_u64 = self.gen_int_expr("u64", ["r_u64", "acc"], 2)
                self.emit(f"{indent}r_i64 = {e_i64};")
                self.emit(f"{indent}r_u64 = {e_u64};")
                self.emit(f"{indent}acc = mix(acc, (r_i64 as u64) ^ r_u64);")

            elif kind == "defer_stmt":
                salt = lit("u64", rand_int_val(rng, "u64"))
                self.emit(f"{indent}defer {{ acc = mix(acc, {salt}); }}")

            elif kind == "subscript":
                idx = rng.randint(0, 5)
                idx2 = rng.randint(0, 5)
                sub_mode = rng.randrange(3)
                if sub_mode == 0:
                    self.emit(f"{indent}acc = mix(acc, tbl.at[{idx}usize] as u64);")
                    self.emit(f"{indent}tbl.at[{idx2}usize] = tbl.at[{idx2}usize] +% (r_i64 & 255i64);")
                elif sub_mode == 1:
                    self.emit(f"{indent}tbl.pick[(acc & 1u64) == 0u64] ^= (r_i64 & 63i64);")
                else:
                    fail_expr = "true" if rng.random() < 0.5 else "false"
                    self.emit(f"{indent}match run_sub_try({fail_expr}, {idx}usize, inout tbl) {{")
                    self.emit(f"{indent}    Ok(sv) => {{ acc = mix(acc, sv as u64); }},")
                    self.emit(f"{indent}    Err(SubErr.Neg(sv)) => {{ acc = mix(acc, (sv as u64) ^ 0x41u64); }},")
                    self.emit(f"{indent}    Err(SubErr.Limit) => {{ acc = mix(acc, 0x42u64); }},")
                    self.emit(f"{indent}}}")

            elif kind == "lin_box":
                # Nested linear struct: conditional init across branches, or loop move+reinit
                bname = self.fresh("lbox")
                if rng.random() < 0.5:
                    self.emit(f"{indent}var {bname}: LinBox;")
                    self.emit(f"{indent}if (acc & 1u64) == 0u64 {{")
                    self.emit(f"{indent}    {bname} = make_lin_box(acc, r_i64, r_i64 +% 3i64);")
                    self.emit(f"{indent}}} else {{")
                    self.emit(f"{indent}    {bname} = make_lin_box(acc ^ 0xf0u64, r_i64 -% 5i64, r_i64);")
                    self.emit(f"{indent}}}")
                    self.emit(f"{indent}acc = mix(acc, consume_lin_box(move {bname}));")
                elif use_heap_linear:
                    hb = self.fresh("hbox")
                    self.emit(f"{indent}var {hb} = alloc_heap_box({rng.randint(2, 6)}usize, {rng.randint(1, 200)}u8, acc);")
                    self.emit(f"{indent}acc = mix(acc, free_heap_box(move {hb}));")
                else:
                    self.emit(f"{indent}var {bname} = make_lin_box(acc, r_i64, 7i64);")
                    self.emit(f"{indent}acc = mix(acc, consume_lin_box(move {bname}));")

            elif kind == "lin_pkg":
                pname = self.fresh("lpkg")
                self.emit(f"{indent}var {pname}: LinPkg;")
                self.emit(f"{indent}if (acc & 3u64) == 0u64 {{")
                self.emit(f"{indent}    {pname} = LinPkg.Pair(make_tok(acc, r_i64), make_tok(acc +% 1u64, r_i64 +% 2i64));")
                self.emit(f"{indent}}} else if (acc & 3u64) == 1u64 {{")
                self.emit(f"{indent}    {pname} = LinPkg.Single(make_tok(acc ^ 9u64, r_i64), r_u64);")
                self.emit(f"{indent}}} else {{")
                self.emit(f"{indent}    {pname} = LinPkg.Empty(acc ^ r_u64);")
                self.emit(f"{indent}}}")
                self.emit(f"{indent}acc = eval_lin_pkg(move {pname}, acc);")

            elif kind == "slice_reassign":
                sname = self.fresh("sl")
                if rng.random() < 0.5:
                    self.emit(f"{indent}var {sname} = as_slice(la);")
                    self.emit(f"{indent}acc = mix(acc, {sname}[0usize] as u64);")
                    self.emit(f"{indent}if (acc & 2u64) == 0u64 {{ {sname} = as_slice(lb); }} else {{ {sname} = lb[1usize..3usize]; }}")
                    self.emit(f"{indent}acc = mix(acc, {sname}[0usize] as u64);")
                else:
                    self.emit(f"{indent}var {sname} = as_mut_slice(inout la);")
                    self.emit(f"{indent}{sname}[0usize] = {sname}[0usize] +% (r_u64 as u32);")
                    self.emit(f"{indent}{sname} = as_mut_slice(inout lb);")
                    self.emit(f"{indent}{sname}[1usize] = {sname}[1usize] ^ (r_u64 as u32);")

            elif kind == "loop_ctrl":
                if rng.random() < 0.5:
                    self.emit(f"{indent}if (acc & 7u64) == 5u64 {{")
                    self.emit(f"{indent}    acc = mix(acc, 0xb10cu64);")
                    self.emit(f"{indent}    break;")
                    self.emit(f"{indent}}}")
                else:
                    self.emit(f"{indent}if (acc & 7u64) == 3u64 {{")
                    self.emit(f"{indent}    acc = mix(acc, 0xc01du64);")
                    if while_cnt_var is not None:
                        self.emit(f"{indent}    {while_cnt_var} = {while_cnt_var} + 1u32;")
                    self.emit(f"{indent}    continue;")
                    self.emit(f"{indent}}}")

            elif kind == "if_else":
                cond = self.gen_bool_expr("u64", ["acc", "r_u64"])
                self.emit(f"{indent}if {cond} {{")
                self.emit_cfg_block(depth - 1, indent + "    ", in_loop, while_cnt_var, use_heap_linear)
                self.emit(f"{indent}}} else {{")
                self.emit_cfg_block(depth - 1, indent + "    ", in_loop, while_cnt_var, use_heap_linear)
                self.emit(f"{indent}}}")

            elif kind == "while_loop":
                cnt = self.fresh("wi")
                bound = rng.randint(2, 3)
                ltok = self.fresh("wtok")
                self.emit(f"{indent}var {ltok} = make_tok(acc, r_i64);")
                self.emit(f"{indent}var {cnt}: u32 = 0u32;")
                self.emit(f"{indent}while {cnt} < {bound}u32 {{")
                self.emit(f"{indent}    defer {{ acc = mix(acc, ({cnt} as u64) ^ 0x31u64); }}")
                self.emit(f"{indent}    acc = mix(acc, consume_tok(move {ltok}));")
                self.emit(f"{indent}    {ltok} = make_tok(acc +% ({cnt} as u64), r_i64);")
                self.emit_cfg_block(depth - 1, indent + "    ", True, cnt, use_heap_linear)
                self.emit(f"{indent}    {cnt} = {cnt} + 1u32;")
                self.emit(f"{indent}}}")
                self.emit(f"{indent}acc = mix(acc, consume_tok(move {ltok}));")

            elif kind == "for_loop":
                fi = self.fresh("fi")
                bound = rng.randint(2, 3)
                self.emit(f"{indent}for {fi} in 0usize..{bound}usize {{")
                self.emit(f"{indent}    defer {{ acc = mix(acc, ({fi} as u64) ^ 0x41u64); }}")
                self.emit(f"{indent}    acc = mix(acc, {fi} as u64);")
                self.emit_cfg_block(depth - 1, indent + "    ", True, None, use_heap_linear)
                self.emit(f"{indent}}}")

            elif kind == "loop_stmt":
                lc = self.fresh("lc")
                bound = rng.randint(2, 3)
                self.emit(f"{indent}var {lc}: u32 = 0u32;")
                self.emit(f"{indent}loop {{")
                self.emit(f"{indent}    defer {{ acc = mix(acc, ({lc} as u64) ^ 0x51u64); }}")
                self.emit(f"{indent}    if {lc} >= {bound}u32 {{ break; }}")
                self.emit_cfg_block(depth - 1, indent + "    ", True, lc, use_heap_linear)
                self.emit(f"{indent}    {lc} = {lc} + 1u32;")
                self.emit(f"{indent}}}")

            elif kind == "match_stmt":
                self.emit(f"{indent}match (acc & 3u64) {{")
                self.emit(f"{indent}    0u64 | 1u64 => {{")
                self.emit_cfg_block(depth - 1, indent + "        ", in_loop, while_cnt_var, use_heap_linear)
                self.emit(f"{indent}    }},")
                self.emit(f"{indent}    v if v == 2u64 => {{")
                self.emit_cfg_block(depth - 1, indent + "        ", in_loop, while_cnt_var, use_heap_linear)
                self.emit(f"{indent}    }},")
                self.emit(f"{indent}    _ => {{")
                self.emit_cfg_block(depth - 1, indent + "        ", in_loop, while_cnt_var, use_heap_linear)
                self.emit(f"{indent}    }},")
                self.emit(f"{indent}}}")

    def emit_v2_features_kernel(self, use_heap_linear: bool) -> None:
        rng = self.rng
        base_ms = rng.randint(10, 5000)
        shadow_ms = rng.randint(6000, 9999)
        bias = rng.randint(1, 250)
        iters = rng.randint(2, 4)
        loop_iters = rng.randint(3, 5)
        cont_at = rng.randint(0, loop_iters - 2)
        break_at = rng.randint(cont_at + 1, loop_iters - 1)
        can_alloc = " can(Alloc)" if use_heap_linear else ""

        self.emit("// --- V2-G2 Closures + V2-G3 Flow/fmt_into + V2-G7 Contextual Effects ---")
        self.emit("interface FuzzClock {")
        self.emit("    fn tick(self) -> u64;")
        self.emit("}")
        self.emit("")
        self.emit("interface FuzzSink {")
        self.emit("    fn push(inout self, val: u64) -> u64;")
        self.emit("}")
        self.emit("")
        self.emit("struct ConstClock { val: u64 }")
        self.emit("impl FuzzClock for ConstClock {")
        self.emit("    fn tick(self) -> u64 { return self.val; }")
        self.emit("}")
        self.emit("")
        self.emit("struct DirectSink { acc: u64 }")
        self.emit("impl FuzzSink for DirectSink {")
        self.emit("    fn push(inout self, val: u64) -> u64 {")
        self.emit("        self.acc = mix(self.acc, val);")
        self.emit("        return self.acc;")
        self.emit("    }")
        self.emit("}")
        self.emit("")
        self.emit("struct AuditedSink { acc: u64, audit: u64 }")
        self.emit("impl FuzzSink for AuditedSink {")
        self.emit("    fn push(inout self, val: u64) -> u64 can(FuzzClock) {")
        self.emit("        let t = FuzzClock.tick();")
        self.emit("        self.audit = mix(self.audit, t);")
        self.emit("        self.acc = mix(self.acc, val ^ t);")
        self.emit("        return self.acc;")
        self.emit("    }")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_hof_read[cap E](x: u64, f: scoped fn(u64) -> u64 can(E)) -> u64 can(E) {")
        self.emit("    return f(x);")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_hof_mut[cap E](n: u32, f: inout scoped fn(u32) -> u64 can(E)) -> u64 can(E) {")
        self.emit("    var acc: u64 = 0u64;")
        self.emit("    var i: u32 = 0u32;")
        self.emit("    while i < n {")
        self.emit("        acc = mix(acc, f(i));")
        self.emit("        i = i + 1u32;")
        self.emit("    }")
        self.emit("    return acc;")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_hof_once[cap E](own f: linear scoped fn() -> u64 can(E)) -> u64 can(E) {")
        self.emit("    return f();")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_eff_leaf(x: u64) -> u64 can(FuzzClock, FuzzSink) {")
        self.emit("    let t = FuzzClock.tick();")
        self.emit("    return FuzzSink.push(x +% t);")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_sink_only(x: u64) -> u64 can(FuzzSink) {")
        self.emit("    return FuzzSink.push(x);")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_opt_step(inout rem: u32) -> Option[u64] {")
        self.emit("    if rem == 0u32 { return None; }")
        self.emit("    rem = rem - 1u32;")
        self.emit("    return Some((rem as u64) +% 11u64);")
        self.emit("}")
        self.emit("")
        self.emit("fn v2_let_else_helper(flag: bool, x: u64) -> u64 {")
        self.emit("    let tok = make_tok(x ^ 0x5555u64, x as i64);")
        self.emit("    let opt: Option[u64] = if flag { Some(x +% 9u64) } else { None };")
        self.emit("    let Some(v) = opt else {")
        self.emit("        return consume_tok(move tok) ^ 0x1234u64;")
        self.emit("    };")
        self.emit("    return mix(v, consume_tok(move tok));")
        self.emit("}")
        self.emit("")
        # `with Eff = inout h` combined with early `return` + `defer`
        self.emit("fn v2_with_inout_early_ret(early: bool, x: u64, inout sink: DirectSink, inout trace: u64) -> u64 {")
        self.emit("    defer { trace = mix(trace, 0x3131u64); }")
        self.emit("    with FuzzSink = inout sink {")
        self.emit("        defer { trace = mix(trace, 0x3232u64); }")
        self.emit("        let r0 = v2_sink_only(x);")
        self.emit("        if early {")
        self.emit("            return mix(r0, 0x3333u64);")
        self.emit("        }")
        self.emit("        return v2_sink_only(r0 ^ 0x55u64);")
        self.emit("    }")
        self.emit("}")
        self.emit("")
        # `with Eff = inout h` combined with `try` + `defer` + `errdefer`
        self.emit("fn v2_with_inout_try(fail: bool, x: u64, inout sink: DirectSink, inout trace: u64) -> Result[u64, SubErr] {")
        self.emit("    defer { trace = mix(trace, 0x4141u64); }")
        self.emit("    errdefer { trace = mix(trace, 0x4242u64); }")
        self.emit("    with FuzzSink = inout sink {")
        self.emit("        defer { trace = mix(trace, 0x4343u64); }")
        self.emit("        errdefer { trace = mix(trace, 0x4444u64); }")
        self.emit("        let _ = v2_sink_only(x);")
        self.emit("        let sv = try sub_step(x as i64, fail);")
        self.emit("        return Ok(v2_sink_only(sv));")
        self.emit("    }")
        self.emit("}")
        self.emit("")
        if use_heap_linear:
            # Option[HeapHandle] helpers for let..else, if let, while let
            self.emit("fn v2_opt_heap_step(inout rem: u32, salt: u64) -> Option[HeapHandle] can(Alloc) {")
            self.emit("    if rem == 0u32 { return None; }")
            self.emit("    rem = rem - 1u32;")
            self.emit("    return Some(alloc_handle((rem as usize) + 3usize, (rem as u8) +% 19u8, salt ^ (rem as u64)));")
            self.emit("}")
            self.emit("")
            self.emit("fn v2_opt_heap_let_else(flag: bool, salt: u64) -> u64 can(Alloc) {")
            self.emit("    let opt_h: Option[HeapHandle] = if flag { Some(alloc_handle(6usize, 43u8, salt)) } else { None };")
            self.emit("    let Some(hh) = move opt_h else {")
            self.emit("        return mix(salt, 0x6789u64);")
            self.emit("    };")
            self.emit("    return free_handle(move hh);")
            self.emit("}")
            self.emit("")

        self.emit(f"fn v2_features_kernel(seed_h: u64) -> u64{can_alloc} {{")
        self.emit("    var acc: u64 = seed_h;")
        self.emit(f"    let outer_clk = ConstClock {{ val: {base_ms}u64 }};")
        self.emit(f"    let inner_clk = ConstClock {{ val: {shadow_ms}u64 }};")
        self.emit("    var dsink = DirectSink { acc: acc };")
        self.emit("    var asink = AuditedSink { acc: acc ^ 0x77u64, audit: 1u64 };")
        self.emit("    // V2-G2 closures (shared, inout, linear once, nested in loops) + V2-G7 effects & shadowing")
        self.emit("    with FuzzClock = outer_clk, FuzzSink = inout dsink {")
        self.emit(f"        let captured_bias: u64 = {bias}u64;")
        self.emit("        acc = mix(acc, v2_hof_read(acc, |x| mix(x, FuzzClock.tick() +% captured_bias)));")
        self.emit("        var mut_sum: u64 = 3u64;")
        self.emit(
            f"        acc = mix(acc, v2_hof_mut({iters}u32, |i| {{ "
            "mut_sum = mut_sum +% (i as u64) +% FuzzClock.tick(); "
            "let inner_v = v2_hof_read(mut_sum, |y| mix(y, v2_eff_leaf(y ^ captured_bias))); "
            "inner_v "
            "}));"
        )
        self.emit("        acc = mix(acc, mut_sum);")
        self.emit("        let once_tok = make_tok(acc, seed_h as i64);")
        self.emit("        acc = mix(acc, v2_hof_once(move || mix(consume_tok(move once_tok), FuzzClock.tick())));")
        # Nested closures (read, mut, linear once) created & called inside a loop capturing outer effects
        self.emit("        var cl_i: u32 = 0u32;")
        self.emit(f"        while cl_i < {iters}u32 {{")
        self.emit("            var cl_acc: u64 = acc ^ (cl_i as u64);")
        self.emit("            let r_val = v2_hof_read(cl_acc, |k| mix(k, FuzzClock.tick() ^ (cl_i as u64)));")
        self.emit("            let m_val = v2_hof_mut(2u32, |j| { cl_acc = mix(cl_acc, (j as u64) +% FuzzSink.push(r_val)); cl_acc });")
        if use_heap_linear:
            self.emit("            let lp_hh = alloc_handle((cl_i as usize) + 3usize, (cl_i as u8) +% 7u8, m_val);")
            self.emit("            acc = mix(acc, v2_hof_once(move || mix(free_handle(move lp_hh), FuzzClock.tick())));")
        else:
            self.emit("            let lp_tok = make_tok(m_val, cl_i as i64);")
            self.emit("            acc = mix(acc, v2_hof_once(move || mix(consume_tok(move lp_tok), FuzzClock.tick())));")
        self.emit("            acc = mix(acc, cl_acc);")
        self.emit("            cl_i = cl_i + 1u32;")
        self.emit("        }")
        self.emit("        // Nested shadowing + lexical capture check")
        self.emit("        with FuzzSink = inout asink {")
        self.emit("            with FuzzClock = inner_clk {")
        self.emit("                acc = mix(acc, FuzzClock.tick());")
        self.emit("                acc = mix(acc, v2_sink_only(acc ^ 0x33u64));")
        self.emit("            }")
        self.emit("            acc = mix(acc, FuzzClock.tick());")
        self.emit("        }")
        self.emit("    }")
        self.emit("    acc = mix(acc, dsink.acc);")
        self.emit("    acc = mix(acc, asink.acc ^ asink.audit);")

        # Randomized `with Eff = inout h` combined with break, continue, return, try, defer, errdefer
        self.emit("    var loop_sink = DirectSink { acc: acc ^ 0xa5a5u64 };")
        self.emit("    var wi: u32 = 0u32;")
        self.emit(f"    while wi < {loop_iters}u32 {{")
        self.emit("        with FuzzSink = inout loop_sink {")
        self.emit("            defer { acc = mix(acc, 0x5100u64 +% (wi as u64)); }")
        self.emit("            acc = mix(acc, v2_sink_only(acc +% (wi as u64)));")
        self.emit(f"            if wi == {cont_at}u32 {{")
        self.emit("                wi = wi + 1u32;")
        self.emit("                continue;")
        self.emit("            }")
        self.emit(f"            if wi == {break_at}u32 {{")
        self.emit("                break;")
        self.emit("            }")
        self.emit("        }")
        self.emit("        acc = mix(acc, loop_sink.acc);")
        self.emit("        wi = wi + 1u32;")
        self.emit("    }")
        self.emit("    acc = mix(acc, loop_sink.acc);")
        self.emit("    var wi_trace: u64 = acc ^ 0x1111u64;")
        self.emit("    acc = mix(acc, v2_with_inout_early_ret(true, acc, inout loop_sink, inout wi_trace));")
        self.emit("    acc = mix(acc, loop_sink.acc ^ wi_trace);")
        self.emit("    acc = mix(acc, v2_with_inout_early_ret(false, acc, inout loop_sink, inout wi_trace));")
        self.emit("    acc = mix(acc, loop_sink.acc ^ wi_trace);")
        self.emit("    match v2_with_inout_try(false, acc, inout loop_sink, inout wi_trace) {")
        self.emit("        Ok(v) => { acc = mix(acc, v); },")
        self.emit("        Err(_) => { acc = mix(acc, 0x5201u64); },")
        self.emit("    }")
        self.emit("    acc = mix(acc, loop_sink.acc ^ wi_trace);")
        self.emit("    match v2_with_inout_try(true, acc, inout loop_sink, inout wi_trace) {")
        self.emit("        Ok(v) => { acc = mix(acc, v); },")
        self.emit("        Err(SubErr.Neg(n)) => { acc = mix(acc, (n as u64) ^ 0x5202u64); },")
        self.emit("        Err(SubErr.Limit) => { acc = mix(acc, 0x5203u64); },")
        self.emit("    }")
        self.emit("    acc = mix(acc, loop_sink.acc ^ wi_trace);")

        self.emit("    // V2-G3 if let / while let / let-else / ?? / fmt_into")
        self.emit("    acc = mix(acc, v2_let_else_helper(true, acc));")
        self.emit("    acc = mix(acc, v2_let_else_helper(false, acc));")
        self.emit(f"    var rem: u32 = {iters}u32;")
        self.emit("    while let Some(v) = v2_opt_step(inout rem) {")
        self.emit("        let opt2: Option[u64] = if (v & 1u64) == 0u64 { Some(v *% 3u64) } else { None };")
        self.emit("        let picked = opt2 ?? (v +% 5u64);")
        self.emit("        if let Some(v2) = opt2 { acc = mix(acc, v2); }")
        self.emit("        acc = mix(acc, picked);")
        self.emit("    }")
        if use_heap_linear:
            # Option[HeapHandle] through let..else, if let, and while let
            self.emit("    acc = mix(acc, v2_opt_heap_let_else(true, acc));")
            self.emit("    acc = mix(acc, v2_opt_heap_let_else(false, acc));")
            self.emit("    let opt_if_h: Option[HeapHandle] = if (acc & 1u64) == 0u64 { Some(alloc_handle(5usize, 29u8, acc)) } else { None };")
            self.emit("    if let Some(hh) = move opt_if_h {")
            self.emit("        acc = mix(acc, free_handle(move hh));")
            self.emit("    } else {")
            self.emit("        acc = mix(acc, 0x6001u64);")
            self.emit("    }")
            self.emit(f"    var hrem: u32 = {rng.randint(2, 3)}u32;")
            self.emit("    while let Some(hh) = v2_opt_heap_step(inout hrem, acc) {")
            self.emit("        acc = mix(acc, free_handle(move hh));")
            self.emit("    }")
        self.emit("    var fw = FixedWriter[64].new();")
        self.emit("    fmt_into(inout fw, \"h={x} b={}\", acc & 0xffffu64, (acc & 1u64) == 0u64);")
        self.emit("    for fi in 0usize..fw.len {")
        self.emit("        acc = mix(acc, fw.bytes[fi] as u64);")
        self.emit("    }")
        self.emit("    return acc;")
        self.emit("}")
        self.emit("")

    def emit_systems_and_comptime_kernel(self, use_heap_linear: bool) -> None:
        rng = self.rng
        ct_a = rng.randint(2, 5)
        ct_b = rng.randint(1, 4)
        ct_mode = rng.randrange(2)
        rot_k8 = rng.choice([0, 1, 3, 5, 7, 8, 11])
        rot_k16 = rng.choice([0, 1, 4, 9, 15, 16, 21])
        rot_k32 = rng.choice([0, 1, 7, 17, 31, 32, 45])
        rot_k64 = rng.choice([0, 1, 13, 37, 63, 64, 79])
        rec_id = rng.randint(1, 50000)
        rec_delta = rng.randint(-20000, 20000)
        rec_active = "true" if rng.random() < 0.5 else "false"
        mode_choice = rng.randrange(3)
        if mode_choice == 0:
            mode_expr = "FuzzMode.Off"
        elif mode_choice == 1:
            mode_expr = f"FuzzMode.Scale({rng.randint(1, 60000)}u16)"
        else:
            mode_expr = f"FuzzMode.Pair({rng.randint(1, 99999)}u32, {rng.randint(-5000, 5000)}i32)"
        opt_expr = f"Some({rng.randint(1, 9999)}u32)" if rng.random() < 0.5 else "None"

        self.emit("// --- Comptime, @derive(Json, Debug, Eq, Clone), Atomics/Sync, Narrow Rotates, BE Endian, f64, Layout ---")
        self.emit("comptime fn ct_buf_len(a: usize, b: usize) -> usize {")
        self.emit("    var acc: usize = a;")
        self.emit("    var i: usize = 0usize;")
        self.emit("    while i < b {")
        self.emit("        acc = acc + 1usize;")
        self.emit("        i = i + 1usize;")
        self.emit("    }")
        self.emit("    return acc;")
        self.emit("}")
        self.emit("")
        self.emit(f"const CT_ARR_LEN: usize = ct_buf_len({ct_a}usize, {ct_b}usize);")
        self.emit(f"const CT_MODE: u32 = {ct_mode}u32;")
        self.emit("")
        self.emit("@derive(std.json.Json, std.fmt.Debug, Eq, Clone)")
        self.emit("enum FuzzMode {")
        self.emit("    Off,")
        self.emit("    Scale(u16),")
        self.emit("    Pair(u32, i32),")
        self.emit("}")
        self.emit("")
        self.emit("@derive(std.json.Json, std.fmt.Debug, Eq, Clone)")
        self.emit("struct FuzzRecord {")
        self.emit("    @json(rename = \"recId\")")
        self.emit("    id: u32,")
        self.emit("    active: bool,")
        self.emit("    delta: i32,")
        self.emit("    mode: FuzzMode,")
        self.emit("    opt: Option[u32],")
        self.emit("}")
        self.emit("")
        self.emit("@repr(C)")
        self.emit("@align(16)")
        self.emit("struct AlignedFrame {")
        self.emit("    tag: u16,")
        self.emit("    count: u32,")
        self.emit("    payload: u64,")
        self.emit("    tail: u8,")
        self.emit("}")
        self.emit("")
        self.emit("fn systems_comptime_kernel(seed_h: u64) -> u64 can(Alloc) {")
        self.emit("    var acc: u64 = seed_h;")
        self.emit("")
        self.emit("    // 1. comptime fn + comptime if driving array size and branch selection")
        self.emit("    var ct_arr: [u32; CT_ARR_LEN] = [0u32; CT_ARR_LEN];")
        self.emit("    for ci in 0usize..CT_ARR_LEN {")
        self.emit("        comptime if CT_MODE == 0u32 {")
        self.emit("            ct_arr[ci] = ((acc as u32) +% ((ci as u32) *% 17u32)) ^ 0x5au32;")
        self.emit("        } else {")
        self.emit("            ct_arr[ci] = ((acc as u32) -% ((ci as u32) *% 31u32)) ^ 0xa5u32;")
        self.emit("        }")
        self.emit("        acc = mix(acc, ct_arr[ci] as u64);")
        self.emit("    }")
        self.emit("")
        self.emit("    // 2. @derive(Json, Debug, Eq, Clone) roundtrip + fmt_into")
        self.emit(
            f"    let rec = FuzzRecord {{ id: {rec_id}u32, active: {rec_active}, "
            f"delta: {rec_delta}i32, mode: {mode_expr}, opt: {opt_expr} }};"
        )
        self.emit("    let rec_clone = rec.clone();")
        self.emit("    if rec == rec_clone && rec.eq(rec_clone) { acc = mix(acc, 0x7101u64); }")
        self.emit("    var jbuf = StrBuf.new();")
        self.emit("    defer (move jbuf).free();")
        self.emit("    match rec.to_json(inout jbuf) {")
        self.emit("        Ok(_) => {")
        self.emit("            let jb = jbuf.as_slice();")
        self.emit("            for ji in 0usize..jb.len() { acc = mix(acc, jb[ji] as u64); }")
        self.emit("            match FuzzRecord.from_json(jb) {")
        self.emit("                Ok(parsed) => {")
        self.emit("                    if parsed == rec { acc = mix(acc, 0x7102u64); }")
        self.emit("                    acc = mix(acc, parsed.id as u64);")
        self.emit("                    acc = mix(acc, parsed.delta as u64);")
        self.emit("                },")
        self.emit("                Err(_) => { acc = mix(acc, 0x71ffu64); },")
        self.emit("            }")
        self.emit("        },")
        self.emit("        Err(_) => { acc = mix(acc, 0x71feu64); },")
        self.emit("    }")
        self.emit("    var dbuf = StrBuf.new();")
        self.emit("    defer (move dbuf).free();")
        self.emit("    match rec_clone.debug(inout dbuf) {")
        self.emit("        Ok(_) => {")
        self.emit("            let db = dbuf.as_slice();")
        self.emit("            for di in 0usize..db.len() { acc = mix(acc, db[di] as u64); }")
        self.emit("        },")
        self.emit("        Err(_) => { acc = mix(acc, 0x72ffu64); },")
        self.emit("    }")
        self.emit("")
        self.emit("    // 3. Single-threaded Atomics (AtomicU64, AtomicBool, fence) + SpinMutex.with + OnceLock")
        self.emit("    let au = AtomicU64.new(acc);")
        self.emit("    let prev_add = au.fetch_add(13u64, Ordering.AcqRel);")
        self.emit("    let prev_swp = au.swap(prev_add ^ 0x99u64, Ordering.SeqCst);")
        self.emit("    atomic_fence(Ordering.SeqCst);")
        self.emit("    match au.compare_exchange(prev_add ^ 0x99u64, prev_swp +% 7u64, Ordering.AcqRel, Ordering.Acquire) {")
        self.emit("        Ok(v) => { acc = mix(acc, v ^ 0x8101u64); },")
        self.emit("        Err(v) => { acc = mix(acc, v ^ 0x8102u64); },")
        self.emit("    }")
        self.emit("    match au.compare_exchange(0u64, 1u64, Ordering.Acquire, Ordering.Relaxed) {")
        self.emit("        Ok(v) => { acc = mix(acc, v ^ 0x8103u64); },")
        self.emit("        Err(v) => { acc = mix(acc, v ^ 0x8104u64); },")
        self.emit("    }")
        self.emit("    au.store(au.load(Ordering.Acquire) ^ 0x55u64, Ordering.Release);")
        self.emit("    acc = mix(acc, au.load(Ordering.SeqCst));")
        self.emit("    let ab = AtomicBool.new(false);")
        self.emit("    let old_b = ab.swap(true, Ordering.AcqRel);")
        self.emit("    if !old_b && ab.load(Ordering.Acquire) { acc = mix(acc, 0x8201u64); }")
        self.emit("    match ab.compare_exchange(true, false, Ordering.AcqRel, Ordering.Relaxed) {")
        self.emit("        Ok(_) => { acc = mix(acc, 0x8202u64); },")
        self.emit("        Err(_) => { acc = mix(acc, 0x8203u64); },")
        self.emit("    }")
        self.emit("    let sm = SpinMutex[u64].new(acc);")
        self.emit("    let sm_res = sm.with[u64](|inout v| { v = mix(v, 0x8301u64); return v; });")
        self.emit("    acc = mix(acc, sm_res);")
        self.emit("    let once = OnceLock[u64].new();")
        self.emit("    if match once.get() { None => true, Some(_) => false } { acc = mix(acc, 0x8401u64); }")
        self.emit("    if once.set(acc ^ 0x1234u64) { acc = mix(acc, 0x8402u64); }")
        self.emit("    if !once.set(0u64) { acc = mix(acc, 0x8403u64); }")
        self.emit("    if let Some(ov) = once.get() { acc = mix(acc, ov); }")
        self.emit("")
        self.emit("    // 4. Signed narrow rotate_left / rotate_right (i8/i16/i32/i64)")
        self.emit(f"    let r_i8: i8 = {lit('i8', rand_int_val(rng, 'i8'))};")
        self.emit(f"    let r_i16: i16 = {lit('i16', rand_int_val(rng, 'i16'))};")
        self.emit(f"    let r_i32: i32 = {lit('i32', rand_int_val(rng, 'i32'))};")
        self.emit(f"    let r_i64: i64 = {lit('i64', rand_int_val(rng, 'i64'))};")
        self.emit(f"    acc = mix(acc, (rotate_left(r_i8, {rot_k8}u32) as i64) as u64);")
        self.emit(f"    acc = mix(acc, (rotate_right(r_i8, {rot_k8}u32) as i64) as u64);")
        self.emit(f"    acc = mix(acc, (rotate_left(r_i16, {rot_k16}u32) as i64) as u64);")
        self.emit(f"    acc = mix(acc, (rotate_right(r_i16, {rot_k16}u32) as i64) as u64);")
        self.emit(f"    acc = mix(acc, (rotate_left(r_i32, {rot_k32}u32) as i64) as u64);")
        self.emit(f"    acc = mix(acc, (rotate_right(r_i32, {rot_k32}u32) as i64) as u64);")
        self.emit(f"    acc = mix(acc, rotate_left(r_i64, {rot_k64}u32) as u64);")
        self.emit(f"    acc = mix(acc, rotate_right(r_i64, {rot_k64}u32) as u64);")
        self.emit("")
        self.emit("    // 5. Big-endian read_u*_be / write_u*_be roundtrip")
        self.emit("    var be_buf: [u8; 16] = [0u8; 16];")
        self.emit("    var be_ms = as_mut_slice(inout be_buf);")
        self.emit("    write_u16_be(inout be_ms, 0usize, acc as u16);")
        self.emit("    write_u32_be(inout be_ms, 2usize, (acc >> 16u32) as u32);")
        self.emit("    write_u64_be(inout be_ms, 6usize, acc ^ 0xf0e1d2c3b4a59687u64);")
        self.emit("    let be_ro = as_slice(be_ms);")
        self.emit("    acc = mix(acc, read_u16_be(be_ro, 0usize) as u64);")
        self.emit("    acc = mix(acc, read_u32_be(be_ro, 2usize) as u64);")
        self.emit("    acc = mix(acc, read_u64_be(be_ro, 6usize));")
        self.emit("")
        self.emit("    // 6. Safe exact finite f64 dyadic arithmetic (zero rounding/FMA drift)")
        self.emit("    let fa: f64 = ((acc & 2047u64) as f64) - 1024.0f64;")
        self.emit("    let fb: f64 = (((acc >> 11u32) & 511u64) as f64) * 0.5f64 + 1.25f64;")
        self.emit("    let fc: f64 = (fa * 0.5f64 + fb) * 4.0f64 - 3.0f64;")
        self.emit("    let fd: f64 = if fc >= 0.0f64 { fc / 2.0f64 + 1.0f64 } else { (0.0f64 - fc) / 2.0f64 };")
        self.emit("    acc = mix(acc, (fd as i64) as u64);")
        self.emit("")
        self.emit("    // 7. @repr(C) + @align(16) layout intrinsics (size_of / align_of / offset_of)")
        self.emit("    acc = mix(acc, size_of[AlignedFrame]() as u64);")
        self.emit("    acc = mix(acc, align_of[AlignedFrame]() as u64);")
        self.emit("    acc = mix(acc, offset_of[AlignedFrame, count]() as u64);")
        self.emit("    acc = mix(acc, offset_of[AlignedFrame, payload]() as u64);")
        self.emit("    acc = mix(acc, offset_of[AlignedFrame, tail]() as u64);")
        self.emit("")
        # 8. std.float + StrBuf direct fmt_into + JsonWriter/JsonDoc + LinearStrMap/StrSet/LinearVec + URL/DateTime
        flt_samples = [
            "0.1", "0.3", "0.8571428571428571", "1.2345678901234567",
            "5e-324", "2.2250738585072014e-308", "1.7976931348623157e308",
            "-42.5", "1e-7", "9007199254740993.5",
        ]
        f_lit = rng.choice(flt_samples)
        unix_ts = rng.choice([0, 1709210096, 1796931000, -86400, 4102444799, rng.randint(0, 2500000000)])
        self.emit("    // 8. Pure stdlib 4-way parity (float, fmt_into StrBuf, JsonWriter/JsonDoc, LinearStrMap, URL, DateTime)")
        self.emit(f"    let pf = match parse_f64(\"{f_lit}\") {{ Some(v) => v, None => 0.0f64 }};")
        self.emit("    acc = mix(acc, f64_to_bits(pf));")
        self.emit("    var fmt_sb = StrBuf.new();")
        self.emit("    defer (move fmt_sb).free();")
        self.emit("    fmt_into(inout fmt_sb, \"p={} h={x} b={}\", pf, acc & 0xffffu64, (acc & 1u64) == 0u64);")
        self.emit("    for fb in fmt_sb.as_slice() { acc = mix(acc, fb as u64); }")
        self.emit("    var jw = JsonWriter.new();")
        self.emit("    jw.object(|inout o| {")
        self.emit("        o.field_str(\"k\", fmt_sb.as_slice());")
        self.emit("        o.field_f64(\"v\", pf);")
        self.emit("        o.field_u64(\"n\", acc & 1023u64);")
        self.emit("        o.field_array(\"a\", |inout a| { a.elem_i64(-7i64); a.elem_f64(0.3f64); });")
        self.emit("    });")
        self.emit("    if let Ok(jtxt) = (move jw).finish() {")
        self.emit("        defer (move jtxt).free();")
        self.emit("        if let Ok(jdoc) = JsonDoc.parse(jtxt.as_slice()) {")
        self.emit("            defer (move jdoc).free();")
        self.emit("            let jroot = jdoc.root();")
        self.emit("            if let Some(jf) = jdoc.obj_get_f64(jroot, \"v\") { acc = mix(acc, f64_to_bits(jf)); }")
        self.emit("            jdoc.for_each_field(jroot, |fk, _fv| { acc = mix(acc, slice_len(fk) as u64); });")
        self.emit("        }")
        self.emit("    }")
        self.emit("    var lm = LinearStrMap[StrBuf].new();")
        self.emit("    if let Ok(lv_s) = StrBuf.from_slice(fmt_sb.as_slice()) {")
        self.emit("        match lm.insert(\"slot\", move lv_s) {")
        self.emit("            Ok(Some(old)) => (move old).free(),")
        self.emit("            Ok(None) => {},")
        self.emit("            Err(ret) => (move ret).free(),")
        self.emit("        }")
        self.emit("    }")
        self.emit("    let _ = lm.with_val(\"slot\", |sv| { acc = mix(acc, sv.len() as u64); });")
        self.emit("    (move lm).free_with(|own item| { (move item).free(); });")
        self.emit("    var ss = StrSet.new();")
        self.emit("    let _ = ss.insert(\"alpha\"); let _ = ss.insert(\"beta\");")
        self.emit("    if ss.contains(\"alpha\") { acc = mix(acc, ss.len() as u64); }")
        self.emit("    (move ss).free();")
        self.emit("    var lv_vec = LinearVec[StrBuf].new();")
        self.emit("    if let Ok(item_s) = StrBuf.from_slice(\"lin_item\") {")
        self.emit("        match lv_vec.push(move item_s) { Ok(_) => {}, Err(r) => (move r).free() }")
        self.emit("    }")
        self.emit("    acc = mix(acc, lv_vec.len() as u64);")
        self.emit("    (move lv_vec).free_with(|own it| { (move it).free(); });")
        self.emit("    var uenc = StrBuf.new(); defer (move uenc).free();")
        self.emit("    let _ = percent_encode(\"a b/c+d\", inout uenc);")
        self.emit("    var udec = StrBuf.new(); defer (move udec).free();")
        self.emit("    let _ = percent_decode(uenc.as_slice(), inout udec);")
        self.emit("    for ub in udec.as_slice() { acc = mix(acc, ub as u64); }")
        self.emit("    let raw_u = \"https://host.local:8443/p?x=1&y=2\";")
        self.emit("    if let Some(up) = parse_url(raw_u) { acc = mix(acc, up.effective_port(raw_u) as u64); }")
        self.emit(f"    let dt = DateTime.from_unix_secs({unix_ts}i64);")
        self.emit("    var dts = StrBuf.new(); defer (move dts).free();")
        self.emit("    let _ = dt.format_iso8601(inout dts);")
        self.emit("    for db in dts.as_slice() { acc = mix(acc, db as u64); }")
        self.emit("    if let Some(pi) = parse_i64(slice_trim(\"  -12345  \")) { acc = mix(acc, pi as u64); }")
        self.emit("    if let Some(pu) = parse_u64(\"98765\") { acc = mix(acc, pu); }")
        self.emit("    slice_split(\"x:yy:zzz\", ':', |part| { acc = mix(acc, slice_len(part) as u64); });")
        self.emit("    return acc;")
        self.emit("}")
        self.emit("")


def generate_program(seed: int) -> str:
    return DerpGenerator(seed).generate()


def main() -> int:
    parser = argparse.ArgumentParser(description="Deterministic valid DerpLang program generator")
    parser.add_argument("--seed", type=int, required=True, help="Deterministic PRNG seed")
    parser.add_argument("-o", "--output", type=str, default=None, help="Output .derp file (default: stdout)")
    args = parser.parse_args()

    src = generate_program(args.seed)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as f:
            f.write(src)
    else:
        sys.stdout.write(src)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
