"""Rebuild Anomaly Rune from a local Git object and compare search, mixer and shell workloads."""
from io import BytesIO
import json
import math
import os
from pathlib import Path
import shutil
import subprocess as sp
import tarfile
import tomllib

from PIL import Image, ImageChops, ImageStat

RUNE = "f80b6982dee46f375e208f601c5f97de2000d3cb"
FIXTURE = "07a0ea6b58aee9459b875a8c44e899c9005634cc"
ROOT = Path(__file__).resolve().parents[2]


def extract(repo, commit, dest, *paths):
    raw = sp.check_output(["git", "archive", commit, *paths], cwd=repo)
    with tarfile.open(fileobj=BytesIO(raw)) as archive:
        archive.extractall(dest, filter="data")


def compare(checkout, tmp, env, edited):
    # Keep both the caller's checkout and the SDK untouched. Reuse the
    # historical example, lockfile and Cargo patches, omitting the old FFI lib.
    project = tmp / "oracle"
    extract(checkout, RUNE, project / "target/rune-src")
    base = Path("libs/rune/native")
    extract(ROOT, FIXTURE, project, base / "Cargo.toml", base / "Cargo.lock", base / "examples/reference.rs")
    native = project / base
    # Keep the frozen fixture untouched and vary one field modifier at a time.
    source = (native / "examples/reference.rs").read_text()
    for name, modifier in (("lines", ".h(44.).single_line()"), ("rows", ".h(96.)")):
        assert source.count(".h(44.)") == 1
        (native / f"examples/{name}.rs").write_text(source.replace(".h(44.)", modifier))
    assert source.count("text(item).font(BODY)") == 1
    (native / "examples/italic.rs").write_text(source.replace(
        "text(item).font(BODY)", 'text(item).font(if item == "Luna" { BODY.italic() } else { BODY })'))
    manifest = native / "Cargo.toml"
    manifest.write_text(manifest.read_text().replace('[lib]\ncrate-type = ["staticlib"]\n', ''))
    # rune-kit belongs to the same pinned checkout. Permit only that new
    # local dependency in the historical lockfile, then build locked.
    for example in ("mixer.rs", "workloads.rs"):
        shutil.copyfile(Path(__file__).with_name(example), native / "examples" / example)
    manifest.write_text(manifest.read_text().replace(
        "[dependencies]", '[dependencies]\nrune-kit = { path = "../../../target/rune-src/crates/rune-kit", default-features = false }'))
    lockfile = native / "Cargo.lock"
    packages = tomllib.loads(lockfile.read_text())["package"]
    sp.run(["cargo", "metadata", "--offline", "--format-version=1", "--filter-platform", "x86_64-unknown-linux-gnu"],
           cwd=native, stdout=sp.DEVNULL, check=True)
    updated = tomllib.loads(lockfile.read_text())["package"]
    next(p for p in packages if p["name"] == "derp_rune")["dependencies"].append("rune-kit")
    kit, = [p for p in updated if p["name"] == "rune-kit"]
    assert "source" not in kit and [p for p in updated if p != kit] == packages
    build_env = dict(os.environ, CARGO_PROFILE_DEV_DEBUG="0", CARGO_TARGET_DIR=str(native / "target"))
    examples = ["reference", "lines", "rows", "italic", "mixer", "workloads"]
    targets = [arg for name in examples for arg in ("--example", name)]
    sp.run(["cargo", "build", *targets, "--locked", "--offline", "-j", "8"],
           cwd=native, env=build_env, check=True)
    reference = native / "target/debug/examples/reference"
    assert Path(env.get("VK_DRIVER_FILES", "")).name == "lvp_icd.json", "use Lavapipe for this comparison"
    run_env = dict(env, WGPU_BACKEND="vulkan", WGPU_ADAPTER_NAME="llvmpipe",
                   __EGL_VENDOR_LIBRARY_FILENAMES="/dev/null", RUNE_GPU_LOG="1")
    output = Path(os.environ.get("RUNE_COMPARISON_DIR", project / "comparisons"))
    output.mkdir(parents=True, exist_ok=True)
    for name, paste in (("scene", ""), ("edited", "Rune TEST"), ("lines", "Ru\tne \r\nТе\u2028с\u2029т!"),
                        ("word", "Луна::Тест"), ("rows", "Луна ABCDEF\ni\nЛуна ABC")):
        rows = name == "rows"
        single = name in ("lines", "word")
        args = []
        if paste:
            script = output / f"search-{name}.events.json"
            events = [{"t": .1, "type": "click", "key": "2"}, {"t": .2 if rows else .3, "paste": paste}]
            if rows:
                events.extend({"t": t, "type": "key", "name": "Up"} for t in (.3, .4))
            else:
                events.append({"t": .4, "type": "key", "name": "Backspace", "ctrl": name == "word"})
            script.write_text(json.dumps(events))
            args = ["--script", script, "--at", "0.45"]
        png = project / (name + ".png")
        tree = project / (name + ".json")
        exe = reference.with_name("lines" if single else "rows") if single or rows else reference
        sp.run([exe, "--tree", tree, "--snap", png, *args], env=run_env, check=True, timeout=30)
        rust = json.loads(tree.read_bytes())
        if single or rows:
            port = json.loads(sp.check_output([tmp / "client", f"--edit-{name}", tmp / png.name], env=env, timeout=20))
        else:
            port = edited if args else json.loads((tmp / "tree.json").read_bytes())
        if "RUNE_COMPARISON_DIR" in os.environ:
            for stem, snap, data in (("anomaly", png, rust), ("derpl", tmp / png.name, port)):
                shutil.copyfile(snap, output / f"search-{name}.{stem}.png")
                (output / f"search-{name}.{stem}.json").write_text(json.dumps(data, ensure_ascii=False))
        assert len(rust["elements"]) == len(port["elements"]) == 10
        for a, b in zip(rust["elements"], port["elements"]):
            for key in ("rect", "focused", "focusVisible"):
                assert a[key] == b[key], (name, a["path"], key, a[key], b[key])
        assert rust["accessibility"]["name"] == "DerpLang Rune"
        rust["accessibility"]["name"] = "DerpL Rune"
        search = rust["accessibility"]["children"][1]
        assert search["role"] == ("text-input" if single else "multiline-text-input")
        if not rows:
            search["role"] = "text-input"
        if args:
            # Run IDs are local to the text system. Compare both endpoints.
            expected = {"rows": paste, "word": "Луна::", "lines": "Rune Тест", "edited": "Rune TES"}[name]
            assert search["value"] == expected, search
            end = len("Луна ABC") if rows else len(expected)
            assert search["selection"] == [1, end, 1, end], search
            search["selection"] = [2, end, 2, end]
        assert rust["accessibility"] == port["accessibility"], (search, port["accessibility"]["children"][1])
        if not args:
            assert png.read_bytes() == (ROOT / "tests/rune/golden/26974aa/scene.png").read_bytes()
        with Image.open(png) as original, Image.open(tmp / png.name) as actual:
            assert original.size == actual.size == (1200, 720)
            diff = ImageChops.difference(original, actual)
            mean = sum(ImageStat.Stat(diff).mean) / 4
            assert diff.getextrema()[3] == (0, 0)
            if rows:
                # The default port field adds an inset focus ring. Compare
                # the rest at the normal tolerance, including the caret.
                assert mean < 1.25, mean
                assert all(actual.getpixel((x, 160))[:3] == (67, 146, 247) for x in range(48, 52))
                content = diff.copy()
                content.paste((0, 0, 0, 0), (48, 104, 1007, 297))
                content.paste(diff.crop((56, 112, 999, 289)), (56, 112))
                assert sum(ImageStat.Stat(content).mean) / 4 < .18
            else:
                assert mean < .15, mean
            save_pair(output, "search-" + name, original, actual)
            if args:
                field = ImageStat.Stat(diff.crop((62, 122, 310, 244) if rows else (62, 122, 230, 174))).mean
                assert max(field) < 2.5, field
            print(f"Anomaly Rune {RUNE[:7]} {name} matched layout, focus and accessibility, RGBA mean={mean:.6f}")
    compare_italic(reference.with_name("italic"), tmp / "client", output, env, run_env)
    compare_text(reference.with_name("rows"), tmp / "client", output, env, run_env)
    compare_motion(reference.with_name("mixer"), tmp / "client", env, run_env)
    compare_mixer(reference.with_name("mixer"), tmp / "client", output, env, run_env)
    compare_transitions(reference.with_name("mixer"), tmp / "client", output, env, run_env)
    bench = tmp / "bench"
    sp.run([os.environ.get("DERP", ROOT / "bin/derp"), "build", "tests/fixtures/rune_bench/derp.toml",
            "--release", "-o", bench], cwd=ROOT, check=True)
    compare_workloads(reference.with_name("workloads"), bench, output, env, run_env)


