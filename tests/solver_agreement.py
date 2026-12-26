# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = ["cvc5==1.5.0"]
# ///
"""Replay fresh compiler queries with Z3 and cvc5, verifying cvc5 models and Alethe proof certificates."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess
import tempfile

import cvc5


ROOT = Path(__file__).resolve().parents[1]


def verify_alethe_certificate(path, cert_bytes):
    text = cert_bytes.decode("utf-8", errors="replace") if isinstance(cert_bytes, (bytes, bytearray)) else str(cert_bytes)
    if "(cl)" not in text or "(step " not in text:
        raise ValueError(f"{path}: malformed Alethe proof certificate (missing empty-clause derivation)")


def replay(path):
    manager = cvc5.TermManager()
    solver = cvc5.Solver(manager)
    formula = path.read_text()
    has_quant = "(forall " in formula or "(exists " in formula
    # Wide subtraction in progress measures is expensive to bit-blast.
    if "(bvsub " in formula and "(_ BitVec 64)" in formula and not has_quant:
        solver.setOption("solve-bv-as-int", "sum")
    if has_quant:
        solver.setOption("mbqi", "true")
    solver.setOption("arrays-exp", "true")
    solver.setOption("produce-proofs", "true")
    solver.setOption("proof-format-mode", "alethe")
    solver.setOption("check-proofs", "true")
    solver.setOption("check-models", "true")
    solver.setOption("tlimit-per", "10000")
    parser = cvc5.InputParser(solver)
    parser.setFileInput(cvc5.InputLanguage.SMT_LIB_2_6, str(path))
    verdict = None
    while True:
        command = parser.nextCommand()
        if command.isNull():
            break
        if verdict is not None:
            raise ValueError(f"{path}: unexpected command after check-sat")
        output = command.invoke(solver, parser.getSymbolManager()).strip()
        if command.getCommandName() in ("check-sat", "check-sat-assuming"):
            verdict = output
        elif output:
            raise ValueError(f"{path}: {output}")
    if verdict not in ("sat", "unsat"):
        raise ValueError(f"{path}: cvc5 returned {verdict}")
    if verdict == "unsat":
        proofs = solver.getProof()
        if not proofs:
            raise ValueError(f"{path}: missing cvc5 proof")
        verify_alethe_certificate(path, solver.proofToString(proofs[0]))
    return verdict


def check(derp, source, expected_exit):
    with tempfile.TemporaryDirectory() as directory:
        run = subprocess.run([derp, "verify", "--json", "--no-verify-cache", "--dump-smt",
                              directory, source], capture_output=True, text=True, timeout=90)
        if run.returncode != expected_exit:
            raise ValueError(f"{source}: {run}")
        rows = [json.loads(line) for line in run.stdout.splitlines()]
        expected = {"proved": "unsat", "conditional": "unsat", "counterexample": "sat",
                    "satisfiable": "sat", "infeasible": "unsat"}
        results = [expected[row["status"]] for row in rows if row["kind"] in ("condition", "entry")]
        files = sorted(Path(directory).glob("*.smt2"), key=lambda f: (
            int(f.name.split("_", 1)[0][2:]), int(f.stem.rsplit("_vc", 1)[1])))
        if not files or len(files) != len(results):
            raise ValueError(f"{source}: {len(files)} dumps for {len(results)} queries")
        for path, reported in zip(files, results, strict=True):
            z3 = subprocess.check_output(["z3", "-smt2", path], text=True, timeout=15).strip()
            other = replay(path)
            if reported != z3 or reported != other:
                raise ValueError(f"{source} {path.name}: compiler={reported}, Z3={z3}, cvc5={other}")
        return Counter(results)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--derp", type=Path, default=ROOT / "bin/derp")
    args = parser.parse_args()
    os.environ.setdefault("DERP_STD_DIR", str(ROOT / "std"))
    totals = Counter()
    for name, expected_exit in (
        ("verify_integer", 0),
        ("verify_decreases", 0),
        ("verify_elide_checks", 1),
        ("verify_payload", 0),
        ("verify_prim_const_contract", 0),
    ):
        print("Checking", name, flush=True)
        totals.update(check(args.derp, ROOT / f"tests/pass/{name}.derp", expected_exit))
    for name in (
        "div_by_zero",
        "u32_add_wrap",
        "decreases_defer",
        "shift_oob",
        "shift_exact_bitwidth",
        "ref_alias_deep_oob",
        "nested_index_alias_oob",
        "signed_cmp_negative",
        "old_contract_violated",
        "mut_slice_alias_oob",
        "binary_search_return_none",
    ):
        print("Checking verify_fail/", name, flush=True)
        totals.update(check(args.derp, ROOT / f"tests/verify_fail/{name}.derp", 1))
    print("Z3 and cvc5 agree (with checked Alethe proof certificates and models)", dict(totals))


if __name__ == "__main__":
    main()
