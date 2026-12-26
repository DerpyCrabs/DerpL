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
import tomllib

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
reference = projects / "derp-media-server"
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


def checked_linkage(index_path, results):
    with index_path.open("rb") as stream:
        index = json.load(stream)
    missing = {e["matrix_check"] for m in index["modules"].values()
               for s in m["symbols"] for e in s["examples"]} - results.keys()
    if missing:
        raise RuntimeError(f"unverified SDK example suites: {sorted(missing)}")
    return index["linkage"]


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

            # Installed packages and ports run outside the SDK test plan.
            graphics = dict(env, __GL_APPLICATION_PROFILE="0",
                            VK_LOADER_DISABLE_DYNAMIC_LIBRARY_UNLOADING="1")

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
                check("interpreted", compiler, "test", "--exact", "interpreted", "--json",
                      environment=dict(private, DERP_SDK_LOG=str(out / "sdk.log")))
            interpreted_events = [json.loads(line) for line in (out / "interpreted.log").read_text().splitlines() if line.strip()]
            report["execution"] = next((e for e in reversed(interpreted_events) if e.get("kind") == "summary"),
                                       {"events": interpreted_events})
            check("language-contracts", py, "tests/language_contracts.py", compiler)
            check("integer-semantics", py, "tests/integer_semantics.py", compiler)
            check("verifier-differential", compiler, "test", "--exact", "verifier:differential")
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
            for label, exact in (
                ("cli_contract", "cli-contract"),
                ("runner_contract", "runner-contract"),
                ("guide", "guide"),
                ("affected", "affected"),
                ("check_incremental", "incremental"),
                ("check_locked", "locked"),
            ):
                check(label, compiler, "test", "--exact", exact)
            check("autonomy", py, stage / "tools/autonomy.py", "--derp", compiler, "--sources", root,
                  "--reference", "-o", out / "autonomy.json")
            report["autonomy"] = json.loads((out / "autonomy.json").read_bytes())
            check("autonomy-controls", compiler, "test", "--exact", "autonomy:controls",
                  environment=dict(env, DERP_AUTONOMY_TOOL=str(stage / "tools/autonomy.py")))
            check("database", compiler, "test", "--exact", "database:check")
            check("tls", compiler, "test", "--exact", "tls:check")
            check("dbus-private", "dbus-run-session", "--", compiler, "test", "libs/dbus/derp.toml", "--sanitize")
            check("ffi", compiler, "test", "--exact", "ffi:host")
            for arch in ("x86_64", "aarch64"):
                check("guest-" + arch, compiler, "test", "--exact", f"qemu:guests::guest_{arch}")
            check("irq", compiler, "test", "--exact", "qemu:guests::irq_guest")
            check("bindgen", compiler, "test", "--exact", "bindgen:check")
            check("wayland-bindgen", py, "tests/wayland_bindgen/check.py")
            check("tools", compiler, "test", "--exact", "tools:check")
            check("wave4", compiler, "test", "--exact", "wave4")
            check("vscode-ext", "node", "editors/vscode-derplang/test_ext.mjs")
            # Compare-installed checks every local package. Only packages with
            # an [sdk] contract also contribute to the public API index.
            packages = {p.parent.name: tomllib.loads(p.read_text())
                        for p in sorted((root / "libs").glob("*/derp.toml"))}
            graph = TopologicalSorter({k: v.get("dependencies", {}) for k, v in packages.items()})
            report["packages"] = {}
            for lib in graph.static_order():
                package = packages[lib]["package"]
                check("package-" + lib, compiler, "pkg", "install", root / "libs" / lib)
                manifest = stage / "packages" / lib / package["version"] / "derp.toml"
                flags = ("-O0",) if lib in ("ai", "http_api") else ()
                prefix = ("prlimit", "--stack=67108864:", "--") if lib == "ai" else ()
                command = ("installed-" + lib, *prefix, compiler, "test", manifest, "--sanitize", *flags, "--json")
                if lib == "pipewire":
                    with pipewire_session(env) as private:
                        check(*command, environment=private)
                elif lib in ("rune", "vk_compositor"):
                    check(*command, environment=graphics)
                else:
                    check(*command)
                contract = packages[lib].get("sdk", {})
                report["packages"][lib] = dict(version=package["version"],
                    level=contract.get("level"), profile=contract.get("profile"))
            check("package-sources", py, stage / "tools/sdk_index.py", "--sources", root,
                  "--compare-installed", stage / "packages")
            check("sdk-fixtures", compiler, "test", "--exact", "sdk:fixtures")
            if args.sdk_only:
                check("rune", compiler, "test", "--exact", "rune:live")
            else:
                # Check the package entry and test graph in their actual
                # plan contexts. A negative fixture is a compiler contract.
                report["manifests"] = {}
                for project in (bird, messenger, eco, llm, fuzz):
                    label = project.relative_to(projects).as_posix().replace("/", "-")
                    project_index = stage / f"consumer-{label}.json"
                    check("index-" + label, py, stage / "tools/query_project.py", "index", project,
                          "--derp", compiler, "-o", project_index)
                    inventory = json.loads(project_index.read_text())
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
                          environment=graphics)
                check("ecosystem", "bash", eco / "scripts/test.sh")
                check("desktop-build", "bash", eco / "scripts/build.sh")
                check("session", stage / "apps/derpecosystem-session", "--self-test")
                check("desktop-live", compiler, "test", "--exact", "desktop:live",
                      environment=dict(env, DERP_DESKTOP_SESSION=str(stage / "apps/derpecosystem-session")))
                check("media-http", compiler, "test", eco, "--exact", "media:http_contract",
                      environment=dict(env, DERP_ARTIFACT_MEDIA_SERVER=str(stage / "apps/derp-media-server"),
                                       DERP_MEDIA_SERVER_REFERENCE=str(media_ref)))
                check("media-paths", compiler, "test", eco, "--exact", "media:path_parity")
                check("gateway", compiler, "test", llm, "--json",
                      environment=dict(env, DERP_GATEWAY_REFERENCE=str(llm_ref)))
                check("rune", compiler, "test", "--exact", "rune:live",
                      environment=dict(env,
                                       DERP_RUNE_SESSION=str(stage / "apps/derpecosystem-session"),
                                       DERP_RUNE_DESKTOP_PPM=str(out / "desktop.ppm")))
                check("fuzz-driver", compiler, "build", fuzz / "fuzz/derp.toml", "-o", stage / "fuzzer")
                report["fuzz"] = dict(seed=211211, cases=5000)
                check("fuzz-library", compiler, "test", fuzz, "--tag", "fuzz", "--seed", "211211")
                if "5000 cases (0 failed, 46 families)" not in (out / "fuzz-library.log").read_text():
                    raise RuntimeError("native suite did not run the expected cases")
            check("sdk-query", compiler, "test", "--exact", "sdk:query",
                  environment=dict(env, DERP_SDK_INDEX=str(out / "sdk-index.json")))
            report["linkage"] = checked_linkage(out / "sdk-index.json", results)
        report["status"] = "passed"
    except (OSError, ValueError, RuntimeError) as e:
        report.update(status="failed", reason=str(e))
        sys.exit(str(e))
    finally:
        write_json(dest, report)
    print(f"{len(results)} checks passed, see {dest}")


if __name__ == "__main__":
    run()
