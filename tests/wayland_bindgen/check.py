#!/usr/bin/env python3
"""End-to-end verification for tools/wayland_bindgen.py.

Verifies:
1. Real system Wayland XML protocols (xdg-shell.xml, cursor-shape-v1.xml, and
   multi-protocol combined generation) across --side server|client|both.
2. Deterministic output and exact signatures, enums, keyword escaping, and
   --extern-xml cross-references on a custom all-types protocol XML.
3. Live pure-DerpL server + client roundtrip under --sanitize linking directly
   against libwayland-server and libwayland-client (ZERO C files compiled):
   wl_display -> wl_global_create(xdg_wm_base_interface()) -> socketpair ->
   wl_client -> wl_registry.bind -> xdg_wm_base_send_ping -> XdgWmBaseListener.ping ->
   xdg_wm_base_pong -> XdgWmBaseInterface.pong -> xdg_wm_base_destroy ->
   XdgWmBaseInterface.destroy, asserting exact serial delivery and 0 leaks.
"""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DERP = Path(os.environ.get("DERP", str(ROOT / "bin/derp"))).resolve()
STD_DIR = ROOT / "std"
BINDGEN = ROOT / "tools/wayland_bindgen.py"

XDG_SHELL_XML = Path("/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml")
CURSOR_SHAPE_XML = Path("/usr/share/wayland-protocols/staging/cursor-shape/cursor-shape-v1.xml")


CUSTOM_EXTERN_XML = """<?xml version="1.0" encoding="UTF-8"?>
<protocol name="derp_ext_base">
  <interface name="derp_ext_token" version="1">
    <request name="destroy" type="destructor"/>
  </interface>
</protocol>
"""

CUSTOM_PROTOCOL_XML = """<?xml version="1.0" encoding="UTF-8"?>
<protocol name="derp_test_proto">
  <interface name="derp_test_manager" version="3">
    <enum name="flags" bitfield="true">
      <entry name="none" value="0"/>
      <entry name="alpha" value="0x1"/>
      <entry name="beta" value="0x2"/>
    </enum>
    <enum name="mode">
      <entry name="default" value="1"/>
      <entry name="custom" value="2" since="2"/>
    </enum>
    <request name="destroy" type="destructor"/>
    <request name="create_item">
      <arg name="id" type="new_id" interface="derp_test_item"/>
      <arg name="surface" type="object" interface="wl_surface" allow-null="true"/>
      <arg name="token" type="object" interface="derp_ext_token"/>
      <arg name="type" type="uint"/>
      <arg name="in" type="int"/>
      <arg name="match" type="fixed"/>
      <arg name="default" type="string" allow-null="true"/>
      <arg name="move" type="array"/>
      <arg name="self" type="fd"/>
    </request>
    <request name="bind_any" since="2">
      <arg name="name" type="uint"/>
      <arg name="id" type="new_id"/>
    </request>
    <request name="move" since="3">
      <arg name="let" type="uint"/>
      <arg name="var" type="int"/>
      <arg name="return" type="uint"/>
      <arg name="try" type="uint"/>
      <arg name="with" type="uint"/>
      <arg name="own" type="uint"/>
      <arg name="out" type="uint"/>
      <arg name="inout" type="uint"/>
      <arg name="linear" type="uint"/>
      <arg name="can" type="uint"/>
      <arg name="trust" type="uint"/>
    </request>
    <event name="created" since="2">
      <arg name="item" type="new_id" interface="derp_test_item"/>
      <arg name="label" type="string" allow-null="true"/>
      <arg name="coord" type="fixed"/>
      <arg name="data" type="array"/>
      <arg name="fd" type="fd"/>
    </event>
  </interface>
  <interface name="derp_test_item" version="3">
    <request name="destroy" type="destructor"/>
    <event name="done"/>
  </interface>
</protocol>
"""


