"""Run after libs/rune/build.sh. Only the private headless seat is used."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import select
import socket
import sys
import subprocess as sp
import tempfile
import time

root = Path(__file__).resolve().parents[2]
native = root / "target/rune-native/release"
reference = native / "examples/reference"
compiler = os.environ.get("DERP", root / "bin/derp")
xml = root.parent / "DerpEcosystem-DerpLang/native/protocols/xml"


def expect(p, word):
    if not select.select([p.stdout], [], [], 12)[0]:
        raise TimeoutError(f"{p.args}: waiting for {word}")
    actual = p.stdout.readline().strip()
    assert actual == word, (p.args, actual, word, p.poll())


def build_ime(tmp):
    sources = []
    for name in ("input-method-unstable-v2", "virtual-keyboard-unstable-v1"):
        for mode, ext in (("client-header", ".h"), ("private-code", ".c")):
            sp.run(["wayland-scanner", mode, xml / (name + ".xml"), tmp / (name + ext)], check=True)
        sources.append(tmp / (name + ".c"))
    sp.run(["cc", "-Wall", "-Werror", "-I", tmp, root / "tests/rune/ime.c", *sources,
            "-lwayland-client", "-lxkbcommon", "-o", tmp / "ime"], check=True)


def live(tmp, env, client):
    config = tmp / "config"
    config.write_text("output * mode 800x450\nseat seat0 fallback true\nxwayland disable\nswaybg_command -\n")
    data = tmp / "items.txt"
    with ExitStack() as stack:
        def start(*args):
            p = stack.enter_context(sp.Popen(args, env=env, stdin=sp.DEVNULL, stdout=sp.PIPE, text=True))
            stack.callback(p.terminate)
            return p

        sway = start("sway", "-c", config)
        for _ in range(120):
            assert sway.poll() is None
            socket = next((p for p in tmp.glob("wayland-*") if p.is_socket()), None)
            ipc = next(tmp.glob("sway-ipc*.sock"), None)
            if socket and ipc:
                break
            time.sleep(.05)
        else:
            raise TimeoutError("no private Sway seat")
        env["WAYLAND_DISPLAY"] = socket.name
        ime = start(tmp / "ime")
        expect(ime, "ready")
        app = start(client, "--window", data)
        expect(ime, "committed")
        expect(app, "ready")
        sp.run(["swaymsg", "-s", ipc, "[title=DerpLang]", "kill"], env=env, check=True, timeout=5)
        expect(app, "cancelled")
        assert app.wait(timeout=12) == 0
        assert ime.wait(timeout=5) == 0


def desktop(tmp, env, client, session):
    # This compositor launches the IME on its own private Wayland connection.
    run = tmp / "desktop"
    run.mkdir(mode=0o700)
    artifacts = run / "artifacts"
    env = dict(env, WAYLAND_DISPLAY="private", XDG_RUNTIME_DIR=str(run),
               HOME=str(run), XDG_CONFIG_HOME=str(run))
    with ExitStack() as stack:
        def start(*args):
            p = stack.enter_context(sp.Popen(args, env=env, stdin=sp.DEVNULL, stdout=sp.PIPE, text=True))
            stack.callback(p.terminate)
            return p

        comp = start(session, "--artifacts", artifacts, "--socket", "private", "--renderer",
                     "pixman", "--enable-test-control", "--input-method", tmp / "ime")
        expect(comp, "ready")
        control = stack.enter_context(socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM))
        control.bind(str(run / "client.sock"))
        control.settimeout(4)

        def ask(cmd):
            control.sendto(cmd.encode(), str(artifacts / "control.sock"))
            return json.loads(control.recv(65536))

        app = start(client, "--window", tmp / "items.txt")
        expect(comp, "committed")
        expect(app, "ready")
        window, = ask("desktop")["windows"]
        assert (window["title"], window["width"], window["height"]) == ("DerpLang Rune", 600, 360)
        # Wait for the client's next frame. The input field and three rows
        # must all have foreground pixels in the actual Pixman output.
        for _ in range(80):
            frame = ask("capture")
            image = artifacts / frame["image"]
            snapshot = image.read_bytes()
            header, size, maximum, rgb = snapshot.split(b"\n", 3)
            image.unlink()
            w, h = map(int, size.split())
            assert (header, maximum, len(rgb)) == (b"P6", b"255", w * h * 3)
            def visible(y, left, right):
                start = (window["y"] + y) * w + window["x"]
                return any(max(rgb[3*(start+dy*w+left):3*(start+dy*w+right)]) > 160 for dy in range(18))
            # The placeholder and caret together occupy seven columns.
            # Wait for the full-width CJK glyph after async font discovery.
            ink = sum(visible(64, x, x + 1) for x in range(37, 52))
            if ink >= 10 and all(visible(y, 24, 75) for y in (108, 132, 156)):
                break
            time.sleep(.025)
        else:
            raise AssertionError(f"incomplete live Rune frame, {ink} input columns")
        if len(sys.argv) > 2:
            Path(sys.argv[2]).write_bytes(snapshot)
        assert ask("close-members " + json.dumps({"window": window["id"]}))["ok"]
        expect(app, "cancelled")
        assert app.wait(timeout=12) == 0
        assert ask("stop")["ok"]
        assert comp.wait(timeout=8) == 0
        assert not comp.stdout.read().strip(), "unexpected IME restart"
        print("DerpEcosystem rendered the Rune client and closed it with work pending")


with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    client = tmp / "client"
    env = dict(os.environ, XDG_RUNTIME_DIR=work, DBUS_SESSION_BUS_ADDRESS="disabled:",
               WLR_BACKENDS="headless", WLR_RENDERER="pixman", WLR_HEADLESS_OUTPUTS="1")
    for name in ("DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "SWAYSOCK", "I3SOCK"):
        env.pop(name, None)
    # Pin a software Vulkan implementation for both renderers when available.
    for prefix in (root / "target/lavapipe/usr", Path("/usr")):
        driver = prefix / "share/vulkan/icd.d/lvp_icd.json"
        if driver.is_file():
            env["VK_DRIVER_FILES"] = str(driver)
            env["LD_LIBRARY_PATH"] = os.pathsep.join([str(prefix / "lib"), *filter(None, [env.get("LD_LIBRARY_PATH")])])
            break
    sp.run([compiler, "build", "tests/fixtures/rune/derp.toml", "-L", native, "--sanitize", "-o", client],
           cwd=root, check=True)
    for flag, name in (("--snap", "scene.png"), ("--tree", "tree.json")):
        sp.run([client, flag, tmp / name], env=env, check=True, timeout=20)
    sp.run([reference, "--tree", tmp / "rust.json", "--snap", tmp / "rust.png"], env=env, check=True, timeout=20)
    assert (tmp / "rust.png").read_bytes() == (tmp / "scene.png").read_bytes()
    tree, rust = [json.loads((tmp / name).read_text()) for name in ("tree.json", "rust.json")]
    assert tree == rust
    search, button, items = tree["accessibility"]["children"][1:4]
    assert search["name"] == "Search" and "set-value" in search["actions"]
    assert button["name"] == "Close" and "click" in button["actions"]
    assert [row["name"] for row in items["children"]] == ["Atlas", "Luna", "Terra"]
    print("Direct Rune matches the Rust rendering and accessible tree", flush=True)
    build_ime(tmp)
    (tmp / "items.txt").write_text("Atlas\nLuna\nTerra")
    live(tmp, env.copy(), client)
    print("Wayland IME, background file load, stale result, timer and cancellation passed")
    if len(sys.argv) > 1:
        desktop(tmp, env, client, sys.argv[1])
