"""Location-only edits retain proofs. Changed assertions require fresh proofs."""
import json
import os
from pathlib import Path
import subprocess
import tempfile


def verify(text, expected):
    source.write_text(text)
    result = subprocess.run(
        [compiler, "verify", "--verify-cache-dir", root / "cache", source],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        env={**os.environ, "DERP_VERIFY_CACHE_STATS": "1", "DERP_NO_VERIFY_CACHE": "0"},
    )
    assert result.returncode == expected, result.stdout
    return result.stdout


compiler = Path(__file__).resolve().parents[1] / "bin/derp"
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    source = root / "proof.derp"
    proof = "pub fn f(x: u8) -> u8 ensures(result <= 15u8) { return x & 15u8; }\n"
    other = "pub fn g(x: u8) -> u8 ensures(result <= 7u8) { return x & 7u8; }\n"
    first = verify(proof + other, 0)
    assert "hits=0/2 " in first and "solver_calls=2" in first, first
    moved = verify("\n" + proof + other, 0)
    assert "hits=2/2 " in moved and "solver_calls=0" in moved, moved
    changed = verify("\n" + proof + other.replace("<= 7", "<= 8"), 0)
    assert "hits=1/2 " in changed and "solver_calls=1" in changed, changed
    failure = verify("\n" + proof + other.replace("<= 7", "< 7"), 1)
    assert "hits=1/2 " in failure and "counterexample" in failure, failure

    # Exercise only the reporting path with a solver that cannot decide.
    # An inconclusive reply must never become a successful cache entry.
    stub = root / "inconclusive"
    for reason in ("timeout", "unknown", "solver_error"):
        stub.write_text(f"#!/bin/sh\necho {reason}\n")
        stub.chmod(0o700)
        proc = subprocess.run(
            [compiler, "verify", "--json", "--no-verify-cache", source],
            env={**os.environ, "Z3": str(stub)}, capture_output=True, text=True,
        )
        assert proc.returncode == 1, proc
        conditions = [row for row in map(json.loads, proc.stdout.splitlines())
                      if row["kind"] == "condition"]
        assert conditions and all(row["status"] == "unknown" and row["reason"] == reason
                                  for row in conditions), conditions

    # A failing predicate must also trap in unverified native code and Miri.
    source.write_text("""
struct Range invariant(self.lo <= self.hi) { lo: usize, hi: usize }
fn make(x: usize) -> Range { return Range { lo: x, hi: 0usize }; }
@test
fn violation() { let b = make(1usize); }
""")
    for mode in (["test"], ["miri", "--test"]):
        proc = subprocess.run([compiler, *mode, source], cwd=root,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        assert proc.returncode != 0 and "contract violat" in proc.stdout, proc.stdout