def compare_italic(reference, client, output, env, run_env):
    png = output / "italic.anomaly.png"
    tree = output / "italic.anomaly.json"
    actual = output / "italic.derpl.png"
    sp.run([reference, "--tree", tree, "--snap", png], env=run_env, check=True, timeout=30)
    rust = json.loads(tree.read_bytes())
    port = json.loads(sp.check_output([client, "--italic", actual], env=env, timeout=20))
    (output / "italic.derpl.json").write_text(json.dumps(port, ensure_ascii=False))
    for a, b in zip(rust["elements"], port["elements"], strict=True):
        assert a["rect"] == b["rect"]
        if a.get("text") in ("Atlas", "Luna", "Terra"):
            assert a["textStyle"] == b["textStyle"]
            assert a["textStyle"]["italic"] == (a["text"] == "Luna")
    with Image.open(png) as original, Image.open(actual) as rendered, Image.open(
            ROOT / "tests/rune/golden/26974aa/scene.png") as upright:
        box = (45, 260, 131, 311)
        diff = ImageChops.difference(original, rendered)
        assert sum(ImageStat.Stat(diff).mean)/4 < .15
        assert diff.getextrema()[3] == (0, 0)
        error = max(ImageStat.Stat(diff.crop(box)).mean)
        assert error < 10
        for image in (original, rendered):
            assert min(ImageStat.Stat(ImageChops.difference(image, upright).crop(box)).mean[:3]) > 12
        save_pair(output, "italic", original, rendered)
        print(f"Anomaly Rune {RUNE[:7]} italic label matched layout and style, max channel mean={error:.6f}")


