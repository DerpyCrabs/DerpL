"""Translate a C header using the active host Clang ABI."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

from clang.cindex import CursorKind as C, Index, TranslationUnit, TypeKind as T


def clang(*args, source=None):
    return subprocess.check_output(["clang", *args], input=source, text=True)


keywords = set("fn pub let var const struct linear enum impl import if else while for in loop break continue return match defer errdefer try trust can inout own move as true false mut self distinct type bitfield static requires ensures".split())


def ident(name):
    return name + "_" if name in keywords else name


class Bindings:
    def __init__(self, header, includes):
        self.flags = ["-x", "c", "-std=gnu11", "-Wno-pragma-once-outside-header", *("-I" + p for p in includes)]
        resource = clang("-print-resource-dir").strip()
        self.tu = Index.create().parse(str(header), args=[*self.flags, "-resource-dir", resource],
                                       options=TranslationUnit.PARSE_DETAILED_PROCESSING_RECORD)
        errors = [str(d) for d in self.tu.diagnostics if d.severity >= d.Error]
        if errors:
            raise ValueError("\n".join(errors))
        self.header = header
        self.roots = {header.parent, *(Path(p).resolve() for p in includes)}
        self.names = {}
        self.emitted = set()
        self.lines = []
        self.macros = set()
        self.handles = set()

    def local(self, cursor):
        file = cursor.location.file
        return file and any(Path(file.name).resolve().is_relative_to(root) for root in self.roots)

    def record_name(self, decl):
        key = decl.get_usr()
        if key not in self.names:
            name = decl.spelling
            if not re.fullmatch(r"[a-zA-Z_]\w*", name):
                loc = decl.location
                name = f"anon_{Path(loc.file.name).stem}_{loc.line}_{loc.column}"
            self.names[key] = ident(name)
        return self.names[key]

    def typ(self, t):
        t = t.get_canonical()
        k = t.kind
        if k == T.VOID:
            return "()"
        if k == T.BOOL:
            return "bool"
        if k in (T.CHAR_S, T.SCHAR, T.SHORT, T.INT, T.LONG, T.LONGLONG):
            return f"i{8*t.get_size()}"
        if k in (T.CHAR_U, T.UCHAR, T.USHORT, T.UINT, T.ULONG, T.ULONGLONG):
            return f"u{8*t.get_size()}"
        if k == T.ENUM:
            return self.typ(t.get_declaration().enum_type)
        if k == T.CONSTANTARRAY:
            return f"[{self.typ(t.element_type)}; {t.element_count}]"
        if k == T.RECORD:
            return self.record(t.get_declaration())
        if k == T.POINTER:
            base = t.get_pointee()
            if base.kind == T.FUNCTIONPROTO:
                args = ", ".join(self.typ(a) for a in base.argument_types())
                return f"fn({args}) -> {self.typ(base.get_result())} can(Ffi)"
            pointee = "u8" if base.kind == T.VOID else self.typ(base)
            return ("*" if base.is_const_qualified() else "*mut ") + pointee
        raise ValueError(f"unsupported C type: {t.spelling}")

    def record(self, decl):
        decl = decl.get_definition() or decl
        name = self.record_name(decl)
        if name in self.emitted:
            return name
        self.emitted.add(name)
        size = decl.type.get_size()
        if size < 0:  # Incomplete C record; only its pointer is ABI-visible.
            self.lines.append(f'@extern("C") pub opaque type {name};')
            return name
        align = decl.type.get_align()
        fields = []
        members = []
        assertions = []
        if decl.kind == C.UNION_DECL or any(f.is_bitfield() for f in decl.type.get_fields()):
            if align not in (1, 2, 4, 8) or size % align:
                raise ValueError(f"unrepresentable union/bitfield layout: {name}")
            fields.append(f"    storage: [u{8*align}; {size//align}],")
            if decl.kind == C.UNION_DECL:
                for field in decl.type.get_fields():
                    if field.is_bitfield() or not field.spelling:
                        continue
                    ty = self.typ(field.type)
                    members.extend([f"    pub fn {ident(field.spelling)}_ptr(self) -> *{ty} {{",
                                    f"        trust(RawPtr) {{ return raw_ptr(self.storage[0]) as *{ty}; }}", "    }"])
                assertions.append(f"static_assert(offset_of::[{name}, storage]() == 0);")
        else:
            for field in decl.type.get_fields():
                if field.type.kind == T.INCOMPLETEARRAY:
                    continue
                field_name = ident(field.spelling)
                if not re.fullmatch(r"[a-zA-Z_]\w*", field_name):
                    field_name = f"anonymous_{field.get_field_offsetof()//8}"
                fields.append(f"    pub {field_name}: {self.typ(field.type)},")
                assertions.append(f"static_assert(offset_of::[{name}, {field_name}]() == {field.get_field_offsetof()//8});")
        self.lines.extend([f"@repr(C) pub struct {name} {{", *fields, "}",
                           f"static_assert(size_of::[{name}]() == {size});", *assertions])
        if members:
            self.lines.extend([f"impl {name} {{", *members, "}"])
        return name

    def function(self, c, wrappers):
        params = list(c.get_arguments())
        args = [f"{ident(p.spelling or f'arg{i}')}: {self.typ(p.type)}" for i, p in enumerate(params)]
        if c.type.is_function_variadic():
            args.append("...")
        ret = self.typ(c.result_type)
        self.lines.append(f'@extern("C") pub fn {c.spelling}({", ".join(args)}) -> {ret};')
        if wrappers and not c.type.is_function_variadic():
            self.handle_wrapper(c, params, ret)
        # Pointer retention is invisible in C types. Unannotated wrappers keep
        # Ffi on their signature; an explicitly borrowed contract discharges it.
        borrowed = any(a.kind == C.ANNOTATE_ATTR and a.spelling == "derp_borrowed_bytes"
                       for a in c.get_children())
        if wrappers:
            self.slice_wrapper(c, params, ret, borrowed)

    def handle(self, ty):
        ty = ty.get_canonical()
        if ty.kind != T.POINTER or ty.get_pointee().kind != T.RECORD:
            return None
        base = ty.get_pointee()
        decl = base.get_declaration()
        if decl.get_definition():
            return None
        name = self.record_name(decl) + ("ConstHandle" if base.is_const_qualified() else "Handle")
        if name not in self.handles:
            self.lines.append(f"pub struct {name} {{ ptr: {self.typ(ty)}, }}")
            self.handles.add(name)
        return name

    def handle_wrapper(self, c, params, ret):
        result_handle = self.handle(c.result_type)
        handles = [self.handle(p.type) for p in params]
        if not result_handle and not any(handles):
            return
        args, values = [], []
        for i, (p, handle) in enumerate(zip(params, handles)):
            name = ident(p.spelling or f"arg{i}")
            args.append(f"{name}: {handle or self.typ(p.type)}")
            values.append(name + (".ptr" if handle else ""))
        result = f"Option[{result_handle}]" if result_handle else ret
        self.lines.append(f"pub fn {c.spelling}_handle({', '.join(args)}) -> {result} can(Ffi) {{")
        call = f"{c.spelling}({', '.join(values)})"
        if result_handle:
            self.lines.extend([f"    let ptr = {call};", "    if ptr_is_null(ptr) { return None; }",
                               f"    return Some({result_handle} {{ ptr: ptr }});"])
        else:
            self.lines.append("    " + ("return " if ret != "()" else "") + call + ";")
        self.lines.append("}")

    def slice_wrapper(self, c, params, ret, borrowed):
        if len(params) != 2 or params[1].type.spelling != "size_t" or c.type.is_function_variadic():
            if borrowed:
                raise ValueError(f"invalid derp_borrowed_bytes signature on {c.spelling}")
            return
        pointer = self.typ(params[0].type)
        if pointer not in ("*u8", "*mut u8"):
            if borrowed:
                raise ValueError(f"invalid borrowed byte pointer on {c.spelling}")
            return
        mutable = pointer == "*mut u8"
        param = "inout data: MutSlice[u8]" if mutable else "data: Slice[u8]"
        addr = "raw_mut(inout data[0])" if mutable else "raw_ptr(data[0])"
        null = "null_mut::[u8]()" if mutable else "null_ptr::[u8]()"
        cap = "" if borrowed else " can(Ffi)"
        call = f"{c.spelling}(p, n as {self.typ(params[1].type)})"
        result = f"return {call};" if ret != "()" else f"{call};"
        self.lines.extend([f"pub fn {c.spelling}_slice({param}) -> {ret}{cap} {{",
                           "    let n = slice_len(data);",
                           f"    let p = if n == 0 {{ {null} }} else {{ trust(RawPtr) {{ {addr} }} }};",
                           "    " + ("trust(Ffi) { " + result + " }" if borrowed else result), "}"])

    def constants(self):
        defines = clang(*self.flags, "-dM", "-E", str(self.header))
        names = [name for name, value in re.findall(r"^#define (\w+) (.+)$", defines, re.M)
                 if name in self.macros and not value.startswith('"')]
        if not names:
            return
        # Clang evaluates casts, sizeof, aliases and target-specific integer promotions.
        # Reject individual non-integer macros by diagnostic line rather than guessing values.
        source = "".join(f"enum {{ derp_probe_{i} = ({name}) }};\n" for i, name in enumerate(names))
        probe = subprocess.run(["clang", *self.flags, "-include", str(self.header), "-ferror-limit=0",
                                "-Xclang", "-ast-dump=json", "-fsyntax-only", "-"], input=source,
                               text=True, capture_output=True)
        invalid = {int(i)-1 for i in re.findall(r"<stdin>:(\d+):\d+: error:", probe.stderr)}
        for decl in json.loads(probe.stdout)["inner"]:
            for enum in decl.get("inner", []):
                name = enum.get("name", "")
                if enum["kind"] != "EnumConstantDecl" or not name.startswith("derp_probe_"):
                    continue
                i = int(name.removeprefix("derp_probe_"))
                if i in invalid:
                    continue
                expr = enum["inner"][0]
                while "value" not in expr:
                    expr = expr["inner"][0]
                self.constant(names[i], int(expr["value"]))

    def constant(self, name, value):
        ty = "i64" if value < 0 else "u64"
        self.lines.append(f"pub const {ident(name)}: {ty} = {value}{ty};")

    def generate(self, wrappers):
        for c in self.tu.cursor.get_children():
            if not self.local(c):
                continue
            if c.kind == C.MACRO_DEFINITION:
                self.macros.add(c.spelling)
            elif c.kind in (C.STRUCT_DECL, C.UNION_DECL):
                self.record(c)
            elif c.kind == C.ENUM_DECL:
                for e in c.get_children():
                    if e.kind == C.ENUM_CONSTANT_DECL:
                        self.constant(e.spelling, e.enum_value)
            elif c.kind == C.FUNCTION_DECL and c.linkage.name == "EXTERNAL" and not c.is_definition():
                self.function(c, wrappers)
        self.constants()
        return "\n".join(self.lines) + "\n"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("header", type=Path)
    parser.add_argument("-I", action="append", default=[])
    parser.add_argument("-o", type=Path)
    parser.add_argument("--safe-wrappers", action="store_true")
    args = parser.parse_args()
    output = Bindings(args.header.resolve(), args.I).generate(args.safe_wrappers)
    if args.o:
        args.o.write_text(output)
    else:
        sys.stdout.write(output)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(f"derpc bindgen: {error}")
