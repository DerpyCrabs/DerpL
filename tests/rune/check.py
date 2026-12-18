"""Compare frozen Rune output and exercise live clients. Only the private headless seat is used."""
from contextlib import ExitStack
import hashlib
from PIL import Image, ImageChops, ImageStat
import json
import os
from pathlib import Path
import select
import socket
import sys
import subprocess as sp
import tempfile
import time
from icd import sanitized, select_driver, window_args

root = Path(__file__).resolve().parents[2]
golden = root / "tests/rune/golden/26974aa"
compiler = os.environ.get("DERP", root / "bin/derp")
xml = root / "tests/rune/xml"


def expect(p, word, timeout=12):
    if not select.select([p.stdout], [], [], timeout)[0]:
        raise TimeoutError(f"{p.args}: waiting for {word}")
    actual = p.stdout.readline().strip()
    assert actual == word, (p.args, actual, word, p.poll())


def build_ime(tmp):
    sources = []
    for name in ("input-method-unstable-v2", "virtual-keyboard-unstable-v1", "wlr-virtual-pointer-unstable-v1"):
        for mode, ext in (("client-header", ".h"), ("private-code", ".c")):
            sp.run(["wayland-scanner", mode, xml / (name + ".xml"), tmp / (name + ext)], check=True)
        sources.append(tmp / (name + ".c"))
    sp.run(["cc", "-Wall", "-Werror", "-I", tmp, root / "tests/rune/ime.c", *sources,
            "-lwayland-client", "-lxkbcommon", "-o", tmp / "ime"], check=True)


def private_xwayland(tmp, env):
    # Keep X11 on a pre-bound socket inside the mode-0700 runtime directory.
    # Xwayland renders to the private Sway seat and opens no public listener.
    path = tmp / "x11"
    with socket.socket(socket.AF_UNIX) as listener, ExitStack() as stack:
        listener.bind(str(path))
        listener.listen()
        fd = listener.fileno()
        server = stack.enter_context(sp.Popen(
            ["Xwayland", "-shm", "-geometry", "320x240", "-displayfd", "1",
             "-nolisten", "tcp", "-nolisten", "local", "-nolisten", "unix", "-listenfd", str(fd)],
            pass_fds=(fd,), env=env, stdin=sp.DEVNULL, stdout=sp.PIPE, text=True))
        stack.callback(server.terminate)
        if not select.select([server.stdout], [], [], 12)[0] or not server.stdout.readline().strip().isdigit():
            raise RuntimeError("private Xwayland failed to start")
        sp.run([compiler, "test", "tests/fixtures/rune/xwayland.derp", "-I", "libs/xcb", "-l", "xcb", "--sanitize"],
               env=dict(env, DERP_TEST_X11_SOCKET=str(path)), cwd=root, check=True, timeout=30)


