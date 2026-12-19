#!/usr/bin/env python3
"""Pure-DerpL Wayland XML protocol code generator.

Parses standard Wayland protocol XML files and emits a self-contained,
deterministic DerpL module with exact LP64 C ABI structs (WlMessage,
WlInterface, WlArgument), protocol/opcode/enum constants, runtime-initialized
static wl_interface tables, and optional server/client vtable structs and
typed marshalling helpers — requiring ZERO wayland-scanner C glue.

Usage:
    python3 tools/wayland_bindgen.py [--side server|client|both] \\
        [--extern-xml core.xml ...] [-o output.derp] proto1.xml [proto2.xml ...]
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from pathlib import Path
import sys
import xml.etree.ElementTree as ET


# Core Wayland interfaces exported as C data symbols by both
# libwayland-server and libwayland-client (from core wayland.xml).
CORE_WAYLAND_INTERFACES: frozenset[str] = frozenset({
    "wl_buffer",
    "wl_callback",
    "wl_compositor",
    "wl_data_device",
    "wl_data_device_manager",
    "wl_data_offer",
    "wl_data_source",
    "wl_display",
    "wl_fixes",
    "wl_keyboard",
    "wl_output",
    "wl_pointer",
    "wl_region",
    "wl_registry",
    "wl_seat",
    "wl_shell",
    "wl_shell_surface",
    "wl_shm",
    "wl_shm_pool",
    "wl_subcompositor",
    "wl_subsurface",
    "wl_surface",
    "wl_touch",
})

DERPL_KEYWORDS: frozenset[str] = frozenset({
    "as",
    "async",
    "await",
    "break",
    "can",
    "const",
    "continue",
    "default",
    "distinct",
    "else",
    "enum",
    "extern",
    "false",
    "fn",
    "for",
    "if",
    "impl",
    "import",
    "in",
    "inout",
    "interface",
    "let",
    "linear",
    "loop",
    "match",
    "mod",
    "move",
    "mut",
    "opaque",
    "out",
    "own",
    "pub",
    "ref",
    "return",
    "scoped",
    "self",
    "Self",
    "static",
    "static_assert",
    "struct",
    "super",
    "trait",
    "true",
    "trust",
    "try",
    "type",
    "union",
    "unsafe",
    "use",
    "var",
    "where",
    "while",
    "with",
})

WL_MARSHAL_FLAG_DESTROY = 1


@dataclass(frozen=True)
class WlArg:
    name: str
    arg_type: str
    interface: str | None = None
    allow_null: bool = False
    enum: str | None = None
    summary: str | None = None


@dataclass(frozen=True)
class WlMsg:
    name: str
    opcode: int
    since: int = 1
    is_destructor: bool = False
    args: tuple[WlArg, ...] = ()

    def signature(self) -> str:
        parts: list[str] = []
        if self.since > 1:
            parts.append(str(self.since))
        for arg in self.args:
            if arg.allow_null and arg.arg_type in ("string", "object"):
                parts.append("?")
            t = arg.arg_type
            if t == "int":
                parts.append("i")
            elif t == "uint":
                parts.append("u")
            elif t == "fixed":
                parts.append("f")
            elif t == "string":
                parts.append("s")
            elif t == "object":
                parts.append("o")
            elif t == "new_id":
                if arg.interface is not None:
                    parts.append("n")
                else:
                    parts.append("sun")
            elif t == "array":
                parts.append("a")
            elif t == "fd":
                parts.append("h")
            else:
                raise ValueError(f"unsupported Wayland arg type: {t!r}")
        return "".join(parts)

    def type_slots(self) -> list[str | None]:
        """Return interface names (or None) for each slot in wl_message.types."""
        slots: list[str | None] = []
        for arg in self.args:
            if arg.arg_type == "object":
                slots.append(arg.interface)
            elif arg.arg_type == "new_id":
                if arg.interface is not None:
                    slots.append(arg.interface)
                else:
                    # Untyped new_id expands to "sun" -> 3 NULL slots.
                    slots.extend([None, None, None])
            else:
                slots.append(None)
        return slots


@dataclass(frozen=True)
class WlEnumEntry:
    name: str
    value: int
    raw_value: str
    since: int = 1


@dataclass(frozen=True)
class WlEnum:
    name: str
    bitfield: bool = False
    entries: tuple[WlEnumEntry, ...] = ()


@dataclass(frozen=True)
class WlInterfaceSpec:
    name: str
    version: int
    protocol_name: str
    requests: tuple[WlMsg, ...] = ()
    events: tuple[WlMsg, ...] = ()
    enums: tuple[WlEnum, ...] = ()


def escape_ident(name: str, extra_reserved: frozenset[str] = frozenset()) -> str:
    if name in DERPL_KEYWORDS or name in extra_reserved:
        return f"r_{name}"
    if name and name[0].isdigit():
        return f"r_{name}"
    return name


def to_pascal(snake: str) -> str:
    return "".join(part.capitalize() for part in snake.split("_") if part)


def c_string_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace('"', '\\"')


def parse_protocol_xml(path: Path) -> tuple[str, list[WlInterfaceSpec]]:
    tree = ET.parse(path)
    root = tree.getroot()
    if root.tag != "protocol":
        raise ValueError(f"{path}: expected root <protocol>, got <{root.tag}>")
    proto_name = root.attrib["name"]
    interfaces: list[WlInterfaceSpec] = []

    for iface_el in root.findall("interface"):
        iface_name = iface_el.attrib["name"]
        iface_version = int(iface_el.attrib["version"])

        requests: list[WlMsg] = []
        for opcode, req_el in enumerate(iface_el.findall("request")):
            req_args = tuple(
                WlArg(
                    name=a.attrib["name"],
                    arg_type=a.attrib["type"],
                    interface=a.attrib.get("interface"),
                    allow_null=a.attrib.get("allow-null") == "true",
                    enum=a.attrib.get("enum"),
                    summary=a.attrib.get("summary"),
                )
                for a in req_el.findall("arg")
            )
            requests.append(
                WlMsg(
                    name=req_el.attrib["name"],
                    opcode=opcode,
                    since=int(req_el.attrib.get("since", "1")),
                    is_destructor=req_el.attrib.get("type") == "destructor",
                    args=req_args,
                )
            )

        events: list[WlMsg] = []
        for opcode, evt_el in enumerate(iface_el.findall("event")):
            evt_args = tuple(
                WlArg(
                    name=a.attrib["name"],
                    arg_type=a.attrib["type"],
                    interface=a.attrib.get("interface"),
                    allow_null=a.attrib.get("allow-null") == "true",
                    enum=a.attrib.get("enum"),
                    summary=a.attrib.get("summary"),
                )
                for a in evt_el.findall("arg")
            )
            events.append(
                WlMsg(
                    name=evt_el.attrib["name"],
                    opcode=opcode,
                    since=int(evt_el.attrib.get("since", "1")),
                    is_destructor=evt_el.attrib.get("type") == "destructor",
                    args=evt_args,
                )
            )

        enums: list[WlEnum] = []
        for enum_el in iface_el.findall("enum"):
            entries = tuple(
                WlEnumEntry(
                    name=e.attrib["name"],
                    value=int(e.attrib["value"], 0),
                    raw_value=e.attrib["value"].strip(),
                    since=int(e.attrib.get("since", "1")),
                )
                for e in enum_el.findall("entry")
            )
            enums.append(
                WlEnum(
                    name=enum_el.attrib["name"],
                    bitfield=enum_el.attrib.get("bitfield") == "true",
                    entries=entries,
                )
            )

        interfaces.append(
            WlInterfaceSpec(
                name=iface_name,
                version=iface_version,
                protocol_name=proto_name,
                requests=tuple(requests),
                events=tuple(events),
                enums=tuple(enums),
            )
        )

    return proto_name, interfaces


def derpl_arg_type(arg: WlArg, *, side: str) -> str:
    t = arg.arg_type
    if t == "int":
        return "i32"
    if t == "uint":
        return "u32"
    if t == "fixed":
        return "i32"
    if t == "string":
        return "*u8"
    if t == "object":
        return "*mut u8"
    if t == "new_id":
        # Server events pass a wl_resource* (*mut u8); server request callbacks receive u32 id.
        return "*mut u8" if side == "server_event" else "u32"
    if t == "array":
        return "*mut u8"
    if t == "fd":
        return "i32"
    raise ValueError(f"unsupported Wayland arg type: {t!r}")


def wl_argument_init(arg_type: str, expr: str) -> str:
    if arg_type == "int":
        return f"WlArgument {{ i: {expr} }}"
    if arg_type == "uint":
        return f"WlArgument {{ u: {expr} }}"
    if arg_type == "fixed":
        return f"WlArgument {{ f: {expr} }}"
    if arg_type == "string":
        return f"WlArgument {{ s: {expr} }}"
    if arg_type == "object":
        return f"WlArgument {{ o: {expr} }}"
    if arg_type == "new_id":
        return f"WlArgument {{ o: {expr} }}"
    if arg_type == "array":
        return f"WlArgument {{ a: {expr} }}"
    if arg_type == "fd":
        return f"WlArgument {{ h: {expr} }}"
    raise ValueError(f"unsupported Wayland arg type: {arg_type!r}")


def server_callback_doc(msg: WlMsg) -> str:
    params = ["client: *mut u8", "resource: *mut u8"]
    for arg in msg.args:
        pname = escape_ident(arg.name)
        if arg.arg_type == "new_id":
            if arg.interface is None:
                params.append(f"{pname}_interface: *u8")
                params.append(f"{pname}_version: u32")
                params.append(f"{pname}: u32")
            else:
                params.append(f"{pname}: u32")
        else:
            params.append(f"{pname}: {derpl_arg_type(arg, side='server_request')}")
    return f"fn({', '.join(params)}) can(RawPtr, Ffi)"


def client_callback_doc(msg: WlMsg) -> str:
    params = ["data: *mut u8", "proxy: *mut u8"]
    for arg in msg.args:
        pname = escape_ident(arg.name)
        if arg.arg_type == "new_id":
            params.append(f"{pname}: *mut u8")
        else:
            params.append(f"{pname}: {derpl_arg_type(arg, side='client_event')}")
    return f"fn({', '.join(params)}) can(RawPtr, Ffi)"


def emit_event_api(emit):
    emit('import std.linux.ffi.{cstr_eq};')
    emit('@extern("C") fn wl_resource_post_event_array(resource: *mut u8, opcode: u32, args: *mut WlArgument);')
    emit('@extern("C") fn wl_resource_get_version(resource: *u8) -> i32;')
    emit('@extern("C") fn wl_resource_get_class(resource: *u8) -> *u8;')
    emit('@extern("C") fn wl_resource_get_client(resource: *u8) -> *mut u8;')
    emit("""
