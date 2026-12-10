#!/usr/bin/env python3
"""Compiler Crash / ASan / UBSan / LSan / ICE Fuzzer for DerpLang.

Mutates real corpus programs from `tests/pass/*.derp`, `tests/fail/*.derp`,
`tests/verify_*/*.derp`, and fresh `gen.py` seeds with semantic-preserving
(~60% weight) and chaotic/structural (~40% weight) mutators, then drives the
full compiler pipeline on a sanitized `derpc` binary:
  1. `derpc check`
  2. If `check` exits 0:
     - `derpc emit-c` (MUST exit 0; non-zero is a real compiler ICE!)
     - `derpc miri` (3.0s timeout; ignores timeouts & guest MIRI-UB, catches crashes/sanitizers/traps)
     - `derpc verify` (20% or whenever requires/ensures/invariant appears, when `z3` is in PATH;
       `DERP_NO_VERIFY_CACHE=1`, 8.0s timeout; ignores timeouts, catches crashes/sanitizers/traps)

Tracks timeouts separately from hard crashes/ICEs; only hard crashes,
sanitizer violations, and emit-c-after-check-ok ICEs fail the batch.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import glob
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

import gen  # noqa: E402

CRASH_MARKERS = (
    "AddressSanitizer",
    "LeakSanitizer",
    "UndefinedBehaviorSanitizer",
    "runtime error:",
    "SUMMARY: Sanitizer",
    "derplang trap:",
    "Segmentation fault",
    "Assertion",
)

KEYWORDS = [
    "fn", "let", "var", "move", "inout", "own", "linear", "struct", "enum",
    "interface", "impl", "with", "can", "trust", "comptime", "scoped", "dyn",
    "defer", "errdefer", "match", "if", "else", "while", "for", "loop",
    "break", "continue", "return", "try", "subscript", "yield", "requires",
    "ensures", "invariant", "bitfield", "distinct", "static", "const", "pub",
    "Slice", "MutSlice", "Option", "Result", "Some", "None", "Ok", "Err",
    "Alloc", "Block", "RawPtr", "Mmio", "Panic", "Ffi", "cap", "E",
    "??", "=>", "->", "..", "::", "|", "{", "}", "[", "]", "(", ")", ";", ",",
]

INT_TYPE_LIST = ["i8", "i16", "i32", "i64", "isize", "u8", "u16", "u32", "u64", "usize"]

OP_CLASSES = [
    ["+%", "-%", "*%", "+", "-", "*", "/", "%", "&", "|", "^"],
    ["==", "!=", "<=", ">=", "<", ">"],
    ["&&", "||"],
    ["<<", ">>"],
    ["+=", "-=", "*=", "&=", "|=", "^="],
]

# ~60% semantic-preserving mutators, ~40% structural/chaotic mutators
STRATEGY_WEIGHTS: List[Tuple[str, float]] = [
    ("op_swap", 15.0),
    ("type_swap", 15.0),
    ("mode_swap", 15.0),
    ("stmt_wrap_shuffle", 15.0),
    ("token_swap", 5.0),
    ("line_delete_dup", 5.0),
    ("splice", 5.0),
    ("truncate", 5.0),
    ("inject_v2_chaos", 5.0),
    ("deep_nest", 5.0),
    ("bitflip_ascii", 5.0),
    ("attr_chaos", 5.0),
]

STRATEGY_NAMES = [s for s, _ in STRATEGY_WEIGHTS]
STRATEGY_PROBS = [w for _, w in STRATEGY_WEIGHTS]


def load_corpus() -> List[str]:
    files = sorted(
        set(
            glob.glob(str(REPO_ROOT / "tests" / "pass" / "*.derp"))
            + glob.glob(str(REPO_ROOT / "tests" / "fail" / "*.derp"))
            + glob.glob(str(REPO_ROOT / "tests" / "verify_*" / "*.derp"))
        )
    )
    corpus: List[str] = []
    for p in files:
        try:
            txt = Path(p).read_text(encoding="utf-8", errors="ignore")
            if 20 < len(txt) < 40000:
                corpus.append(txt)
        except OSError:
            pass
    return corpus


def _mut_op_swap(src: str, rng: random.Random) -> str:
    """Swap operators within the same precedence/semantic class."""
    out = src
    for _ in range(rng.randint(1, 5)):
        cls = rng.choice(OP_CLASSES)
        # Match longest operators first, avoiding comments/strings best-effort via word boundaries/spaces
        pat = re.compile(
            r"(?<=[\s\w\)\]])("
            + "|".join(re.escape(op) for op in sorted(cls, key=len, reverse=True))
            + r")(?=[\s\w\(\[])"
        )
        matches = list(pat.finditer(out))
        if not matches:
            continue
        m = rng.choice(matches)
        cur = m.group(1)
        others = [o for o in cls if o != cur]
        if others:
            rep = rng.choice(others)
            out = out[: m.start(1)] + rep + out[m.end(1) :]
    return out


def _mut_type_swap(src: str, rng: random.Random) -> str:
    """Swap integer width/signedness types and numeric literal suffixes."""
    out = src
    ty_pat = re.compile(r"\b(i8|i16|i32|i64|isize|u8|u16|u32|u64|usize)\b")
    lit_pat = re.compile(r"\b(\d+)(i8|i16|i32|i64|isize|u8|u16|u32|u64|usize)\b")
    for _ in range(rng.randint(1, 4)):
        if rng.random() < 0.6:
            matches = list(ty_pat.finditer(out))
            if matches:
                m = rng.choice(matches)
                rep = rng.choice([t for t in INT_TYPE_LIST if t != m.group(1)])
                out = out[: m.start()] + rep + out[m.end() :]
        else:
            matches = list(lit_pat.finditer(out))
            if matches:
                m = rng.choice(matches)
                rep = rng.choice([t for t in INT_TYPE_LIST if t != m.group(2)])
                out = out[: m.start(2)] + rep + out[m.end(2) :]
    return out


def _mut_mode_swap(src: str, rng: random.Random) -> str:
    """Swap parameter/call-site ownership modes (`inout`/`own`/`move`/``) or `let`/`var`."""
    out = src
    mode_pat = re.compile(r"\b(inout|own|move)\s+")
    bind_pat = re.compile(r"\b(let|var)\s+")
    for _ in range(rng.randint(1, 4)):
        choice = rng.randrange(3)
        if choice == 0:
            matches = list(mode_pat.finditer(out))
            if matches:
                m = rng.choice(matches)
                rep = rng.choice(["inout ", "own ", "move ", ""])
                out = out[: m.start()] + rep + out[m.end() :]
        elif choice == 1:
            matches = list(bind_pat.finditer(out))
            if matches:
                m = rng.choice(matches)
                rep = "var " if m.group(1) == "let" else "let "
                out = out[: m.start()] + rep + out[m.end() :]
        else:
            # Insert a mode keyword before a function parameter or call argument
            arg_pat = re.compile(r"([\(,]\s*)([A-Za-z_][A-Za-z0-9_]*)")
            matches = list(arg_pat.finditer(out))
            if matches:
                m = rng.choice(matches)
                if m.group(2) not in ("inout", "own", "move", "self", "return", "if", "match"):
                    kw = rng.choice(["inout ", "own ", "move "])
                    out = out[: m.start(2)] + kw + out[m.start(2) :]
    return out


def _mut_stmt_wrap_shuffle(src: str, rng: random.Random) -> str:
    """Duplicate/swap complete `;`-terminated statements or wrap one in if/defer/with."""
    lines = src.splitlines()
    stmt_idxs = [
        i
        for i, ln in enumerate(lines)
        if ln.strip().endswith(";")
        and not ln.strip().startswith(("import ", "const ", "static ", "//", "type ", "distinct ", "pub const "))
        and (ln.startswith("    ") or ln.startswith("\t"))
    ]
    if not stmt_idxs:
        return _mut_op_swap(src, rng)
    out = list(lines)
    for _ in range(rng.randint(1, 3)):
        if not stmt_idxs:
            break
        act = rng.randrange(4)
        idx = rng.choice(stmt_idxs)
        if idx >= len(out):
            continue
        ln = out[idx]
        indent = ln[: len(ln) - len(ln.lstrip())]
        body = ln.strip()
        if act == 0:
            # Duplicate statement
            out.insert(idx, ln)
        elif act == 1 and len(stmt_idxs) >= 2:
            # Swap two statements
            idx2 = rng.choice(stmt_idxs)
            if idx2 < len(out):
                out[idx], out[idx2] = out[idx2], out[idx]
        elif act == 2:
            # Wrap statement in `if true { ... }` or `defer { ... }`
            wrapper = rng.choice(["if true", "if false", "defer", "errdefer"])
            out[idx] = f"{indent}{wrapper} {{ {body} }}"
        else:
            # Wrap in a scoped block or `with` if FuzzClock/FuzzSink appears
            if "FuzzClock" in src and "outer_clk" in src:
                out[idx] = f"{indent}with FuzzClock = outer_clk {{ {body} }}"
            else:
                out[idx] = f"{indent}{{ {body} }}"
    return "\n".join(out) + "\n"


def mutate_source(corpus: List[str], seed: int) -> Tuple[str, str]:
    rng = random.Random(seed)
    if corpus and rng.random() < 0.70:
        src = rng.choice(corpus)
    else:
        src = gen.generate_program(seed)

    strategy = rng.choices(STRATEGY_NAMES, weights=STRATEGY_PROBS, k=1)[0]

    if strategy == "op_swap":
        return strategy, _mut_op_swap(src, rng)
    if strategy == "type_swap":
        return strategy, _mut_type_swap(src, rng)
    if strategy == "mode_swap":
        return strategy, _mut_mode_swap(src, rng)
    if strategy == "stmt_wrap_shuffle":
        return strategy, _mut_stmt_wrap_shuffle(src, rng)

    lines = src.splitlines()
    if strategy == "token_swap":
        toks = re.findall(r"[A-Za-z_][A-Za-z0-9_]*|\d+|\"[^\"]*\"|\S|\s+", src)
        for _ in range(rng.randint(2, 12)):
            if not toks:
                break
            idx = rng.randrange(len(toks))
            act = rng.randrange(3)
            if act == 0:
                toks[idx] = rng.choice(KEYWORDS)
            elif act == 1:
                toks[idx] = ""
            else:
                toks.insert(idx, rng.choice(KEYWORDS) + " ")
        return strategy, "".join(toks)

    if strategy == "line_delete_dup" and lines:
        out = list(lines)
        for _ in range(rng.randint(1, 8)):
            if not out:
                break
            op = rng.randrange(3)
            i = rng.randrange(len(out))
            if op == 0:
                out.pop(i)
            elif op == 1:
                out.insert(i, out[rng.randrange(len(out))])
            else:
                j = rng.randrange(len(out))
                out[i], out[j] = out[j], out[i]
        return strategy, "\n".join(out) + "\n"

    if strategy == "splice" and len(corpus) >= 2:
        other = rng.choice(corpus).splitlines()
        if lines and other:
            a = rng.randrange(len(lines))
            b = rng.randrange(len(other))
            c = min(len(other), b + rng.randint(1, 30))
            out = lines[:a] + other[b:c] + lines[a:]
            return strategy, "\n".join(out) + "\n"

    if strategy == "truncate" and len(src) > 10:
        cut = rng.randint(1, len(src) - 1)
        return strategy, src[:cut]

    if strategy == "inject_v2_chaos" and lines:
        snippets = [
            "with Clock = inout x, Bad = 1 { if let Some(a) = None { a ?? return; } }",
            "let Ok(v) = try f(|| move || { let _ = x; }) else { break; };",
            "@derive(NonExistent, std.json.Json) linear struct Bad[T, const N: usize] { a: Slice[T], }",
            "fn f[cap E](g: linear scoped fn(inout u64) -> () can(E, Unknown)) can(E, Bad) { g(inout x); }",
            "comptime for f in fields_of[u64]() { comptime if f.unknown { fmt_into(inout w, \"{}{z}\", 1); } }",
            "subscript at[i: usize](inout self) -> u64 { defer { yield inout self.a; } yield self.b; }",
        ]
        pos = rng.randrange(len(lines))
        lines.insert(pos, rng.choice(snippets))
        return strategy, "\n".join(lines) + "\n"

    if strategy == "deep_nest":
        # Stay at 40..63 so deep ASTs stay under the parser depth cap and reach check/mir/c23
        n = rng.randint(40, 63)
        kind = rng.choice(["parens", "braces", "if", "with"])
        if kind == "parens":
            body = "(" * n + "1u64" + ")" * n
            return strategy, f"fn main() -> i32 {{ let x = {body}; return (x & 1u64) as i32; }}\n"
        if kind == "braces":
            body = "{ " * n + "1u64" + " }" * n
            return strategy, f"fn main() -> i32 {{ let x = {body}; return (x & 1u64) as i32; }}\n"
        if kind == "if":
            body = "if true { " * n + "1u64" + " } else { 0u64 }" * n
            return strategy, f"fn main() -> i32 {{ let x = {body}; return (x & 1u64) as i32; }}\n"
        body = "with A = x { " * n + "0" + " }" * n
        return (
            strategy,
            f"interface A {{ fn f(self); }}\nstruct S {{}}\nimpl A for S {{ fn f(self) {{}} }}\n"
            f"fn main() -> i32 {{ let x = S {{}}; return {body}; }}\n",
        )

    if strategy == "attr_chaos" and lines:
        attrs = [
            "@section(\"\")", "@align(0)", "@align(9999999999999)",
            "@packed", "@repr(C)", "@export(\"C\")", "@extern(\"C\")",
            "@irq_handler", "@proof_cap(Bad)", "@derive()", "@abi(\"bad\")",
        ]
        for _ in range(rng.randint(1, 5)):
            lines.insert(rng.randrange(len(lines)), rng.choice(attrs))
        return strategy, "\n".join(lines) + "\n"

    # bitflip_ascii
    b = bytearray(src.encode("utf-8", errors="ignore"))
    for _ in range(rng.randint(1, 10)):
        if b:
            b[rng.randrange(len(b))] = rng.randint(1, 126)
    return strategy, b.decode("utf-8", errors="ignore")


def _find_crash_marker(text: str) -> Optional[str]:
    for m in CRASH_MARKERS:
        if m in text:
            return m
    return None


def test_one(
    seed: int,
    corpus: List[str],
    derpc: str,
    std_dir: str,
    timeout: float,
    has_z3: bool,
) -> Tuple[int, str, str, Optional[str], str]:
    """Run one mutated seed. Returns (seed, strategy, status, err_msg, src).
    status is one of: "ok", "timeout", "crash".
    """
    strategy, src = mutate_source(corpus, seed)
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    env["DERP_NO_VERIFY_CACHE"] = "1"
    env.setdefault("ASAN_OPTIONS", "detect_leaks=1:abort_on_error=1")
    env.setdefault("UBSAN_OPTIONS", "halt_on_error=1:print_stacktrace=1")

    with tempfile.TemporaryDirectory(prefix=f"derp_crash_{seed}_") as td:
        env["DERP_VERIFY_CACHE_DIR"] = os.path.join(td, "z3_cache")
        miri_env = {
            "PATH": "",
            "DERP_STD_DIR": std_dir,
            "ASAN_OPTIONS": env["ASAN_OPTIONS"],
            "UBSAN_OPTIONS": env["UBSAN_OPTIONS"],
        }
        src_path = os.path.join(td, "fuzz.derp")
        out_c = os.path.join(td, "out.c")
        with open(src_path, "w", encoding="utf-8") as f:
            f.write(src)

        # 1. `derpc check`
        try:
            proc = subprocess.run([derpc, "check", src_path], capture_output=True, text=True, env=env, timeout=timeout)
        except subprocess.TimeoutExpired:
            return seed, strategy, "timeout", f"TIMEOUT ({timeout}s) during check", src
        combined = proc.stdout + "\n" + proc.stderr
        if proc.returncode < 0 or proc.returncode >= 128:
            return seed, strategy, "crash", f"CRASH rc={proc.returncode} during check:\n{combined[:1200]}", src
        mk = _find_crash_marker(combined)
        if mk is not None:
            return seed, strategy, "crash", f"SANITIZER/TRAP ({mk}) during check:\n{combined[:1200]}", src

        if proc.returncode == 0:
            # 2. `derpc emit-c`: MUST succeed when `check` succeeded (rc != 0 is a real compiler ICE!)
            try:
                p2 = subprocess.run(
                    [derpc, "emit-c", src_path, "-o", out_c],
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=timeout,
                )
            except subprocess.TimeoutExpired:
                return seed, strategy, "timeout", f"TIMEOUT ({timeout}s) during emit-c", src
            c2 = p2.stdout + "\n" + p2.stderr
            if p2.returncode < 0 or p2.returncode >= 128:
                return seed, strategy, "crash", f"CRASH rc={p2.returncode} during emit-c:\n{c2[:1200]}", src
            mk2 = _find_crash_marker(c2)
            if mk2 is not None:
                return seed, strategy, "crash", f"SANITIZER/TRAP ({mk2}) during emit-c:\n{c2[:1200]}", src
            if p2.returncode != 0:
                return (
                    seed,
                    strategy,
                    "crash",
                    f"COMPILER ICE: emit-c failed (rc={p2.returncode}) after check passed:\n{c2[:1200]}",
                    src,
                )

            # 3. `derpc miri` (3.0s timeout; ignore timeout/normal guest errors, catch compiler crashes/sanitizers!)
            try:
                p3 = subprocess.run(
                    [derpc, "miri", src_path],
                    capture_output=True,
                    text=True,
                    env=miri_env,
                    timeout=min(3.0, timeout),
                )
                c3 = p3.stdout + "\n" + p3.stderr
                if p3.returncode < 0 or p3.returncode >= 128:
                    return seed, strategy, "crash", f"CRASH rc={p3.returncode} during miri:\n{c3[:1200]}", src
                mk3 = _find_crash_marker(c3)
                if mk3 is not None:
                    return seed, strategy, "crash", f"SANITIZER/TRAP ({mk3}) during miri:\n{c3[:1200]}", src
            except subprocess.TimeoutExpired:
                # Non-terminating mutated loop under miri: ignore
                pass

            # 4. `derpc verify` (for 20% of check==0 inputs or whenever contracts appear, when z3 is available)
            has_contract = ("requires" in src) or ("ensures" in src) or ("invariant" in src)
            if has_z3 and (has_contract or (seed % 5 == 0)):
                try:
                    p4 = subprocess.run(
                        [derpc, "verify", src_path],
                        capture_output=True,
                        text=True,
                        env=env,
                        timeout=min(8.0, timeout),
                    )
                    c4 = p4.stdout + "\n" + p4.stderr
                    if p4.returncode < 0 or p4.returncode >= 128:
                        return seed, strategy, "crash", f"CRASH rc={p4.returncode} during verify:\n{c4[:1200]}", src
                    mk4 = _find_crash_marker(c4)
                    if mk4 is not None:
                        return seed, strategy, "crash", f"SANITIZER/TRAP ({mk4}) during verify:\n{c4[:1200]}", src
                except subprocess.TimeoutExpired:
                    # Z3 timeout on mutated program: ignore
                    pass

    return seed, strategy, "ok", None, ""


def main() -> int:
    ap = argparse.ArgumentParser(description="Compiler crash/ASan/UBSan/LSan/ICE fuzzer for DerpLang")
    ap.add_argument("--count", type=int, default=1000)
    ap.add_argument("--seed-start", type=int, default=0)
    ap.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"))
    ap.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"))
    ap.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 4))
    ap.add_argument("--timeout", type=float, default=12.0)
    ap.add_argument("--fail-dir", type=str, default=str(REPO_ROOT / "target" / "fuzz-failures"))
    args = ap.parse_args()

    corpus = load_corpus()
    has_z3 = shutil.which("z3") is not None
    fail_dir = Path(args.fail_dir)
    t0 = time.monotonic()
    crashes = 0
    timeouts = 0
    done = 0
    print(
        f"[crash_fuzz] Running {args.count} mutations (corpus={len(corpus)}, jobs={args.jobs}, "
        f"timeout={args.timeout}s, z3={'yes' if has_z3 else 'no'}, derpc={args.derpc})"
    )
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.jobs) as ex:
        futs = [
            ex.submit(
                test_one,
                args.seed_start + i,
                corpus,
                os.path.abspath(args.derpc),
                os.path.abspath(args.std_dir),
                args.timeout,
                has_z3,
            )
            for i in range(args.count)
        ]
        for fut in concurrent.futures.as_completed(futs):
            seed, strategy, status, err, src = fut.result()
            done += 1
            if status == "timeout":
                timeouts += 1
            elif status == "crash" and err is not None:
                crashes += 1
                fail_dir.mkdir(parents=True, exist_ok=True)
                p = fail_dir / f"crash_{strategy}_seed{seed}.derp"
                p.write_text(src, encoding="utf-8")
                (fail_dir / f"crash_{strategy}_seed{seed}.log").write_text(err, encoding="utf-8")
                print(f"[crash_fuzz] CRASH seed={seed} strategy={strategy}: {err.splitlines()[0]} -> {p}")
            if done % 500 == 0:
                dt = time.monotonic() - t0
                print(
                    f"[crash_fuzz] progress {done}/{args.count} crashes={crashes} "
                    f"timeouts={timeouts} ({done/max(dt,0.01):.1f}/s)"
                )
    dt = time.monotonic() - t0
    print(
        f"[crash_fuzz] DONE: {done} tested, {crashes} crashes, {timeouts} timeouts "
        f"in {dt:.2f}s ({done/max(dt,0.01):.1f}/s)"
    )
    return 0 if crashes == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
