"""Run with python3 tests/rune/check.py PATH_TO_EFFECT_UI_RUNE_BRIDGE."""
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time

root = Path(__file__).resolve().parents[2]
bridge = Path(sys.argv[1]).resolve(strict=True)
compiler = os.environ.get("DERP", root / "bin/derp")
with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    client = tmp / "client"
    sp.run([compiler, "build", "tests/fixtures/rune/client.derp", "-I", "libs/rune", "-l", "utf8proc",
            "--sanitize", "-o", client], cwd=root, check=True)
    env = dict(os.environ, XDG_RUNTIME_DIR=work, DBUS_SESSION_BUS_ADDRESS="disabled:")
    for name in ("DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "WESTON_CONFIG_FILE"):
        env.pop(name, None)
    sp.run([client, bridge, "--interactive-headless"], check=True, env=env, timeout=20)
    print("Rune Runtime: IME preedit/cancel/commit, AccessKit focus and edits, stale actions")
    png = tmp / "client.png"
    sp.run([client, bridge, png], check=True, env=env, timeout=20)
    # Independent reference stream including the edited UTF-8 input.
    ref = tmp / "ref.png"
    commands = [
        dict(type="resize", width=400, height=225),
        dict(type="commit", seq=1, ops=[
            dict(t="ce", id=1, tag="input", key="row-a"),
            dict(t="sp", id=1, k="value", v="DerpLang"),
            dict(t="ib", p=0, n=1),
            dict(t="ce", id=2, tag="input", key="row-b"),
            dict(t="le", id=2, events=["input"]),
            dict(t="sp", id=2, k="value", v="Привет, Rune"),
            dict(t="ib", p=0, n=2)]),
        dict(type="snap", path=str(ref)), dict(type="shutdown")]
    result = sp.run([bridge], check=True, env=env, timeout=20, stdout=sp.PIPE,
                    input="".join(json.dumps(c)+"\n" for c in commands), text=True)
    assert [json.loads(s)["type"] for s in result.stdout.splitlines()] == ["frame", "frame", "ok", "ok"]
    assert png.read_bytes() == ref.read_bytes()
    print("Rune headless: matching PNG, frame counts, delayed result and shutdown")
    with sp.Popen(["weston", "--backend=headless", "--renderer=pixman",
                   "--socket=derp-test", "--idle-time=0", "--no-config",
                   "--shell=kiosk-shell.so"], env=env, stderr=sp.PIPE) as weston:
        try:
            for _ in range(100):
                if weston.poll() is not None:
                    raise RuntimeError(weston.stderr.read().decode())
                if (tmp / "derp-test").is_socket():
                    break
                time.sleep(.05)
            else:
                raise TimeoutError("no private Weston socket")
            env["WAYLAND_DISPLAY"] = "derp-test"
            sp.run([client, bridge, "--window"], check=True, env=env, timeout=20)
            print("Rune window: focus, clipboard command, resize, updates, delayed result and shutdown")
        finally:
            weston.terminate()
            weston.wait(timeout=5)
