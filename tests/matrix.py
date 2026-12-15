"""Reproduce the release checks against pinned sibling projects and reference binaries."""
import argparse
from contextlib import contextmanager
from graphlib import TopologicalSorter
import hashlib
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
os_port = projects / "AluminOS-DerpL"
eco = projects / "DerpEcosystem-DerpL"
media = eco / "vendor/derp-media-server"
llm = projects / "derp-llm-provider-derp"
fuzz = projects / "DerpL-fuzzers"
reference = projects / "DerpEcosystem/vendor/derp-media-server"
media_ref = reference / "target/release/derp-media-server"
llm_ref = projects / "derp-llm-provider/target/release/derp-llm-provider"
pins = root / "tests/consumers.json"
out = root / "target/matrix"
py = sys.executable


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def source_dirs(path):
    if not path.is_dir():
        raise FileNotFoundError(path)
    for here, dirs, files in os.walk(path, onerror=raise_error):
        dirs[:] = [d for d in dirs if d not in (".git", "build", "target", "__pycache__", "node_modules")]
        yield Path(here), files


def tree(path):
    entries = {}
    for here, files in source_dirs(path):
        for name in files:
            file = here / name
            if file.suffix in {".derp", ".toml", ".rs", ".sh", ".py", ".S", ".ld", ".mjs", ".c", ".h", ".xml"}:
                entries[file.relative_to(path).as_posix()] = digest(file)
    if not entries:
        raise ValueError(f"No sources in {path}")
    return hashlib.sha256(json.dumps(entries, sort_keys=True).encode()).hexdigest()


def raise_error(error):
    raise error


def inputs():
    paths = [os_port, eco, llm, fuzz, projects / "AluminOS/kernel/memory",
             projects / "AluminOS/drivers/iwlwifi/src/firmware.rs", reference / "server/logical_path.rs",
             media_ref, llm_ref]
    return {p.relative_to(projects).as_posix(): tree(p) if p.is_dir() else digest(p) for p in paths}


def write_json(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, sort_keys=True, indent=2) + "\n")
    tmp.replace(path)