def live(tmp, env, client):
    config = tmp / "config"
    config.write_text("output * mode 800x450\nseat seat0 fallback true\nxwayland disable\nswaybg_command -\n")
    data = tmp / "items.txt"
    with ExitStack() as stack:
        def start(*args):
            p = stack.enter_context(sp.Popen(args, env=sanitized(env) if args[0] == client else env, stdin=sp.DEVNULL, stdout=sp.PIPE, text=True))
            stack.callback(p.terminate)
            return p

        sway_args = ["sway", "-c", config]
        if env["WLR_RENDERER"] != "pixman":
            sway_args.append("--unsupported-gpu")
        sway = start(*sway_args)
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
        private_xwayland(tmp, env)
        if window_args() or env.get("VK_DRIVER_FILES") not in (None, "/dev/null"):
            retained = stack.enter_context(sp.Popen(
                [compiler, "test", "tests/fixtures/rune", "--exact", "retained_window", "--sanitize", "-O0"],
                env=sanitized(dict(env, RUNE_PRIVATE_SEAT=socket.name)), cwd=root,
                stdin=sp.DEVNULL, stdout=sp.PIPE, text=True))
            stack.callback(retained.terminate)
            expect(retained, "fullscreen", timeout=90)
            tree = json.loads(sp.check_output(["swaymsg", "-s", ipc, "-t", "get_tree", "-r"], env=env, timeout=5))

            def windows(node):
                if node.get("app_id") == "org.derpl.Retained":
                    yield node
                for child in node["nodes"] + node["floating_nodes"]:
                    yield from windows(child)

            window, = windows(tree)
            assert window["name"] == "Rune retained" and window["fullscreen_mode"] == 1
            sp.run(["swaymsg", "-s", ipc, f"[con_id={window['id']}]", "fullscreen", "disable"],
                   env=env, check=True, timeout=5)
            results, _ = retained.communicate(timeout=12)
            print(results, end="", flush=True)
            assert retained.returncode == 0
            print("Retained Vulkan frames, window metadata, wake and fullscreen round trip passed", flush=True)
        ime = start(tmp / "ime")
        expect(ime, "ready")
        app = start(client, "--window", data, *window_args())
        expect(ime, "committed")
        expect(app, "ready")
        sp.run(["swaymsg", "-s", ipc, "[title=DerpL]", "kill"], env=env, check=True, timeout=5)
        expect(app, "cancelled")
        assert app.wait(timeout=12) == 0
        assert ime.wait(timeout=5) == 0
        local = dict(env, GIO_USE_VFS="local", HOME=str(tmp), XDG_CONFIG_HOME=str(tmp), XDG_CACHE_HOME=str(tmp))
        local.pop("DBUS_SESSION_BUS_ADDRESS")
        sp.run(["dbus-run-session", "--", sys.executable, root / "tests/rune/controls.py", client, ipc],
               env=local, check=True, timeout=30)