def compare_text(reference, client, output, env, run_env):
    rtl = "אבג 123 דהו"
    mixed = "Item אבג 12 סוף"
    rows = f"{mixed}\nمرحبا 123 عالم\n{rtl}"
    symbols = "File\tName\n👩🏿‍🚀 🚀 🇺🇸 👨‍👨‍👦"
    cases = (("emoji", symbols, "", range(1)), ("rows", rows, "", range(1)), ("rtl", rtl, "Right", range(6)),
             ("mixed", mixed, "Left", range(7)), ("rtl", rtl, "CtrlRight", range(1, 4)),
             ("mixed", mixed, "CtrlLeft", range(1, 4)))
    errors = []
    for case, value, key, steps in cases:
        for count in steps:
            name = "emoji" if case == "emoji" else f"bidi-{case}" + (f"-{key}-{count}" if count else "")
            script = output / f"{name}.events.json"
            events = [dict(t=.1, type="click", key="2"), dict(t=.2, paste=value)]
            events.extend(dict(t=round(.3+.1*j, 1), type="key", name=key.removeprefix("Ctrl"),
                               ctrl=key.startswith("Ctrl")) for j in range(count))
            script.write_text(json.dumps(events, ensure_ascii=False))
            png = output / f"{name}.anomaly.png"
            tree = output / f"{name}.anomaly.json"
            actual = output / f"{name}.derpl.png"
            sp.run([reference, "--tree", tree, "--snap", png, "--script", script,
                    "--at", str(.25+.1*count)], env=run_env, check=True, timeout=30)
            rust = json.loads(tree.read_bytes())
            port = json.loads(sp.check_output([client, "--text", actual, value, *([key]*count)], env=env, timeout=20))
            (output / f"{name}.derpl.json").write_text(json.dumps(port, ensure_ascii=False))
            for a, b in zip(rust["elements"], port["elements"], strict=True):
                for prop in ("rect", "focused", "focusVisible"):
                    assert a[prop] == b[prop], (name, prop, a[prop], b[prop])
            field, = [e for e in rust["elements"] if e["focused"]]
            # Anomaly exposes per-run accessibility positions and a whole-field
            # byte selection. DerpL exposes scalar indices in a single field.
            start, end = field["selection"]
            assert start == end and field["text"] == value
            offset = len(value.encode()[:end].decode())
            rust["accessibility"]["name"] = "DerpL Rune"
            rust["accessibility"]["children"][1]["selection"] = [2, offset, 2, offset]
            assert rust["accessibility"] == port["accessibility"], (name, offset, port["accessibility"])
            with Image.open(png) as original, Image.open(actual) as rendered:
                assert original.size == rendered.size == (1200, 720)
                diff = ImageChops.difference(original, rendered)
                assert diff.getextrema()[3] == (0, 0)
                assert sum(ImageStat.Stat(diff).mean)/4 < 1.25
                # Exclude the kit focus ring, then check the caret independently
                # so the background cannot hide a one-character displacement.
                error = sum(ImageStat.Stat(diff.crop((60, 118, 994, 255))).mean)/4
                if case == "emoji":
                    assert error < 1, (name, error)
                    for snap in (original, rendered):
                        for x, minimum in ((72, 45), (112, 250), (151, 200)):
                            region = snap.crop((x, 160, x+31, 196)).convert("RGB")
                            colors = region.getcolors(region.width * region.height)
                            assert sum(n for n, v in colors if max(v)-min(v)>40) > minimum
                        family = snap.crop((191, 160, 222, 196)).convert("RGB")
                        colors = family.getcolors(family.width * family.height)
                        assert sum(n for n, v in colors if min(v)>220) > 200
                    print(f"Anomaly Rune {RUNE[:7]} tab and emoji clusters matched, field mean={error:.6f}")
                else:
                    assert error < .6, (name, error)
                    errors.append(error)
                x, y = [round(2*v) for v in field["caret"][:2]]
                for snap in (original, rendered):
                    assert any(all(snap.getpixel((col, row))[0] > 200 for row in range(y+5, y+28))
                               for col in range(x, x+3)), (name, x, y, snap.filename)
                save_pair(output, name, original, rendered)
    print(f"Anomaly Rune {RUNE[:7]} bidi matched {len(errors)} selections and caret stems, max field mean={max(errors):.6f}")


