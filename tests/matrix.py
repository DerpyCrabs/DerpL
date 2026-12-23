"""Reproduce the release checks against sibling projects and reference binaries."""
import argparse
from contextlib import contextmanager
from graphlib import TopologicalSorter
import json
import os
from pathlib import Path
import shutil
import subprocess as sp
import sys
import tempfile
import time

@contextmanager
def pipewire_session(env):
    # No access to the user's mixer. Both native and interpreted tests must
    # actually connect, receive registry events and negotiate stream formats.
    with tempfile.TemporaryDirectory(prefix="derpl-pw-") as directory:
        local = dict(env, PIPEWIRE_RUNTIME_DIR=directory)
        local.pop("PIPEWIRE_REMOTE", None)
        with sp.Popen(["pipewire"], env=local, stdout=sp.DEVNULL) as daemon:
            try:
                for _ in range(200):
                    if daemon.poll() is not None:
                        raise RuntimeError("private PipeWire daemon exited")
                    if (Path(directory) / "pipewire-0").is_socket():
                        break
                    time.sleep(.025)
                else:
                    raise RuntimeError("private PipeWire socket did not appear")
                yield local
                if daemon.poll() is not None:
                    raise RuntimeError("private PipeWire daemon stopped during tests")
            finally:
                daemon.terminate()
                try:
                    daemon.wait(timeout=5)
                except sp.TimeoutExpired:
                    daemon.kill()


root = Path(__file__).resolve().parents[1]
projects = root.parent
aluminos = projects / "AluminOS"
bird = projects / "DerpBird/ui"
messenger = projects / "DerpMessenger/linux"
eco = projects / "DerpEcosystem-DerpL"
media = eco / "vendor/derp-media-server"
llm = projects / "derp-llm-provider-derp"
fuzz = projects / "DerpL-fuzzers"
reference = projects / "DerpEcosystem/vendor/derp-media-server"
media_ref = reference / "target/release/derp-media-server"
llm_ref = projects / "derp-llm-provider/target/release/derp-llm-provider"
out = root / "target/matrix"
py = sys.executable


def source_dirs(path):
    if not path.is_dir():
        raise FileNotFoundError(path)
    for here, dirs, files in os.walk(path, onerror=raise_error):
        # Hidden artifact trees can contain complete copies of older SDKs.
        dirs[:] = [d for d in dirs if not d.startswith(".") and
                   d not in ("build", "target", "__pycache__", "node_modules")]
        yield Path(here), files


def raise_error(error):
    raise error


