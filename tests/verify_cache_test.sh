#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
export DERP_STD_DIR="$root/std"
mkdir -p target
work=$(mktemp -d "$root/target/verify-cache-test.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export TMPDIR="$work"
export DERP_VERIFY_CACHE_STATS=1
unset DERP_NO_VERIFY_CACHE

stage2="$work/derpc_stage2"
asan="$work/derpc_stage2_asan"
cc_flags=(-std=c23 -fno-strict-aliasing -fwrapv)
"$root/bin/derpc" emit-c bootstrap/main.derp -o "$work/stage2.c"
clang "${cc_flags[@]}" -O2 "$work/stage2.c" -o "$stage2"
"$stage2" emit-c bootstrap/main.derp -o "$work/stage3.c"
cmp "$work/stage2.c" "$work/stage3.c"
sha256sum "$work/stage2.c"
clang "${cc_flags[@]}" -O0 -fsanitize=address -fno-omit-frame-pointer "$work/stage2.c" -o "$asan"

driver=examples/verified_dma_driver/driver.derp
negative=tests/verify_fail/div_by_zero.derp
export DERP_VERIFY_CACHE_DIR="$work/sanitized"
export ASAN_OPTIONS=detect_leaks=1:halt_on_error=1
for run in cold warm; do
    "$asan" verify "$driver" >"$work/asan.$run"
    rc=0
    "$asan" verify "$negative" >"$work/asan-fail.$run" 2>"$work/asan-fail.err" || rc=$?
    [[ $rc == 1 && ! -s "$work/asan-fail.err" ]]
    grep -q 'counterexample: a = 0, b = 0' "$work/asan-fail.$run"
done
driver_vcs=$(sed -n 's/^derpc verify cache: hits=0\/\([0-9]\+\) model_hits=0 solver_calls=\1$/\1/p' "$work/asan.cold")
[[ -n "$driver_vcs" && "$driver_vcs" -ge 100 ]]
grep -q "hits=${driver_vcs}/${driver_vcs} model_hits=0 solver_calls=0$" "$work/asan.warm"
grep -q 'hits=1/1 model_hits=1 solver_calls=0$' "$work/asan-fail.warm"

export DERP_VERIFY_CACHE_DIR="$work/cache"
# Redirect just the test child's execvp of Z3, preserving the production CLI.
cat >"$work/solver.c" <<'C'
#include <dlfcn.h>
#include <stdlib.h>
#include <string.h>
int execvp(const char *file, char *const argv[]) {
    int (*next)(const char *, char *const[]) = dlsym(RTLD_NEXT, "execvp");
    const char *solver = getenv("DERP_TEST_SOLVER");
    return next(solver && strcmp(file, "/usr/bin/z3") == 0 ? solver : file, argv);
}
C
clang -shared -fPIC "$work/solver.c" -ldl -o "$work/solver.so"
cat >"$work/test-z3" <<'SH'
#!/bin/sh
if [ "$1" = --version ]; then echo "Z3 test build"; exit 0; fi
printf '%s\n' "$TEST_REPLY"
exit "$TEST_STATUS"
SH
chmod +x "$work/test-z3"
python3 - "$work" "$stage2" "$driver" "$negative" <<'PY'
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import time

work, stage2, driver, negative = map(Path, sys.argv[1:])
stats = re.compile(r"^derpc verify cache: hits=(\d+)/(\d+) model_hits=(\d+) solver_calls=(\d+)\n", re.M)

def run(*args, rc=0, env=None):
    start = time.monotonic_ns()
    proc = subprocess.run([stage2, *args], env=env, capture_output=True, text=True)
    elapsed = (time.monotonic_ns() - start) / 1e6
    assert proc.returncode == rc, (proc, elapsed)
    match = stats.search(proc.stdout)
    assert match, proc.stdout
    return stats.sub("", proc.stdout), tuple(map(int, match.groups())), elapsed

def dumps(folder):
    return {f.name: f.read_bytes() for f in folder.glob("*.smt2")}

cache = Path(os.environ["DERP_VERIFY_CACHE_DIR"])
version = subprocess.check_output(["/usr/bin/z3", "--version"])
prefix = b"derpc-z3-vc-v1\n" + version + b"5\n"
driver_n = None
for src, min_n in [(driver, 100), (Path("tests/pass/verify_nvme_ring.derp"), 90)]:
    # Benchmark the ordinary CLI, including process startup and query construction.
    cold, misses, cold_ms = run("verify", src)
    warm, hits, warm_ms = run("verify", src)
    n = misses[1]
    assert n >= min_n, (src, n, min_n)
    if src == driver:
        driver_n = n
    assert cold == warm and f"{n} VCs proven by Z3" in cold
    assert misses == (0, n, 0, n) and hits == (n, n, 0, 0), (misses, hits)
    assert warm_ms * 3 < cold_ms, (cold_ms, warm_ms)
    print(f"{src.name}: cold {cold_ms:.2f} ms, warm {warm_ms:.2f} ms, {n}/{n} hits, 0 solver calls")

base = work / "dump-base"
assert run("verify", driver, "--dump-smt", base)[1] == (driver_n, driver_n, 0, 0)
baseline = dumps(base)
assert len(baseline) == driver_n
for smt in baseline.values():
    assert (cache / hashlib.sha256(prefix + smt).hexdigest()).read_bytes() == b"unsat\n"

changed = work / "driver.derp"
source = driver.read_text()
assert source.count("while i < count {") == 1
changed.write_text(source.replace("while i < count {", "while i <= count {"))
out, counts, _ = run("verify", changed, "--dump-smt", work / "changed", rc=1)
assert "DL5001" in out and "slice index out of bounds" in out
mutant = dumps(work / "changed")
assert mutant.keys() == baseline.keys()
unchanged = sum(mutant[k] == baseline[k] for k in baseline)
assert 0 < unchanged < driver_n and counts == (unchanged, driver_n, 0, driver_n - unchanged + out.count("DL5001")), counts
print(f"Guard edit: {unchanged} unchanged queries reused, {out.count('DL5001')} failures")

cold, misses, _ = run("verify", negative, rc=1)
warm, hits, _ = run("verify", negative, rc=1)
assert cold == warm and "DL5001" in warm and "counterexample: a = 0, b = 0" in warm
assert misses == (0, 1, 0, 2) and hits == (1, 1, 1, 0)
assert run("verify", negative, "--timeout", "6", rc=1)[1] == misses
assert run("verify", negative, "--no-verify-cache", rc=1)[1] == misses
assert run("verify", negative, env=dict(os.environ, DERP_NO_VERIFY_CACHE="1"), rc=1)[1] == misses

# Even plausible proof output from a solver that exits with an error must miss.
for reply, status in [("unknown", "0"), ("timeout", "0"), ("unsat", "1")]:
    env = dict(os.environ, LD_PRELOAD=str(work / "solver.so"),
               DERP_TEST_SOLVER=str(work / "test-z3"), TEST_REPLY=reply, TEST_STATUS=status)
    for _ in range(2):
        diagnostic, counts, _ = run("verify", negative, rc=1, env=env)
        assert "solver returned unknown/timeout" in diagnostic and counts == (0, 1, 0, 1)

# Two independent writers may publish either complete deterministic answer.
parallel_dir = work / "parallel"
args = [stage2, "verify", negative, "--verify-cache-dir", parallel_dir]
procs = [subprocess.Popen(args, stdout=subprocess.PIPE, text=True) for _ in range(2)]
for proc in procs:
    stdout, _ = proc.communicate()
    assert proc.returncode == 1 and stats.sub("", stdout) == cold
assert run(*args[1:], rc=1)[1] == (1, 1, 1, 0)
assert len(list(parallel_dir.iterdir())) == 2

elide = ["emit-c", "--verify-elide-checks", "tests/pass/verify_elide_checks.derp",
         "--verify-cache-dir", work / "elision"]
_, misses, _ = run(*elide, "-o", work / "cold.c")
_, hits, _ = run(*elide, "-o", work / "warm.c")
assert misses[0] == 0 and misses[3] == hits[0] == hits[1] > 0 and hits[3] == 0
assert (work / "cold.c").read_bytes() == (work / "warm.c").read_bytes()
print("Fixed point, ASan/LSan, counterexample replay, bypass and C23 elision passed")
PY