# Each prefix starts from a fresh model. Rune resolves clicks by key, the
# DerpL client clicks the corresponding logical center on its retained frame.
OPEN = ("Tab", "Tab", "Tab", "Tab", "Down")
CASES = {
    "initial": (),
    "hover": ("hover-voice",),
    "leave": ("hover-voice", "leave"),
    "volume": ("Tab", "Right"),
    "drag-preview": ("grab",),
    "drag-release": ("grab", "release"),
    "drag-escape": ("grab", "Escape", "release"),
    "muted": ("mute",),
    "tabs": ("Tab", "Right", "Tab", "Tab", "Right"),
    "pointer-open": ("output-trigger",),
    "pointer-choice": ("output-trigger", "option2"),
    "keyboard-open": OPEN,
    "highlight": (*OPEN, "Down"),
    "confirm": (*OPEN, "Down", "Enter"),
    "cancel": (*OPEN, "Down", "Escape"),
}


def descendants(node):
    yield node
    for child in node.get("children", []):
        yield from descendants(child)


def mixer_state(tree):
    root = tree["accessibility"]
    assert root["name"] == "Rune Mixer"
    nodes = list(descendants(root))
    combo, = [n for n in nodes if n["role"] == "combo-box"]
    assert combo["name"] == "Output"
    state = {"output": combo["value"], "open": "expanded" in combo.get("states", []),
             "focus": [(e["role"], e["label"], e["focusVisible"]) for e in tree["elements"] if e["focused"]]}
    assert [n["name"] for n in nodes if "focused" in n.get("states", [])] == [f[1] for f in state["focus"]]
    if state["open"]:
        # Rune hides the modal background. DerpL keeps the disabled controls
        # discoverable and rejects their actions until the popup closes.
        items = [n for n in nodes if n["role"] in ("list-box-option", "option")]
        assert [n["name"] for n in items] == ["Speakers", "Headphones", "HDMI"]
        assert [n["name"] for n in items if "selected" in n.get("states", [])] == [state["output"]]
        for n in nodes:
            if n["role"] in ("tab", "check-box", "slider"):
                assert "disabled" in n["states"] and not n.get("actions")
    else:
        slider, = [n for n in nodes if n["role"] == "slider"]
        mute, = [n for n in nodes if n["role"] == "check-box"]
        state["range"] = slider["range"] if "range" in slider else [
            slider[k] for k in ("value", "minimum", "maximum", "step")]
        state["muted"] = "checked" in mute.get("states", [])
        assert state["muted"] == ("disabled" in slider.get("states", []))
        state["tabs"] = [n["name"] for n in nodes if n["role"] == "tab" and "selected" in n.get("states", [])]
        assert len(state["tabs"]) == 1
    return state


