"""Replay trusted local solution histories against independent fixed SDK tests."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess as sp
import tempfile


def sha(data):
    return hashlib.sha256(data).hexdigest()


def grade(compiler, root, name, task, source):
    includes = []
    if name == "ext4":
        includes = ["-I", root.parent / "AluminOS-DerpLang/services/ext4"]
    if name == "transaction":
        includes = ["-I", root / "libs/sqlite"]
    profile = {"no-alloc": ["--freestanding", "--no-alloc"], "freestanding": ["--freestanding"], "linux": []}
    phases = {}
    counts = {}
    result = dict(source=sha(source), bytes=len(source), phases=phases, policy=counts)
    with tempfile.TemporaryDirectory() as work:
        base = Path(work)
        (base / "candidate.derp").write_bytes(source)
        manifest = base / "derp.toml"
        manifest.write_text(f'''[package]
name = "candidate"
entry = "candidate.derp"
[policy]
allow_imports = {json.dumps(task["imports"])}
forbid_caps = ["Assume", "RawPtr"]
max_trust_per_file = 0
max_extern_per_file = 0
max_discarded_results_per_file = 0
''')
        verifier = root / "tests/autonomy" / name / "check.derp"
        commands = {
            "check": ["check", manifest, "--json", *includes, *profile[task["profile"]]],
            "behavior": ["test", verifier, "-I", base, *includes, "--sanitize",
                         *(["-lsqlite3"] if name == "transaction" else [])],
        }
        for phase, args in commands.items():
            try:
                run = sp.run([compiler, *args], stdout=sp.PIPE, stderr=sp.STDOUT, timeout=30, cwd=base)
            except sp.TimeoutExpired:
                phases[phase] = dict(timeout=True)
                result["failed"] = phase
                return result
            log = run.stdout.decode(errors="replace")
            phases[phase] = dict(exit=run.returncode, output_bytes=len(run.stdout))
            if phase == "check":
                for metric in ("trust", "extern", "discarded Result"):
                    match = re.search(re.escape(metric) + r" count (\d+) exceeds", log)
                    counts[metric] = int(match[1]) if match else (None if run.returncode else 0)
            if run.returncode or (phase == "behavior" and "1 passed, 0 failed" not in log.splitlines()):
                phases[phase]["diagnostic"] = log[-4096:]
                result["failed"] = "policy" if "DL4006" in log else phase
                return result
        result["failed"] = None
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sources", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--derp", type=Path, default=Path(os.environ.get("DERP", "bin/derp")))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--reference", action="store_true")
    mode.add_argument("--submission", type=Path, help="trusted local history, <task>/1.derp + 1.context etc.")
    parser.add_argument("-o", type=Path, required=True)
    args = parser.parse_args()
    root = args.sources.resolve()
    compiler = args.derp.resolve()
    suite = root / "tests/autonomy"
    tasks = json.loads((suite / "tasks.json").read_bytes())
    checks = {}
    corpus = {"tasks": sha((suite / "tasks.json").read_bytes())}
    for name, task in tasks.items():
        corpus[name] = sha((suite / name / "check.derp").read_bytes())
        if args.reference:
            paths = [suite / name / "reference.derp"]
        else:
            folder = args.submission / name
            paths = sorted(folder.glob("*.derp"), key=lambda p: int(p.stem))
            if any(path.name != f"{i}.derp" for i, path in enumerate(paths, 1)):
                parser.error(f"{name} requires consecutive attempt numbers starting at 1")
        attempts = []
        for path in paths:
            record = grade(compiler, root, name, task, path.read_bytes())
            if not args.reference:
                context = path.with_suffix(".context").read_bytes()
                if not context:
                    parser.error(f"missing context for {path}")
                record.update(context_bytes=len(context), context_sha256=sha(context))
            attempts.append(record)
            if record["failed"] is None:
                break
        passed = bool(attempts and attempts[-1]["failed"] is None)
        checks[name] = dict(attempts=attempts, passed=passed, repairs=max(0, len(attempts) - 1))
    report = dict(schema=1, mode="reference" if args.reference else "submission", compiler=sha(compiler.read_bytes()),
                  corpus=corpus, tasks=checks, passed=sum(c["passed"] for c in checks.values()), total=len(tasks))
    if args.submission:
        report.update(first_pass=sum(c["passed"] and not c["repairs"] for c in checks.values()),
                      context_bytes=sum(a["context_bytes"] for c in checks.values() for a in c["attempts"]))
    args.o.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
    print(f'{report["mode"]} {report["passed"]}/{report["total"]}')
    return int(report["passed"] != report["total"])


if __name__ == "__main__":
    raise SystemExit(main())
