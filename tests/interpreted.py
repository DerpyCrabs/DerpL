"""Require complete execution and agreement for every positive suite."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib


def require(cond, detail):
    if not cond:
        raise ValueError(detail)


def json_rows(cmd, timeout):
    # Package code generation may log cache hits to stderr. Keep the matrix
    # report machine readable even when its parent combines stdout and stderr.
    proc = subprocess.run(cmd, capture_output=True, timeout=timeout)
    require(proc.returncode == 0, (cmd, proc.stdout[-1000:], proc.stderr[-1000:]))
    return [json.loads(line) for line in proc.stdout.splitlines()]


def check_inventory(compiler, path, names, flags=()):
    # Compare against test declarations in MIR before checking execution.
    # A missing test could otherwise disappear from both package builds.
    cmd = [compiler, "miri", "--test", "--list", "--json", path, *flags]
    rows = json_rows(cmd, 60)
    require(all(r["schema"] == 1 and r["kind"] == "miri" for r in rows), cmd)
    declared = [r["name"] for r in rows]
    require(sorted(names) == sorted(declared), (path, "declared", declared, "executed", names))


def discovered():
    for suite, directory in (("pass", "pass"), ("os", "os_examples"), ("fail", "fail"), ("fail-freestanding", "fail/freestanding"),
                             ("miri-fail", "miri_fail"), ("verify-fail", "verify_fail")):
        yield suite, {suite + ":" + path.name for path in (Path("tests") / directory).glob("*.derp")}


# These are process limits. The individual tests retain their own deadlines.
PROCESS_LIMITS = {
    Path("tests/pass/std_crypto_asymmetric.derp"): 600,  # RFC 7748, 1,000 iterations
    Path("tests/pass/effect_stack.derp"): 1800,  # 100,000 suspended calls
    Path("libs/rune/derp.toml"): 600,  # software Vulkan + text shaping
    Path("libs/http_api/derp.toml"): 900,  # 400+ cases, including 10,000 streamed messages
}


def interpret(compiler, path, names, flags=(), skipped=None):
    skipped = skipped or {}
    cmd = [compiler, "miri", "--test", "--json", path, *flags]
    # Exercise service registration and RPC even on hosts without a session.
    if path == Path("libs/dbus/derp.toml"):
        cmd = ["dbus-run-session", "--", *cmd]
    proc = subprocess.run(cmd, capture_output=True, timeout=PROCESS_LIMITS.get(path, 180))
    require(proc.returncode >= 0, (cmd, "terminated by signal", -proc.returncode, proc.stderr[-1000:]))
    rows = [json.loads(line) for line in proc.stdout.splitlines()]
    require(rows and all(r["schema"] == 1 for r in rows), (cmd, proc.stderr[-1000:]))
    summary = rows.pop()
    seen = set()
    for row in rows:
        key = row["name"]
        require(row["kind"] == "miri" and key in names and key not in seen, (path, row))
        seen.add(key)
        expected = ("skip", skipped[key]) if key in skipped else ("pass", "")
        require((row["status"], row["error"]) == expected, (path, row, expected))
    require(seen == set(names), (path, "missing or extra Miri tests", seen ^ set(names)))
    require(rows and summary["kind"] == "summary" and summary["failed"] == 0
            and summary["passed"] == len(rows) - len(skipped) and summary.get("skipped", 0) == len(skipped)
            and proc.returncode == 0,
            (cmd, summary, proc.returncode, proc.stderr[-1000:]))
    return len(seen) - len(skipped)


def paired(compiler, path, flags=(), native_flags=()):
    cmd = [compiler, "test", "--sanitize", "--json", path, *flags, *native_flags]
    rows = json_rows(cmd, 180)
    require(rows, cmd)
    summary = rows.pop()
    names = [row["name"] for row in rows]
    require(names and all(isinstance(n, str) and n for n in names) and len(set(names)) == len(names)
            and all(row["schema"] == 1 and row["kind"] == "test" and row["status"] == "pass" for row in rows)
            and summary == dict(schema=1, kind="summary", passed=len(names), failed=0), (cmd, rows, summary))
    check_inventory(compiler, path, names, flags)
    interpret(compiler, path, names, flags)
    return names


def standalone(compiler, work):
    # These entry points carry tests directly, outside the SDK runner's
    # *_tests.derp convention. The compiler entry also imports the LSP tests.
    results = {}

    def run(path, *args, label=None):
        key = str(label or path)
        require(key not in results, key)
        results[key] = paired(compiler, path, *args)

    run(Path("compiler/main.derp"))
    for source in sorted(Path("examples").glob("*.derp")):
        if re.search(r"(?m)^\s*@test\b", source.read_text()):
            run(source)
    for manifest in sorted(Path("examples").glob("*/derp.toml")):
        package = tomllib.loads(manifest.read_text())["package"]
        entry = manifest.parent / package.get("test", package.get("entry", "main.derp"))
        if entry.is_file() and not entry.name.endswith("_tests.derp") and re.search(r"(?m)^\s*@test\b", entry.read_text()):
            run(manifest)

    for check in sorted(Path("tests/autonomy").glob("*/check.derp")):
        # Keep the canonical solution isolated from submission histories.
        base = work / check.parent.name
        base.mkdir()
        shutil.copyfile(check.with_name("reference.derp"), base / "candidate.derp")
        flags = ["-I", base]
        if check.parent.name == "transaction":
            flags.extend(["-I", "libs/sqlite", "-lsqlite3"])
        if check.parent.name == "ext4":
            flags.extend(["-I", "examples/aluminos_ext4"])
        run(check, flags)

    fixtures = Path("tests/fixtures/codegen")
    package = work / "package"
    shutil.copytree(fixtures / "package", package, ignore=shutil.ignore_patterns("generated.derp", "derp.lock", "target"))
    run(package / "derp.toml", label=fixtures / "package/derp.toml")
    for client in sorted(fixtures.glob("*/client.derp")):
        src = client.parent.resolve()
        header, = src.glob("*.h")
        include = Path("/usr/include/libdrm") if src.name == "drm" else src / "include"
        dest = work / src.name
        dest.mkdir()
        subprocess.run([compiler, "bindgen", header, "-I", include, "--safe-wrappers",
                        "-o", dest / "bindings.derp"], check=True, timeout=30)
        flags = ["-I", dest]
        native = ["--cflag", "-I" + str(include), "--cflag", header.with_suffix(".c")]
        run(client, flags, native)
        # Exercise the actual C implementation and callback ABI in main.
        binary = dest / "client"
        subprocess.run([compiler, "build", "--sanitize", client, *flags, *native, "-o", binary],
                       check=True, timeout=60)
        subprocess.run([binary], check=True, timeout=10)
    return results


def main(compiler, log):
    rows = [json.loads(line) for line in Path(log).read_bytes().splitlines()]
    summary = rows.pop()
    jobs = {row["name"]: row for row in rows}
    require(summary["kind"] == "summary" and summary["failed"] == 0
            and summary["passed"] == len(rows) == len(jobs), summary)
    require(all(row["kind"] == "job" and row["status"] == "pass" for row in rows), "failed native job")
    skips = {}
    for row in rows:
        if "tests" in row:
            require([case["name"] for case in row["results"]] == row["tests"], row)
            for case in row["results"]:
                if case["status"] == "skip":
                    require(row["name"].startswith("lib:") and case["error"] == "requires DERP_TEST_PG", case)
                    skips.setdefault(row["name"], {})[case["name"]] = case["error"]
                else:
                    require(case["status"] == "pass", case)
            names = row["tests"]
            require(isinstance(names, list) and names and all(isinstance(n, str) and n for n in names)
                    and len(names) == len(set(names)), row)
    for suite, expected_jobs in discovered():
        actual = {name for name in jobs if name.startswith(suite + ":")}
        require(actual == expected_jobs, (suite, "missing or extra jobs", actual ^ expected_jobs))

    inventory = {"lib:" + p.parent.name: p for p in Path("libs").glob("*/derp.toml")}
    inventory.update({"example:" + str(p.relative_to("examples")): p
                      for p in Path("examples").glob("*/*_tests.derp")})
    inventory.update({"os:" + p.name: p for p in Path("tests/os_examples").glob("*.derp")
                      if "@test" in p.read_text()})
    inventory["stress:subscribers"] = Path("tests/stress/subscribers.derp")
    declared = {name for name in jobs if name.startswith(("lib:", "example:", "stress:"))
                or (name.startswith("os:") and "tests" in jobs[name])}
    require(declared == inventory.keys(), ("missing or extra suites", declared ^ inventory.keys()))
    native = jobs["std:std_tests (asan)"]["tests"]
    require(native == jobs["std:std_tests (miri)"]["tests"], "different std test inventories")
    cases = {Path("tests/std_eco_tests.derp"): jobs["std:std_eco_tests (asan)"]["tests"]}
    declarations = {Path("tests/std_tests.derp"): native}
    for group, directory in (("pass", "pass"), ("os", "os_examples")):
        for path in sorted((Path("tests") / directory).glob("*.derp")):
            names = jobs[group + ":" + path.name].get("tests", [])
            # Object-only inputs have an empty MIR inventory. Never let a
            # test-bearing file disappear by treating it as a build job.
            require(names or "@test" not in path.read_text(), (path, "missing native tests"))
            declarations[path] = names
            if names:
                cases[path] = names
    cases.update({path: jobs[job]["tests"] for job, path in inventory.items()})
    skipped_by_path = {inventory[job]: names for job, names in skips.items()}
    skipped = sum(map(len, skips.values()))
    require(summary["skipped_tests"] == skipped, (summary, skips))
    with ThreadPoolExecutor(min(int(os.environ.get("JOBS", 5)), 6)) as pool:
        checks = [pool.submit(check_inventory, compiler, path, names)
                  for path, names in (declarations | cases).items()]
        for check in checks:
            check.result()
        results = [pool.submit(interpret, compiler, path, cases[path], skipped=skipped_by_path.get(path))
                   for path in sorted(cases, key=lambda p: -PROCESS_LIMITS.get(p, 0))]
        with tempfile.TemporaryDirectory() as work:
            extra = standalone(compiler, Path(work))
        passed = len(native) + sum(result.result() for result in results)
    count = sum(map(len, extra.values()))
    passed += count
    total = len(native) + sum(map(len, cases.values())) + count
    require(total == passed + skipped, (total, passed, skips))
    diagnostics = sum(name.startswith("miri-fail:") for name in jobs)
    by_group = {group: sum(len(jobs[job]["tests"]) for job in inventory if job.startswith(group + ":"))
                for group in ("lib", "example", "os")}
    print(json.dumps(dict(suites=len(cases) + 1 + len(extra), additional=extra, native=total - skipped, executed=passed, interpreted=passed,
                          expected_diagnostics=diagnostics, groups=by_group, exceptions=0, skipped=skipped, skip_reasons=skips)))


if __name__ == "__main__":
    main(*sys.argv[1:])
