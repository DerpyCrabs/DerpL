"""Measure the same Rune scenes in two revisions on a private Sway output."""
import argparse
from io import BytesIO
import os
from pathlib import Path
import shutil
import statistics
import sys
import subprocess as sp
import tarfile
import tempfile
import time
from icd import sanitized, select_driver

root = Path(__file__).resolve().parents[2]
fixture = Path("tests/fixtures/rune_bench")
derp = os.environ.get("DERP", root / "bin/derp")
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--base", help="compare against a local DerpL git revision")
parser.add_argument("--cpu", type=int, help="pin the Pixman process to this CPU")
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--pixman-only", action="store_true")
mode.add_argument("--readback", action="store_true", help="measure owned Vulkan RGBA output without a compositor")
parser.add_argument("--scenes-only", action="store_true", help="compare panel, menu and tabs without resize or growth")
parser.add_argument("--stress", action="store_true", help="run 1200 sanitized Vulkan frames instead of timing")
args = parser.parse_args()
if args.stress and (args.base or args.pixman_only or args.readback or args.scenes_only or args.cpu is not None):
    parser.error("--stress runs independently of the release benchmarks")


def build(path, output):
    sp.run([derp, "build", path / fixture / "derp.toml", "--sanitize" if args.stress else "--release", "-o", output],
           cwd=root, check=True)


def measure(program, env, flags, expected):
    cmd = [program, *flags]
    renderer = "readback" if "--readback" in flags else "vulkan" if "--vulkan" in flags else "retained" if "--reuse" in flags else "pixman"
    if renderer in ("pixman", "retained") and args.cpu is not None:
        cmd = ["taskset", "-c", str(args.cpu), *cmd]
    raw = sp.check_output(cmd, env=env, timeout=40, text=True)
    rows = [tuple(map(int, line.split())) for line in raw.splitlines()]
    assert len(rows) == len(expected) * 60
    for kind in expected:
        data = [r for r in rows if r[0] == kind]
        columns = 5 if renderer == "readback" else 4
        assert len(data) == 60 and all(len(r) == columns for r in data)
        layout = statistics.median(r[1] for r in data) / 1000
        samples = sorted(r[2] for r in data)
        name = ("panel", "menu", "tabs", "resize", "growth")[kind]
        if renderer == "readback":
            worst = max(r[3] for r in data) / 1e6
            peak = max(r[4] for r in data)
            print(program.name, name, f"worst frame mean absolute RGBA error vs Pixman {worst:.6f}, max {peak}")
            if program.name == "working-tree":
                # UNORM rounds between translucent layers. Check individual
                # channels too, so no misplaced glyph hides in the average.
                assert peak <= 2 and worst <= .10, (name, peak, worst)
        print(program.name, renderer, name,
              f"{layout:.1f}", f"{statistics.median(samples)/1000:.1f}",
              f"{samples[56]/1000:.1f}", flush=True)
    return [r[3] for r in rows]


with tempfile.TemporaryDirectory() as work:
    tmp = Path(work)
    programs = []
    if args.base:
        revision = sp.check_output(["git", "rev-parse", "--verify", "--end-of-options",
                                    f"{args.base}^{{commit}}"], cwd=root, text=True).strip()
        archive = sp.check_output(["git", "archive", revision, "libs"], cwd=root)
        with tarfile.open(fileobj=BytesIO(archive)) as tar:
            tar.extractall(tmp, filter="data")
        shutil.copytree(root / fixture, tmp / fixture)
        # Older revisions expose only the one-shot renderer. Omit the
        # retained benchmark branch from their temporary copy of the fixture.
        old = tmp / fixture / "bench.derp"
        source = old.read_text()
        start = source.index('        } else if arg_eq(1usize, "--reuse")')
        end = source.index("        } else {", start)
        source = source[:start] + source[end:]
        if "pub linear struct Offscreen" not in (tmp / "libs/rune/render_vulkan.derp").read_text():
            source = source.replace("render_vulkan.{Offscreen}", "render_vulkan.{render_vulkan}")
            source = source.replace("var renderer = Offscreen.new();defer (move renderer).dispose();", "")
            source = source.replace("renderer.readback(", "render_vulkan(")
        old.write_text(source)
        programs.append(tmp / revision[:10])
        build(tmp, programs[-1])
    programs.append(tmp / "working-tree")
    build(root, programs[-1])
    env = dict(os.environ, HOME=work, XDG_RUNTIME_DIR=work, XDG_CONFIG_HOME=work,
               XDG_CACHE_HOME=work, DBUS_SESSION_BUS_ADDRESS="disabled:",
               WLR_BACKENDS="headless", WLR_RENDERER=os.environ.get("WLR_RENDERER", "pixman"), WLR_HEADLESS_OUTPUTS="1")
    for key in ("DISPLAY", "WAYLAND_DISPLAY", "SWAYSOCK", "WAYLAND_SOCKET", "I3SOCK"):
        env.pop(key, None)
    if not args.stress:
        print("revision renderer scene build_layout_paint_us render_p50_us render_p95_us")
    if not args.stress and not args.readback:
        checksums = [measure(path, env, [], range(3)) for path in programs]
        assert checksums[0] == checksums[-1], "Pixman frame checksums differ"
        retained = measure(programs[-1], env, ["--reuse"], range(3))
        assert retained == checksums[-1], "retained pixels differ from the full frame"
    if not args.pixman_only:
        select_driver(root, env)
        print("Vulkan ICD", env.get("VK_DRIVER_FILES", "system default"))
        if args.readback:
            for path in programs:
                measure(path, env, ["--readback"], range(3))
            sys.exit(0)
        config = tmp / "config"
        config.write_text('output * mode 1920x1080\nfor_window [title="^Rune Bench$"] floating enable, border none\n'
                          'seat seat0 fallback true\nxwayland disable\nswaybg_command -\n')
        # A hardware ICD needs a compositor advertising DMA-BUF support.
        sway_args = ["sway", "-c", config]
        if env["WLR_RENDERER"] != "pixman":
            sway_args.append("--unsupported-gpu")
        with sp.Popen(sway_args, env=env, stdin=sp.DEVNULL, start_new_session=True) as sway:
            try:
                for _ in range(120):
                    assert sway.poll() is None
                    socket = next((p for p in tmp.glob("wayland-*") if p.is_socket()), None)
                    if socket:
                        break
                    time.sleep(.05)
                else:
                    raise TimeoutError("private Sway did not start")
                env["WAYLAND_DISPLAY"] = socket.name
                if args.stress:
                    rows = sp.check_output([programs[0], "--vulkan", "--stress"], env=sanitized(env),
                                           timeout=90, text=True).splitlines()
                    assert [int(r.split()[0]) for r in rows] == [3]*588 + [4]*588
                    print("Vulkan resize and log growth passed, 600 frames each including warmup")
                else:
                    for path in programs:
                        measure(path, env, ["--vulkan"], range(3))
                    if not args.scenes_only:
                        for path in programs:
                            measure(path, env, ["--vulkan", "--resize"], [3, 4])
            finally:
                sway.terminate()