def mixer_rects(tree):
    return [(e["role"], e.get("label"), e["rect"]) for e in tree["elements"]
            if e["role"] in ("slider", "checkbox", "tab", "combobox", "listbox", "option")]


def compare_motion(reference, client, env, run_env):
    def trace(binary, environment):
        raw = sp.check_output([binary, "--motion"], env=environment, timeout=15)
        samples = [tuple(map(float, row.split())) for row in raw.splitlines()]
        assert len(samples) == 4 * 3 * 24
        assert all(len(row) == 2 and all(map(math.isfinite, row)) for row in samples)
        return samples

    frames = list(zip(trace(reference, run_env), trace(client, env), strict=True))
    position, velocity = [max(abs(a[i] - b[i]) for a, b in frames) for i in (0, 1)]
    assert position < .00005 and velocity < .0003, (position, velocity)
    print(f"Spring retargeting matched {len(frames)} samples, max errors {position:.7f} and {velocity:.7f}")


def compare_mixer(reference, client, output, env, run_env):
    for name, actions in CASES.items():
        events = []
        for i, action in enumerate(actions):
            if action == "grab":
                # Grab five logical pixels right of center and leave the track.
                events.extend([dict(type="down", x=78, y=36, t=.1),
                               dict(type="move", x=128, y=44, t=.16),
                               dict(type="move", x=178, y=80, t=.22)])
                continue
            if action in ("hover-voice", "leave"):
                event = dict(type="move", x=68, y=110) if action=="hover-voice" else dict(type="move", x=310, y=310)
            elif action == "release":
                event = dict(type="up", x=178, y=80)
            elif action[0].islower():
                event = dict(type="click", key=action)
            else:
                event = dict(type="key", name=action)
            events.append(dict(t=round(.1 + .3*i, 2), **event))
        script = output / f"{name}.events.json"
        script.write_text(json.dumps(events))
        png = output / f"{name}.anomaly.png"
        tree = output / f"{name}.anomaly.json"
        sp.run([reference, "--tree", tree, "--snap", png, "--script", script,
                "--at", str(.3*len(actions)+.4)], env=run_env, check=True, timeout=30)
        actual = output / f"{name}.derpl.png"
        raw = sp.check_output([client, "--mixer", actual, *actions], env=env, timeout=15)
        actual.with_suffix(".json").write_bytes(raw)
        rust, port = json.loads(tree.read_bytes()), json.loads(raw)
        a, b = mixer_state(rust), mixer_state(port)
        assert a == b, (name, a, b)
        assert b["output"] == ("HDMI" if name in ("pointer-choice", "confirm") else "Headphones")
        assert b["open"] == (name in ("pointer-open", "keyboard-open", "highlight"))
        if not b["open"]:
            assert b["tabs"] == (["Game"] if name == "tabs" else ["Music"])
            level = {"volume": 21, "tabs": 21, "drag-preview": 70, "drag-release": 70}.get(name, 20)
            assert b["range"] == [level, 0, 100, 1]
            assert b["muted"] == (name == "muted")
        for left, right in zip(mixer_rects(rust), mixer_rects(port), strict=True):
            assert left[:2] == right[:2], (name, left, right)
            assert max(abs(x-y) for x, y in zip(left[2], right[2], strict=True)) <= .011, (name, left, right)
        with Image.open(png) as original, Image.open(actual) as rendered:
            assert original.size == rendered.size == (640, 640)
            assert original.mode == rendered.mode == "RGBA"
            diff = ImageChops.difference(original, rendered)
            assert diff.getextrema()[3] == (0, 0)
            mean = sum(ImageStat.Stat(diff).mean)/4
            assert mean < (2.8 if b["open"] else 1), (name, mean)
            for box, limit in (
                ((40, 32, 494, 106), 3 if name == "muted" else .4),
                ((44, 104, 174, 174), 12 if name == "muted" else 6),
                ((46, 190, 594, 250), 2.2),
                ((44, 260, 490, 323), 8 if name in ("confirm", "cancel", "pointer-choice") else 3),
                ((46, 324, 486, 518), 11 if b["open"] else 0),
            ):
                error = sum(ImageStat.Stat(diff.crop(box)).mean)/4
                assert error <= limit, (name, box, error)
            if name in ("hover", "leave"):
                for im in (original, rendered):
                    assert im.crop((90, 204, 186, 238)).getextrema()[0][1] == (239 if name=="hover" else 162)
                assert not port["animating"]
            save_pair(output, name, original, rendered)
        print(f"Mixer {name} matched geometry, focus and control state, RGBA mean={mean:.6f}")


