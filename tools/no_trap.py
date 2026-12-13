"""Conservative freestanding gate for a top-level leaf, with no check elision."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("entry", type=Path)
parser.add_argument("function")
parser.add_argument("--target", default="x86_64-unknown-none-elf")
parser.add_argument("--derp", default=os.environ.get("DERP", root / "bin/derp"))
args = parser.parse_args()
os.environ.setdefault("DERP_STD_DIR", str(root / "std"))


def reject(reason):
    sys.exit(f"{args.function}: {reason}")


if not re.fullmatch(r"[a-zA-Z_]\w*", args.function, re.ASCII):
    reject("expected a top-level function name")
proof = subprocess.run([args.derp, "verify", "--json", "--freestanding", "--target", args.target, args.entry],
                       stdout=subprocess.PIPE, text=True, timeout=90)
if proof.returncode not in (0, 1):
    reject("verifier failed")
rows = [json.loads(line) for line in proof.stdout.splitlines()]
selected = [r for r in rows if r.get("function") == args.function and Path(r["file"]).resolve() == args.entry.resolve()]
if not selected or any(r["kind"] != "condition" or r["status"] != "proved" or r["raw_write"] for r in selected):
    reject("requires proved conditions without assumptions, unknown calls or raw writes")
symbol = "dl_fn_m0_" + args.function
with tempfile.TemporaryDirectory() as work:
    c = Path(work) / "leaf.c"
    subprocess.run([args.derp, "emit-c", "--freestanding", "--target", args.target, args.entry, "-o", c], check=True)
    source = c.read_text()
    definition = re.findall(r"^static [^\n]*?\b" + symbol + r"\([^;\n]*\) \{\n(.*?)^\}", source, re.M | re.S)
    if len(definition) != 1 or re.search(r"\b(dl_fn_|dl_ext_|__builtin_unreachable)", definition[0]):
        reject("expected one independent leaf without unreachable assumptions")
    # Keep the actual standalone body even with no caller and no public C ABI.
    with c.open("a") as out:
        out.write(f"\n__attribute__((used)) static __typeof__(&{symbol}) keep_leaf = &{symbol};\n")
    ir = subprocess.check_output(["clang", "--target=" + args.target, "-ffreestanding", "-std=c23",
                                  "-O3", "-fwrapv", "-fno-strict-aliasing", "-fno-builtin", "-fno-stack-protector",
                                  *(["-march=armv8-a", "-mcmodel=small", "-mno-outline-atomics", "-mgeneral-regs-only", "-mstrict-align"]
                                    if args.target.startswith("aarch64") else ["-march=x86-64", "-mno-mmx", "-mno-avx", "-mcmodel=kernel"]),
                                  "-mno-red-zone", "-S", "-emit-llvm", c, "-o", "-"], text=True)
    body = re.search(r"^define [^\n]*@" + symbol + r"\(.*?^\}", ir, re.S | re.M)
    if not body:
        reject("missing LLVM body")
    for line in body[0].splitlines():
        if re.search(r"\b(unreachable|invoke|callbr|resume|indirectbr)\b", line):
            reject(line.strip())
        if re.search(r"\bcall\b", line) and not re.search(
            r"@llvm\.(?:[su](?:add|sub|mul)\.with\.overflow|[su](?:max|min)|(?:memcpy|memset)|lifetime\.(?:start|end))\.", line
        ):
            reject("remaining call " + line.strip())
print(f"{args.function} ({args.target}): {len(selected)} proved conditions, no trap in optimized leaf IR")
