"""Run by check.py under a private session bus and headless Sway."""
from contextlib import ExitStack
from io import BytesIO
import json
import os
from icd import sanitized, window_args
import select
from pathlib import Path
import subprocess as sp
import sys
import time
from gi.repository import Gio, GLib
from PIL import Image

client, socket = sys.argv[1:]
props = "org.freedesktop.DBus.Properties"
accessible = "org.a11y.atspi.Accessible"
value = "org.a11y.atspi.Value"
root = "/org/a11y/atspi/accessible/root"


def call(bus, dest, path, interface, method, args=None):
    return bus.call_sync(dest, path, interface, method, args, None,
                         Gio.DBusCallFlags.NONE, 3000, None).unpack()


def await_result(get, matches=bool):
    limit = time.monotonic() + 8
    while True:
        actual = get()
        if matches(actual):
            return actual
        assert time.monotonic() < limit, repr(actual)[:160]
        time.sleep(.025)


def sway(*args):
    return json.loads(sp.check_output(["swaymsg", "-s", socket, "-r", *args], timeout=3))


def screenshot():
    data = sp.check_output(["grim", "-"], timeout=3)
    return Image.open(BytesIO(data)).convert("RGB")


session = Gio.bus_get_sync(Gio.BusType.SESSION)
address, = call(session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress")
flags = Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION
bus = Gio.DBusConnection.new_for_address_sync(address, flags, None, None)
with ExitStack() as stack:
    # The private bus has no systemd user manager to activate the registry.
    service = Path("/usr/share/dbus-1/accessibility-services/org.a11y.atspi.Registry.service")
    registry = next(line[5:].split()[0] for line in service.read_text().splitlines() if line.startswith("Exec="))
    daemon = stack.enter_context(sp.Popen([registry]))
    stack.callback(daemon.terminate)
    await_result(lambda: call(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus",
                              "org.freedesktop.DBus", "NameHasOwner",
                              GLib.Variant("(s)", ("org.a11y.atspi.Registry",)))[0])
    def connect_input():
        process = stack.enter_context(sp.Popen([Path(client).parent / "ime", "--controls"],
                                              stdin=sp.PIPE, stdout=sp.PIPE, text=True))
        stack.callback(process.terminate)
        assert process.stdout.readline().strip() == "ready"
        return process
    devices = connect_input()
    app = stack.enter_context(sp.Popen([client, "--controls", *window_args()], env=sanitized(os.environ)))
    stack.callback(app.terminate)
    apps = await_result(lambda: call(bus, "org.a11y.atspi.Registry", root, accessible, "GetChildren")[0])
    (dest, _), = apps
    assert call(bus, dest, "/", "org.freedesktop.DBus.Peer", "Ping") == ()
    (slider, mute, tabs, combo, status), = call(bus, dest, root, accessible, "GetChildren")
    assert call(bus, *slider, accessible, "GetRole") == (51,)
    assert call(bus, *mute, accessible, "GetRole") == (7,)
    assert value in call(bus, *slider, accessible, "GetInterfaces")[0]
    def levels():
        return call(bus, *slider, props, "GetAll", GLib.Variant("(s)", (value,)))[0]
    initial = levels()
    assert initial == dict(MinimumValue=0., MaximumValue=100., CurrentValue=20.,
                           MinimumIncrement=1., Text=""), initial
    def window(title="Rune Mixer"):
        nodes = [sway("-t", "get_tree")]
        while nodes:
            node = nodes.pop()
            if node.get("name") == title and node["deco_rect"]["height"] > 0 and node["visible"]:
                return node
            nodes.extend(node.get("nodes", []))
    pane = await_result(window)
    x = pane["rect"]["x"] + pane["window_rect"]["x"]
    y = pane["rect"]["y"] + pane["window_rect"]["y"]
    def knob_at(level):
        return min(screenshot().getpixel((x + 33 + level*2, y + 36))) > 235
    await_result(lambda: knob_at(20))
    call(bus, *slider, props, "Set", GLib.Variant("(ssv)", (value, "CurrentValue", GLib.Variant("d", 71.8))))
    await_result(levels, lambda v: v["CurrentValue"] == 72.)
    # Capture the presented knob while the accessible value already reads
    # 72. Wait for the center, not just its leading edge, before dragging.
    def knob_center():
        data = sp.check_output(["grim", "-t", "ppm", "-g", f"{x+24},{y+35} 218x2", "-"], timeout=3)
        row = Image.open(BytesIO(data)).convert("RGB")
        xs = [i for i in range(row.width) if min(row.getpixel((i, 1))) > 235]
        assert xs and row.width == 218
        return 24 + (xs[0]+xs[-1]+1)/2
    positions = []
    def settled():
        positions.append(knob_center())
        return positions[-1] == 177
    await_result(settled)
    assert any(74 < center < 176 for center in positions), positions
    assert positions == sorted(positions), positions
    print("Wayland slider presented intermediate frames and settled at 72%")
    assert not knob_at(20)
    assert sway("-t", "get_seats")[0]["capabilities"] & 3 == 3
    def send(x, y, button):
        devices.stdin.write(f"{x} {y} {button}\n")
        devices.stdin.flush()
    send(x + 177, y + 36, 1)
    send(x + 83, y + 36, -1)
    await_result(levels, lambda v: v["CurrentValue"] == 25.)
    await_result(lambda: knob_at(25))
    send(x + 83, y + 36, 0)
    # Destroy the virtual keyboard during repeat, without sending key-up.
    send(-2, 106, 0)  # KEY_RIGHT held
    await_result(levels, lambda v: v["CurrentValue"] >= 27.)
    devices.stdin.close()
    assert devices.wait(timeout=3) == 0
    await_result(lambda: sway("-t", "get_seats")[0]["capabilities"], lambda v: v & 3 == 0)
    time.sleep(.08)
    stopped = levels()["CurrentValue"]
    time.sleep(.25)
    assert stopped < 100 and stopped == levels()["CurrentValue"], (stopped, levels())
    devices = connect_input()
    await_result(lambda: sway("-t", "get_seats")[0]["capabilities"], lambda v: v & 3 == 3)
    call(bus, *slider, props, "Set", GLib.Variant("(ssv)", (value, "CurrentValue", GLib.Variant("d", 25.))))
    await_result(levels, lambda v: v["CurrentValue"] == 25.)
    send(-1, 106, 0)
    await_result(levels, lambda v: v["CurrentValue"] == 26.)
    print("Wayland keyboard repeat stopped on device removal and resumed after reconnect")
    assert call(bus, *tabs, accessible, "GetRole") == (38,)
    (items,) = call(bus, *tabs, accessible, "GetChildren")
    assert len(items) == 3
    for tab in items:
        assert call(bus, *tab, accessible, "GetRole") == (37,)
        assert call(bus, *tab, accessible, "GetChildren") == ([],)
    def state_of(node):
        return call(bus, *node, accessible, "GetState")[0][0]
    def selected():
        return [i for i, item in enumerate(items) if state_of(item) & (1 << 23)]
    def key(code, target, mods=0):
        send(-1, code, mods)
        await_result(lambda: state_of(target) & (1 << 12))
    # Move straight to the compositor's title bar. Only a pointer leave
    # (no further client motion) can remove the highlight.
    def voice_ink():
        return screenshot().crop((x+44, y+102, x+94, y+119)).getextrema()[0][1]
    normal = voice_ink()
    assert y > 2 and normal < 180, (y, normal)
    send(x+68, y+110, -1)
    await_result(voice_ink, lambda v: v > normal+45)
    send(x+68, y-2, -1)
    await_result(voice_ink, lambda v: v == normal)
    assert selected() == [1] and state_of(slider) & (1 << 12)
    print("Wayland tab hover and pointer leave preserved selection and keyboard focus")
    key(15, mute)
    key(15, items[1])
    before = screenshot()
    for code, index in [(106, 2), (106, 0), (105, 2), (102, 0), (107, 2)]:
        key(code, items[index])
        await_result(selected, lambda v: v == [index])
    def bounds(node):
        return call(bus, *node, "org.a11y.atspi.Component", "GetExtents", GLib.Variant("(u)", (1,)))[0]
    def click_at(px, py):
        send(x+px, y+py, 1)
        send(x+px, y+py, 0)
    def opened(selected_index):
        await_result(lambda: state_of(combo) & (1 << 10))
        children, = call(bus, dest, root, accessible, "GetChildren")
        popup = children[4]
        assert call(bus, *popup, accessible, "GetRole") == (98,)
        options, = call(bus, *popup, accessible, "GetChildren")
        assert len(options) == 3
        assert all(call(bus, *opt, accessible, "GetRole") == (32,) for opt in options)
        assert [i for i, opt in enumerate(options) if state_of(opt) & (1 << 23)] == [selected_index]
        assert state_of(options[selected_index]) & (1 << 12)
        return options
    def closed(label):
        await_result(lambda: state_of(combo) & (1 << 5))
        assert call(bus, *combo, props, "Get", GLib.Variant("(ss)", (accessible, "Name"))) == ("Output",)
        assert call(bus, *combo, props, "Get", GLib.Variant("(ss)", (accessible, "Description"))) == (label,)
        assert len(call(bus, dest, root, accessible, "GetChildren")[0]) == 5
    assert call(bus, *combo, accessible, "GetRole") == (11,)
    assert state_of(combo) & (1 << 9)
    key(15, combo)
    closed("Headphones")
    send(-1, 108, 0)
    choices = opened(1)
    key(108, choices[2])
    key(108, choices[0])
    key(103, choices[2])
    key(102, choices[0])
    key(107, choices[2])
    assert state_of(choices[1]) & (1 << 23)
    key(1, combo)
    closed("Headphones")
    send(-1, 28, 0)
    choices = opened(1)
    key(108, choices[2])
    key(28, combo)
    closed("HDMI")
    cx, cy, cw, ch = bounds(combo)
    click_at(cx+10, cy+ch//2)
    choices = opened(2)
    px, py, pw, ph = bounds(choices[1])
    assert pw == cw-8 and ph > 10, (px, py, pw, ph)
    def popup_pixels():
        shot = screenshot()
        box = shot.crop((x+px, y+py, x+px+pw, y+py+ph))
        return shot if max(box.convert("L").histogram()[165:]) > 0 and box.getpixel((pw-5, ph//2)) != (34,68,102) else None
    await_result(popup_pixels)
    click_at(px+pw-7, py+ph//2)
    closed("Headphones")
    await_result(lambda: screenshot().getpixel((x+px+pw-5, y+py+ph//2)) == (34,68,102))
    click_at(cx+10, cy+ch//2)
    opened(1)
    click_at(295, 15)
    closed("Headphones")
    assert state_of(combo) & (1 << 12)
    send(-1, 57, 0)
    opened(1)
    key(15, slider)
    closed("Headphones")
    key(15, combo, 1)
    def activate(node):
        assert call(bus, *node, "org.a11y.atspi.Action", "DoAction", GLib.Variant("(i)", (0,))) == (True,)
    activate(combo)
    choices = opened(1)
    assert not state_of(mute) & (1 << 8)
    activate(choices[0])
    closed("Speakers")
    assert state_of(combo) & (1 << 12)
    print("Combo box selection, popup stacking, keyboard and pointer dismissal passed")
    key(15, items[2], 1)
    key(15, mute, 1)
    await_result(lambda: screenshot().crop((x+24,y+98,x+260,y+138)).tobytes() !=
                 before.crop((x+24,y+98,x+260,y+138)).tobytes())
    # Reconfigure a live surface. Check both the new thumb position and
    # the vacated part of the track in the compositor's actual output.
    previous = 26
    for scale, level in [(1.25, 82), (1.5, 38), (2, 60), (1, 26)]:
        assert sway("output", "*", "scale", str(scale))[0]["success"]
        output = await_result(lambda: sway("-t", "get_outputs")[0], lambda o: o["scale"] == scale)
        pane = await_result(window, lambda n: n and n["rect"]["width"] == output["rect"]["width"])
        left = pane["rect"]["x"] + pane["window_rect"]["x"]
        top = pane["rect"]["y"] + pane["window_rect"]["y"]
        call(bus, *slider, props, "Set", GLib.Variant("(ssv)", (value, "CurrentValue", GLib.Variant("d", level))))
        await_result(levels, lambda v: v["CurrentValue"] == level)
        def moved():
            img = screenshot()
            k = img.width / output["rect"]["width"]
            def thumb(v):
                return min(img.getpixel((round((left+33+2*v)*k), round((top+36)*k)))) > 225
            return thumb(level) and not thumb(previous)
        await_result(moved)
        previous = level
    print("Sway output scale changes, 1 to 1.25 to 1.5 to 2 and back, passed")
    assert call(bus, *mute, "org.a11y.atspi.Action", "DoAction", GLib.Variant("(i)", (0,))) == (True,)
    await_result(lambda: call(bus, *mute, accessible, "GetState")[0], lambda m: m[0] & (1 << 4))
    assert call(bus, *mute, accessible, "GetState")[0][1] & (1 << 9)
    assert call(bus, *mute, accessible, "GetChildren") == ([],)
    assert not call(bus, *slider, accessible, "GetState")[0][0] & (1 << 8)
    assert sway('[title="^Rune Mixer$"]', "kill")[0]["success"]
    assert app.wait(timeout=5) == 0
    print("AT-SPI Value, Wayland drag, rendered slider, tab navigation and mute state passed")

    def peer(mode):
        proc = stack.enter_context(sp.Popen([client, mode, *window_args()], env=sanitized(os.environ), stdout=sp.PIPE, text=True))
        stack.callback(proc.terminate)
        return proc

    def expect(proc, word):
        assert select.select([proc.stdout], [], [], 4)[0], word
        actual = proc.stdout.readline().strip()
        assert actual == word, (word, actual, proc.poll())

    def position(title):
        node = await_result(lambda: window(title))
        return (node["rect"]["x"] + node["window_rect"]["x"] + 46,
                node["rect"]["y"] + node["window_rect"]["y"] + 35)

    target = peer("--target")
    position("Rune Target")
    source = peer("--source")
    sx, sy = position("Rune Source")
    tx, ty = position("Rune Target")
    def target_text():
        return screenshot().crop((tx - 18, ty - 8, tx + 138, ty + 18)).tobytes()
    idle_text = target_text()
    send(sx, sy, -1)
    send(sx, sy, 1)
    expect(source, "dragging")
    send(tx, ty, -1)
    expect(target, "over")
    hover_text = await_result(target_text, lambda pixels: pixels != idle_text)
    send(tx, ty, 0)
    expect(target, "received")
    expect(source, "finished")
    await_result(target_text, lambda pixels: pixels not in (idle_text, hover_text))
    send(tx, ty, 1)
    send(tx, ty, 0)
    send(-1, 47, 4)  # Ctrl+V
    expect(target, "pasted")
    def text_field():
        for dest, path in call(bus, "org.a11y.atspi.Registry", root, accessible, "GetChildren")[0]:
            fields = call(bus, dest, path, accessible, "GetChildren")[0]
            if fields and call(bus, *fields[0], accessible, "GetRole") == (79,):
                return fields[0]
    field = await_result(text_field)
    assert call(bus, *field, accessible, "GetState")[0][0] & (1 << 26)
    text = "org.a11y.atspi.Text"
    def caret():
        return call(bus, *field, props, "Get", GLib.Variant("(ss)", (text, "CaretOffset")))[0]
    await_result(caret, lambda pos: pos == 6)
    send(tx - 26, ty, 1)
    await_result(caret, lambda pos: pos == 0)
    send(tx + 124, ty, -1)
    send(tx + 124, ty, 0)
    await_result(lambda: call(bus, *field, text, "GetSelection", GLib.Variant("(i)", (0,))),
                 lambda selection: selection == (0, 6))
    assert call(bus, *field, text, "GetText", GLib.Variant("(ii)", (5, 6))) == ("猫",)
    send(-1, 106, 0)
    await_result(lambda: call(bus, *field, text, "GetNSelections"), lambda n: n == (0,))
    assert caret() == 6
    editable = "org.a11y.atspi.EditableText"
    def contents():
        return call(bus, *field, text, "GetText", GLib.Variant("(ii)", (0, -1)))[0]
    def change(method, args, expected, cursor):
        assert call(bus, *field, editable, method, args) == (True,)
        await_result(contents, lambda v: v == expected)
        assert caret() == cursor
    before_delete = target_text()
    send(-1, 14, 4)  # Ctrl+Backspace
    await_result(contents, lambda v: v == "Rune ")
    assert caret() == 5
    await_result(target_text, lambda pixels: pixels != before_delete)
    send(-1, 44, 4)  # Ctrl+Z
    await_result(contents, lambda v: v == "Rune 猫")
    assert caret() == 6
    send(-1, 102, 4)  # Ctrl+Home
    await_result(caret, lambda pos: pos == 0)
    send(-1, 111, 4)  # Ctrl+Delete
    await_result(contents, lambda v: v == "猫")
    assert caret() == 0
    change("SetTextContents", GLib.Variant("(s)", ("Луна::Тест",)), "Луна::Тест", 10)
    for remaining in ("Луна::", "Луна"):
        send(-1, 14, 4)
        await_result(contents, lambda v: v == remaining)
        assert caret() == len(remaining)
    print("Wayland word deletion and undo preserved Unicode and punctuation boundaries")
    rtl = "אבג 123 דהו"
    change("SetTextContents", GLib.Variant("(s)", (rtl,)), rtl, len(rtl))
    for code, positions in ((106, (10, 9, 8, 7, 5)), (105, (7, 8, 9, 10, 11))):
        for offset in positions:
            send(-1, code, 0)
            await_result(caret, lambda pos: pos == offset)
    for offset in (8, 4, 0):
        send(-1, 106, 4)
        await_result(caret, lambda pos: pos == offset)
    assert contents() == rtl
    print("Wayland bidi arrows and word motion matched AT-SPI offsets")
    emoji = "👩🏿‍🚀 🚀 🇺🇸 👨‍👨‍👦"
    change("SetTextContents", GLib.Variant("(s)", (emoji,)), emoji, len(emoji))
    def color_pixels():
        crop = screenshot().crop((tx-15, ty-7, tx+102, ty+15)).convert("RGB")
        colors = crop.getcolors(crop.width * crop.height)
        return sum(n for n, (r,g,b) in colors if r > 140 and r > g+35 and r > b+35)
    await_result(color_pixels, lambda n: n > 6)
    send(-1, 105, 0)
    await_result(caret, lambda pos: pos == len(emoji)-len("👨‍👨‍👦"))
    send(-1, 111, 0)
    await_result(contents, lambda v: v == emoji[:-len("👨‍👨‍👦")])
    print("Wayland color emoji, ZWJ navigation and deletion passed")
    change("SetTextContents", GLib.Variant("(s)", ("猫🙂",)), "猫🙂", 2)
    change("InsertText", GLib.Variant("(isi)", (1, "éx", 2)), "猫é🙂", 2)
    assert call(bus, *field, editable, "InsertText", GLib.Variant("(isi)", (1, "猫", 2))) == (False,)
    assert call(bus, *field, editable, "DeleteText", GLib.Variant("(ii)", (0, 4))) == (False,)
    assert contents() == "猫é🙂"
    change("DeleteText", GLib.Variant("(ii)", (0, 1)), "é🙂", 0)
    send(-1, 44, 4)  # Ctrl+Z restores both content and caret.
    await_result(contents, lambda v: v == "猫é🙂")
    assert caret() == 2
    print("AT-SPI Unicode replacement, insertion, deletion and undo passed")
    for title, proc in (("Rune Source", source), ("Rune Target", target)):
        assert sway(f'[title="^{title}$"]', "kill")[0]["success"]
        assert proc.wait(timeout=5) == 0
    print("Wayland URI drop between two Rune clients with clipboard paste and pointer selection passed")