fn event_allowed(resource: *mut u8, name: Slice[u8], since: i32) -> bool can(RawPtr, Ffi) {
    return !ptr_is_null(resource) && wl_resource_get_version(resource) >= since
        && cstr_eq(wl_resource_get_class(resource), name);
}

fn event_object(resource: *mut u8, obj: *mut u8, name: Slice[u8], nullable: bool) -> bool can(RawPtr, Ffi) {
    if ptr_is_null(obj) { return nullable; }
    return wl_resource_get_client(resource) == wl_resource_get_client(obj)
        && (name.len() == 0usize || cstr_eq(wl_resource_get_class(obj), name));
}
""")


def emit_senders(emit, iface: WlInterfaceSpec):
    upper = iface.name.upper()
    for evt in iface.events:
        params = ["resource: *mut u8"]
        arg_inits: list[str] = []
        for arg in evt.args:
            pname = escape_ident(arg.name, extra_reserved=frozenset({"resource", "_wl_args"}))
            ptype = derpl_arg_type(arg, side="server_event")
            params.append(f"{pname}: {ptype}")
            arg_inits.append(wl_argument_init(arg.arg_type, pname))

        emit(f"pub fn {iface.name}_send_{evt.name}({', '.join(params)}) can(RawPtr, Ffi) {{")
        emit(f'    if !event_allowed(resource, "{iface.name}", {evt.since}i32) {{ return; }}')
        for arg in evt.args:
            name = escape_ident(arg.name, extra_reserved=frozenset({"resource", "_wl_args"}))
            if arg.arg_type in ("object", "new_id"):
                target = arg.interface or ""
                nullable = str(arg.allow_null).lower()
                emit(f'    if !event_object(resource, {name}, "{target}", {nullable}) {{ return; }}')
            elif arg.arg_type in ("string", "array") and not arg.allow_null:
                emit(f'    if ptr_is_null({name}) {{ return; }}')
            elif arg.arg_type == "fd":
                emit(f'    if {name} < 0i32 {{ return; }}')
        opcode_const = f"{upper}_EVT_{evt.name.upper()}"
        if arg_inits:
            emit(f"    var _wl_args: [WlArgument; {len(arg_inits)}] = [")
            for init in arg_inits:
                emit(f"        {init},")
            emit("    ];")
            emit(f"    wl_resource_post_event_array(resource, {opcode_const}, raw_mut(inout _wl_args[0]));")
        else:
            emit(f"    wl_resource_post_event_array(resource, {opcode_const}, null_mut::[WlArgument]());")
        emit("}")
        emit("")


def generate_events(interfaces: list[WlInterfaceSpec]) -> str:
    lines = ["// Generated by tools/wayland_bindgen.py --events-only. Do not edit.",
             "import wl_protocols_gen.{WlArgument};"]
    emit_event_api(lines.append)
    for iface in interfaces:
        for msg in iface.events:
            lines.append(f"pub const {iface.name.upper()}_EVT_{msg.name.upper()}: u32 = {msg.opcode}u32;")
        emit_senders(lines.append, iface)
    return "\n".join(lines).rstrip() + "\n"


def generate_derpl(
    proto_names: list[str],
    interfaces: list[WlInterfaceSpec],
    extern_xml_interfaces: set[str],
    side: str,
    shared_abi: bool = False,
) -> str:
    if not interfaces:
        raise ValueError("no <interface> elements found in input protocol XML(s)")

    local_index: dict[str, int] = {}
    for idx, iface in enumerate(interfaces):
        if iface.name in local_index:
            raise ValueError(f"duplicate interface definition: {iface.name}")
        local_index[iface.name] = idx

    # Collect all referenced external interfaces (from types slots and client new_id).
    extern_static_ifaces: set[str] = set()
    extern_dlsym_ifaces: set[str] = set()

    def classify_ref(ref_name: str) -> str:
        if ref_name in local_index:
            return "local"
        if ref_name in CORE_WAYLAND_INTERFACES or ref_name in extern_xml_interfaces:
            extern_static_ifaces.add(ref_name)
            return "extern_static"
        extern_dlsym_ifaces.add(ref_name)
        return "extern_dlsym"

    # Build flat message list and compact types table (mirroring wayland-scanner).
    @dataclass
    class FlatMsg:
        msg: WlMsg
        types_offset: int
        slots: list[str | None]

    # First pass: compute max all-NULL argument count so all-NULL messages share offset 0.
    max_null_run = 1
    all_msgs_raw: list[WlMsg] = []
    for iface in interfaces:
        all_msgs_raw.extend(iface.requests)
        all_msgs_raw.extend(iface.events)

    for m in all_msgs_raw:
        slots = m.type_slots()
        if all(s is None for s in slots):
            if len(slots) > max_null_run:
                max_null_run = len(slots)
        else:
            for s in slots:
                if s is not None:
                    classify_ref(s)

    # Also classify any client-side typed new_id targets.
    if side in ("client", "both"):
        for iface in interfaces:
            for req in iface.requests:
                for arg in req.args:
                    if arg.arg_type == "new_id" and arg.interface is not None:
                        classify_ref(arg.interface)

    types_entries: list[str | None] = [None] * max_null_run
    flat_msgs: list[FlatMsg] = []
    iface_msg_spans: list[tuple[int, int, int, int]] = []  # (req_off, req_cnt, evt_off, evt_cnt)

    for iface in interfaces:
        req_off = len(flat_msgs)
        for req in iface.requests:
            slots = req.type_slots()
            if all(s is None for s in slots):
                t_off = 0
            else:
                t_off = len(types_entries)
                types_entries.extend(slots)
            flat_msgs.append(FlatMsg(msg=req, types_offset=t_off, slots=slots))
        req_cnt = len(iface.requests)

        evt_off = len(flat_msgs)
        for evt in iface.events:
            slots = evt.type_slots()
            if all(s is None for s in slots):
                t_off = 0
            else:
                t_off = len(types_entries)
                types_entries.extend(slots)
            flat_msgs.append(FlatMsg(msg=evt, types_offset=t_off, slots=slots))
        evt_cnt = len(iface.events)

        iface_msg_spans.append((req_off, req_cnt, evt_off, evt_cnt))

    num_ifaces = len(interfaces)
    num_msgs = max(len(flat_msgs), 1)
    num_types = max(len(types_entries), 1)

    lines: list[str] = []
    emit = lines.append

    emit(f"// Auto-generated by tools/wayland_bindgen.py — DO NOT EDIT.")
    emit(f"// Protocols: {', '.join(proto_names)} | Side: {side}")
    emit("")
    emit("import std.core.sync.{SpinMutex};")
    emit("")
    if shared_abi:
        emit("import wl_protocols_gen.{WlMessage, WlInterface, WlArgument};")
        emit("")
    else:
        emit("// --- Wayland C ABI Types (LP64) ---")
        emit("")
        emit("@repr(C)")
        emit("@trusted_send")
        emit("@trusted_sync")
        emit("pub struct WlMessage {")
        emit("    pub name: *u8,")
        emit("    pub signature: *u8,")
        emit("    pub types: **WlInterface,")
        emit("}")
        emit("static_assert(size_of::[WlMessage]() == 24usize);")
        emit("")
        emit("@repr(C)")
        emit("@trusted_send")
        emit("@trusted_sync")
        emit("pub struct WlInterface {")
        emit("    pub name: *u8,")
        emit("    pub version: i32,")
        emit("    pub method_count: i32,")
        emit("    pub methods: *WlMessage,")
        emit("    pub event_count: i32,")
        emit("    pub events: *WlMessage,")
        emit("}")
        emit("static_assert(size_of::[WlInterface]() == 40usize);")
        emit("")
        emit("@repr(C)")
        emit("pub union WlArgument {")
        emit("    pub i: i32,")
        emit("    pub u: u32,")
        emit("    pub f: i32,")
        emit("    pub s: *u8,")
        emit("    pub o: *mut u8,")
        emit("    pub n: u32,")
        emit("    pub a: *mut u8,")
        emit("    pub h: i32,")
        emit("}")
        emit("static_assert(size_of::[WlArgument]() == 8usize);")
        emit("")
        emit("pub const WL_MARSHAL_FLAG_DESTROY: u32 = 1u32;")
        emit("")

    # External libwayland FFI declarations.
    emit("// --- External libwayland FFI ---")
    emit("")
    if side in ("server", "both"):
        emit_event_api(emit)
    if side in ("client", "both"):
        emit("@extern(\"C\") fn wl_proxy_get_version(proxy: *mut u8) -> u32;")
        emit("@extern(\"C\") fn wl_proxy_marshal_array_flags(proxy: *mut u8, opcode: u32, interface: *WlInterface, version: u32, flags: u32, args: *mut WlArgument) -> *mut u8;")
    if extern_dlsym_ifaces:
        emit("@extern(\"C\") fn dlsym(handle: *mut u8, symbol: *u8) -> *u8;")
    for ext_name in sorted(extern_static_ifaces):
        emit(f'@extern("C") static {ext_name}_interface: WlInterface;')
    emit("")

    # Helper for dynamic resolution of unknown external interfaces (if any).
    if extern_dlsym_ifaces:
        emit("fn _wl_resolve_extern(sym: *u8) -> *WlInterface can(Ffi, RawPtr) {")
        emit("    return dlsym(null_mut::[u8](), sym) as *WlInterface;")
        emit("}")
        emit("")

    # Constants: versions, request opcodes, event opcodes, enums.
    emit("// --- Protocol Constants & Enums ---")
    emit("")
    for iface in interfaces:
        upper = iface.name.upper()
        emit(f"pub const {upper}_VERSION: u32 = {iface.version}u32;")
        for req in iface.requests:
            emit(f"pub const {upper}_REQ_{req.name.upper()}: u32 = {req.opcode}u32;")
        for evt in iface.events:
            emit(f"pub const {upper}_EVT_{evt.name.upper()}: u32 = {evt.opcode}u32;")
        for en in iface.enums:
            en_upper = en.name.upper()
            for entry in en.entries:
                const_name = f"{upper}_{en_upper}_{entry.name.upper()}"
                if entry.value < 0:
                    emit(f"pub const {const_name}: i32 = {entry.value}i32;")
                elif entry.raw_value.startswith(("0x", "0X")):
                    emit(f"pub const {const_name}: u32 = 0x{entry.value:x}u32;")
                else:
                    emit(f"pub const {const_name}: u32 = {entry.value}u32;")
        emit("")

    # Runtime-initialized static protocol registry.
    emit("// --- Runtime-Initialized Interface Registry ---")
    emit("")
    emit("@trusted_send")
    emit("@trusted_sync")
    emit("struct _WlProtocolTables {")
    emit(f"    interfaces: [WlInterface; {num_ifaces}],")
    emit(f"    messages: [WlMessage; {num_msgs}],")
    emit(f"    types: [usize; {num_types}],")
    emit("}")
    emit("")
    emit("fn _wl_empty_tables() -> _WlProtocolTables {")
    emit("    let empty_iface = WlInterface {")
    emit("        name: null_ptr::[u8](),")
    emit("        version: 0i32,")
    emit("        method_count: 0i32,")
    emit("        methods: null_ptr::[WlMessage](),")
    emit("        event_count: 0i32,")
    emit("        events: null_ptr::[WlMessage](),")
    emit("    };")
    emit("    let empty_msg = WlMessage {")
    emit("        name: null_ptr::[u8](),")
    emit("        signature: null_ptr::[u8](),")
    emit("        types: null_ptr::[*WlInterface](),")
    emit("    };")
    emit("    return _WlProtocolTables {")
    emit(f"        interfaces: [empty_iface; {num_ifaces}],")
    emit(f"        messages: [empty_msg; {num_msgs}],")
    emit(f"        types: [0usize; {num_types}],")
    emit("    };")
    emit("}")
    emit("")
    emit("static _WL_TABLES: SpinMutex[_WlProtocolTables] = SpinMutex::[_WlProtocolTables].new(_wl_empty_tables());")
    emit("static _WL_TBL_PTR: AtomicUsize = AtomicUsize.new(0usize);")
    emit("")

    emit("pub fn init_interfaces() can(Ffi, RawPtr) {")
    emit("    if _WL_TBL_PTR.load(Ordering.Acquire) != 0usize {")
    emit("        return;")
    emit("    }")
    emit("    var guard = _WL_TABLES.lock();")
    emit("    if _WL_TBL_PTR.load(Ordering.Acquire) == 0usize {")
    emit("        let tbl = guard.as_mut_ptr();")

    # Populate non-null types entries.
    for t_idx, ref_name in enumerate(types_entries):
        if ref_name is None:
            continue
        if ref_name in local_index:
            target_idx = local_index[ref_name]
            emit(f"        (*tbl).types[{t_idx}] = raw_ptr((*tbl).interfaces[{target_idx}]) as usize;")
        elif ref_name in extern_static_ifaces:
            emit(f"        (*tbl).types[{t_idx}] = raw_ptr({ref_name}_interface) as usize;")
        else:
            emit(f'        (*tbl).types[{t_idx}] = _wl_resolve_extern(c_literal("{ref_name}_interface")) as usize;')

    # Populate messages array.
    for m_idx, fm in enumerate(flat_msgs):
        m_name = c_string_escape(fm.msg.name)
        m_sig = c_string_escape(fm.msg.signature())
        emit(
            f'        (*tbl).messages[{m_idx}] = WlMessage {{ '
            f'name: c_literal("{m_name}"), '
            f'signature: c_literal("{m_sig}"), '
            f'types: raw_ptr((*tbl).types[{fm.types_offset}]) as **WlInterface }};'
        )

    # Populate interfaces array.
    for i_idx, iface in enumerate(interfaces):
        req_off, req_cnt, evt_off, evt_cnt = iface_msg_spans[i_idx]
        methods_expr = f"raw_ptr((*tbl).messages[{req_off}])" if req_cnt > 0 else "null_ptr::[WlMessage]()"
        events_expr = f"raw_ptr((*tbl).messages[{evt_off}])" if evt_cnt > 0 else "null_ptr::[WlMessage]()"
        i_name = c_string_escape(iface.name)
        emit(
            f'        (*tbl).interfaces[{i_idx}] = WlInterface {{ '
            f'name: c_literal("{i_name}"), '
            f'version: {iface.version}i32, '
            f'method_count: {req_cnt}i32, '
            f'methods: {methods_expr}, '
            f'event_count: {evt_cnt}i32, '
            f'events: {events_expr} }};'
        )

    emit("        _WL_TBL_PTR.store(tbl as usize, Ordering.Release);")
    emit("    }")
    emit("    (move guard).unlock();")
    emit("}")
    emit("")

    # Per-interface getter functions (auto-initialize lazily for safety).
    for i_idx, iface in enumerate(interfaces):
        emit(f"pub fn {iface.name}_interface() -> *WlInterface {{")
        emit("    return trust(Ffi, RawPtr) {")
        emit("        init_interfaces();")
        emit("        let tbl = _WL_TBL_PTR.load(Ordering.Acquire) as *_WlProtocolTables;")
        emit(f"        raw_ptr((*tbl).interfaces[{i_idx}])")
        emit("    };")
        emit("}")
        emit("")

    # Server-side vtable structs & event-sending helpers.
    if side in ("server", "both"):
        emit("// --- Server Implementation Vtables & Event Helpers ---")
        emit("")
        for iface in interfaces:
            pascal = to_pascal(iface.name)
            upper = iface.name.upper()
            if iface.requests:
                emit("@repr(C)")
                emit(f"pub struct {pascal}Interface {{")
                for req in iface.requests:
                    fname = escape_ident(req.name)
                    emit(f"    // {server_callback_doc(req)}")
                    emit(f"    pub {fname}: *u8,")
                emit("}")
                emit("")

            emit_senders(emit, iface)

    # Client-side listener vtable structs & request-sending helpers.
    if side in ("client", "both"):
        emit("// --- Client Listener Vtables & Request Helpers ---")
        emit("")

        def iface_ptr_expr(ref_name: str) -> str:
            if ref_name in local_index:
                return f"{ref_name}_interface()"
            if ref_name in extern_static_ifaces:
                return f"raw_ptr({ref_name}_interface)"
            return f'_wl_resolve_extern(c_literal("{ref_name}_interface"))'

        for iface in interfaces:
            pascal = to_pascal(iface.name)
            upper = iface.name.upper()
            if iface.events:
                emit("@repr(C)")
                emit(f"pub struct {pascal}Listener {{")
                for evt in iface.events:
                    fname = escape_ident(evt.name)
                    emit(f"    // {client_callback_doc(evt)}")
                    emit(f"    pub {fname}: *u8,")
                emit("}")
                emit("")

            for req in iface.requests:
                params = ["proxy: *mut u8"]
                arg_inits: list[str] = []
                new_id_arg: WlArg | None = None
                untyped_iface_param: str | None = None
                untyped_ver_param: str | None = None

                extra_res = frozenset({"proxy", "_wl_args", "_wl_flags", "_wl_ver"})
                for arg in req.args:
                    if arg.arg_type == "new_id":
                        new_id_arg = arg
                        if arg.interface is not None:
                            arg_inits.append("WlArgument { o: null_mut::[u8]() }")
                        else:
                            untyped_iface_param = escape_ident(f"{arg.name}_interface", extra_reserved=extra_res)
                            untyped_ver_param = escape_ident(f"{arg.name}_version", extra_reserved=extra_res)
                            params.append(f"{untyped_iface_param}: *WlInterface")
                            params.append(f"{untyped_ver_param}: u32")
                            arg_inits.append(f"WlArgument {{ s: (*{untyped_iface_param}).name }}")
                            arg_inits.append(f"WlArgument {{ u: {untyped_ver_param} }}")
                            arg_inits.append("WlArgument { o: null_mut::[u8]() }")
                    else:
                        pname = escape_ident(arg.name, extra_reserved=extra_res)
                        ptype = derpl_arg_type(arg, side="client_request")
                        params.append(f"{pname}: {ptype}")
                        arg_inits.append(wl_argument_init(arg.arg_type, pname))

                ret_sig = " -> *mut u8" if new_id_arg is not None else ""
                emit(f"pub fn {iface.name}_{req.name}({', '.join(params)}){ret_sig} can(Ffi, RawPtr) {{")
                opcode_const = f"{upper}_REQ_{req.name.upper()}"
                flags_expr = "WL_MARSHAL_FLAG_DESTROY" if req.is_destructor else "0u32"

                if new_id_arg is not None:
                    if new_id_arg.interface is not None:
                        target_iface_expr = iface_ptr_expr(new_id_arg.interface)
                        ver_expr = "wl_proxy_get_version(proxy)"
                    else:
                        assert untyped_iface_param is not None and untyped_ver_param is not None
                        target_iface_expr = untyped_iface_param
                        ver_expr = untyped_ver_param
                else:
                    target_iface_expr = "null_ptr::[WlInterface]()"
                    ver_expr = "wl_proxy_get_version(proxy)"

                if arg_inits:
                    emit(f"    var _wl_args: [WlArgument; {len(arg_inits)}] = [")
                    for init in arg_inits:
                        emit(f"        {init},")
                    emit("    ];")
                    args_ptr_expr = "raw_mut(inout _wl_args[0])"
                else:
                    args_ptr_expr = "null_mut::[WlArgument]()"

                call_expr = (
                    f"wl_proxy_marshal_array_flags(proxy, {opcode_const}, "
                    f"{target_iface_expr}, {ver_expr}, {flags_expr}, {args_ptr_expr})"
                )
                if new_id_arg is not None:
                    emit(f"    return {call_expr};")
                else:
                    emit(f"    let _ = {call_expr};")
                emit("}")
                emit("")

    return "\n".join(lines).rstrip() + "\n"


def generate_server_tests(module: str, interfaces: list[WlInterfaceSpec]) -> str:
    """Check the wire contract independently of the generated table layout."""
    imports = []
    body = []
    checks = []
    for iface in interfaces:
        name = iface.name
        upper = name.upper()
        getter = f"{name}_interface"
        version = f"{upper}_VERSION"
        imports.extend([getter, version])
        checks.append(f"    check_{name}();")
        body += [
            f"fn check_{name}() can(Ffi, Panic, RawPtr) {{",
            f"    let p = {getter}();",
            "    assert(!ptr_is_null(p));",
            f'    assert(cstr_eq((*p).name, "{name}"));',
            f"    assert({version} == {iface.version}u32 && (*p).version == {version} as i32);",
            f"    assert((*p).method_count == {len(iface.requests)}i32 && (*p).event_count == {len(iface.events)}i32);",
        ]
        if iface.requests:
            table = to_pascal(name) + "Interface"
            imports.append(table)
            body.append(f"    assert(size_of::[{table}]() == {len(iface.requests)}usize * size_of::[*u8]());")
        for kind, field, messages in (("REQ", "methods", iface.requests), ("EVT", "events", iface.events)):
            for msg in messages:
                op = f"{upper}_{kind}_{msg.name.upper()}"
                imports.append(op)
                var = f"{kind.lower()}_{msg.name}"
                body.append(f"    assert({op} == {msg.opcode}u32 && !ptr_is_null((*p).{field}));")
                body.append(f"    let {var} = ptr_add((*p).{field}, {op} as usize);")
                body.append(f'    assert(cstr_eq((*{var}).name, "{msg.name}") && cstr_eq((*{var}).signature, "{msg.signature()}"));')
                if kind == "REQ":
                    body.append(f"    assert(offset_of::[{table}, {escape_ident(msg.name)}]() == {op} as usize * size_of::[*u8]());")
                else:
                    # Checking the typed callback also catches changes to sender
                    # parameters which do not alter the wire descriptor.
                    sender = f"{name}_send_{msg.name}"
                    imports.append(sender)
                    types = ["*mut u8"] + [derpl_arg_type(a, side="server_event") for a in msg.args]
                    body.append(f"    let send_{msg.name}: fn({', '.join(types)}) can(RawPtr, Ffi) = {sender};")
                    body.append(f"    assert((send_{msg.name} as usize) != 0usize);")
        for enum in iface.enums:
            for entry in enum.entries:
                key = f"{upper}_{enum.name.upper()}_{entry.name.upper()}"
                imports.append(key)
                suffix = "i32" if entry.value < 0 else "u32"
                body.append(f"    assert({key} == {entry.value}{suffix});")
        body += ["}", ""]
    lines = [
        "// Auto-generated from Wayland XML by tools/wayland_bindgen.py --server-tests.",
        "import std.linux.ffi.{cstr_eq};",
        f"import {module}.{{",
        *(f"    {name}," for name in imports),
        "};", "",
        *body, "@test", f"fn {module}_wire_contract() can(Ffi, Panic, RawPtr) {{", *checks, "}", "",
    ]
    return "\n".join(lines)


def generate_contracts(interfaces: list[WlInterfaceSpec], names: list[str]) -> str:
    """Use wire names and versions as the alphabet for server state machines."""
    specs = {spec.name: spec for spec in interfaces}
    lines = ["// Generated by tools/wayland_bindgen.py --contract-interface. Do not edit."]
    for name in sorted(set(names)):
        if name not in specs:
            raise ValueError(f"unknown contract interface: {name}")
        spec = specs[name]
        prefix = to_pascal(name)
        for suffix, items in [("Request", spec.requests), ("Error", next(
                (e.entries for e in spec.enums if e.name == "error"), ()))]:
            if not items:
                continue
            ty = prefix + suffix
            variants = [to_pascal(item.name) for item in items]
            if len(set(variants)) != len(items) or any(not v.isidentifier() for v in variants):
                raise ValueError(f"invalid or ambiguous variants in {ty}")
            lines += ["", f"pub enum {ty} {{ " + ", ".join(variants) + " }", f"impl {ty} {{"]
            fields = [("code", "value")] if suffix == "Error" else [("opcode", "opcode"), ("since", "since")]
            for method, field in fields:
                lines += [f"    pub fn {method}(self) -> u32 {{", "        return match self {"]
                for variant, item in zip(variants, items):
                    lines.append(f"            {ty}.{variant} => {getattr(item, field)}u32,")
                lines += ["        };", "    }"]
            lines.append("}")
    return "\n".join(lines) + "\n"


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Generate pure-DerpL Wayland protocol bindings from XML."
    )
    parser.add_argument(
        "--side",
        choices=("server", "client", "both"),
        default="both",
        help="Which side(s) to generate vtables and helpers for (default: both).",
    )
    parser.add_argument(
        "--extern-xml",
        action="append",
        default=[],
        metavar="XML",
        help="External protocol XML whose interfaces are linked via @extern(\"C\") static.",
    )
    parser.add_argument(
        "-o",
        "--output",
        metavar="PATH",
        help="Output .derp file path (default: stdout).",
    )
    parser.add_argument(
        "protocols",
        nargs="+",
        metavar="PROTO_XML",
        help="Input Wayland protocol XML file(s).",
    )
    parser.add_argument("--server-tests", type=Path, metavar="PATH",
                        help="Write SDK ABI tests for the server bindings named by --output.")
    parser.add_argument("--contract-interface", action="append", default=[], metavar="NAME",
                        help="Emit typed server request and error enums only for named interfaces (repeatable).")
    parser.add_argument("--events-only", action="store_true", help="Emit only typed senders for SDK core interfaces.")
    parser.add_argument("--shared-abi", action="store_true", help="Use the SDK wl_protocols_gen ABI types.")
    args = parser.parse_args(argv)
    if args.events_only and (args.contract_interface or args.server_tests or args.side == "client"):
        parser.error("--events-only emits server senders only")
    if args.shared_abi and args.side != "server":
        parser.error("--shared-abi requires --side server")
    if args.contract_interface and (args.side == "client" or args.server_tests):
        parser.error("--contract-interface emits server contracts only")
    if args.server_tests and (args.side == "client" or not args.output):
        parser.error("--server-tests requires server bindings and --output")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    extern_ifaces: set[str] = set()
    for ext_path_str in args.extern_xml:
        _, ext_specs = parse_protocol_xml(Path(ext_path_str))
        for spec in ext_specs:
            extern_ifaces.add(spec.name)

    proto_names: list[str] = []
    all_interfaces: list[WlInterfaceSpec] = []
    for proto_path_str in args.protocols:
        pname, specs = parse_protocol_xml(Path(proto_path_str))
        proto_names.append(pname)
        all_interfaces.extend(specs)

    if args.events_only:
        code = generate_events(all_interfaces)
    elif args.contract_interface:
        try:
            code = generate_contracts(all_interfaces, args.contract_interface)
        except ValueError as exc:
            print(exc, file=sys.stderr)
            return 1
    else:
        code = generate_derpl(proto_names, all_interfaces, extern_ifaces, args.side, args.shared_abi)

    if args.output:
        out_path = Path(args.output)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(code, encoding="utf-8")
        if args.server_tests:
            args.server_tests.parent.mkdir(parents=True, exist_ok=True)
            args.server_tests.write_text(generate_server_tests(out_path.stem, all_interfaces), encoding="utf-8")
    else:
        sys.stdout.write(code)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
