"""Check required specializations against derp verify JSON, including their trust boundary."""
import argparse
from collections import Counter, defaultdict
import json
import os
from pathlib import Path
import subprocess
import tomllib

sdk = Path(__file__).resolve().parents[1]


def symbol(module, owner, name):
    return str(Path(module).resolve()) + ":" + (owner + "." if owner else "") + name


def check_group(root, spec, rows):
    entry = root / spec["entry"]
    module = entry.parent / spec["module"]
    obligations = {symbol(module, spec.get("owner", ""), fn): checks for fn, checks in spec["require"].items()}
    allowed = {str((entry.parent / f).resolve()) + ":" + method
               for f, methods in spec.get("boundary", {}).items() for method in methods}
    records = defaultdict(list)
    for row in rows:
        if row["schema"] != 1:
            raise ValueError("unsupported verifier JSON")
        records[symbol(row["file"], row["owner"], row["function"])].append(row)
    errors, methods = [], {}
    if not obligations:
        errors.append("empty obligation set")
    for key, checks in obligations.items():
        events = records[key]
        problems = []
        calls = []
        counts = Counter()
        runtime = 0
        if not events:
            problems.append("missing specialization or method")
        for r in events:
            if r["kind"] == "condition" and r["status"] == "proved":
                counts[r["label"]] += 1
            elif (r["kind"], r["status"]) == ("entry", "satisfiable"):
                continue  # Existence of a model is not a proved safety condition.
            elif (r["kind"], r["status"], r["enforcement"]) == ("precondition", "assumed", "runtime"):
                runtime += 1
            elif (r["kind"], r["status"]) == ("call", "direct"):
                callee = symbol(r["callee_file"], r["callee_owner"], r["label"])
                if callee not in obligations:
                    calls.append(dict(line=r["line"], target=callee, reviewed=callee in allowed,
                                      coverage=records.get(callee, [])))
                    if callee not in allowed:
                        problems.append(f"unreviewed call to {callee}")
            else:
                problems.append(f"{r['line']} {r['status']} {r['label']}")
        if not counts:
            problems.append("no proved conditions")
        if runtime > checks.get("runtime", 0):
            problems.append("unexpected precondition")
        if any(r["raw_write"] for r in events) and not checks.get("raw_write", False):
            problems.append("unexpected raw write")
        for label, minimum in checks["conditions"].items():
            if counts[label] < minimum:
                problems.append(f"{label} needs {minimum}, got {counts[label]}")
        methods[key] = dict(proved=counts, events=events, boundary=calls, errors=problems)
        errors.extend(f"{key} {issue}" for issue in problems)
    return dict(entry=str(entry), methods=methods, errors=errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--derp", default=os.environ.get("DERP") or os.environ.get("DERPC") or (sdk / "bin/derp"))
    args = parser.parse_args()
    os.environ.setdefault("DERP_STD_DIR", str(sdk / "std"))
    groups = tomllib.loads(args.manifest.read_text())["proof"]
    if not groups:
        raise ValueError("empty proof manifest")
    reports = []
    results = {}
    for spec in groups:
        root = Path(os.environ["DERP_STD_DIR"]).resolve() if spec.get("sdk") else args.manifest.resolve().parent
        entry = root / spec["entry"]
        if entry not in results:
            result = subprocess.run([args.derp, "verify", "--freestanding", "--no-alloc", "--json", entry],
                                    text=True, stdout=subprocess.PIPE, timeout=180)
            results[entry] = (result.returncode, list(map(json.loads, result.stdout.splitlines())))
        status, rows = results[entry]
        report = check_group(root, spec, rows)
        if status:
            report["errors"].append(f"verifier exit {status} for {entry}")
            report["failed_conditions"] = [r for r in rows if r["kind"] == "condition" and r["status"] != "proved"]
        reports.append(report)
    errors = [e for report in reports for e in report["errors"]]
    methods = [m for report in reports for m in report["methods"].values()]
    summary = dict(passed=not errors, methods=len(methods), proved=sum(sum(m["proved"].values()) for m in methods),
                   boundary_calls=sum(len(m["boundary"]) for m in methods))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(dict(summary=summary, reports=reports), indent=2) + "\n")
    print(json.dumps(summary))
    if errors:
        raise SystemExit("\n".join(errors))


if __name__ == "__main__":
    main()
