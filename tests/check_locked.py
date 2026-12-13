"""Offline SDK, generator cache consistency and transitive lock contracts."""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
derp = Path(sys.argv[1] if len(sys.argv) > 1 else root / "bin/derp").resolve()
with tempfile.TemporaryDirectory() as tmp:
    base = Path(tmp)
    # The linker searches both extensions in each -L directory before moving on.
    library = runpy.run_path(str(root / "bootstrap/lock.py"))["library"]
    early, late = base / "early", base / "late"
    early.mkdir()
    late.mkdir()
    archive = early / "liborder.a"
    archive.touch()
    (late / "liborder.so").touch()
    assert library("order", [early, late], []) == archive.resolve()
    shared = early / "liborder.so"
    shared.touch()
    assert library("order", [early, late], []) == shared.resolve()

    package = base / "package"
    shutil.copytree(root / "tests/fixtures/codegen/package", package,
                    ignore=shutil.ignore_patterns("target", "generated.derp", "derp.lock"))
    for name in ("first", "leaf"):
        dep = base / name
        dep.mkdir()
        (dep / "derp.toml").write_text(f'[package]\nname="{name}"\nversion="1"\n')
        (dep / f"{name}.derp").write_text("pub fn value() -> u32 { return 1u32; }")
    with (base / "first/derp.toml").open("a") as f:
        f.write('[dependencies]\nleaf = { path = "../leaf" }\n')
    with (package / "derp.toml").open("a") as f:
        f.write('[dependencies]\nfirst = { path = "../first" }\n[build]\npkg_config = ["sqlite3"]\n')
    env = dict(os.environ, DERP_STD_DIR=str(root / "std"), DERP_PKG_HOME=str(base / "empty"),
               HOME=tmp, XDG_CACHE_HOME=str(base / "cache"))

    def run(action="--locked", error=""):
        result = subprocess.run(["bwrap", "--unshare-net", "--ro-bind", "/", "/", "--tmpfs", "/tmp", "--bind", tmp, tmp,
                                 "--dev", "/dev", "--proc", "/proc", derp, "build", package, action,
                                 "-o", base / "app"], env=env, text=True, capture_output=True, timeout=30)
        assert result.returncode == int(bool(error)) and error in result.stderr, result
        return result.stderr

    run(error="derp.lock")
    assert "MISS" in run("--write-lock")
    locked = json.loads((package / "derp.lock").read_text())
    assert locked["libraries"]["sqlite3"]["soname"].startswith("libsqlite3.")
    assert locked["dependencies"]["leaf"]["version"] == "1"
    output = package / "src/generated.derp"
    expected = output.read_bytes()
    shutil.rmtree(package / "target")
    output.unlink()
    assert "MISS" in run() and output.read_bytes() == expected
    assert "HIT" in run()
    output.write_text("invalid")
    assert "MISS" in run() and output.read_bytes() == expected
    for path, key in [(package / "schema.txt", "generators"), (base / "leaf/leaf.derp", "dependencies")]:
        original = path.read_bytes()
        path.write_bytes(original + b"\n")
        assert "derp codegen" not in run(error="mismatch in " + key)
        path.write_bytes(original)

    # A missing exact version must not silently lock the installed latest.
    latest = base / "empty/other/latest"
    latest.mkdir(parents=True)
    (latest / "derp.toml").write_text('[package]\nname="other"\nversion="2"\n')
    manifest = package / "derp.toml"
    original = manifest.read_text()
    for request in ('"1"', '{ version = "1" }'):
        manifest.write_text(original.replace("[dependencies]", f"[dependencies]\nother = {request}"))
        exact = latest.parent / "1"
        run("--write-lock", error="missing dependency other version 1")
        shutil.copytree(latest, exact)
        run("--write-lock", error="version mismatch for other")
        assert json.loads((package / "derp.lock").read_text()) == locked
        (exact / "derp.toml").write_text('[package]\nname="other"\nversion="1"\n')
        run("--write-lock")
        assert json.loads((package / "derp.lock").read_text())["dependencies"]["other"]["version"] == "1"
        shutil.rmtree(exact)
        manifest.write_text(original)
        run("--write-lock")
    # A relocated install must keep the dependency version after the
    # source tree disappears, including dependencies originally using paths.
    (base / "leaf/leaf.derp").write_text("pub fn value() -> u32 { return 7u32; }")
    (base / "first/first.derp").write_text("import leaf.{value}; pub fn get() -> u32 { return value(); }")
    def install(name, ok=True):
        result = subprocess.run([derp, "pkg", "install", base / name], env=env, text=True, capture_output=True)
        assert (result.returncode == 0) == ok, result
    install("first", ok=False)
    install("leaf")
    install("first")
    shutil.rmtree(base / "leaf")
    shutil.rmtree(base / "first")
    consumer = base / "consumer"
    consumer.mkdir()
    (consumer / "derp.toml").write_text('[package]\nname="consumer"\nentry="app.derp"\n[dependencies]\nfirst="1"\n')
    (consumer / "app.derp").write_text("import first.{get}; fn main() -> i32 { return get() as i32; }")
    subprocess.run([derp, "check", "--write-lock", consumer], check=True, env=env)
    for option in ("--no-alloc", "--freestanding"):
        result = subprocess.run([derp, "check", "--locked", option, consumer], env=env, text=True, capture_output=True)
        assert result.returncode and "derp.lock mismatch" in result.stderr, result
    subprocess.run([derp, "build", "--locked", consumer, "-o", base / "pinned"], check=True, env=env)
    assert subprocess.run([base / "pinned"]).returncode == 7
print("Offline locked SDK passed")
