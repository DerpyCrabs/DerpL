#!/usr/bin/env python3
"""Compiler Crash / ASan / UBSan / LSan / Hang Fuzzer for DerpLang.

Mutates real corpus programs from `tests/pass/*.derp`, `tests/fail/*.derp`, and
`gen.py` seeds with structural, token-level, splice, nesting, and truncation
mutators, then feeds them to a sanitized `derpc` binary (`check`, and `emit-c`
if `check` succeeds). Any signal/crash, ASan/UBSan/LSan violation, or hang > timeout
saves a deterministic reproducer under `--fail-dir`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import glob
import os
import random
import re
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


def load_corpus() -> List[str]:
    files = sorted(
        glob.glob(str(REPO_ROOT / "tests" / "pass" / "*.derp"))
        + glob.glob(str(REPO_ROOT / "tests" / "fail" / "*.derp"))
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


def mutate_source(corpus: List[str], seed: int) -> Tuple[str, str]:
    rng = random.Random(seed)
    if corpus and rng.random() < 0.75:
        src = rng.choice(corpus)
    else:
        src = gen.generate_program(seed)

    strategy = rng.choice([
        "token_swap",
        "line_delete_dup",
        "splice",
        "truncate",
        "inject_v2_chaos",
        "deep_nest",
        "bitflip_ascii",
        "attr_chaos",
    ])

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
        n = rng.randint(20, 80)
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
        return strategy, f"interface A {{ fn f(self); }}\nstruct S {{}}\nimpl A for S {{ fn f(self) {{}} }}\nfn main() -> i32 {{ let x = S {{}}; return {body}; }}\n"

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


def test_one(seed: int, corpus: List[str], derpc: str, std_dir: str, timeout: float) -> Tuple[int, str, Optional[str], str]:
    strategy, src = mutate_source(corpus, seed)
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    env.setdefault("ASAN_OPTIONS", "detect_leaks=1:abort_on_error=1")
    with tempfile.TemporaryDirectory(prefix=f"derp_crash_{seed}_") as td:
        src_path = os.path.join(td, "fuzz.derp")
        out_c = os.path.join(td, "out.c")
        with open(src_path, "w", encoding="utf-8") as f:
            f.write(src)
        for subcmd in ([derpc, "check", src_path],):
            try:
                proc = subprocess.run(subcmd, capture_output=True, text=True, env=env, timeout=timeout)
            except subprocess.TimeoutExpired:
                return seed, strategy, f"TIMEOUT ({timeout}s) during check", src
            combined = proc.stdout + "\n" + proc.stderr
            if proc.returncode < 0:
                return seed, strategy, f"CRASH signal {-proc.returncode} during check:\n{combined[:1200]}", src
            for m in CRASH_MARKERS:
                if m in combined:
                    return seed, strategy, f"SANITIZER/TRAP ({m}) during check:\n{combined[:1200]}", src
            if proc.returncode == 0:
                try:
                    p2 = subprocess.run([derpc, "emit-c", src_path, "-o", out_c], capture_output=True, text=True, env=env, timeout=timeout)
                except subprocess.TimeoutExpired:
                    return seed, strategy, f"TIMEOUT ({timeout}s) during emit-c", src
                c2 = p2.stdout + "\n" + p2.stderr
                if p2.returncode < 0:
                    return seed, strategy, f"CRASH signal {-p2.returncode} during emit-c:\n{c2[:1200]}", src
                for m in CRASH_MARKERS:
                    if m in c2:
                        return seed, strategy, f"SANITIZER/TRAP ({m}) during emit-c:\n{c2[:1200]}", src
    return seed, strategy, None, ""


def main() -> int:
    ap = argparse.ArgumentParser(description="Compiler crash/ASan/LSan fuzzer for DerpLang")
    ap.add_argument("--count", type=int, default=1000)
    ap.add_argument("--seed-start", type=int, default=0)
    ap.add_argument("--derpc", type=str, default=str(REPO_ROOT / "bin" / "derpc"))
    ap.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"))
    ap.add_argument("--jobs", type=int, default=min(16, os.cpu_count() or 4))
    ap.add_argument("--timeout", type=float, default=5.0)
    ap.add_argument("--fail-dir", type=str, default=str(REPO_ROOT / "target" / "fuzz-failures"))
    args = ap.parse_args()

    corpus = load_corpus()
    fail_dir = Path(args.fail_dir)
    t0 = time.monotonic()
    crashes = 0
    done = 0
    print(f"[crash_fuzz] Running {args.count} mutations (corpus={len(corpus)}, jobs={args.jobs}, derpc={args.derpc})")
    with concurrent.futures.ProcessPoolExecutor(max_workers=args.jobs) as ex:
        futs = [
            ex.submit(test_one, args.seed_start + i, corpus, os.path.abspath(args.derpc), os.path.abspath(args.std_dir), args.timeout)
            for i in range(args.count)
        ]
        for fut in concurrent.futures.as_completed(futs):
            seed, strategy, err, src = fut.result()
            done += 1
            if err is not None:
                crashes += 1
                fail_dir.mkdir(parents=True, exist_ok=True)
                p = fail_dir / f"crash_{strategy}_seed{seed}.derp"
                p.write_text(src, encoding="utf-8")
                (fail_dir / f"crash_{strategy}_seed{seed}.log").write_text(err, encoding="utf-8")
                print(f"[crash_fuzz] CRASH seed={seed} strategy={strategy}: {err.splitlines()[0]} -> {p}")
            if done % 500 == 0:
                dt = time.monotonic() - t0
                print(f"[crash_fuzz] progress {done}/{args.count} crashes={crashes} ({done/max(dt,0.01):.1f}/s)")
    dt = time.monotonic() - t0
    print(f"[crash_fuzz] DONE: {done} tested, {crashes} crashes in {dt:.2f}s ({done/max(dt,0.01):.1f}/s)")
    return 0 if crashes == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