LIVE_TEST_SUFFIX = """
// =========================================================================
// Live libwayland-server + libwayland-client roundtrip test (ZERO C files)
// =========================================================================

@extern("C") fn socketpair(domain: i32, kind: i32, protocol: i32, sv: *mut i32) -> i32;
@extern("C") fn strcmp(a: *u8, b: *u8) -> i32;

@repr(C)
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}
@extern("C") fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;

// libwayland-server core API
@extern("C") fn wl_display_create() -> *mut u8;
@extern("C") fn wl_display_destroy(display: *mut u8);
@extern("C") fn wl_display_destroy_clients(display: *mut u8);
@extern("C") fn wl_display_flush_clients(display: *mut u8);
@extern("C") fn wl_display_get_event_loop(display: *mut u8) -> *mut u8;
@extern("C") fn wl_event_loop_dispatch(loop_ptr: *mut u8, timeout: i32) -> i32;
@extern("C") fn wl_global_create(display: *mut u8, iface: *WlInterface, version: i32, data: *mut u8, bind: *u8) -> *mut u8;
@extern("C") fn wl_global_destroy(global: *mut u8);
@extern("C") fn wl_client_create(display: *mut u8, fd: i32) -> *mut u8;
@extern("C") fn wl_resource_create(client: *mut u8, iface: *WlInterface, version: i32, id: u32) -> *mut u8;
@extern("C") fn wl_resource_set_implementation(res: *mut u8, impl_ptr: *u8, data: *mut u8, destroy: *u8);
@extern("C") fn wl_resource_destroy(res: *mut u8);

// libwayland-client core API
@extern("C") static wl_registry_interface: WlInterface;
@extern("C") fn wl_display_connect_to_fd(fd: i32) -> *mut u8;
@extern("C") fn wl_display_disconnect(display: *mut u8);
@extern("C") fn wl_display_get_fd(display: *mut u8) -> i32;
@extern("C") fn wl_display_flush(display: *mut u8) -> i32;
@extern("C") fn wl_display_dispatch_pending(display: *mut u8) -> i32;
@extern("C") fn wl_display_prepare_read(display: *mut u8) -> i32;
@extern("C") fn wl_display_read_events(display: *mut u8) -> i32;
@extern("C") fn wl_display_cancel_read(display: *mut u8);
@extern("C") fn wl_proxy_add_listener(proxy: *mut u8, impl_ptr: *u8, data: *mut u8) -> i32;
@extern("C") fn wl_proxy_destroy(proxy: *mut u8);

@repr(C)
struct WlRegistryListener {
    global: *u8,
    global_remove: *u8,
}

@repr(C)
struct RoundtripState {
    bound: i32,
    destroyed: i32,
    listener_rc: i32,
    client_ping_serial: u32,
    server_pong_serial: u32,
    client_wm_base: *mut u8,
    server_vtable: XdgWmBaseInterface,
    client_listener: XdgWmBaseListener,
}

// --- Server callbacks matching XdgWmBaseInterface ---

fn on_server_destroy(client: *mut u8, resource: *mut u8) can(Ffi, RawPtr) {
    let _ = client;
    wl_resource_destroy(resource);
}

fn on_server_create_positioner(client: *mut u8, resource: *mut u8, id: u32) can(Ffi) {
    let _ = client;
    let _ = resource;
    let _ = id;
}

fn on_server_get_xdg_surface(client: *mut u8, resource: *mut u8, id: u32, surface: *mut u8) can(Ffi) {
    let _ = client;
    let _ = resource;
    let _ = id;
    let _ = surface;
}

fn on_server_pong(client: *mut u8, resource: *mut u8, serial: u32) can(Ffi, RawPtr) {
    let _ = client;
    let st = wl_resource_get_user_data(resource) as *mut RoundtripState;
    (*st).server_pong_serial = serial;
}

@extern("C") fn wl_resource_get_user_data(resource: *mut u8) -> *mut u8;

fn on_resource_destroyed(resource: *mut u8) can(Ffi, RawPtr) {
    let st = wl_resource_get_user_data(resource) as *mut RoundtripState;
    (*st).destroyed = 1i32;
}

fn on_bind_xdg_wm_base(client: *mut u8, data: *mut u8, version: u32, id: u32) can(Ffi, RawPtr) {
    let st = data as *mut RoundtripState;
    let res = wl_resource_create(client, xdg_wm_base_interface(), version as i32, id);
    wl_resource_set_implementation(
        res,
        raw_ptr((*st).server_vtable) as *u8,
        data,
        fn_addr(on_resource_destroyed) as *u8,
    );
    (*st).bound = 1i32;
    // Send ping using the generated server helper!
    xdg_wm_base_send_ping(res, 0xCAFEBABEu32);
}

// --- Client callbacks matching XdgWmBaseListener & WlRegistryListener ---

fn on_client_ping(data: *mut u8, proxy: *mut u8, serial: u32) can(Ffi, RawPtr) {
    let st = data as *mut RoundtripState;
    (*st).client_ping_serial = serial;
    // Reply with pong using the generated client helper!
    xdg_wm_base_pong(proxy, serial);
}

fn on_registry_global(data: *mut u8, registry: *mut u8, name: u32, iface_name: *u8, version: u32) can(Ffi, RawPtr) {
    if strcmp(iface_name, c_literal("xdg_wm_base")) == 0i32 {
        let st = data as *mut RoundtripState;
        let iface = xdg_wm_base_interface();
        let bind_ver = if version < XDG_WM_BASE_VERSION { version } else { XDG_WM_BASE_VERSION };
        var bind_args: [WlArgument; 4] = [
            WlArgument { u: name },
            WlArgument { s: (*iface).name },
            WlArgument { u: bind_ver },
            WlArgument { o: null_mut::[u8]() },
        ];
        // wl_registry.bind is opcode 0.
        let wm_base = wl_proxy_marshal_array_flags(
            registry,
            0u32,
            iface,
            bind_ver,
            0u32,
            raw_mut(inout bind_args[0]),
        );
        (*st).client_wm_base = wm_base;
        (*st).listener_rc = wl_proxy_add_listener(wm_base, raw_ptr((*st).client_listener) as *u8, data);
    }
}

fn on_registry_global_remove(data: *mut u8, registry: *mut u8, name: u32) can(Ffi) {
    let _ = data;
    let _ = registry;
    let _ = name;
}

fn pump_once(server_display: *mut u8, loop_ptr: *mut u8, client_display: *mut u8) can(Ffi, RawPtr) {
    let _ = wl_display_flush(client_display);
    let _ = wl_event_loop_dispatch(loop_ptr, 0i32);
    wl_display_flush_clients(server_display);

    let _ = wl_display_dispatch_pending(client_display);
    if wl_display_prepare_read(client_display) == 0i32 {
        var pfd = PollFd { fd: wl_display_get_fd(client_display), events: 1i16, revents: 0i16 };
        let ready = poll(raw_mut(inout pfd), 1usize, 10i32);
        if ready > 0i32 {
            let _ = wl_display_read_events(client_display);
        } else {
            wl_display_cancel_read(client_display);
        }
        let _ = wl_display_dispatch_pending(client_display);
    }
}

fn main() -> i32 can(Ffi, RawPtr, Panic) {
    init_interfaces();

    // Sanity-check generated interface metadata.
    let wm_iface = xdg_wm_base_interface();
    assert(strcmp((*wm_iface).name, c_literal("xdg_wm_base")) == 0i32);
    assert((*wm_iface).version == 7i32);
    assert((*wm_iface).method_count == 4i32);
    assert((*wm_iface).event_count == 1i32);

    var fds: [i32; 2] = [-1i32, -1i32];
    // AF_UNIX = 1, SOCK_STREAM | SOCK_CLOEXEC = 1 | 0x80000
    assert(socketpair(1i32, 0x80001i32, 0i32, raw_mut(inout fds[0])) == 0i32);

    let server_display = wl_display_create();
    assert(!ptr_is_null(server_display));
    let loop_ptr = wl_display_get_event_loop(server_display);
    assert(!ptr_is_null(loop_ptr));

    var state = RoundtripState {
        bound: 0i32,
        destroyed: 0i32,
        listener_rc: -1i32,
        client_ping_serial: 0u32,
        server_pong_serial: 0u32,
        client_wm_base: null_mut::[u8](),
        server_vtable: XdgWmBaseInterface {
            destroy: fn_addr(on_server_destroy) as *u8,
            create_positioner: fn_addr(on_server_create_positioner) as *u8,
            get_xdg_surface: fn_addr(on_server_get_xdg_surface) as *u8,
            pong: fn_addr(on_server_pong) as *u8,
        },
        client_listener: XdgWmBaseListener {
            ping: fn_addr(on_client_ping) as *u8,
        },
    };

    let global = wl_global_create(
        server_display,
        wm_iface,
        XDG_WM_BASE_VERSION as i32,
        raw_mut(inout state) as *mut u8,
        fn_addr(on_bind_xdg_wm_base) as *u8,
    );
    assert(!ptr_is_null(global));

    let server_client = wl_client_create(server_display, fds[0]);
    assert(!ptr_is_null(server_client));

    let client_display = wl_display_connect_to_fd(fds[1]);
    assert(!ptr_is_null(client_display));

    // Request wl_registry via wl_display.get_registry (opcode 1).
    var reg_args: [WlArgument; 1] = [WlArgument { o: null_mut::[u8]() }];
    let registry = wl_proxy_marshal_array_flags(
        client_display,
        1u32,
        raw_ptr(wl_registry_interface),
        1u32,
        0u32,
        raw_mut(inout reg_args[0]),
    );
    assert(!ptr_is_null(registry));

    var reg_listener = WlRegistryListener {
        global: fn_addr(on_registry_global) as *u8,
        global_remove: fn_addr(on_registry_global_remove) as *u8,
    };
    assert(wl_proxy_add_listener(registry, raw_ptr(reg_listener) as *u8, raw_mut(inout state) as *mut u8) == 0i32);

    // Pump until server receives pong back from client.
    var iter = 0i32;
    while iter < 40i32 && state.server_pong_serial == 0u32 {
        pump_once(server_display, loop_ptr, client_display);
        iter = iter + 1i32;
    }

    assert(state.bound == 1i32);
    assert(state.listener_rc == 0i32);
    assert(!ptr_is_null(state.client_wm_base));
    assert(state.client_ping_serial == 0xCAFEBABEu32);
    assert(state.server_pong_serial == 0xCAFEBABEu32);

    // Exercise generated client destructor helper (WL_MARSHAL_FLAG_DESTROY) -> server destroy vtable.
    xdg_wm_base_destroy(state.client_wm_base);
    state.client_wm_base = null_mut::[u8]();
    let _ = wl_display_flush(client_display);
    let _ = wl_event_loop_dispatch(loop_ptr, 0i32);
    assert(state.destroyed == 1i32);

    // Clean teardown for 0 ASan/LSan leaks.
    wl_proxy_destroy(registry);
    wl_display_disconnect(client_display);
    let _ = wl_event_loop_dispatch(loop_ptr, 0i32);
    wl_global_destroy(global);
    wl_display_destroy_clients(server_display);
    wl_display_destroy(server_display);

    return 0i32;
}
"""


