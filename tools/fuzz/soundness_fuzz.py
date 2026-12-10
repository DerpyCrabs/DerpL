#!/usr/bin/env python3
"""Adversarial Soundness Mutator for DerpLang (G4).

Takes valid randomized DerpLang programs (generated via `gen.py`) and applies
targeted adversarial mutations across 16 soundness families:
  1. drop_move                - remove `move` at a linear call-site/destructuring
  2. double_move_linear       - consume a heap-backed linear value twice (DL3102)
  3. double_move_loop_linear  - drop re-init of a heap-backed linear local in a loop (DL3102)
  4. skip_linear_branch       - skip consuming a heap-backed linear value on one branch (DL3101/DL3103)
  5. dup_inout_arg            - duplicate an `inout` arg or overlap parent/field (DL3002)
  6. smuggle_slice_struct     - smuggle a `Slice[T]` / `MutSlice[T]` into a struct/enum field (DL2005)
  7. smuggle_slice_return     - return a `Slice[T]` / `MutSlice[T]` from a local or `own` param (DL2005)
  8. smuggle_scoped_guard     - return or store a `@scoped_guard` escaping its lock (DL2005)
  9. smuggle_dyn_interface    - store or return a `dyn Interface` view (DL2005)
 10. swap_lock_level_fnptr    - bypass `LockLevel <= N` via fn ptr coercion or inverted lock_scope (DL4005)
 11. mutate_slice_root        - mutate/move backing array while a Slice is still live (DL3002)
 12. mutate_const_slice       - write through read-only Slice or immutable `let` (DL3003)
 13. uninit_branch_read       - read a `var` initialized on only one branch (DL3001)
 14. short_circuit_linear     - move a heap-backed linear value on RHS of `&&`/`||` (DL3103)
 15. loop_errdefer_outer_lin  - attach `errdefer` in loop consuming outer linear value (DL3104)
 16. oob_slice_access         - mutate slice/array index or subslice range out-of-bounds (runtime trap check)

Soundness Invariant:
  - If `derpc check` rejects the mutated program (rc != 0), `derpc` itself must
    not crash (no signal/sanitizer error) -> SAFE (statically rejected).
  - If `derpc check` ACCEPTS the mutated program (rc == 0), then executing it
    under BOTH `derpc miri` (PATH="") AND `clang -O0 -fsanitize=address,undefined,leak`:
      * MUST compile cleanly with `clang` (no invalid C leaked past `derpc check`),
      * MUST NOT trigger any ASan/LSan/UBSan error,
      * MUST NOT trigger any memory-safety/aliasing/leak/UAF/double-free MIRI-UB,
      * If `miri` hits a checked runtime trap (OOB index/slice, div0, overshift),
        the C23 binary MUST ALSO trap cleanly via `derplang trap:` (0 ASan/UBSan errors),
      * If both exit 0, stdout checksums MUST match identically.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import random
import re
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
import gen  # noqa: E402

C_SAN_FLAGS = [
    "clang",
    diff_fuzz.CLANG_STD_FLAG,
    "-O0",
    "-fwrapv",
    "-fno-strict-aliasing",
    "-fsanitize=address,undefined,leak",
    "-fno-sanitize-recover=all",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-Wno-unused-parameter",
    "-Wno-unused-variable",
    "-Wno-unused-function",
]

ASAN_UBSAN_MARKERS = (
    "AddressSanitizer",
    "LeakSanitizer",
    "UndefinedBehaviorSanitizer",
    "runtime error:",
    "SUMMARY: Sanitizer",
)

# Checked runtime traps where safe DerpLang promises a deterministic dl_trap abort
# rather than UB. On these, BOTH miri and C23 must trap cleanly.
MIRI_CHECKED_TRAPS = (
    "MIRI-UB: out-of-bounds index",
    "MIRI-UB: out-of-bounds slice",
    "MIRI-UB: division by zero",
    "MIRI-UB: signed division overflow",
    "MIRI-UB: shift count out of range",
    "MIRI-UB: float cast out of range",
)
# Endian read/write OOB in miri emits exact line "MIRI-UB: out-of-bounds"
# (distinct from unchecked raw pointer "MIRI-UB: out-of-bounds pointer").
MIRI_EXACT_CHECKED_TRAPS = (
    "MIRI-UB: out-of-bounds",
)


@dataclass
class MutationOutcome:
    seed: int
    mutation: str
    status: str  # "rejected", "valid_safe", "trapped_safe", "ESCAPE"
    reason: str
    report: str
    source: str


# ----------------------------------------------------------------------
# Helpers to inject/mutate into generated valid programs
# ----------------------------------------------------------------------
def ensure_import(src: str, imp_line: str) -> str:
    if imp_line in src:
        return src
    lines = src.splitlines()
    # Insert right after header comment
    insert_at = 1 if lines and lines[0].startswith("//") else 0
    lines.insert(insert_at, imp_line)
    return "\n".join(lines) + "\n"


def ensure_heap_handle(src: str) -> str:
    """Guarantee the program imports alloc_bytes/free_bytes and has HeapHandle + can(Alloc) on main."""
    if "linear struct HeapHandle" in src:
        return src
    src = ensure_import(src, "import std.mem.{alloc_bytes, free_bytes};")
    helper = (
        "\nlinear struct HeapHandle {\n"
        "    ptr: *mut u8,\n"
        "    len: usize,\n"
        "    salt: u64,\n"
        "}\n"
        "fn alloc_handle(len: usize, fill: u8, salt: u64) -> HeapHandle can(Alloc) {\n"
        "    let p = alloc_bytes(len);\n"
        "    var i: usize = 0usize;\n"
        "    while i < len {\n"
        "        trust(RawPtr) { *ptr_add(p, i) = fill +% (i as u8); }\n"
        "        i = i + 1usize;\n"
        "    }\n"
        "    return HeapHandle { ptr: p, len: len, salt: salt };\n"
        "}\n"
        "fn free_handle(own h: HeapHandle) -> u64 can(Alloc) {\n"
        "    let HeapHandle { ptr, len, salt } = move h;\n"
        "    var acc: u64 = salt;\n"
        "    var i: usize = 0usize;\n"
        "    while i < len {\n"
        "        let b = trust(RawPtr) { *ptr_add(ptr, i) };\n"
        "        acc = mix(acc, b as u64);\n"
        "        i = i + 1usize;\n"
        "    }\n"
        "    free_bytes(ptr);\n"
        "    return acc;\n"
        "}\n"
    )
    if "fn main() -> i32 can(Alloc, Block) {" in src:
        src = src.replace("fn main() -> i32 can(Alloc, Block) {", helper + "\nfn main() -> i32 can(Alloc, Block) {", 1)
    elif "fn main() -> i32 can(Block) {" in src:
        src = src.replace("fn main() -> i32 can(Block) {", helper + "\nfn main() -> i32 can(Alloc, Block) {", 1)
    elif "fn main() -> i32 can(Alloc) {" in src:
        src = src.replace("fn main() -> i32 can(Alloc) {", helper + "\nfn main() -> i32 can(Alloc, Block) {", 1)
    else:
        src = src.replace("fn main() -> i32 {", helper + "\nfn main() -> i32 can(Alloc, Block) {", 1)
    return src


def ensure_heap_box(src: str) -> str:
    """Guarantee HeapHandle + HeapBox + alloc_heap_box/free_heap_box exist in src."""
    src = ensure_heap_handle(src)
    if "linear struct HeapBox" in src:
        return src
    helper = (
        "\nlinear struct HeapBox {\n"
        "    a: HeapHandle,\n"
        "    b: HeapHandle,\n"
        "    tag: u64,\n"
        "}\n"
        "fn alloc_heap_box(len: usize, fill: u8, salt: u64) -> HeapBox can(Alloc) {\n"
        "    return HeapBox {\n"
        "        a: alloc_handle(len, fill, salt),\n"
        "        b: alloc_handle(len + 1usize, fill +% 3u8, salt ^ 0x99u64),\n"
        "        tag: salt +% 11u64,\n"
        "    };\n"
        "}\n"
        "fn free_heap_box(own hb: HeapBox) -> u64 can(Alloc) {\n"
        "    let HeapBox { a, b, tag } = move hb;\n"
        "    let ca = free_handle(move a);\n"
        "    let cb = free_handle(move b);\n"
        "    return mix(mix(ca, cb), tag);\n"
        "}\n"
    )
    return inject_before_main(src, helper)


def inject_before_print(src: str, snippet: str) -> str:
    marker = "    print_u64(h);"
    if marker in src:
        return src.replace(marker, snippet + "\n" + marker, 1)
    return src


def inject_before_main(src: str, decl: str) -> str:
    idx = src.find("fn main()")
    if idx == -1:
        return src + "\n" + decl + "\n"
    return src[:idx] + decl + "\n\n" + src[idx:]


# ----------------------------------------------------------------------
# Structural AST/Source Adversarial Mutation Operators (V2-G5)
# ----------------------------------------------------------------------
def mut_drop_move(src: str, rng: random.Random) -> str:
    # Structurally find ALL `move <ident>` sites across the generated program and drop one at random
    matches = list(re.finditer(r"\bmove\s+([A-Za-z_]\w*)\b", src))
    if matches:
        m = rng.choice(matches)
        return src[: m.start()] + m.group(1) + src[m.end() :]
    return src


def mut_partial_linear_move(src: str, rng: random.Random) -> str:
    # Structurally mutate an existing `free_heap_box(move <hb>)` (or `consume_lin_box(move <lb>)`)
    # in the generated program to partially move `<hb>.a` before consuming `<hb>`.
    # Uses heap-backed `HeapBox` so disabling partial-linear-move check triggers REAL double-free
    # in BOTH `derpc miri` and ASan!
    src = ensure_heap_box(src)
    hb_matches = list(
        re.finditer(
            r"(?m)^([ \t]*)(h|acc)\s*=\s*mix\(\2,\s*free_heap_box\(move\s+([A-Za-z_]\w*)\)\);",
            src,
        )
    )
    if hb_matches:
        m = rng.choice(hb_matches)
        indent, acc_var, hb_var = m.group(1), m.group(2), m.group(3)
        fld = rng.choice(["a", "b"])
        inject = f"{indent}{acc_var} = mix({acc_var}, free_handle(move {hb_var}.{fld}));\n"
        return src[: m.start()] + inject + src[m.start() :]
    # Fallback when seed had use_heap_linear == False: inject HeapBox partial move in main
    sz = rng.randint(4, 12)
    fld = rng.choice(["a", "b"])
    snip = (
        f"    let pm_hb = alloc_heap_box({sz}usize, 55u8, h);\n"
        f"    h = mix(h, free_handle(move pm_hb.{fld}));\n"
        "    h = mix(h, free_heap_box(move pm_hb));"
    )
    return inject_before_print(src, snip)


def mut_overwrite_linear_field(src: str, rng: random.Random) -> str:
    # Structurally mutate an existing `HeapBox` binding in the generated program to overwrite
    # a live linear field (`hb.a = alloc_handle(...)`) without consuming the old handle first
    # -> real memory leak under LSan/MIRI if check_partial_linear_overwrite is missed!
    src = ensure_heap_box(src)
    hb_decls = list(
        re.finditer(
            r"(?m)^([ \t]*)(let|var)\s+([A-Za-z_]\w*)\s*=\s*alloc_heap_box\(([^;]+)\);",
            src,
        )
    )
    if hb_decls:
        m = rng.choice(hb_decls)
        indent, _, hb_var, args_s = m.group(1), m.group(2), m.group(3), m.group(4)
        fld = rng.choice(["a", "b"])
        acc_var = "acc" if "acc" in args_s else "h"
        replacement = (
            f"{indent}var {hb_var} = alloc_heap_box({args_s});\n"
            f"{indent}{hb_var}.{fld} = alloc_handle(4usize, 77u8, {acc_var});"
        )
        return src[: m.start()] + replacement + src[m.end() :]
    sz = rng.randint(4, 12)
    fld = rng.choice(["a", "b"])
    snip = (
        f"    var ow_hb = alloc_heap_box({sz}usize, 51u8, h);\n"
        f"    ow_hb.{fld} = alloc_handle({sz}usize, 52u8, h ^ 3u64);\n"
        "    h = mix(h, free_heap_box(move ow_hb));"
    )
    return inject_before_print(src, snip)


def mut_slice_reassign_alias(src: str, rng: random.Random) -> str:
    # Structurally locate a `Slice` or `MutSlice` reassignment (`sl = as_slice(target)` or
    # `ms = as_mut_slice(inout target)`) in the generated program and mutate `target` while
    # the reassigned slice is still live!
    variant = rng.randrange(2)
    if variant == 0:
        matches = list(
            re.finditer(
                r"(?m)^([ \t]*)([A-Za-z_]\w*)\s*=\s*as_slice\(([A-Za-z_]\w*)\);",
                src,
            )
        )
        if matches:
            m = rng.choice(matches)
            indent, sl_var, arr_var = m.group(1), m.group(2), m.group(3)
            inject = f"{m.group(0)}\n{indent}{arr_var}[0usize] = {arr_var}[0usize] +% 99u32;"
            return src[: m.start()] + inject + src[m.end() :]
    matches = list(
        re.finditer(
            r"(?m)^([ \t]*)([A-Za-z_]\w*)\s*=\s*as_mut_slice\(inout\s+([A-Za-z_]\w*)\);",
            src,
        )
    )
    if matches:
        m = rng.choice(matches)
        indent, ms_var, arr_var = m.group(1), m.group(2), m.group(3)
        inject = f"{m.group(0)}\n{indent}{arr_var}[0usize] = {arr_var}[0usize] +% 88u32;"
        return src[: m.start()] + inject + src[m.end() :]
    # Fallback
    snip = (
        "    var sr_s = as_slice(arr);\n"
        "    sr_s = as_slice(arr2);\n"
        "    arr2[0usize] = 77u32;\n"
        "    h = mix(h, sr_s[0usize] as u64);"
    )
    return inject_before_print(src, snip)


def mut_subscript_linear_steal(src: str, rng: random.Random) -> str:
    # Attempt to steal/copy a non-Copy/linear field out of a read-only subscript projection,
    # or mutate through a read-only subscript projection on SubTable.
    variant = rng.randrange(2)
    if variant == 0:
        src = ensure_heap_box(src)
        decl = (
            "linear struct SubHeapHolder {\n"
            "    box0: HeapBox,\n"
            "}\n"
            "impl SubHeapHolder {\n"
            "    pub subscript get_box(self, idx: usize) -> HeapBox requires(idx == 0usize) {\n"
            "        yield self.box0;\n"
            "    }\n"
            "}\n"
            "fn steal_from_ro_sub(sh: SubHeapHolder) -> HeapHandle can(Alloc) {\n"
            "    let stolen = sh.get_box[0usize].a;\n"
            "    return move stolen;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            "    let sh_h = SubHeapHolder { box0: alloc_heap_box(4usize, 19u8, h) };\n"
            "    let st_h = steal_from_ro_sub(sh_h);\n"
            "    h = mix(h, free_handle(move st_h));\n"
            "    let SubHeapHolder { box0: sh_b0 } = move sh_h;\n"
            "    h = mix(h, free_heap_box(move sh_b0));"
        )
        return inject_before_print(src, snip)
    # Mutate through read-only `SubTable.at` (by taking immutable `let ro_tbl`)
    snip = (
        "    let ro_tbl = SubTable.make(twin.left);\n"
        "    ro_tbl.at[0usize] = 42i64;\n"
        "    h = mix(h, ro_tbl.at[0usize] as u64);"
    )
    return inject_before_print(src, snip)


def mut_try_temp_subscript_defer(src: str, rng: random.Random) -> str:
    # Structurally mutate `run_sub_try` with statically-illegal `inout` subscript attacks inside `try`:
    # variant 0: taking `inout` subscript on an immutable `let` SubTable inside `try` (DL3003)
    # variant 1: aliasing two `inout` subscripts on the same `SubTable` in a `try` call (DL3002)
    variant = rng.randrange(2)
    if variant == 0 and "let r = try sub_try_step(fail, inout tbl.at[idx]);" in src:
        return src.replace(
            "let r = try sub_try_step(fail, inout tbl.at[idx]);",
            "let ro_sub_tbl = SubTable.make(idx as i64);\n    let r = try sub_try_step(fail, inout ro_sub_tbl.at[idx]);",
            1,
        )
    # Aliasing two `inout` subscripts on the same `SubTable` in a `try` call
    decl = (
        "fn sub_try_pair(fail: bool, inout a: i64, inout b: i64) -> Result[i64, SubErr] {\n"
        "    a = a +% 1i64;\n"
        "    b = b +% 2i64;\n"
        "    if fail { return Err(SubErr.Limit); }\n"
        "    return Ok(a +% b);\n"
        "}\n"
        "fn bad_try_alias_sub(fail: bool, inout tbl: SubTable) -> Result[i64, SubErr] {\n"
        "    let v = try sub_try_pair(fail, inout tbl.at[0usize], inout tbl.at[0usize]);\n"
        "    return Ok(v);\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        "    match bad_try_alias_sub(false, inout sub_tbl) {\n"
        "        Ok(v) => { h = mix(h, v as u64); },\n"
        "        Err(_) => {},\n"
        "    }"
    )
    return inject_before_print(src, snip)


def mut_double_move_linear(src: str, rng: random.Random) -> str:
    # Double-move a heap-backed linear handle so missing DL3102 causes real double-free!
    src = ensure_heap_handle(src)
    variant = rng.randrange(3)
    sz = rng.randint(4, 16)
    fill = rng.randint(1, 200)
    if variant == 0:
        # Straight-line double move
        snip = (
            f"    let dm_h = alloc_handle({sz}usize, {fill}u8, h);\n"
            "    h = mix(h, free_handle(move dm_h));\n"
            "    h = mix(h, free_handle(move dm_h));"
        )
        return inject_before_print(src, snip)
    if variant == 1:
        # Move before defer that also moves the same heap handle
        snip = (
            f"    let dm_h = alloc_handle({sz}usize, {fill}u8, h);\n"
            "    defer { h = mix(h, free_handle(move dm_h)); }\n"
            "    h = mix(h, free_handle(move dm_h));"
        )
        return inject_before_print(src, snip)
    # Move inside one branch, then move unconditionally after merge (maybe-moved)
    snip = (
        f"    let dm_h = alloc_handle({sz}usize, {fill}u8, h);\n"
        "    if (h & 1u64) == 0u64 || true {\n"
        "        h = mix(h, free_handle(move dm_h));\n"
        "    }\n"
        "    h = mix(h, free_handle(move dm_h));"
    )
    return inject_before_print(src, snip)


def mut_double_move_loop_linear(src: str, rng: random.Random) -> str:
    # Move a heap-backed linear local inside a loop without reinitializing before next iter
    src = ensure_heap_handle(src)
    iters = rng.randint(2, 5)
    sz = rng.randint(4, 12)
    variant = rng.randrange(2)
    if variant == 0:
        snip = (
            f"    var lh = alloc_handle({sz}usize, 11u8, h);\n"
            f"    var li: u32 = 0u32;\n"
            f"    while li < {iters}u32 {{\n"
            "        h = mix(h, free_handle(move lh));\n"
            "        li = li + 1u32;\n"
            "    }"
        )
    else:
        snip = (
            f"    var lh = alloc_handle({sz}usize, 13u8, h);\n"
            f"    var li: u32 = 0u32;\n"
            f"    while li < {iters}u32 {{\n"
            "        h = mix(h, free_handle(move lh));\n"
            "        if li == 0u32 {\n"
            "            li = li + 1u32;\n"
            "            continue;\n"
            "        }\n"
            f"        lh = alloc_handle({sz}usize, 17u8, h);\n"
            "        li = li + 1u32;\n"
            "    }\n"
            "    h = mix(h, free_handle(move lh));"
        )
    return inject_before_print(src, snip)


def mut_skip_linear_branch(src: str, rng: random.Random) -> str:
    # Skip consuming a heap-backed linear value on one branch -> leak if accepted!
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 16)
    variant = rng.randrange(3)
    if variant == 0:
        snip = (
            f"    let br_h = alloc_handle({sz}usize, 21u8, h);\n"
            "    if (h & 1u64) == 0u64 {\n"
            "        h = mix(h, free_handle(move br_h));\n"
            "    }"
        )
    elif variant == 1:
        # Unconsumed linear local at scope exit
        snip = f"    let _unused_h = alloc_handle({sz}usize, 22u8, h);"
    else:
        # Leak linear local on break out of nested loop
        snip = (
            "    var bi: u32 = 0u32;\n"
            "    while bi < 2u32 {\n"
            f"        let br_h = alloc_handle({sz}usize, 23u8, h);\n"
            "        if bi == 0u32 { break; }\n"
            "        h = mix(h, free_handle(move br_h));\n"
            "        bi = bi + 1u32;\n"
            "    }"
        )
    return inject_before_print(src, snip)


def mut_dup_inout_arg(src: str, rng: random.Random) -> str:
    variant = rng.randrange(3)
    if variant == 0 and "swap_and_mix(inout twin.left, inout twin.right," in src:
        return src.replace(
            "swap_and_mix(inout twin.left, inout twin.right,",
            "swap_and_mix(inout twin.left, inout twin.left,",
            1,
        )
    if variant == 1:
        decl = (
            "fn bad_parent_field(inout st: TwinState, inout fld: i64) {\n"
            "    st.left = st.left +% 1i64;\n"
            "    fld = fld +% 2i64;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    bad_parent_field(inout twin, inout twin.left);")
    decl = (
        "fn bad_inout_and_read(inout x: i64, y: i64) -> i64 {\n"
        "    x = x +% 3i64;\n"
        "    return x +% y;\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(src, "    h = mix(h, bad_inout_and_read(inout twin.left, twin.left) as u64);")


def mut_smuggle_slice_struct(src: str, rng: random.Random) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        decl = (
            "struct BadSliceBox {\n"
            "    view: Slice[u32],\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            "    let sb: BadSliceBox = {\n"
            "        let tmp_s: [u32; 4] = [101u32, 102u32, 103u32, 104u32];\n"
            "        BadSliceBox { view: tmp_s[..] }\n"
            "    };\n"
            "    h = mix(h, sb.view[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    decl = (
        "enum BadSliceEnum {\n"
        "    Held(MutSlice[u32]),\n"
        "    Empty,\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        "    let se: BadSliceEnum = {\n"
        "        var tmp_m: [u32; 4] = [201u32, 202u32, 203u32, 204u32];\n"
        "        BadSliceEnum.Held(as_mut_slice(inout tmp_m))\n"
        "    };\n"
        "    match se {\n"
        "        BadSliceEnum.Held(ms) => { h = mix(h, ms[0usize] as u64); },\n"
        "        BadSliceEnum.Empty => {},\n"
        "    }"
    )
    return inject_before_print(src, snip)


def mut_smuggle_slice_return(src: str, rng: random.Random) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        decl = (
            "fn bad_return_local_slice() -> Slice[u32] {\n"
            "    let local_arr: [u32; 4] = [1u32, 2u32, 3u32, 4u32];\n"
            "    return as_slice(local_arr);\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    let dang = bad_return_local_slice();\n    h = mix(h, dang[0usize] as u64);")
    decl = (
        "fn bad_return_own_slice(own a: [u32; 4]) -> Slice[u32] {\n"
        "    return as_slice(a);\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(
        src,
        "    let tmp_a: [u32; 4] = [9u32, 8u32, 7u32, 6u32];\n"
        "    let dang = bad_return_own_slice(move tmp_a);\n"
        "    h = mix(h, dang[0usize] as u64);",
    )


def mut_smuggle_scoped_guard(src: str, rng: random.Random) -> str:
    src = ensure_import(src, "import std.sync.{SpinMutex, SpinGuard};")
    variant = rng.randrange(2)
    if variant == 0:
        decl = (
            "fn bad_escape_guard(val: u64) -> SpinGuard[u64] {\n"
            "    let m = SpinMutex[u64].new(val);\n"
            "    return m.lock();\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(
            src,
            "    let g = bad_escape_guard(h);\n"
            "    h = mix(h, g.get());\n"
            "    (move g).unlock();",
        )
    decl = (
        "struct GuardHolder {\n"
        "    g: SpinGuard[u64],\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(
        src,
        "    let m = SpinMutex[u64].new(h);\n"
        "    let gh = GuardHolder { g: m.lock() };\n"
        "    let GuardHolder { g } = move gh;\n"
        "    h = mix(h, g.get());\n"
        "    (move g).unlock();",
    )


def mut_smuggle_dyn_interface(src: str, rng: random.Random) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        decl = (
            "struct BadDynHolder {\n"
            "    r: dyn Reducer,\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            "    let dh: BadDynHolder = {\n"
            "        let tmp_r = LinearReducer { mul: 7u64, add: 11u64 };\n"
            "        BadDynHolder { r: tmp_r as dyn Reducer }\n"
            "    };\n"
            "    h = apply_dyn(dh.r, h);"
        )
        return inject_before_print(src, snip)
    decl = (
        "fn bad_return_dyn(m: u64) -> dyn Reducer {\n"
        "    let lr = LinearReducer { mul: m | 1u64, add: 3u64 };\n"
        "    return lr as dyn Reducer;\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(src, "    let bd = bad_return_dyn(h);\n    h = apply_dyn(bd, h);")


def mut_swap_lock_level_fnptr(src: str, rng: random.Random) -> str:
    lo = rng.randint(1, 3)
    hi = rng.randint(lo + 1, lo + 5)
    variant = rng.randrange(3)
    if variant == 0:
        # Coerce can(LockLevel <= hi) into unconstrained fn()
        decl = (
            f"fn hi_locked_{hi}() -> u64 can(LockLevel <= {hi}) {{\n"
            f"    return {hi}u64;\n"
            "}\n"
            "fn bypass_lock_fp() -> u64 {\n"
            f"    let fp: fn() -> u64 = hi_locked_{hi};\n"
            "    return fp();\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    h = mix(h, bypass_lock_fp());")
    if variant == 1:
        # Coerce can(LockLevel <= hi) into lower-level fn() can(LockLevel <= lo)
        decl = (
            f"fn hi_locked_{hi}() -> u64 can(LockLevel <= {hi}) {{ return {hi}u64; }}\n"
            f"fn bad_coerce_lock() -> u64 can(LockLevel <= {lo}) {{\n"
            f"    let fp: fn() -> u64 can(LockLevel <= {lo}) = hi_locked_{hi};\n"
            "    return fp();\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    let _ = bad_coerce_lock;")
    # Direct lock_scope order inversion
    decl = (
        f"fn bad_lock_invert() -> u64 can(LockLevel <= {hi}) {{\n"
        f"    var r: u64 = 0u64;\n"
        f"    lock_scope({lo}) {{\n"
        f"        lock_scope({hi}) {{\n"
        "            r = 1u64;\n"
        "        }\n"
        "    }\n"
        "    return r;\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(src, "    let _ = bad_lock_invert;")


def mut_mutate_slice_root(src: str, rng: random.Random) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        # Mutate backing array while immutable slice is still live and read afterwards
        snip = (
            "    let live_sl = arr[0usize..3usize];\n"
            "    arr[0usize] = arr[0usize] +% 99u32;\n"
            "    h = mix(h, live_sl[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    # Use slice across a loop continue edge that mutates the backing array
    snip = (
        "    let loop_sl = arr[0usize..3usize];\n"
        "    var si: u32 = 0u32;\n"
        "    while si < 3u32 {\n"
        "        h = mix(h, loop_sl[0usize] as u64);\n"
        "        if si == 1u32 {\n"
        "            arr[0usize] = arr[0usize] +% 7u32;\n"
        "            si = si + 1u32;\n"
        "            continue;\n"
        "        }\n"
        "        si = si + 1u32;\n"
        "    }"
    )
    return inject_before_print(src, snip)


def mut_mutate_const_slice(src: str, rng: random.Random) -> str:
    variant = rng.randrange(2)
    if variant == 0:
        snip = (
            "    let ro_sl = arr[0usize..3usize];\n"
            "    ro_sl[0usize] = 42u32;\n"
            "    h = mix(h, ro_sl[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    snip = (
        "    let imm_val: u64 = h ^ 5u64;\n"
        "    imm_val = imm_val +% 1u64;\n"
        "    h = mix(h, imm_val);"
    )
    return inject_before_print(src, snip)


def mut_uninit_branch_read(src: str, rng: random.Random) -> str:
    snip = (
        "    var maybe_u: u64;\n"
        "    if (h & 1u64) == 0u64 {\n"
        "        maybe_u = 12345u64;\n"
        "    }\n"
        "    h = mix(h, maybe_u);"
    )
    return inject_before_print(src, snip)


def mut_short_circuit_linear(src: str, rng: random.Random) -> str:
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 12)
    op = "&&" if rng.random() < 0.5 else "||"
    snip = (
        f"    let sc_h = alloc_handle({sz}usize, 31u8, h);\n"
        f"    let sc_ok = ((h & 1u64) == 0u64) {op} (free_handle(move sc_h) > 0u64);\n"
        "    if sc_ok { h = mix(h, 1u64); }"
    )
    return inject_before_print(src, snip)


def mut_loop_errdefer_outer_linear(src: str, rng: random.Random) -> str:
    src = ensure_heap_handle(src)
    decl = (
        "fn bad_loop_errdefer(x: u64) -> Result[u64, u32] can(Alloc) {\n"
        "    let outer_h = alloc_handle(8usize, 7u8, x);\n"
        "    var i: u32 = 0u32;\n"
        "    while i < 2u32 {\n"
        "        errdefer { let _ = free_handle(move outer_h); }\n"
        "        i = i + 1u32;\n"
        "    }\n"
        "    return Ok(free_handle(move outer_h));\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(
        src,
        "    match bad_loop_errdefer(h) {\n"
        "        Ok(v) => { h = mix(h, v); },\n"
        "        Err(_) => {},\n"
        "    }",
    )


def mut_oob_slice_access(src: str, rng: random.Random) -> str:
    # Mutate a slice index or sub-slice range out of bounds (runtime bounds check test).
    # Safe DerpLang accepts this statically, and MUST trap safely at runtime in BOTH
    # miri and C23 (with ZERO ASan/UBSan buffer-overflow errors!).
    variant = rng.randrange(4)
    delta = rng.randint(0, 3)
    if variant == 0:
        # Index right past end of full array slice (triggers ASan stack-buffer-overflow if unchecked!)
        snip = (
            "    let oob_s = arr[..];\n"
            f"    let oob_idx: usize = oob_s.len() + {delta}usize;\n"
            "    h = mix(h, oob_s[oob_idx] as u64);"
        )
        return inject_before_print(src, snip)
    if variant == 1:
        # Index past sub-slice end (within backing array, tests slice len check!)
        snip = (
            "    let oob_sub = arr[0usize..2usize];\n"
            f"    let oob_idx: usize = oob_sub.len() + {delta}usize;\n"
            "    h = mix(h, oob_sub[oob_idx] as u64);"
        )
        return inject_before_print(src, snip)
    if variant == 2:
        # Out-of-bounds sub-slice range `s[lo..hi]` where hi > len
        snip = (
            "    let oob_base = arr[..];\n"
            f"    let oob_hi: usize = oob_base.len() + {delta + 1}usize;\n"
            "    let oob_bad = oob_base[1usize..oob_hi];\n"
            "    h = mix(h, oob_bad[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    # Inverted sub-slice range `s[hi..lo]` where lo > hi
    snip = (
        "    let oob_base = arr[..];\n"
        "    let oob_lo: usize = 3usize;\n"
        "    let oob_hi: usize = 1usize;\n"
        "    let oob_bad = sub_slice(oob_base, oob_lo, oob_hi);\n"
        "    h = mix(h, oob_bad.len() as u64);"
    )
    return inject_before_print(src, snip)


def mut_escape_view_inner_scope(src: str, rng: random.Random) -> str:
    # Smuggle a Slice / dyn Interface / @scoped_guard out of an inner if/block scope
    # after StorageDead of the borrowed local (targets DL2005 scoped view dangling check)
    variant = rng.randrange(3)
    if variant == 0:
        snip = (
            "    let esc_s: Slice[u32] = if (h & 1u64) == 0u64 || true {\n"
            "        let inner_arr: [u32; 4] = [11u32, 22u32, 33u32, 44u32];\n"
            "        inner_arr[..]\n"
            "    } else {\n"
            "        arr[..]\n"
            "    };\n"
            "    h = mix(h, esc_s[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    if variant == 1:
        snip = (
            "    let esc_d: dyn Reducer = if (h & 1u64) == 0u64 || true {\n"
            "        let inner_r = LinearReducer { mul: 5u64, add: 7u64 };\n"
            "        inner_r as dyn Reducer\n"
            "    } else {\n"
            "        r1 as dyn Reducer\n"
            "    };\n"
            "    h = apply_dyn(esc_d, h);"
        )
        return inject_before_print(src, snip)
    src = ensure_import(src, "import std.sync.{SpinMutex, SpinGuard};")
    snip = (
        "    let esc_g: SpinGuard[u64] = {\n"
        "        let inner_m = SpinMutex[u64].new(h);\n"
        "        inner_m.lock()\n"
        "    };\n"
        "    h = mix(h, esc_g.get());\n"
        "    (move esc_g).unlock();"
    )
    return inject_before_print(src, snip)


def mut_overwrite_live_linear(src: str, rng: random.Random) -> str:
    # Overwrite a live heap-backed linear var without consuming it -> leak if DL3102 missed
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 16)
    snip = (
        f"    var ow_h = alloc_handle({sz}usize, 41u8, h);\n"
        f"    ow_h = alloc_handle({sz}usize, 42u8, h ^ 1u64);\n"
        "    h = mix(h, free_handle(move ow_h));"
    )
    return inject_before_print(src, snip)


def mut_two_mut_slices(src: str, rng: random.Random) -> str:
    # Create two overlapping MutSlices from the same backing array -> DL3002
    snip = (
        "    var ms_a = as_mut_slice(inout arr);\n"
        "    var ms_b = as_mut_slice(inout arr);\n"
        "    ms_a[0usize] = 10u32;\n"
        "    ms_b[0usize] = 20u32;\n"
        "    h = mix(h, (ms_a[0usize] +% ms_b[0usize]) as u64);"
    )
    return inject_before_print(src, snip)


def mut_v2_closure_capture_alias(src: str, rng: random.Random) -> str:
    """Mutate a captured local while a scoped closure holds a shared borrow."""
    snip = (
        "    var ca_x: u64 = 10u64;\n"
        "    let ca_res = v2_hof_read(h, |k| {\n"
        "        ca_x = ca_x +% 1u64;\n"
        "        k +% ca_x\n"
        "    });\n"
        "    h = mix(h, ca_res);\n"
    )
    return inject_before_print(src, snip)


def mut_v2_closure_linear_double_call(src: str, rng: random.Random) -> str:
    """Invoke a heap-backed linear scoped closure twice (must be rejected DL3102)."""
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 16)
    helper = (
        "\nfn v2_bad_call_twice(own f: linear scoped fn() -> u64 can(Alloc)) -> u64 can(Alloc) {\n"
        "    let a = f();\n"
        "    let b = f();\n"
        "    return a +% b;\n"
        "}\n"
    )
    src = inject_before_main(src, helper)
    snip = (
        f"    let dc_h = alloc_handle({sz}usize, 61u8, h);\n"
        "    h = mix(h, v2_bad_call_twice(move || free_handle(move dc_h)));\n"
    )
    return inject_before_print(src, snip)


def mut_v2_with_mut_alias(src: str, rng: random.Random) -> str:
    """Directly mutate a handler variable locked by `with FuzzSink = inout s` (DL3002)."""
    snip = (
        "    var bad_sink = DirectSink { acc: h };\n"
        "    with FuzzSink = inout bad_sink {\n"
        "        bad_sink.acc = 999u64;\n"
        "        h = mix(h, v2_sink_only(h));\n"
        "    }\n"
    )
    return inject_before_print(src, snip)


def mut_v2_with_missing_eff(src: str, rng: random.Random) -> str:
    """Call FuzzClock.tick() without `can(FuzzClock)` or enclosing `with` (DL4001)."""
    snip = "    h = mix(h, FuzzClock.tick());\n"
    return inject_before_print(src, snip)


def mut_v2_with_dyn_cast_leak(src: str, rng: random.Random) -> str:
    """Coerce AuditedSink (which requires can(FuzzClock)) to plain `dyn FuzzSink` (DL4001)."""
    snip = (
        "    var leak_asink = AuditedSink { acc: h, audit: 0u64 };\n"
        "    var leak_dyn: dyn FuzzSink = leak_asink as dyn FuzzSink;\n"
        "    h = mix(h, leak_dyn.push(h));\n"
    )
    return inject_before_print(src, snip)


def mut_v2_let_else_linear_leak(src: str, rng: random.Random) -> str:
    """Leak a heap-backed linear handle on the `else` branch of `let Some(v) = ... else` (DL3101)."""
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 16)
    helper = (
        "\nfn v2_bad_let_else_leak(x: u64) -> u64 can(Alloc) {\n"
        f"    let lh = alloc_handle({sz}usize, 63u8, x);\n"
        "    let opt: Option[u64] = None;\n"
        "    let Some(v) = opt else { return 0u64; };\n"
        "    return mix(v, free_handle(move lh));\n"
        "}\n"
    )
    src = inject_before_main(src, helper)
    snip = "    h = mix(h, v2_bad_let_else_leak(h));\n"
    return inject_before_print(src, snip)


# ----------------------------------------------------------------------
# 9 New High-Value Adversarial Soundness Families (30 -> 39)
# ----------------------------------------------------------------------
def mut_unsafecell_view_escape(src: str, rng: random.Random) -> str:
    """Smuggle a scoped Slice inside UnsafeCell struct field or return value (DL2005)."""
    variant = rng.randrange(2)
    if variant == 0:
        decl = (
            "struct BadCellSlice {\n"
            "    c: UnsafeCell[Slice[u32]],\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            "    let bcs: BadCellSlice = {\n"
            "        let inner_a: [u32; 4] = [10u32, 20u32, 30u32, 40u32];\n"
            "        BadCellSlice { c: UnsafeCell[Slice[u32]].new(inner_a[..]) }\n"
            "    };\n"
            "    let bcs_s = trust(RawPtr) { *bcs.c.get() };\n"
            "    h = mix(h, bcs_s[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    decl = (
        "fn bad_ret_cell_slice() -> UnsafeCell[Slice[u32]] {\n"
        "    let inner_a: [u32; 4] = [11u32, 22u32, 33u32, 44u32];\n"
        "    return UnsafeCell[Slice[u32]].new(inner_a[..]);\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        "    let bcs2 = bad_ret_cell_slice();\n"
        "    let bcs2_s = trust(RawPtr) { *bcs2.get() };\n"
        "    h = mix(h, bcs2_s[0usize] as u64);"
    )
    return inject_before_print(src, snip)


def mut_tuple_array_view_escape(src: str, rng: random.Random) -> str:
    """Escape an inner-scope Slice via tuple, array, or returning a scoped closure (DL2005/DL3005)."""
    variant = rng.randrange(3)
    if variant == 0:
        snip = (
            "    let esc_tup: (Slice[u32], u32) = {\n"
            "        var inner_a: [u32; 2] = [1u32, 2u32];\n"
            "        (inner_a[..], 0u32)\n"
            "    };\n"
            "    h = mix(h, esc_tup.0[0usize] as u64);"
        )
        return inject_before_print(src, snip)
    if variant == 1:
        snip = (
            "    let esc_arr: [Slice[u32]; 1] = {\n"
            "        var inner_a: [u32; 2] = [3u32, 4u32];\n"
            "        [inner_a[..]]\n"
            "    };\n"
            "    h = mix(h, esc_arr[0usize][0usize] as u64);"
        )
        return inject_before_print(src, snip)
    decl = (
        "fn bad_escape_closure(seed: u64) -> scoped fn(u64) -> u64 {\n"
        "    let local_arr: [u32; 2] = [5u32, 6u32];\n"
        "    let sl = local_arr[..];\n"
        "    return |x| mix(x, (sl[0usize] as u64) ^ seed);\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        "    let bad_f = bad_escape_closure(h);\n"
        "    h = mix(h, bad_f(h));"
    )
    return inject_before_print(src, snip)


def mut_nested_option_nonexhaustive(src: str, rng: random.Random) -> str:
    """Non-exhaustive match on nested Option[Option[T]] (missing Some(None)) or guarded match."""
    variant = rng.randrange(2)
    if variant == 0:
        snip = (
            "    let nopt: Option[Option[u64]] = Some(None);\n"
            "    let nv: u64 = match nopt {\n"
            "        Some(Some(x)) => x,\n"
            "        None => 0u64,\n"
            "    };\n"
            "    h = mix(h, nv);"
        )
        return inject_before_print(src, snip)
    snip = (
        "    let gopt: Option[u64] = Some(h);\n"
        "    let gv: u64 = match gopt {\n"
        "        Some(x) if x > 10u64 => x,\n"
        "        None => 0u64,\n"
        "    };\n"
        "    h = mix(h, gv);"
    )
    return inject_before_print(src, snip)


def mut_v2_linear_closure_loop_errdefer(src: str, rng: random.Random) -> str:
    """Misuse a heap-backed `linear scoped fn` in a loop, loop errdefer, unconsumed, or one branch."""
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 12)
    variant = rng.randrange(4)
    if variant == 0:
        decl = (
            "fn v2_bad_lin_loop(own f: linear scoped fn() -> u64 can(Alloc)) -> u64 can(Alloc) {\n"
            "    var acc: u64 = 0u64;\n"
            "    var i: u32 = 0u32;\n"
            "    while i < 2u32 {\n"
            "        acc = mix(acc, f());\n"
            "        i = i + 1u32;\n"
            "    }\n"
            "    return acc;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            f"    let lcl_h = alloc_handle({sz}usize, 71u8, h);\n"
            "    h = mix(h, v2_bad_lin_loop(move || free_handle(move lcl_h)));"
        )
        return inject_before_print(src, snip)
    if variant == 1:
        decl = (
            "fn v2_bad_lin_loop_errdefer(own f: linear scoped fn() -> u64 can(Alloc)) -> Result[u64, u32] can(Alloc) {\n"
            "    var i: u32 = 0u32;\n"
            "    while i < 2u32 {\n"
            "        errdefer { let _ = f(); }\n"
            "        i = i + 1u32;\n"
            "    }\n"
            "    return Ok(f());\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            f"    let lce_h = alloc_handle({sz}usize, 72u8, h);\n"
            "    match v2_bad_lin_loop_errdefer(move || free_handle(move lce_h)) {\n"
            "        Ok(v) => { h = mix(h, v); },\n"
            "        Err(_) => {},\n"
            "    }"
        )
        return inject_before_print(src, snip)
    if variant == 2:
        decl = (
            "fn v2_bad_lin_unconsumed(own f: linear scoped fn() -> u64 can(Alloc)) -> u64 can(Alloc) {\n"
            "    return 42u64;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            f"    let lcu_h = alloc_handle({sz}usize, 73u8, h);\n"
            "    h = mix(h, v2_bad_lin_unconsumed(move || free_handle(move lcu_h)));"
        )
        return inject_before_print(src, snip)
    decl = (
        "fn v2_bad_lin_one_branch(flag: bool, own f: linear scoped fn() -> u64 can(Alloc)) -> u64 can(Alloc) {\n"
        "    if flag {\n"
        "        return f();\n"
        "    }\n"
        "    return 0u64;\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        f"    let lcb_h = alloc_handle({sz}usize, 74u8, h);\n"
        "    h = mix(h, v2_bad_lin_one_branch(false, move || free_handle(move lcb_h)));"
    )
    return inject_before_print(src, snip)


def mut_non_copy_dup(src: str, rng: random.Random) -> str:
    """Duplicate a non-Copy type (AtomicU64 / SpinMutex / UnsafeCell) by value or move out of field."""
    variant = rng.randrange(3)
    if variant == 0:
        snip = (
            "    let nc_a = AtomicU64.new(h);\n"
            "    let nc_b = nc_a;\n"
            "    let nc_c = nc_a;\n"
            "    h = mix(h, nc_b.load(Ordering.Relaxed) ^ nc_c.load(Ordering.Relaxed));"
        )
        return inject_before_print(src, snip)
    if variant == 1:
        src = ensure_import(src, "import std.sync.{SpinMutex};")
        snip = (
            "    let nc_m = SpinMutex[u64].new(h);\n"
            "    let nc_m1 = nc_m;\n"
            "    let nc_m2 = nc_m;\n"
            "    let g1 = nc_m1.lock();\n"
            "    let g2 = nc_m2.lock();\n"
            "    h = mix(h, g1.get() ^ g2.get());\n"
            "    (move g2).unlock();\n"
            "    (move g1).unlock();"
        )
        return inject_before_print(src, snip)
    decl = (
        "struct NonCopyCellWrap {\n"
        "    c: UnsafeCell[u64],\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        "    let ncw = NonCopyCellWrap { c: UnsafeCell[u64].new(h) };\n"
        "    let c1 = ncw.c;\n"
        "    let c2 = ncw.c;\n"
        "    let v1 = trust(RawPtr) { *c1.get() };\n"
        "    let v2 = trust(RawPtr) { *c2.get() };\n"
        "    h = mix(h, v1 ^ v2);"
    )
    return inject_before_print(src, snip)


def mut_linear_generic_drop(src: str, rng: random.Random) -> str:
    """Pass HeapHandle to a non-`linear` generic type parameter or struct (DL3105)."""
    src = ensure_heap_handle(src)
    sz = rng.randint(4, 12)
    variant = rng.randrange(2)
    if variant == 0:
        decl = (
            "fn bad_nonlin_drop[T](x: T) {\n"
            "    let _ = x;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        snip = (
            f"    let lg_h = alloc_handle({sz}usize, 81u8, h);\n"
            "    bad_nonlin_drop(move lg_h);"
        )
        return inject_before_print(src, snip)
    decl = (
        "struct BadNonLinBox[T] {\n"
        "    item: T,\n"
        "}\n"
        "fn bad_box_drop(b: BadNonLinBox[HeapHandle]) {\n"
        "    let _ = b;\n"
        "}"
    )
    src = inject_before_main(src, decl)
    snip = (
        f"    let lg_h2 = alloc_handle({sz}usize, 82u8, h);\n"
        "    let lg_box = BadNonLinBox[HeapHandle] { item: move lg_h2 };\n"
        "    bad_box_drop(lg_box);"
    )
    return inject_before_print(src, snip)


def mut_irq_handler_cap_violation(src: str, rng: random.Random) -> str:
    """Violate @irq_handler forbidden capabilities (Alloc/Block) or forge trust(Alloc/Block) (DL4002/DL4003)."""
    variant = rng.randrange(4)
    if variant == 0:
        src = ensure_heap_handle(src)
        decl = (
            "@irq_handler\n"
            "fn bad_irq_alloc() can(Alloc) {\n"
            "    let p = alloc_bytes(8usize);\n"
            "    free_bytes(p);\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    let _ = bad_irq_alloc;")
    if variant == 1:
        decl = (
            "@irq_handler\n"
            "fn bad_irq_block() can(Block) {\n"
            "    print_u64(1u64);\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    let _ = bad_irq_block;")
    if variant == 2:
        src = ensure_heap_handle(src)
        decl = (
            "fn bad_trust_alloc() -> u64 {\n"
            "    trust(Alloc) {\n"
            "        let p = alloc_bytes(8usize);\n"
            "        free_bytes(p);\n"
            "    }\n"
            "    return 1u64;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    h = mix(h, bad_trust_alloc());")
    decl = (
        "fn bad_trust_block() -> u64 {\n"
        "    trust(Block) {\n"
        "        print_u64(1u64);\n"
        "    }\n"
        "    return 1u64;\n"
        "}"
    )
    src = inject_before_main(src, decl)
    return inject_before_print(src, "    h = mix(h, bad_trust_block());")


def mut_v2_with_inout_overlap_imm(src: str, rng: random.Random) -> str:
    """Bind immutable `let` as `with Eff = inout` (DL3003) or overlap nested `with` on same handler (DL3002)."""
    variant = rng.randrange(2)
    if variant == 0:
        snip = (
            "    let imm_sink = DirectSink { acc: h };\n"
            "    with FuzzSink = inout imm_sink {\n"
            "        h = mix(h, v2_sink_only(h));\n"
            "    }"
        )
        return inject_before_print(src, snip)
    snip = (
        "    var ov_sink = DirectSink { acc: h };\n"
        "    with FuzzSink = inout ov_sink {\n"
        "        with FuzzSink = inout ov_sink {\n"
        "            h = mix(h, v2_sink_only(h));\n"
        "        }\n"
        "    }"
    )
    return inject_before_print(src, snip)


def mut_v2_let_else_discard_linear(src: str, rng: random.Random) -> str:
    """Discard linear Err(HeapHandle) via `??`, non-diverging `let..else`, or `!Sync` static (DL3101/DL4004)."""
    variant = rng.randrange(3)
    if variant == 0:
        src = ensure_heap_handle(src)
        sz = rng.randint(4, 12)
        decl = (
            "fn v2_bad_coalesce_lin_err(x: u64) -> u64 can(Alloc) {\n"
            f"    let r: Result[u64, HeapHandle] = Err(alloc_handle({sz}usize, 91u8, x));\n"
            "    return (move r) ?? 42u64;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    h = mix(h, v2_bad_coalesce_lin_err(h));")
    if variant == 1:
        decl = (
            "fn v2_bad_let_else_nondiv(x: u64) -> u64 {\n"
            "    let opt: Option[u64] = None;\n"
            "    let Some(v) = opt else { 0u64 };\n"
            "    return v +% x;\n"
            "}"
        )
        src = inject_before_main(src, decl)
        return inject_before_print(src, "    h = mix(h, v2_bad_let_else_nondiv(h));")
    decl = (
        "struct BadNonSyncStatic {\n"
        "    cell: UnsafeCell[u32],\n"
        "}\n"
        "static BAD_GLOBAL_CELL: BadNonSyncStatic = BadNonSyncStatic { cell: UnsafeCell[u32].new(0u32) };"
    )
    src = inject_before_main(src, decl)
    snip = (
        "    let bg_v = trust(RawPtr) { *BAD_GLOBAL_CELL.cell.get() };\n"
        "    h = mix(h, bg_v as u64);"
    )
    return inject_before_print(src, snip)


# Each entry is (family_name, mutator_fn, must_reject).
# Every statically-illegal family has must_reject=True: if `derpc check` exits 0,
# it is immediately classified as an ESCAPE (never silently bucketed as valid_safe).
# Only `oob_slice_access` (runtime trap) and `drop_move` (when applied to a Copy var)
# may have must_reject=False.
def mut_linear_strmap_leak(src: str, rng: random.Random) -> str:
    snip = (
        "    var leak_lm = LinearStrMap[StrBuf].new();\n"
        "    if let Ok(ls) = StrBuf.from_slice(\"x\") {\n"
        "        match leak_lm.insert(\"k\", move ls) {\n"
        "            Ok(Some(old)) => (move old).free(),\n"
        "            Ok(None) => {},\n"
        "            Err(ret) => (move ret).free(),\n"
        "        }\n"
        "    }\n"
        "    h = mix(h, leak_lm.len() as u64);"
    )
    return inject_before_print(src, snip)


def mut_linear_strmap_double_free(src: str, rng: random.Random) -> str:
    snip = (
        "    var df_lm = LinearStrMap[StrBuf].new();\n"
        "    (move df_lm).free_with(|own it| { (move it).free(); });\n"
        "    (move df_lm).free_with(|own it| { (move it).free(); });"
    )
    return inject_before_print(src, snip)


def mut_json_writer_unconsumed(src: str, rng: random.Random) -> str:
    snip = (
        "    var leak_jw = JsonWriter.new();\n"
        "    leak_jw.object(|inout o| { o.field_u64(\"x\", h); });"
    )
    return inject_before_print(src, snip)


def mut_fmt_into_bad_spec_or_alias(src: str, rng: random.Random) -> str:
    if rng.randrange(2) == 0:
        snip = (
            "    var fbad = StrBuf.new();\n"
            "    defer (move fbad).free();\n"
            "    fmt_into(inout fbad, \"{x}\", 1.5f64);"
        )
    else:
        snip = (
            "    var falias = StrBuf.new();\n"
            "    defer (move falias).free();\n"
            "    let _ = falias.push_slice(\"abc\");\n"
            "    let fview = falias.as_slice();\n"
            "    fmt_into(inout falias, \"{}\", fview);"
        )
    return inject_before_print(src, snip)


def mut_linear_vec_branch_diverge(src: str, rng: random.Random) -> str:
    snip = (
        "    var bvec = LinearVec[StrBuf].new();\n"
        "    if (h & 1u64) == 0u64 {\n"
        "        (move bvec).free_with(|own it| { (move it).free(); });\n"
        "    }"
    )
    return inject_before_print(src, snip)


MUTATIONS: List[Tuple[str, Callable[[str, random.Random], str], bool]] = [
    ("drop_move", mut_drop_move, False),
    ("partial_linear_move", mut_partial_linear_move, True),
    ("overwrite_linear_field", mut_overwrite_linear_field, True),
    ("slice_reassign_alias", mut_slice_reassign_alias, True),
    ("subscript_linear_steal", mut_subscript_linear_steal, True),
    ("try_temp_subscript_defer", mut_try_temp_subscript_defer, True),
    ("double_move_linear", mut_double_move_linear, True),
    ("double_move_loop_linear", mut_double_move_loop_linear, True),
    ("skip_linear_branch", mut_skip_linear_branch, True),
    ("dup_inout_arg", mut_dup_inout_arg, True),
    ("smuggle_slice_struct", mut_smuggle_slice_struct, True),
    ("smuggle_slice_return", mut_smuggle_slice_return, True),
    ("smuggle_scoped_guard", mut_smuggle_scoped_guard, True),
    ("smuggle_dyn_interface", mut_smuggle_dyn_interface, True),
    ("swap_lock_level_fnptr", mut_swap_lock_level_fnptr, True),
    ("mutate_slice_root", mut_mutate_slice_root, True),
    ("mutate_const_slice", mut_mutate_const_slice, True),
    ("uninit_branch_read", mut_uninit_branch_read, True),
    ("short_circuit_linear", mut_short_circuit_linear, True),
    ("loop_errdefer_outer_linear", mut_loop_errdefer_outer_linear, True),
    ("escape_view_inner_scope", mut_escape_view_inner_scope, True),
    ("overwrite_live_linear", mut_overwrite_live_linear, True),
    ("two_mut_slices", mut_two_mut_slices, True),
    ("oob_slice_access", mut_oob_slice_access, False),
    ("v2_closure_capture_alias", mut_v2_closure_capture_alias, True),
    ("v2_closure_linear_double_call", mut_v2_closure_linear_double_call, True),
    ("v2_with_mut_alias", mut_v2_with_mut_alias, True),
    ("v2_with_missing_eff", mut_v2_with_missing_eff, True),
    ("v2_with_dyn_cast_leak", mut_v2_with_dyn_cast_leak, True),
    ("v2_let_else_linear_leak", mut_v2_let_else_linear_leak, True),
    ("unsafecell_view_escape", mut_unsafecell_view_escape, True),
    ("tuple_array_view_escape", mut_tuple_array_view_escape, True),
    ("nested_option_nonexhaustive", mut_nested_option_nonexhaustive, True),
    ("v2_linear_closure_loop_errdefer", mut_v2_linear_closure_loop_errdefer, True),
    ("non_copy_dup", mut_non_copy_dup, True),
    ("linear_generic_drop", mut_linear_generic_drop, True),
    ("irq_handler_cap_violation", mut_irq_handler_cap_violation, True),
    ("v2_with_inout_overlap_imm", mut_v2_with_inout_overlap_imm, True),
    ("v2_let_else_discard_linear", mut_v2_let_else_discard_linear, True),
    ("linear_strmap_leak", mut_linear_strmap_leak, True),
    ("linear_strmap_double_free", mut_linear_strmap_double_free, True),
    ("json_writer_unconsumed", mut_json_writer_unconsumed, True),
    ("fmt_into_bad_spec_or_alias", mut_fmt_into_bad_spec_or_alias, True),
    ("linear_vec_branch_diverge", mut_linear_vec_branch_diverge, True),
]


def run_cmd(cmd: List[str], env: dict[str, str], timeout: float) -> Tuple[int, str, str]:
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout)
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return -999, out, f"TIMEOUT ({timeout}s)\n{err}"


def find_marker(text: str, markers: Tuple[str, ...]) -> Optional[str]:
    for m in markers:
        if m in text:
            return m
    return None


def find_miri_checked_trap(text: str) -> Optional[str]:
    m = find_marker(text, MIRI_CHECKED_TRAPS)
    if m is not None:
        return m
    for ln in text.splitlines():
        s = ln.strip()
        if s in MIRI_EXACT_CHECKED_TRAPS:
            return s
    return None


def evaluate_mutation(
    seed: int,
    derpc: str,
    std_dir: str,
    timeout: float,
    mutation_name: Optional[str] = None,
) -> MutationOutcome:
    rng = random.Random(seed ^ 0x517CC1B727220A95)
    base_src = gen.generate_program(seed)
    if mutation_name is not None:
        by_name = {name: (fn, mr) for name, fn, mr in MUTATIONS}
        mut_fn, must_reject = by_name[mutation_name]
        mname = mutation_name
    else:
        # Cycle through all mutation families evenly while randomizing parameters
        mname, mut_fn, must_reject = MUTATIONS[seed % len(MUTATIONS)]
    mut_src = mut_fn(base_src, rng)

    base_env = dict(os.environ)
    base_env["DERP_STD_DIR"] = std_dir
    miri_env = {"PATH": "", "DERP_STD_DIR": std_dir}
    san_env = dict(base_env)
    san_env["ASAN_OPTIONS"] = "detect_leaks=1:abort_on_error=1"
    san_env["UBSAN_OPTIONS"] = "halt_on_error=1:print_stacktrace=1"

    with tempfile.TemporaryDirectory(prefix=f"derp_snd_{seed}_") as tmp:
        derp_path = os.path.join(tmp, f"mut_{seed}_{mname}.derp")
        c_path = os.path.join(tmp, f"mut_{seed}_{mname}.c")
        bin_path = os.path.join(tmp, f"mut_{seed}_{mname}")
        with open(derp_path, "w", encoding="utf-8") as f:
            f.write(mut_src)

        # Step 1: Run `derpc check`
        chk_rc, chk_out, chk_err = run_cmd([derpc, "check", derp_path], base_env, timeout)
        if chk_rc != 0:
            # Ensure compiler itself didn't segfault/abort/trigger sanitizer
            if chk_rc < 0 or chk_rc >= 128 or find_marker(chk_err + chk_out, ASAN_UBSAN_MARKERS):
                report = (
                    f"seed={seed} mutation={mname}\n"
                    f"COMPILER CRASH during derpc check (rc={chk_rc})\n"
                    f"stdout:\n{chk_out}\nstderr:\n{chk_err}\n"
                )
                return MutationOutcome(seed, mname, "ESCAPE", f"derpc check crashed (rc={chk_rc})", report, mut_src)
            return MutationOutcome(seed, mname, "rejected", "rejected by derpc check", "", mut_src)

        # Step 2: `derpc check` ACCEPTED the mutated program!
        # P0 oracle fix: every statically-illegal mutation (must_reject=True) MUST be rejected
        # by `derpc check`! Never fall through to "valid_safe" when check returned 0.
        if must_reject:
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: statically-illegal mutation '{mname}' (must_reject=True) "
                f"was ACCEPTED by derpc check (rc=0)!\n"
                f"check stdout:\n{chk_out}\ncheck stderr:\n{chk_err}\n"
            )
            return MutationOutcome(
                seed,
                mname,
                "ESCAPE",
                f"statically-illegal mutation accepted by derpc check (rc=0)",
                report,
                mut_src,
            )

        # For must_reject=False families (e.g. oob_slice_access, drop_move on Copy var),
        # enforce the Soundness Invariant across BOTH `derpc miri` and `clang -fsanitize=address,undefined,leak`.
        miri_rc, miri_out, miri_err = run_cmd([derpc, "miri", derp_path], miri_env, timeout)

        ec_rc, ec_out, ec_err = run_cmd([derpc, "emit-c", derp_path, "-o", c_path], base_env, timeout)
        if ec_rc != 0:
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: derpc check accepted, but emit-c failed (rc={ec_rc})\n"
                f"emit-c stdout:\n{ec_out}\nemit-c stderr:\n{ec_err}\n"
            )
            return MutationOutcome(seed, mname, "ESCAPE", f"emit-c failed after check pass (rc={ec_rc})", report, mut_src)

        cc_rc, cc_out, cc_err = run_cmd([*C_SAN_FLAGS, c_path, "-o", bin_path], base_env, timeout)
        if cc_rc != 0:
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: derpc check accepted, but clang rejected emitted C (rc={cc_rc})\n"
                f"clang stderr:\n{cc_err}\n"
                f"miri rc={miri_rc} err={miri_err!r}\n"
            )
            return MutationOutcome(seed, mname, "ESCAPE", f"clang failed after check pass (rc={cc_rc})", report, mut_src)

        san_rc, san_out, san_err = run_cmd([bin_path], san_env, timeout)

        # Analyze sanitizer and MIRI results
        san_ub = find_marker(san_err + san_out, ASAN_UBSAN_MARKERS)
        san_trapped = (san_rc != 0) and ("derplang trap:" in san_err) and (san_ub is None)
        miri_checked_trap = find_miri_checked_trap(miri_err)
        miri_any_ub = "MIRI-UB:" in miri_err

        # Case A: ASan/UBSan/LSan fired -> ALWAYS a soundness escape!
        if san_ub is not None:
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: clang sanitizer violation ({san_ub}) on program accepted by derpc check!\n"
                f"clang rc={san_rc} stdout={san_out!r}\nclang stderr:\n{san_err}\n"
                f"miri rc={miri_rc} stdout={miri_out!r}\nmiri stderr:\n{miri_err}\n"
            )
            return MutationOutcome(seed, mname, "ESCAPE", f"sanitizer violation: {san_ub}", report, mut_src)

        # Case B: MIRI detected true memory-safety / aliasing / leak / UAF / double-free UB -> SOUNDNESS ESCAPE!
        if miri_any_ub and miri_checked_trap is None:
            ub_line = next((ln for ln in miri_err.splitlines() if "MIRI-UB:" in ln), "MIRI-UB")
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: {ub_line} on program accepted by derpc check!\n"
                f"miri rc={miri_rc} stdout={miri_out!r}\nmiri stderr:\n{miri_err}\n"
                f"clang rc={san_rc} stdout={san_out!r}\nclang stderr:\n{san_err}\n"
            )
            return MutationOutcome(seed, mname, "ESCAPE", f"miri soundness UB: {ub_line}", report, mut_src)

        # Case C: MIRI hit a checked runtime trap (e.g., OOB slice/index) -> C23 MUST also cleanly dl_trap!
        if miri_checked_trap is not None:
            if san_trapped:
                return MutationOutcome(seed, mname, "trapped_safe", f"both safely trapped ({miri_checked_trap})", "", mut_src)
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: miri hit checked trap ({miri_checked_trap}), "
                f"but C23 binary did NOT cleanly dl_trap (rc={san_rc})!\n"
                f"miri stderr:\n{miri_err}\n"
                f"clang stdout={san_out!r}\nclang stderr:\n{san_err}\n"
            )
            return MutationOutcome(
                seed,
                mname,
                "ESCAPE",
                f"missing runtime trap in C23 for {miri_checked_trap} (clang rc={san_rc})",
                report,
                mut_src,
            )

        # Case D: Neither reported UB; verify both exited 0 with identical stdout (no silent crash/divergence)
        if miri_rc != 0 or san_rc != 0 or miri_out != san_out:
            report = (
                f"seed={seed} mutation={mname}\n"
                f"SOUNDNESS ESCAPE: runtime mismatch on accepted program "
                f"(miri rc={miri_rc}, clang rc={san_rc})\n"
                f"miri stdout={miri_out!r} stderr={miri_err!r}\n"
                f"clang stdout={san_out!r} stderr={san_err!r}\n"
            )
            return MutationOutcome(
                seed,
                mname,
                "ESCAPE",
                f"runtime mismatch (miri rc={miri_rc}, clang rc={san_rc})",
                report,
                mut_src,
            )

        return MutationOutcome(seed, mname, "valid_safe", "accepted and ran cleanly on both miri and ASan", "", mut_src)


def save_escape(fail_dir: Path, outcome: MutationOutcome) -> Path:
    fail_dir.mkdir(parents=True, exist_ok=True)
    derp_file = fail_dir / f"soundness_seed_{outcome.seed}_{outcome.mutation}.derp"
    txt_file = fail_dir / f"soundness_seed_{outcome.seed}_{outcome.mutation}.txt"
    derp_file.write_text(outcome.source, encoding="utf-8")
    txt_file.write_text(outcome.report, encoding="utf-8")
    return derp_file


def _worker(args: Tuple[int, str, str, float, Optional[str]]) -> MutationOutcome:
    return evaluate_mutation(*args)


def run_soundness_fuzz(
    count: int,
    seed_start: int,
    derpc: str,
    std_dir: str,
    jobs: int,
    stop_on_fail: bool,
    fail_dir: Path,
    timeout: float,
    quiet: bool = False,
) -> Tuple[int, int, dict[str, int], Optional[MutationOutcome]]:
    """Run `count` soundness mutations. Returns (passed, escapes, stats, first_escape)."""
    if not quiet:
        print(
            f"[soundness_fuzz] Running {count} adversarial mutations "
            f"(seeds {seed_start}..{seed_start + count - 1}, {len(MUTATIONS)} mutation families), "
            f"jobs={jobs}, derpc={derpc}"
        )

    t0 = time.monotonic()
    stats = {"rejected": 0, "trapped_safe": 0, "valid_safe": 0, "ESCAPE": 0}
    first_escape: Optional[MutationOutcome] = None
    seeds = list(range(seed_start, seed_start + count))

    if jobs <= 1 or stop_on_fail:
        for idx, s in enumerate(seeds, start=1):
            outcome = evaluate_mutation(s, derpc, std_dir, timeout)
            stats[outcome.status] = stats.get(outcome.status, 0) + 1
            if outcome.status == "ESCAPE":
                if first_escape is None:
                    first_escape = outcome
                if fail_dir is not None:
                    saved = save_escape(fail_dir, outcome)
                    if not quiet:
                        print(
                            f"[soundness_fuzz] ESCAPE iter={idx} seed={s} mut={outcome.mutation}: "
                            f"{outcome.reason} -> {saved}"
                        )
                if stop_on_fail:
                    break
            if not quiet and idx % 200 == 0:
                dt = time.monotonic() - t0
                print(f"[soundness_fuzz] progress {idx}/{count} stats={stats} ({dt:.1f}s)")
    else:
        work = [(s, derpc, std_dir, timeout, None) for s in seeds]
        with concurrent.futures.ProcessPoolExecutor(max_workers=jobs) as pool:
            for idx, outcome in enumerate(pool.map(_worker, work, chunksize=8), start=1):
                stats[outcome.status] = stats.get(outcome.status, 0) + 1
                if outcome.status == "ESCAPE":
                    if first_escape is None:
                        first_escape = outcome
                    if fail_dir is not None:
                        saved = save_escape(fail_dir, outcome)
                        if not quiet:
                            print(
                                f"[soundness_fuzz] ESCAPE iter={idx} seed={outcome.seed} mut={outcome.mutation}: "
                                f"{outcome.reason} -> {saved}"
                            )
                if not quiet and idx % 200 == 0:
                    dt = time.monotonic() - t0
                    print(f"[soundness_fuzz] progress {idx}/{count} stats={stats} ({dt:.1f}s)")

    dt = time.monotonic() - t0
    passed = stats["rejected"] + stats["trapped_safe"] + stats["valid_safe"]
    escapes = stats["ESCAPE"]
    if not quiet:
        print(
            f"[soundness_fuzz] DONE: {passed} safe ({stats['rejected']} statically rejected, "
            f"{stats['trapped_safe']} safely trapped, {stats['valid_safe']} valid), "
            f"{escapes} soundness escapes in {dt:.2f}s"
        )
    return passed, escapes, stats, first_escape


def main() -> int:
    parser = argparse.ArgumentParser(description="Adversarial soundness mutator for DerpLang")
    parser.add_argument("--count", type=int, default=1000, help="Number of adversarial mutations to run")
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
    parser.add_argument("--timeout", type=float, default=15.0, help="Per-subprocess timeout in seconds")
    args = parser.parse_args()

    passed, escapes, _, _ = run_soundness_fuzz(
        count=args.count,
        seed_start=args.seed_start,
        derpc=os.path.abspath(args.derpc),
        std_dir=os.path.abspath(args.std_dir),
        jobs=args.jobs,
        stop_on_fail=args.stop_on_fail,
        fail_dir=Path(args.fail_dir),
        timeout=args.timeout,
    )
    return 0 if escapes == 0 and passed == args.count else 1


if __name__ == "__main__":
    raise SystemExit(main())