def desktop(tmp, env, client, session):
    # This compositor launches the IME on its own private Wayland connection.
    run = tmp / "desktop"
    run.mkdir(mode=0o700)
    artifacts = run / "artifacts"
    env = dict(env, WAYLAND_DISPLAY="private", XDG_RUNTIME_DIR=str(run),
               HOME=str(run), XDG_CONFIG_HOME=str(run))
    with ExitStack() as stack:
        def start(*args):
            p = stack.enter_context(sp.Popen(args, env=sanitized(env) if args[0] == client else env, stdin=sp.DEVNULL, stdout=sp.PIPE, text=True))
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

        app = start(client, "--window", tmp / "items.txt", *window_args())
        expect(comp, "committed")
        expect(app, "ready")
        window, = ask("desktop")["windows"]
        assert (window["title"], window["width"], window["height"]) == ("DerpL Rune", 600, 360)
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
            def visible(y, left, right, threshold=160):
                start = (window["y"] + y) * w + window["x"]
                return any(max(rgb[3*(start+dy*w+left):3*(start+dy*w+right)]) > threshold for dy in range(18))
            # ready is a model notification. The compositor may still show
            # Search or the two-glyph preedit. Require the bright committed
            # glyph and an empty tail before closing the window.
            ink = sum(visible(64, x, x + 1, 190) for x in range(37, 52))
            tail = visible(64, 56, 84, 125)
            if ink >= 10 and not tail and all(visible(y, 24, 75) for y in (108, 132, 156)):
                break
            time.sleep(.025)
        else:
            raise AssertionError(f"incomplete live Rune frame, {ink} input columns")
        # Translucent white over the card must match the captured UNORM
        # reference. Linear blending makes the same button much brighter.
        pos = 3*((window["y"]+74)*w+519+window["x"])
        button = tuple(rgb[pos:pos+3])
        assert all(abs(a-b)<=1 for a,b in zip(button, (38,39,40))), button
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
               WLR_BACKENDS="headless", WLR_RENDERER=os.environ.get("WLR_RENDERER", "pixman"), WLR_HEADLESS_OUTPUTS="1")
    for name in ("DISPLAY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET", "SWAYSOCK", "I3SOCK"):
        env.pop(name, None)
    select_driver(root, env)
    sp.run([compiler, "build", "tests/fixtures/rune/derp.toml", "--sanitize", "-o", client],
           cwd=root, check=True)
    for flag, name in (("--snap", "scene.png"), ("--tree", "tree.json")):
        sp.run([client, flag, tmp / name], env=env, check=True, timeout=20)
    manifest = json.loads((golden / "manifest.json").read_bytes())
    assert manifest["revision"] == "26974aa9e879ee46073ca0c2ca6a2798a5beb0b9"
    for name, digest in manifest["sha256"].items():
        assert hashlib.sha256((golden / name).read_bytes()).hexdigest() == digest
    tree = json.loads((tmp / "tree.json").read_bytes())
    golden_tree = json.loads((golden / "tree.json").read_bytes().replace(b"DerpLang Rune", b"DerpL Rune"))
    # The frozen sample marked the single-line search field as multiline.
    search = golden_tree["accessibility"]["children"][1]
    assert (search["name"], search["role"]) == ("Search", "multiline-text-input")
    search["role"] = "text-input"
    assert tree == golden_tree
    snap1 = (tmp / "scene.png").read_bytes()
    sp.run([client, "--snap", tmp / "again.png"], env=env, check=True, timeout=20)
    snap2 = (tmp / "again.png").read_bytes()
    assert snap1 == snap2
    with Image.open(golden / "scene.png") as expected, Image.open(tmp / "scene.png") as actual:
        assert actual.size == expected.size == (1200, 720)
        assert actual.mode == expected.mode == "RGBA"
        diff = ImageChops.difference(actual, expected)
        mean = sum(ImageStat.Stat(diff).mean) / 4
        maximum = max(hi for lo, hi in diff.getextrema())
        print(f"26974aa RGBA absolute difference: mean={mean:.12f}, max={maximum}", flush=True)
        assert mean < 0.15 and diff.getextrema()[3] == (0, 0)
        # Compare small regions independently so a missing control or a
        # blank line cannot hide in the large solid background.
        def ink(im, box):
            return sum(im.crop(box).convert("L").histogram()[145:])

        for region, box, limit in (
            ("background", (0, 400, 1200, 720), 0),
            ("card", (48, 104, 1006, 193), 0.1),
            ("button", (1023, 111, 1152, 187), 2),
            ("placeholder", (70, 123, 185, 173), 1),
            ("title", (48, 44, 170, 90), 9),
            ("Atlas", (48, 216, 150, 252), 7),
            ("Luna", (48, 264, 150, 300), 7),
            ("Terra", (48, 312, 150, 348), 7),
        ):
            error = sum(ImageStat.Stat(diff.crop(box)).mean) / 4
            assert error <= limit, (region, error)
            if region not in ("background", "card"):
                assert 0.8 * ink(expected, box) <= ink(actual, box) <= 1.2 * ink(expected, box), region
    search, button, items = tree["accessibility"]["children"][1:4]
    assert search["name"] == "Search" and "set-value" in search["actions"]
    assert button["name"] == "Close" and "click" in button["actions"]
    assert [row["name"] for row in items["children"]] == ["Atlas", "Luna", "Terra"]
    print("Rune PNG is deterministic and the accessible tree matches 26974aa with a single-line search role", flush=True)
    edited = json.loads(sp.check_output([client, "--edit", tmp / "edited.png"], env=env, timeout=20))
    field = edited["accessibility"]["children"][1]
    assert field["value"] == "Rune TES" and field["states"] == ["focused"]
    assert field["selection"] == [2, 8, 2, 8]
    with Image.open(tmp / "edited.png") as screen:
        # Caret after the last S, snapped to three physical pixels at 2x.
        assert [x for x in range(190, 201) if screen.getpixel((x, 145))[0] > 170] == [191, 192, 193]
    if checkout := os.environ.get("RUNE_UPSTREAM"):
        from upstream import compare
        compare(checkout, tmp, env, edited)
    build_ime(tmp)
    (tmp / "items.txt").write_text("Atlas\nLuna\nTerra")
    live(tmp, env.copy(), client)
    print("Wayland IME, background file load, stale result, timer and cancellation passed")
    if len(sys.argv) > 1:
        desktop(tmp, env, client, sys.argv[1])