def run_bindgen(*args: str | Path) -> str:
    cmd = [sys.executable, str(BINDGEN), *(str(a) for a in args)]
    return subprocess.check_output(cmd, text=True)


def main() -> int:
    assert XDG_SHELL_XML.exists(), f"missing {XDG_SHELL_XML}"
    assert CURSOR_SHAPE_XML.exists(), f"missing {CURSOR_SHAPE_XML}"

    with tempfile.TemporaryDirectory(prefix="derpl_wl_bindgen_") as tmp_str:
        tmp = Path(tmp_str)

        core = Path("/usr/share/wayland/wayland.xml")
        names = ["wl_data_offer", "wl_surface", "wl_subsurface", "wl_subcompositor", "wl_pointer", "wl_data_device", "wl_seat"]
        args = [arg for name in names for arg in ("--contract-interface", name)]
        contracts = run_bindgen(*args, core)
        assert "WlDataOfferRequest.Finish => 3u32" in contracts
        assert "WlDataOfferError.InvalidOffer => 3u32" in contracts
        assert "WlKeyboardRequest" not in contracts
        assert contracts == run_bindgen(*args, core)
        checked_in = (ROOT / "libs/wayland_protocols/core_gen.derp").read_text()
        assert "WlSurfaceError.DefunctRoleObject => 4u32" in checked_in
        # Distribution XML revisions differ. Compare the entire output at the
        # pinned versions and all shared opcode, since and error values elsewhere.
        versions = {i.attrib["name"]: int(i.attrib["version"]) for i in ET.parse(core).findall("interface")}
        if [versions[name] for name in names] == [4, 7, 1, 1, 11, 4, 11]:
            assert contracts == checked_in
        else:
            def mappings(text: str) -> dict[str, list[str]]:
                result: dict[str, list[str]] = {}
                for line in text.splitlines():
                    if " => " in line:
                        key, value = line.strip().split(" => ")
                        result.setdefault(key, []).append(value)
                return result

            actual, expected = mappings(contracts), mappings(checked_in)
            for key in actual.keys() & expected.keys():
                assert actual[key] == expected[key], key
        unknown = subprocess.run(
            [sys.executable, BINDGEN, "--contract-interface", "wl_missing", core],
            capture_output=True, text=True,
        )
        assert unknown.returncode == 1 and "unknown contract interface: wl_missing" in unknown.stderr

        # 1. Generate xdg-shell bindings across all three --side modes and verify determinism.
        xdg_both = tmp / "xdg_shell_both.derp"
        xdg_server = tmp / "xdg_shell_server.derp"
        server_tests = tmp / "server_tests.derp"
        xdg_client = tmp / "xdg_shell_client.derp"

        subprocess.run(
            [sys.executable, BINDGEN, "--side", "both", "-o", xdg_both, XDG_SHELL_XML],
            check=True,
        )
        xdg_both_text = xdg_both.read_text(encoding="utf-8")
        xdg_both_stdout = run_bindgen("--side", "both", XDG_SHELL_XML)
        assert xdg_both_text == xdg_both_stdout, "non-deterministic output between -o and stdout"

        for expected in (
            "static_assert(size_of::[WlMessage]() == 24usize);",
            "static_assert(size_of::[WlInterface]() == 40usize);",
            "static_assert(size_of::[WlArgument]() == 8usize);",
            '@extern("C") static wl_surface_interface: WlInterface;',
            '@extern("C") static wl_seat_interface: WlInterface;',
            '@extern("C") static wl_output_interface: WlInterface;',
            "pub const XDG_WM_BASE_VERSION: u32 = 7u32;",
            "pub const XDG_WM_BASE_REQ_PONG: u32 = 3u32;",
            "pub const XDG_WM_BASE_EVT_PING: u32 = 0u32;",
            "pub struct XdgWmBaseInterface {",
            "pub struct XdgWmBaseListener {",
            "pub fn xdg_wm_base_send_ping(",
            "pub fn xdg_wm_base_pong(",
            "pub fn xdg_wm_base_destroy(",
            "pub r_move: *u8,",  # escaped DerpL keyword in XdgToplevelInterface
            'signature: c_literal("n?oo")',
            'signature: c_literal("3ii")',
            'signature: c_literal("4ii")',
            'signature: c_literal("5a")',
        ):
            assert expected in xdg_both_text, f"missing expected snippet in xdg_shell: {expected}"

        subprocess.run(
            [sys.executable, BINDGEN, "--side", "server", "-o", xdg_server,
             "--server-tests", server_tests, XDG_SHELL_XML],
            check=True,
        )
        assert "XdgWmBaseListener" not in xdg_server.read_text(encoding="utf-8")
        subprocess.run([DERP, "test", server_tests, "--std-dir", STD_DIR, "-l", "wayland-server"],
                       check=True, timeout=60)
        subprocess.run(
            [sys.executable, BINDGEN, "--side", "client", "-o", xdg_client, XDG_SHELL_XML],
            check=True,
        )
        assert "XdgWmBaseInterface" not in xdg_client.read_text(encoding="utf-8")

        for path in (xdg_both, xdg_server, xdg_client):
            subprocess.run([DERP, "check", path, "--std-dir", STD_DIR], check=True, timeout=60)
        print("PASS xdg-shell.xml codegen + derp check (both/server/client + determinism)", flush=True)

        # 2. Generate cursor-shape-v1.xml standalone and combined with xdg-shell.xml.
        cursor_derp = tmp / "cursor_shape.derp"
        combined_derp = tmp / "combined.derp"

        subprocess.run(
            [sys.executable, BINDGEN, "--side", "both", "-o", cursor_derp, CURSOR_SHAPE_XML],
            check=True,
        )
        cursor_text = cursor_derp.read_text(encoding="utf-8")
        for expected in (
            "pub const WP_CURSOR_SHAPE_MANAGER_V1_VERSION: u32 = 2u32;",
            "pub const WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_DEFAULT: u32 = 1u32;",
            "pub const WP_CURSOR_SHAPE_DEVICE_V1_SHAPE_ALL_RESIZE: u32 = 36u32;",
            "pub struct WpCursorShapeManagerV1Interface {",
            "pub fn wp_cursor_shape_device_v1_set_shape(",
            '@extern("C") static wl_pointer_interface: WlInterface;',
        ):
            assert expected in cursor_text, f"missing expected snippet in cursor_shape: {expected}"

        subprocess.run(
            [sys.executable, BINDGEN, "--side", "both", "-o", combined_derp, XDG_SHELL_XML, CURSOR_SHAPE_XML],
            check=True,
        )
        for path in (cursor_derp, combined_derp):
            subprocess.run([DERP, "check", path, "--std-dir", STD_DIR], check=True, timeout=60)
        print("PASS cursor-shape-v1.xml + multi-protocol combined codegen + derp check", flush=True)

        # 3. Custom multi-arg protocol XML exercising all arg types, since, allow-null,
        #    typed & untyped new_id, bitfield/hex enums, keyword escaping, and --extern-xml.
        ext_xml = tmp / "ext_base.xml"
        custom_xml = tmp / "custom_proto.xml"
        custom_derp = tmp / "custom_proto.derp"
        ext_xml.write_text(CUSTOM_EXTERN_XML, encoding="utf-8")
        custom_xml.write_text(CUSTOM_PROTOCOL_XML, encoding="utf-8")

        subprocess.run(
            [
                sys.executable,
                BINDGEN,
                "--side",
                "both",
                "--extern-xml",
                ext_xml,
                "-o",
                custom_derp,
                custom_xml,
            ],
            check=True,
        )
        custom_text = custom_derp.read_text(encoding="utf-8")
        for expected in (
            '@extern("C") static derp_ext_token_interface: WlInterface;',
            '@extern("C") static wl_surface_interface: WlInterface;',
            "pub const DERP_TEST_MANAGER_FLAGS_ALPHA: u32 = 0x1u32;",
            "pub const DERP_TEST_MANAGER_MODE_DEFAULT: u32 = 1u32;",
            'signature: c_literal("n?oouif?sah")',
            'signature: c_literal("2usun")',
            'signature: c_literal("3uiuuuuuuuuu")',
            'signature: c_literal("2n?sfah")',
            "r_type: u32",
            "r_in: i32",
            "r_match: i32",
            "r_default: *u8",
            "r_move: *mut u8",
            "r_self: i32",
            "id_interface: *WlInterface, id_version: u32",
        ):
            assert expected in custom_text, f"missing expected snippet in custom_proto: {expected}"

        subprocess.run([DERP, "check", custom_derp, "--std-dir", STD_DIR], check=True, timeout=60)
        print("PASS custom all-types/since/allow-null/new_id/keywords/--extern-xml codegen + derp check", flush=True)

        # 4. LIVE server + client Wayland ping -> pong -> destroy roundtrip under --sanitize (ZERO C files).
        live_src = tmp / "live_xdg_roundtrip.derp"
        live_exe = tmp / "live_xdg_roundtrip"
        live_src.write_text(xdg_both_text + "\n" + LIVE_TEST_SUFFIX, encoding="utf-8")

        subprocess.run(
            [
                DERP,
                "build",
                live_src,
                "--std-dir",
                STD_DIR,
                "--sanitize",
                "-l",
                "wayland-server",
                "-l",
                "wayland-client",
                "-o",
                live_exe,
            ],
            cwd=tmp,
            check=True,
            timeout=120,
        )
        subprocess.run([live_exe], check=True, timeout=30)
        print("PASS LIVE libwayland-server + libwayland-client xdg_wm_base ping->pong->destroy roundtrip (--sanitize, 0 C files, 0 leaks)", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