def run():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--sdk-only", action="store_true", help="run SDK checks without pinned consumers or reference binaries")
    mode.add_argument("--pin", action="store_true", help="record reviewed consumer and reference hashes, then exit")
    args = parser.parse_args()
    os.chdir(root)
    out.mkdir(parents=True, exist_ok=True)
    if args.pin:
        write_json(pins, inputs())
        return
    results = {}
    report = dict(schema=1, sdk_only=args.sdk_only, checks=results, status="running")
    dest = out / "report.json"
    write_json(dest, report)
    try:
        if not args.sdk_only:
            actual = inputs()
            report["inputs"] = actual
            expected = json.loads(pins.read_text())
            diff = [k for k in actual.keys() | expected.keys() if actual.get(k) != expected.get(k)]
            if diff:
                raise ValueError("consumer input mismatch: " + ", ".join(sorted(diff)))
            # These SDK examples mirror the implementations covered by proofs.toml.
            # Compare before compiling so that a stale implementation cannot pass
            # simply because the example also has stale tests.
            for name, sibling in (("memory", "kernel"), ("nvme", "drivers"), ("virtio", "drivers")):
                folder = root / "examples" / ("aluminos_" + name)
                source = os_port / sibling / name
                for filename in sorted({p.name for base in (folder, source) for p in base.glob("*.derp")}):
                    if digest(folder / filename) != digest(source / filename):
                        raise ValueError(f"{folder / filename} differs from {source / filename}")
        with tempfile.TemporaryDirectory(dir=out) as work:
            stage = Path(work)
            for name in ("compiler", "std", "tools"):
                shutil.copytree(root / name, stage / name, ignore=shutil.ignore_patterns("__pycache__"))
            compiler = stage / "bin/derp"
            env = dict(os.environ, DERP=str(compiler), DERPC=str(compiler), DERP_STD_DIR=str(stage / "std"),
                       DERP_PKG_HOME=str(stage / "packages"), BUILD_DIR=str(stage / "apps"))
            if args.sdk_only:
                env.pop("ALUMINOS_DERP", None)
                env.pop("ALUMINOS_RUST", None)
            else:
                env.update(ALUMINOS_DERP=str(os_port), ALUMINOS_RUST=str(projects / "AluminOS"))
            env.pop("DERP_TARGET_DIR", None)
            env.pop("DERP_CFLAGS", None)
            env.setdefault("JOBS", "5")
            qemu = root / "target/qemu/usr"
            if not shutil.which("qemu-system-aarch64") and (qemu / "bin/qemu-system-aarch64").is_file():
                env["PATH"] = str(qemu / "bin") + os.pathsep + env["PATH"]
                env["QEMU_MODULE_DIR"] = str(qemu / "lib/qemu")

            def check(name, *command, environment=env):
                log = out / (name + ".log")
                print(f"[matrix] {name}", flush=True)
                start = time.monotonic()
                with log.open("wb") as stream:
                    code = sp.run(command, env=environment, stdout=stream, stderr=sp.STDOUT).returncode
                results[name] = dict(exit=code, seconds=round(time.monotonic() - start, 3), log=log.name)
                write_json(dest, report)
                if code:
                    print(log.read_text(errors="replace")[-2000:], file=sys.stderr)
                    raise RuntimeError(f"{name} exited with {code}, see {log}")

            check("bootstrap", "bash", stage / "compiler/build.sh")
            report["compiler"] = digest(compiler)
            check("vulkan-layout", py, stage / "tools/vulkan_layout.py", "--check")
            check("rune-assets", py, "libs/rune/pack_assets.py", "--check")
            golden = root / "tests/rune/golden/26974aa"
            assets = root / "libs/rune"
            report["rune"] = dict(
                golden_revision="26974aa9e879ee46073ca0c2ca6a2798a5beb0b9",
                golden={name: digest(golden / name) for name in ("manifest.json", "scene.png", "tree.json")},
                shaders={name: digest(assets / name) for name in
                         ("shaders/quad.vert", "shaders/quad.frag", "shader_data.derp")},
                fonts=json.loads((golden / "manifest.json").read_bytes())["fonts"],
                font_data=digest(assets / "font_data.derp"))
            with pipewire_session(env) as private:
                check("sdk", stage / "bin/derp-test", "--all", "--json", "--derp", compiler,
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
            for suite in ("cli_contract", "check_incremental", "check_locked"):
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
                check("guest-" + arch, "bash", "tests/ffi/guest.sh", arch)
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
                check("lock-" + lib, compiler, "check", manifest, "--write-lock")
                command = ("installed-" + lib, compiler, "test", manifest, "--locked", "--sanitize")
                if lib == "pipewire":
                    with pipewire_session(env) as private:
                        check(*command, environment=private)
                else:
                    check(*command)
                report["packages"][lib] = dict(version=package["version"],
                    level=package["level"], profile=package["profile"], lock=digest(manifest.with_name("derp.lock")))
            check("package-sources", py, stage / "tools/sdk_index.py", "--sources", root,
                  "--compare-installed", stage / "packages")
            check("sdk-query", py, "tests/sdk_query.py", out / "sdk-index.json", out)
            if args.sdk_only:
                check("rune", py, "tests/rune/check.py")
            else:
                # A manifest entry and its test harness can load definitions
                # in different orders. Check both even for host-only tools.
                report["manifests"] = {}
                for project in (os_port, eco, llm, fuzz):
                    entries = sorted(folder / "derp.toml" for folder, files in source_dirs(project)
                                     if "derp.toml" in files)
                    if not entries:
                        raise ValueError(f"No manifests under {project}")
                    for manifest in entries:
                        name = manifest.relative_to(projects).as_posix()
                        flags = []
                        if manifest == os_port / "kernel/sasos/derp.toml":
                            flags = ["--target", "x86_64-unknown-none"]
                        elif manifest == media / "derp.toml":
                            flags = ["--locked", "-march=native"]
                        elif manifest == llm / "derp.toml":
                            flags = ["--locked"]
                        check("consumer-" + name.replace("/", "-"), compiler, "check", manifest, *flags)
                        report["manifests"][name] = flags
                check("os", "bash", os_port / "scripts/verify_all.sh")
                frames = {}
                for row in (out / "os.log").read_text().splitlines():
                    if row.startswith("ext4-frame "):
                        _, name, size, limit, kind = row.split()
                        frames[name] = dict(bytes=int(size), budget=int(limit), kind=kind)
                if set(frames) != {"ReadMount_poll", "ReadSession_empty", "Mux_new"}:
                    raise RuntimeError("missing ext4 frame measurements")
                report["ext4_sanitized_frames"] = frames
                report["proofs"] = json.loads((os_port / "build/proofs.json").read_text())["summary"]
                report["images"] = json.loads((os_port / "build/image-check.json").read_text())
                check("ecosystem", "bash", eco / "scripts/test.sh")
                check("desktop-build", "bash", eco / "scripts/build.sh")
                check("session", stage / "apps/derpecosystem-session", "--self-test")
                check("desktop-live", py, "tests/desktop/check.py", stage / "apps/derpecosystem-session")
                check("media-http", py, media / "http_test.py", stage / "apps/derp-media-server", media_ref)
                check("media-paths", py, media / "path_parity.py")
                check("gateway", compiler, "build", llm / "derp.toml", "--locked", "--release", "-o", stage / "gateway")
                for suite, module in (("views", "views"), ("buffers", "gateway"),
                                      ("schema", "schema_test"), ("effects", "events_test")):
                    check("gateway-" + suite, compiler, "test", llm / f"{module}.derp", "--sanitize")
                check("gateway-parity", py, llm / "tests/parity.py", stage / "gateway", llm_ref)
                check("gateway-events", "bash", llm / "tests/events.sh")
                check("gateway-service", py, llm / "tests/service.py", stage / "gateway")
                check("gateway-plan", py, llm / "tests/concurrent_plan.py", stage / "gateway", llm_ref)
                check("gateway-bridge", py, llm / "tests/bridge.py", stage / "gateway")
                check("relay", compiler, "build", llm / "bench/derp.toml", "--release", "-o", stage / "relay")
                check("stream", py, llm / "tests/stream.py", stage / "relay")
                check("rune", py, "tests/rune/check.py", stage / "apps/derpecosystem-session", out / "desktop.ppm")
                report["rune"]["desktop"] = digest(out / "desktop.ppm")
                check("fuzz-driver", compiler, "build", fuzz / "fuzz/derp.toml", "-o", stage / "fuzzer")
                report["fuzz"] = dict(seed=211211, cases=5000)
                check("fuzz-library", stage / "fuzzer", "--derp", compiler, "--inproc", "5000",
                      "--seed-base", "211211", "--fail-dir", out / "failures")
                if "5000 cases (0 failed, 46 families)" not in (out / "fuzz-library.log").read_text():
                    raise RuntimeError("native suite did not run the expected cases")
            missing = {e["matrix_check"] for m in index["modules"].values()
                       for s in m["symbols"] for e in s["examples"]} - results.keys()
            if missing:
                raise RuntimeError(f"unverified SDK example suites: {sorted(missing)}")
            report["linkage"] = index["linkage"]
        if not args.sdk_only and inputs() != actual:
            raise RuntimeError("consumer inputs changed during verification")
        report["status"] = "passed"
    except (OSError, ValueError, RuntimeError) as e:
        report.update(status="failed", reason=str(e))
        sys.exit(str(e))
    finally:
        write_json(dest, report)
    print(f"{len(results)} checks passed, see {dest}")


if __name__ == "__main__":
    run()