def compare_transitions(reference, client, output, env, run_env):
    # Rune's headless driver advances one display interval on the event
    # frame. Surface.update samples at the supplied time, starting at zero.
    for control, actions, events in (
        ("fade", ["hover-voice", "leave"],
         [dict(type="move", x=68, y=110, t=.1), dict(type="move", x=310, y=310, t=.4)]),
        ("knob", ["jump"], [dict(type="click", x=193, y=36, t=.1, hold=0.)]),
        ("indicator", ["Tab"]*3+["Right"],
         [dict(type="key", name="Tab", t=t) for t in (.05, .1, .15)]
         + [dict(type="key", name="Right", t=.3)]),
    ):
        script = output / f"{control}.events.json"
        script.write_text(json.dumps(events))
        previous = 0
        worst = 0
        frames = range(1, 7) if control=="fade" else (1, 2, 4, 7, 10, 16)
        for frame in frames:
            name = f"{control}-frame-{frame:02d}"
            png, actual = [output / f"{name}.{stem}.png" for stem in ("anomaly", "derpl")]
            at = round(events[-1]["t"] + (frame-1)/60, 8)
            sp.run([reference, "--tree", png.with_suffix(".json"), "--snap", png, "--script", script,
                    "--at", str(at)], env=run_env, check=True, timeout=30)
            raw = sp.check_output([client, "--mixer", actual, *actions, *(["tick"]*frame)], env=env, timeout=15)
            actual.with_suffix(".json").write_bytes(raw)
            rust, port = json.loads(png.with_suffix(".json").read_bytes()), json.loads(raw)
            assert abs(port["anim_t"]-frame/60)<1e-8, name
            assert port["animating"] == (control!="fade" or frame<6), name
            if control!="fade" or frame<6:
                assert rust["animating"], name
            assert mixer_state(rust) == mixer_state(port), name
            if control!="fade":
                node, = [e for e in rust["elements"] if e.get("key") == control]
            with Image.open(png) as original, Image.open(actual) as rendered:
                assert original.size == rendered.size == (640, 640)
                diff = ImageChops.difference(original, rendered)
                assert diff.getextrema()[3] == (0, 0)
                if control == "fade":
                    box = (90, 204, 186, 238)
                    a, b = [im.crop(box).getextrema()[0] for im in (original, rendered)]
                    assert max(abs(u-v) for u, v in zip(a, b)) <= 1, (name, a, b)
                    assert 162 <= b[1] < (previous or 239), (name, b)
                    previous = b[1]
                    save_pair(output, name, original, rendered)
                    continue
                if control == "knob":
                    # Compare centers using painted pixels, including the moving track fill.
                    box, limit = (36, 40, 504, 102), .4
                    xs = [x for x in range(48, 484) if min(rendered.getpixel((x, 72))[:3])>225]
                    pos = (xs[0]+xs[-1]+1)/4
                    expected = node["rect"][0]+node["rect"][2]/2
                else:
                    # Scan just below the top edge, above text and below the focus ring.
                    box, limit = (48, 192, 592, 248), 2.5
                    pos = next(x for x in range(60, 580) if rendered.getpixel((x, 199))[:3] == (28,29,32))/2
                    expected = node["rect"][0]
                    for center in (320, 501):
                        label = (center-55, 203, center+55, 238)
                        a, b = [im.crop(label).getextrema()[0][1] for im in (original, rendered)]
                        assert abs(a-b) <= 3, (name, center, a, b)
                error = sum(ImageStat.Stat(diff.crop(box)).mean)/4
                assert error < limit and pos > previous and abs(expected-pos) <= 1, (name, pos, expected, error)
                previous = pos
                worst = max(worst, abs(expected-pos))
                save_pair(output, name, original, rendered)
        if control=="fade":
            print("Mixer hover exit matched six frames and stopped at 100 ms")
        else:
            print(f"Mixer {control} matched six transition frames, maximum position error {worst:.3f} logical px")


