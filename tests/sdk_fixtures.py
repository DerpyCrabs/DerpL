"""Run SDK entries which need a dedicated peer or reference implementation."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import subprocess
import sys

home = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(home / "tools"))
from sdk_index import FIXTURES

compiler = Path(sys.argv[1]).resolve()


def run(command):
    def execute(args):
        result = subprocess.run(args, cwd=home, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                env=dict(os.environ, DERP=str(compiler)), text=True, timeout=300)
        if result.returncode:
            raise RuntimeError(f"{command} failed ({result.returncode}): {result.stdout[-3000:]}")
        return result.stdout

    suites = {}
    for entry, deps in FIXTURES[command].items():
        include = [arg for dep in deps for arg in ("-I", home / "libs" / dep)]
        rows = execute([compiler, "miri", "--test", "--list", "--json", entry, *include])
        suites[entry] = [json.loads(row)["name"] for row in rows.splitlines()]
        if not suites[entry] or len(suites[entry]) != len(set(suites[entry])):
            raise ValueError(f"{entry}: empty or duplicate test inventory")
    if command.endswith(".derp"):
        output = execute([compiler, "test", command, *include, "-lsqlite3", "-lpq", "-O0"])
    else:
        flags = ["--miri"] if command == "tests/effect/ai_telemetry.mjs" else []
        output = execute(["node", command, *flags])
    observed = Counter(re.findall(r"^PASS (\w+)$", output, re.MULTILINE))
    expected = Counter(name for names in suites.values() for name in names)
    if observed != expected or any(n != 1 for n in expected.values()):
        raise ValueError((command, "fixture test inventory differs", expected - observed, observed - expected))
    return suites


with ThreadPoolExecutor(max_workers=3) as pool:
    for suites in pool.map(run, FIXTURES):
        for path, names in suites.items():
            print(json.dumps({"suite": path, "passed": names}), flush=True)