def write_json(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, sort_keys=True, indent=2) + "\n")
    tmp.replace(path)


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--sdk-only", action="store_true", help="run SDK checks without sibling projects")
    args = parser.parse_args()
    os.chdir(root)
    out.mkdir(parents=True, exist_ok=True)
    results = {}
    report = dict(schema=1, sdk_only=args.sdk_only, checks=results, status="running")
    dest = out / "report.json"
    write_json(dest, report)
    try:
        with tempfile.TemporaryDirectory(dir=out) as work:
            stage = Path(work)
            for name in ("compiler", "std", "tools", "libs"):
                shutil.copytree(root / name, stage / name, ignore=shutil.ignore_patterns("__pycache__", "target", ".git"))
            compiler = stage / "bin/derp"
            env = dict(os.environ, RUNE_REQUIRE_VULKAN="1", DERP=str(compiler), DERPC=str(compiler), DERP_STD_DIR=str(stage / "std"),
                       DERP_PKG_HOME=str(stage / "packages"), BUILD_DIR=str(stage / "apps"))
            env.pop("DERP_TARGET_DIR", None)
            env.pop("DERP_CFLAGS", None)
            env.setdefault("JOBS", "5")
            qemu = root / "target/qemu/usr"
            if not shutil.which("qemu-system-aarch64") and (qemu / "bin/qemu-system-aarch64").is_file():
                env["PATH"] = str(qemu / "bin") + os.pathsep + env["PATH"]
                env["QEMU_MODULE_DIR"] = str(qemu / "lib/qemu")

            def check(name, *command, environment=env, cwd=None):
                log = out / (name + ".log")
                print(f"[matrix] {name}", flush=True)
                start = time.monotonic()
                # A test may print arbitrary JSON as fixture output on stderr.
                # Keep the event stream independent of application diagnostics.
                errors = out / (name + ".stderr.log") if "--json" in command else None
                with log.open("wb") as stream:
                    if errors:
                        with errors.open("wb") as stderr:
                            code = sp.run(command, cwd=cwd, env=environment, stdout=stream, stderr=stderr).returncode
                    else:
                        code = sp.run(command, cwd=cwd, env=environment, stdout=stream, stderr=sp.STDOUT).returncode
                results[name] = dict(exit=code, seconds=round(time.monotonic() - start, 3), log=log.name)
                write_json(dest, report)
                if code:
                    if errors:
                        print(errors.read_text(errors="replace")[-2000:], file=sys.stderr)
                    print(log.read_text(errors="replace")[-2000:], file=sys.stderr)
                    raise RuntimeError(f"{name} exited with {code}, see {log}")

            check("bootstrap", "bash", stage / "compiler/build.sh")
            check("vulkan-layout", py, stage / "tools/vulkan_layout.py", "--check")
            check("rune-assets", py, "libs/rune/pack_assets.py", "--check")
            with pipewire_session(env) as private:
                check("sdk", compiler, "test", "--tag", "sdk", "--json",
                      "--std-dir", stage / "std", environment=private)
                check("interpreted", py, "tests/interpreted.py", compiler, out / "sdk.log", environment=private)
            report["execution"] = json.loads((out / "interpreted.log").read_bytes())
            check("language-contracts", py, "tests/language_contracts.py", compiler)
            check("integer-semantics", py, "tests/integer_semantics.py", compiler)
            check("verifier-differential", py, "tests/verifier_differential.py", compiler)
            check("solver-agreement", "uv", "run", "--no-project", "tests/solver_agreement.py", "--derp", compiler)
            check("verifier-core-soundness", "uv", "run", "--no-project", "proofs/verifier_core_soundness.py")
            check("verified-theorems", compiler, "verify", "examples/verified_theorems.derp")
            for manifest in sorted((root / "examples").glob("*/derp.toml")):
                check("example-" + manifest.parent.name, compiler, "check", manifest)
            demo = "examples/derp_media_server/derp.toml"
            check("media-example-tests", compiler, "test", demo, "--sanitize")
            check("media-example-build", compiler, "build", demo, "--sanitize", "-o", stage / "media-example")
            check("media-example", stage / "media-example", "--self-test")
            check("json-cli-build", compiler, "build", "examples/derp_json_cli/derp.toml", "-o", stage / "json-cli")
            sample = root / "examples/derp_json_cli/sample.json"
            check("json-cli", stage / "json-cli", sample, "drivers")
            observed = (out / "json-cli.log").read_text().splitlines()
            if not any(row.startswith("[") and json.loads(row) == json.loads(sample.read_text())["drivers"] for row in observed):
                raise ValueError("JSON CLI output differs from fixture")
            check("sdk-index", py, stage / "tools/sdk_index.py", "--derp", compiler, "--sources", root, "-o", out / "sdk-index.json")
            for suite in ("cli_contract", "runner_contract", "guide", "affected", "check_incremental", "check_locked"):
                check(suite, py, f"tests/{suite}.py", compiler)
            check("autonomy", py, stage / "tools/autonomy.py", "--derp", compiler, "--sources", root,
                  "--reference", "-o", out / "autonomy.json")
            report["autonomy"] = json.loads((out / "autonomy.json").read_bytes())
            check("autonomy-controls", py, "tests/autonomy/check.py", stage / "tools/autonomy.py", compiler)
            check("database", "bash", "tests/database/check.sh")
            check("tls", py, "tests/tls/check.py", compiler)
            check("dbus-private", "dbus-run-session", "--", compiler, "test", "libs/dbus/derp.toml", "--sanitize")
            check("ffi", "bash", "tests/ffi/check.sh")
            for arch in ("x86_64", "aarch64"):
                check("guest-" + arch, compiler, "test", "--exact", "guest-" + arch)
            check("irq", "bash", "tests/ffi/irq.sh")
            check("bindgen", py, "tests/bindgen/check.py")
            check("wayland-bindgen", py, "tests/wayland_bindgen/check.py")
            check("tools", py, "tests/tools/check.py")
            check("wave4", py, "tests/wave4.py", compiler)
            check("vscode-ext", "node", "editors/vscode-derplang/test_ext.mjs")
            index = json.loads((out / "sdk-index.json").read_text())
            packages = index["packages"]
            graph = TopologicalSorter({k: v["dependencies"] for k, v in packages.items()})
            report["packages"] = {}
            for lib in graph.static_order():
                package = packages[lib]
                check("package-" + lib, compiler, "pkg", "install", root / "libs" / lib)
                manifest = stage / "packages" / lib / package["version"] / "derp.toml"
                flags = ("-O0",) if lib in ("ai", "http_api") else ()
                prefix = ("prlimit", "--stack=67108864:", "--") if lib == "ai" else ()
                command = ("installed-" + lib, *prefix, compiler, "test", manifest, "--sanitize", *flags, "--json")
                if lib == "pipewire":
                    with pipewire_session(env) as private:
                        check(*command, environment=private)
                else:
                    check(*command)
                report["packages"][lib] = dict(version=package["version"],
                    level=package["level"], profile=package["profile"])
            check("package-sources", py, stage / "tools/sdk_index.py", "--sources", root,
                  "--compare-installed", stage / "packages")
            check("sdk-fixtures", py, "tests/sdk_fixtures.py", compiler)
            if args.sdk_only:
                check("rune", py, "tests/rune/check.py")
            else:
                # Check the package entry and test graph in their actual
                # plan contexts. A negative fixture is a compiler contract.
                report["manifests"] = {}
                for project in (bird, messenger, eco, llm, fuzz):
                    label = project.relative_to(projects).as_posix().replace("/", "-")
                    index = stage / f"consumer-{label}.json"
                    check("index-" + label, py, stage / "tools/query_project.py", "index", project,
                          "--derp", compiler, "-o", index)
                    inventory = json.loads(index.read_text())
                    entries = sorted(folder / "derp.toml" for folder, files in source_dirs(project)
                                     if "derp.toml" in files)
                    if not entries:
                        raise ValueError(f"No manifests under {project}")
                    for manifest in entries:
                        name = manifest.relative_to(projects).as_posix()
                        key = manifest.relative_to(project).as_posix()
                        test = "consumer-" + name.replace("/", "-")
                        if negative := inventory["negative_packages"].get(key):
                            check(test, compiler, "test", "--plan", project / negative["plan"],
                                  "--exact", negative["name"], "--json")
                            report["manifests"][name] = {"compile_fail": negative["name"]}
                            continue
                        variants = [e for e in inventory["entries"] if e["file"] == key]
                        if not variants:
                            raise ValueError(f"{name} missing from the checked project index")
                        for i, variant in enumerate(variants):
                            flags = variant["flags"].copy()
                            if manifest == media / "derp.toml":
                                flags.append("-march=native")
                            check(test if i == 0 else f"{test}-{i}", compiler, "check", manifest, *flags,
                                  "--target-dir", stage / "consumer-check-cache",
                                  cwd=project / variant["cwd"])
                            report["manifests"].setdefault(name, []).append(flags)
                # The OS owns its crate inventory, freestanding profiles, Rust
                # bridges and negative cases. Use the same compiler as the SDK.
                check("aluminos", "bash", aluminos / "scripts/local-check.sh", "derpl",
                      environment=dict(env, ALUMINOS_DERPL_BIN=str(compiler)))
                for name, project in (("derpbird", bird), ("derpmessenger", messenger)):
                    check(name, "dbus-run-session", "--", compiler, "test",
                          "derp.toml", "--sanitize", "--json", cwd=project,
                          environment=dict(env, __GL_APPLICATION_PROFILE="0",
                                           VK_LOADER_DISABLE_DYNAMIC_LIBRARY_UNLOADING="1"))
                check("ecosystem", "bash", eco / "scripts/test.sh")
                check("desktop-build", "bash", eco / "scripts/build.sh")
                check("session", stage / "apps/derpecosystem-session", "--self-test")
                check("desktop-live", py, "tests/desktop/check.py", stage / "apps/derpecosystem-session")
                check("media-http", py, media / "http_test.py", stage / "apps/derp-media-server", media_ref)
                check("media-paths", py, media / "path_parity.py")
                check("gateway", compiler, "build", llm / "derp.toml", "--release", "-o", stage / "gateway")
                check("gateway-native", compiler, "test", llm, "--tag", "native", "--json")
                check("gateway-parity", py, llm / "tests/parity.py", stage / "gateway", llm_ref)
                check("gateway-cli", py, llm / "tests/cli.py", stage / "gateway", llm_ref)
                check("gateway-events", "bash", llm / "tests/events.sh")
                check("gateway-service", py, llm / "tests/service.py", stage / "gateway")
                check("gateway-reactor", py, llm / "tests/reactor.py", stage / "gateway")
                check("gateway-lifecycle", py, llm / "tests/lifecycle.py", stage / "gateway")
                check("gateway-plan", py, llm / "tests/concurrent_plan.py", stage / "gateway", llm_ref)
                check("gateway-bridge", py, llm / "tests/bridge.py", stage / "gateway")
                check("gateway-bridge-errors", py, llm / "tests/bridge_errors.py", stage / "gateway", llm_ref)
                check("relay", compiler, "build", llm / "bench/derp.toml", "--release", "-o", stage / "relay")
                check("stream", py, llm / "tests/stream.py", stage / "relay")
                check("rune", py, "tests/rune/check.py", stage / "apps/derpecosystem-session", out / "desktop.ppm")
                check("fuzz-driver", compiler, "build", fuzz / "fuzz/derp.toml", "-o", stage / "fuzzer")
                report["fuzz"] = dict(seed=211211, cases=5000)
                check("fuzz-library", compiler, "test", fuzz, "--tag", "fuzz", "--seed", "211211")
                if "5000 cases (0 failed, 46 families)" not in (out / "fuzz-library.log").read_text():
                    raise RuntimeError("native suite did not run the expected cases")
            check("sdk-query", py, "tests/sdk_query.py", out / "sdk-index.json", out)
            missing = {e["matrix_check"] for m in index["modules"].values()
                       for s in m["symbols"] for e in s["examples"]} - results.keys()
            if missing:
                raise RuntimeError(f"unverified SDK example suites: {sorted(missing)}")
            report["linkage"] = index["linkage"]
        report["status"] = "passed"
    except (OSError, ValueError, RuntimeError) as e:
        report.update(status="failed", reason=str(e))
        sys.exit(str(e))
    finally:
        write_json(dest, report)
    print(f"{len(results)} checks passed, see {dest}")


if __name__ == "__main__":
    run()