def save_pair(output, name, original, rendered):
    if "RUNE_COMPARISON_DIR" not in os.environ:
        return
    w, h = original.size
    dx, dy = (0, h) if w > 2*h else (w, 0)
    pair = Image.new("RGB", (w+dx, h+dy))
    pair.paste(original)
    pair.paste(rendered, (dx, dy))
    pair.save(output / f"{name}.png")


def compare_workloads(reference, bench, output, env, run_env):
    for scene, limit in (("panel", .4), ("menu", .3), ("tabs", .85)):
        for action in ("initial", "click"):
            name = f"workload-{scene}-{action}"
            script = output / f"{name}.events.json"
            events = [] if action == "initial" else [dict(type="click", key="item1", t=.1)]
            script.write_text(json.dumps(events))
            png = output / f"{name}.anomaly.png"
            tree = png.with_suffix(".json")
            sp.run([reference, "--tree", tree, "--snap", png, "--script", script, "--at", "0.6"],
                   env=dict(run_env, RUNE_WORKLOAD=scene), check=True, timeout=30)
            actual = output / f"{name}.derpl.png"
            raw = sp.check_output([bench, "--capture", scene, action, actual], env=env, timeout=15)
            actual.with_suffix(".json").write_bytes(raw)
            rust, port = json.loads(tree.read_bytes()), json.loads(raw)
            for a, b in zip(rust["elements"], port["elements"], strict=True):
                for key in ("role", "label", "text", "focused", "focusVisible"):
                    assert a.get(key) == b.get(key), (name, key, a.get(key), b.get(key))
                assert max(abs(x-y) for x, y in zip(a["rect"], b["rect"], strict=True)) <= .011, (name, a, b)
            focused = [n["label"] for n in port["elements"] if n["focused"]]
            assert focused == (["Terminal"] if events else [])
            with Image.open(png) as original, Image.open(actual) as rendered:
                assert original.mode == rendered.mode == "RGBA" and original.size == rendered.size
                diff = ImageChops.difference(original, rendered)
                mean = sum(ImageStat.Stat(diff).mean)/4
                assert mean < limit and diff.getextrema()[3] == (0, 0), (name, mean)
                buttons = [n for n in port["elements"] if n["role"] == "button"]
                assert len(buttons) == (5 if scene == "panel" else 12)
                active = 1 if events else 0
                for i, button in enumerate(buttons):
                    x, y, w, h = button["rect"]
                    color = (53, 93, 134) if i == active else (36, 37, 42)
                    for image in (original, rendered):
                        assert image.getpixel((round(2*x+8), round(2*y+h)))[:3] == color, (name, i)
                    region = tuple(round(v*2) for v in (x, y, x+w, y+h))
                    # Antialiasing differs most on the narrow, dark Terminal
                    # button. Bound both average error and actual glyph ink.
                    error = sum(ImageStat.Stat(diff.crop(region)).mean)/4
                    assert error < (.5 if scene == "menu" else 2.25), (name, i, error)
                    masks = [im.crop(region).convert("L").point(lambda x: 255 if x > 150 else 0)
                             for im in (original, rendered)]
                    expected, got = [mask.histogram()[255] for mask in masks]
                    assert .85*expected < got < 1.15*expected, (name, i, expected, got)
                    bounds = [mask.getbbox() for mask in masks]
                    assert max(abs(u-v) for u, v in zip(*bounds)) <= 1, (name, i, bounds)
                save_pair(output, name, original, rendered)
            print(f"{name} matched layout, text and focus, RGBA mean={mean:.6f}")
