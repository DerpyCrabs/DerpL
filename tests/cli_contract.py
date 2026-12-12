"""Cross-process CLI/LSP tests, including cache invalidation without a timestamp change."""
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
derp = Path(sys.argv[1] if len(sys.argv) > 1 else root / "bin/derp").resolve()
os.environ["DERP_STD_DIR"] = str(root / "std")


def check(*args, ok=True):
    result = subprocess.run([derp, "check", "--json", *args], capture_output=True, text=True, timeout=15)
    assert result.returncode == (0 if ok else 1), result
    diagnostics = [json.loads(line) for line in result.stdout.splitlines()]
    assert all(d["schema"] == 1 and d["code"].startswith("DL") for d in diagnostics)
    return diagnostics, result.stderr


def lsp_replies(main, source, *requests):
    messages = [
        dict(id=1, method="initialize", params={}),
        dict(method="textDocument/didOpen", params=dict(textDocument=dict(
            uri=main.as_uri(), languageId="derp", version=1, text=source))),
        *requests,
        dict(id=2, method="shutdown", params=None), dict(method="exit"),
    ]
    frames = bytearray()
    for message in messages:
        body = json.dumps(dict(jsonrpc="2.0", **message), ensure_ascii=False).encode()
        frames.extend(f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
    response = subprocess.run([derp, "lsp"], input=frames, capture_output=True, timeout=10, check=True).stdout
    replies = []
    while response:
        header, data = response.split(b"\r\n\r\n", 1)
        size = int(header.split(b":")[1])
        replies.append(json.loads(data[:size]))
        response = data[size:]
    return replies


def lsp_diagnostic(main, source):
    replies = lsp_replies(main, source)
    item = next(m for m in replies if m.get("method") == "textDocument/publishDiagnostics")
    return item["params"]["diagnostics"][0]


with tempfile.TemporaryDirectory() as tmp:
    folder = Path(tmp)
    mismatches, _ = check(root / "tests/fail/return_value_type.derp", ok=False)
    assert [(d["code"], d["line"]) for d in mismatches] == [
        ("DL2002", n) for n in (2, 3, 4, 5, 7, 7, 8, 9, 11, 12, 13, 14, 15)
    ], mismatches
    lines = (root / "tests/fail/return_value_type.derp").read_bytes().splitlines()
    spans = [lines[d["line"] - 1][d["column"] - 1:d["end_column"] - 1].decode() for d in mismatches]
    assert spans == ["4294967296u64", "return;", "false", '"no"', "1u8", "b", "false",
                     "0u64", "2u64", "false", "false", "0u8", "n"], spans
    assert [(d["expected"], d["actual"]) for d in mismatches] == [
        ("u32", "u64"), ("u32", "()"), ("u32", "bool"), ("u32", "Slice[u8]"),
        ("bool", "u8"), ("u32", "bool"), ("u32", "bool"), ("u8", "u64"),
        ("u32", "u64"), ("u32", "bool"), ("u32", "bool"), ("bool", "u8"), ("bool", "u32")]
    named = root / "tests/pass/inferred_views.derp"
    contract = json.loads(subprocess.check_output([derp, "inspect", named, "--line", "10", "--column", "17"]))
    assert contract["signature"].startswith("fn cut("), contract
    assert contract["borrow_source"] == "input" and not contract["independent_of_inputs"], contract
    for name, origin in [("forward", "a"), ("independent", None), ("odd", "b")]:
        line = next(i for i, row in enumerate(named.read_text().splitlines(), 1) if row.startswith(f"fn {name}("))
        info = json.loads(subprocess.check_output([derp, "inspect", named, "--line", str(line), "--column", "4"]))
        assert info["borrow_source"] == origin and info["independent_of_inputs"] == (origin is None), info
    assert contract["result_contains_view"]
    watch = root / "tests/fail/watch_after_close.derp"
    conflict, = check(watch, ok=False)[0]
    assert (conflict["code"], conflict["line"], conflict["column"], conflict["end_column"]) == (
        "DL3002", 5, 13, 33), conflict
    site, = conflict["related"]
    assert site == dict(role="borrow", file=str(watch), line=4, column=5, end_line=4, end_column=48), site
    live = lsp_diagnostic(watch, watch.read_text().replace("    let ", "    /*😺*/ let "))
    assert live["range"] == dict(start=dict(line=4, character=19), end=dict(line=4, character=39)), live
    related, = live["relatedInformation"]
    assert related["message"] == "borrow" and related["location"]["range"] == dict(
        start=dict(line=3, character=11), end=dict(line=3, character=54)), related
    moved, = check(root / "tests/fail/double_move_linear.derp", ok=False)[0]
    assert (moved["code"], moved["line"], moved["column"], moved["end_column"]) == (
        "DL3102", 11, 5, 20), moved
    for name, code, cause, line in (
        ("proof_cap_after_release", "DL4001", "IrqMasked in bad_after_release -> needs_irq_masked", 4),
        ("cpu_local_unpinned", "DL4001", "PinnedCpu in read_bad -> @cpu_local access", None),
        ("irq_masked_missing", "DL4001", "IrqMasked in main -> needs_irqs_off", 2),
        ("across_yield_irq_masked", "DL4003", "Block forbidden while holding IrqMasked in bad_block_under_irq_masked -> may_block", 4),
    ):
        proof = check(root / f"tests/fail/{name}.derp", ok=False)[0][0]
        assert proof["code"] == code and cause in proof["message"] and proof["column"], proof
        if line:
            assert [(r["role"], r["line"]) for r in proof["related"]] == [("declaration", line)], proof
    discard = check(root / "tests/fail/result_discard.derp", ok=False)[0][0]
    assert discard["code"] == "DL2011" and discard["end_column"] - discard["column"] == 3, discard
    spec = folder / "spec.derp"
    blocks = re.findall(r"```derp\n(.*?)\s*```", (root / "SPEC.md").read_text(), re.S)
    assert blocks
    spec.write_text("\n".join(blocks) + """
fn identity(x: u64) -> u64 { return x; }
@test fn test_spec() can(Panic) {
    match after_marker("a", "abc") { Some(s) => assert(s.len() == 2usize), None => panic("missing") }
    match after_marker("z", "abc") { None => {}, Some(_) => panic("extra") }
    assert_eq(apply(PhysAddr.new(42u64).raw(), identity), 42u64);
    assert_eq(advance_to_end(17usize), 17usize);
}
""")
    subprocess.run([derp, "test", spec, "--sanitize"], check=True, timeout=30)
    info = subprocess.check_output([derp, "inspect", root / "tests/pass/lex_propagation.derp",
                                    "--line", "3", "--column", "5"])
    assert json.loads(info)["signature"] == "fn propagate(inout cleanup: u32) -> Result[u64, Fault]"
    owned = json.loads(subprocess.check_output([derp, "inspect", root / "tests/pass/owned_thread.derp",
                                                 "--line", "5", "--column", "5"]))
    assert owned["effects"] == ["Alloc"] and owned["parameters"][0]["must_consume"]
    assert any("free(own self" in c["signature"] for c in owned["direct_calls"])
    def inspect(path, line, token):
        row = path.read_text().splitlines()[line - 1]
        prefix = row[:row.index(token)]
        col = len(prefix.encode("utf-16-le")) // 2 + 1
        return json.loads(subprocess.check_output([derp, "inspect", path, "--line", str(line),
                                                    "--column", str(col)], timeout=15))

    symbols = folder / "symbols.derp"
    symbols.write_text("""struct One { n: u32 }
struct Two { n: bool }
impl One { fn get(self) -> u32 { return self.n; } }
impl Two { fn get(self) -> bool { return self.n; } }
fn x() -> u32 { return 1u32; }
fn run(t: Two) -> bool {
    let x = One { n: 1u32 };
    if t.get() { let x = false; return x; }
    let z = x.get();
    return t.n;
}
fn choose(flag: bool) -> u8 {
    let a = [1u8];
    let b = [2u8];
    let bytes = if flag { a[..] } else { b[..] };
    return bytes[0];
}
fn payload(inout data: [u8; 4]) -> MutSlice[u8] { return data.as_mut_slice(); }
fn annotated() -> u32 { let s = "猫🌍 x"; return x(); }
fn len() -> bool { return false; }
fn builtin(s: Slice[u8]) -> usize { return s.len(); }
""")
    first = inspect(symbols, 7, "x =")
    assert first["type"] == "One" and first["line"] == 7 and first["kind"] == "local", first
    assert first["methods"] == ["fn get(self: One) -> u32"]
    assert inspect(symbols, 9, "x.get") == first
    assert inspect(symbols, 8, "x;")["type"] == "bool"
    assert inspect(symbols, 8, "get")["line"] == 4
    assert inspect(symbols, 9, "get")["line"] == 3
    assert inspect(symbols, 3, "get")["line"] == 3
    assert inspect(symbols, 6, "t:") == inspect(symbols, 10, "t.n")
    assert inspect(symbols, 18, "payload")["borrow_source"] == "data"
    assert inspect(symbols, 19, 'x"') is None
    assert inspect(symbols, 19, "x()")["line"] == 5
    assert inspect(symbols, 21, "len") is None
    chosen = inspect(symbols, 16, "bytes")
    assert chosen["local_origins"] == [dict(name="a", line=13), dict(name="b", line=14)], chosen
    assert [b["source"] for b in chosen["borrows"]] == ["a", "b"]
    parts = inspect(root / "tests/pass/read_view.derp", 14, "parts")
    assert parts["local_origins"] == [dict(name="buf", line=13)], parts
    data = inspect(root / "tests/pass/owned_thread.derp", 6, "data")
    assert data["linear"] and data["non_copy"] and data["mode"] == "own" and data["must_consume"]
    call = inspect(root / "tests/pass/owned_thread.derp", 16, "start")
    assert call["file"].endswith("/std/thread.derp") and "own item: StrBuf" in call["signature"], call
    assert call["result_non_copy"] and call["result_linear"]
    # Unsaved editor text changes the shadowed binding and shifts the method token.
    edited = symbols.read_text().replace("if t.get()", "if !t.get()").replace("let x = false", "let x = 1u32").replace("return x;", "return x == 1u32;")
    def query(i, method, line, token):
        row = edited.splitlines()[line - 1]
        col = len(row[:row.index(token)].encode("utf-16-le")) // 2
        return dict(id=i, method="textDocument/"+method, params=dict(
            textDocument=dict(uri=symbols.as_uri()), position=dict(line=line-1, character=col)))
    answers = lsp_replies(symbols, edited, query(3, "hover", 8, "x =="), query(4, "definition", 8, "get"),
                          query(5, "definition", 9, "x.get"), query(6, "hover", 9, "get"))
    results = {m["id"]: m["result"] for m in answers if "result" in m}
    assert "x: u32" in results[3]["contents"]["value"], results
    assert results[4]["range"]["start"]["line"] == 3 and results[5]["range"]["start"]["line"] == 6, results
    assert "fn get(self: One)" in results[6]["contents"]["value"], results

    graph = folder / "graph.derp"
    graph.write_text("""fn entry() can(Block) { middle(); middle(); }
fn middle() can(Block) { leaf(); }
fn leaf() can(Block) { entry(); }
""")
    def inspect_graph():
        return json.loads(subprocess.check_output([derp, "inspect", graph, "--line", "1",
                                                   "--column", "5"], timeout=10))

    info = inspect_graph()
    assert not info["effect_paths_truncated"]
    assert [(e["parent"], e["call_line"], e["line"], e["effects"]) for e in
            info["effect_paths"]] == [(0, 1, 2, ["Block"]), (1, 2, 3, ["Block"])], info
    graph.write_text("fn entry() can(Block) { f0(); }\n" + "".join(
        f"fn f{i}() can(Block) {{ f{i+1}(); }}\n" for i in range(65)) + "fn f65() can(Block) {}")
    info = inspect_graph()
    assert info["effect_paths_truncated"] and len(info["effect_paths"]) == 64
    proof = folder / "proof.derp"
    proof.write_text("fn div(x: u64) -> u64 can(Assume) { assume(x != 0u64); return 1u64 / x; }\nfn empty() {}")
    records = [json.loads(line) for line in subprocess.check_output(
        [derp, "verify", "--json", proof], timeout=10).splitlines()]
    assert [(r["kind"], r["status"]) for r in records] == [
        ("builtin", "assumed"), ("condition", "proved"), ("body", "unknown")]
    bad = subprocess.run([derp, "verify", "--json", root / "tests/verify_fail/div_by_zero.derp"],
                         capture_output=True, timeout=10)
    assert bad.returncode == 1 and json.loads(bad.stdout)["status"] == "counterexample"
    errors, _ = check(root / "tests/fail/dma_mmio.derp", ok=False)
    assert errors[0]["related"][0]["file"].endswith("/std/hw.derp")
    assert errors[0]["related"][0]["line"] > 0
    assert [r["enforcement"] for r in records] == ["assumption", "runtime", "unknown"]
    view = json.loads(subprocess.check_output([derp, "inspect", root / "tests/pass/read_view.derp",
                                              "--line", "3", "--column", "5"]))
    assert view["borrow_source"] == "s" and view["static_possible"]
    assert "Assume in bad -> PhysAddr.assume_identity_dma" in errors[0]["message"]
    dep = folder / "deps"
    dep.mkdir()
    main = folder / "main.derp"
    child = dep / "child.derp"
    main.write_text("import child.{f}; fn main() -> i32 { return f(); }")
    valid = "pub fn f() -> i32 { return 1i32; }"
    child.write_text(valid)
    args = [main, "-I", dep, "--stats", "--target-dir", folder / "cache"]
    assert "MISS" in check(*args)[1]
    assert "HIT" in check(*args)[1]
    stamp = child.stat().st_mtime_ns
    child.write_text(valid.replace("1i32", "oops"))
    os.utime(child, ns=(stamp, stamp))
    broken, stats = check(*args, ok=False)
    assert "HIT" not in stats and broken == check(main, "-I", dep, ok=False)[0]
    child.write_text(valid)
    local = folder / "child.derp"
    local.write_text(valid)
    assert "MISS" in check(*args)[1]
    local.write_text("import std.fs.{File}; pub fn f() -> i32 { return 0i32; }")
    assert not check(*args)[0]
    assert check(*args, "--freestanding", ok=False)[0][0]["code"] == "DL4007"
    local.write_text("import std.text.{SmallStr}; pub fn f() -> i32 { return 0i32; }")
    assert not check(*args, "--freestanding")[0]
    local.write_text("""import std.str.{StrBuf};
fn unused[T](x: T) can(Block) { trust(RawPtr) {} }
pub fn f() -> i32 { let arr = [1u64; 8]; let copy = arr; return copy[0] as i32; }
""")
    manifest = folder / "derp.toml"
    package = '[package]\nname = "probe"\nentry = "main.derp"\n[policy]\n'
    manifest.write_text(package + 'allow_imports = ["child"]\nforbid_caps = ["Block", "RawPtr"]\nwarn_large_copy_bytes = 16\n')
    diags, _ = check(manifest, ok=False)
    assert [d["code"] for d in diags] == ["DL4006", "DL4006", "DL2010", "DL5003"], diags
    assert all(d["file"] == str(local) for d in diags)
    assert diags[-1]["severity"] == "warning" and "64 bytes" in diags[-1]["message"]
    manifest.write_text(package + 'allow_imports = ["child", "std.*"]\nallow_caps = ["Block", "RawPtr"]\n')
    assert not check(manifest)[0]
    manifest.write_text(package + 'allow_caps = ["Unknown"]\n')
    assert "unknown capability" in check(manifest, ok=False)[0][0]["message"]
    manifest.write_text(package + "max_trust_per_file = 0\n")
    assert "trust count 1" in check(manifest, ok=False)[0][0]["message"]
    local.write_text("""@extern("C") fn external();
fn task() -> Result[(), u32] { return Ok(()); }
pub fn f() -> i32 { let _ = task(); return 2i32; }
""")
    manifest.write_text(package + "max_extern_per_file = 0\nmax_discarded_results_per_file = 0\n")
    errors, _ = check(manifest, ok=False)
    assert len(errors) == 2 and "extern count 1" in errors[0]["message"] and "Result count 1" in errors[1]["message"]
    manifest.write_text(package + "max_extern_per_file = 1\nmax_discarded_results_per_file = 1\n")
    assert not check(manifest)[0]
    for v in ("-1", "3xyz", "4294967296", "1\nmax_trust_per_file = 2"):
        manifest.write_text(package + f"max_trust_per_file = {v}\n")
        assert "invalid or duplicate" in check(manifest, ok=False)[0][0]["message"]
    manifest.unlink()
    # One live process sees edits to the same interned signature and a
    # recovery. The input on disk deliberately differs from every buffer.
    def changed(text):
        return dict(method="textDocument/didChange", params=dict(
            textDocument=dict(uri=main.as_uri()), contentChanges=[dict(text=text)]))

    typed = ("fn take(x: Option[u32]) -> Option[u32] { return x; }\n"
             "fn wrap(x: Option[u32]) -> Option[u32] { return take(x); }")
    bad = typed.replace("Option[u32]", "Option[bool]", 2)
    replies = lsp_replies(main, typed, changed(bad), changed(typed), changed(typed + " // same"))
    batches = [msg["params"]["diagnostics"] for msg in replies
               if msg.get("method") == "textDocument/publishDiagnostics"]
    assert len(batches) == 4 and batches[0] == batches[2] == batches[3] == [], batches
    assert batches[1] and all(d["code"] == "DL2002" for d in batches[1]), batches

    # No signature or call site changes. Only the return in the leaf selects another input.
    good = ("fn leaf(x: Slice[u8], y: Slice[u8]) -> Slice[u8] { return x; }\n"
            "fn mid(a: Slice[u8], b: Slice[u8]) -> Slice[u8] { return leaf(b, a); }\n"
            'fn outer() { var buf = [1u8]; let v = mid(buf[..], "x"); buf[0] = 2u8; let _ = v[0]; }')
    wrong = good.replace("return x;", "return y;")
    def hover_mid(i):
        return dict(id=i, method="textDocument/hover", params=dict(
            textDocument=dict(uri=main.as_uri()), position=dict(line=1, character=3)))
    replies = lsp_replies(main, good, hover_mid(3), changed(wrong), hover_mid(4), changed(good))
    batches = [msg["params"]["diagnostics"] for msg in replies
               if msg.get("method") == "textDocument/publishDiagnostics"]
    assert len(batches) == 3 and batches[0] == batches[2] == [], batches
    assert [d["code"] for d in batches[1]] == ["DL3002"], batches
    results = {m["id"]: m["result"] for m in replies if "result" in m}
    for i, name in [(3, "b"), (4, "a")]:
        assert f"result borrows from {name}" in results[i]["contents"]["value"], results

    source = 'fn main() -> i32 { let x = "я🌍"; return 0i32?; }'
    main.write_text(source)
    diag = check(main, ok=False)[0][0]
    assert diag["end_column"] == diag["column"] + 1 and "try expr" in diag["suggestions"]
    assert diag["column"] == len(source.split("?")[0].encode()) + 1 and diag["line"] == 1
    diagnostic = lsp_diagnostic(main, source)
    start = len(source.split("?")[0].encode("utf-16-le")) // 2
    assert diagnostic["range"]["start"] == dict(line=0, character=start), diagnostic
    assert diagnostic["code"] == diag["code"]

    source = 'fn pick(b: bool) -> bool { return b; }\nfn f() -> u32 { let s = "я🌍"; return pick(\n    false); }'
    main.write_text(source)
    diag = check(main, ok=False)[0][0]
    prefix = source.splitlines()[1].split("pick(")[0]
    assert (diag["line"], diag["column"], diag["end_line"], diag["end_column"]) == (
        2, len(prefix.encode()) + 1, 3, 11), diag
    diagnostic = lsp_diagnostic(main, source)
    assert diagnostic["range"] == dict(start=dict(line=1, character=len(prefix.encode("utf-16-le")) // 2),
                                       end=dict(line=2, character=10)), diagnostic
    assert diagnostic["data"] == dict(actual="bool", expected="u32"), diagnostic

    child = folder / "child.derp"
    child.write_text("pub fn convert[T](x: T) -> u32 {\n    return x;\n}\n")
    main.write_text("import child.{convert};\nfn value() -> u32 {\n    return convert::[bool](true);\n}\n")
    errors, _ = check(main, ok=False)
    assert len(errors) == 1 and errors[0]["file"] == str(child) and errors[0]["line"] == 2, errors
    assert (errors[0]["column"], errors[0]["end_column"]) == (12, 13), errors
    assert errors[0]["expected"] == "u32" and errors[0]["actual"] == "bool", errors
    assert errors[0]["related"] == [dict(role="instantiation", file=str(main),
                                          line=3, name="convert__fn_bool")], errors
    assert check(main, "--modular", "--target-dir", folder / "body", ok=False)[0] == errors
    diagnostic = lsp_diagnostic(main, main.read_text())
    assert diagnostic["range"]["start"]["line"] == 2, diagnostic
    related = diagnostic["relatedInformation"][0]["location"]
    assert related["uri"] == child.as_uri() and related["range"]["start"]["line"] == 1, related
    assert related["range"] == dict(start=dict(line=1, character=11), end=dict(line=1, character=12))
    prefix = '    let s = "猫🌍"; return '
    child.write_text("pub fn convert[T](x: T) -> u32 {\n" + prefix + "x;\n}\n")
    diagnostic = lsp_diagnostic(main, main.read_text())
    related = diagnostic["relatedInformation"][0]["location"]
    units = len(prefix.encode("utf-16-le")) // 2
    assert related["range"] == dict(start=dict(line=1, character=units),
                                    end=dict(line=1, character=units+1)), related
    child.write_text("pub fn convert[T](x: T) -> u32 {\n    return x;\n}\n")
    main.write_text(main.read_text().replace("bool](true)", "u32](1u32)"))
    info = json.loads(subprocess.check_output([derp, "inspect", main, "--line", "2", "--column", "5"]))
    assert info["direct_calls"][0]["origins"][0]["line"] == 3, info
    c_src = folder / "unit.c"
    subprocess.run([derp, "emit-c", main, "-o", c_src], check=True)
    assert f'#line 1 "{child}"' in c_src.read_text()
    # Clang must report the original line on the second instruction too.
    generated = c_src.read_text()
    where = generated.index(f'#line 1 "{child}"')
    broken = generated[:where] + generated[where:].replace("return _m_0;", "return missing_in_template;", 1)
    proc = subprocess.run(["clang", "-std=c23", "-fsyntax-only", "-x", "c", "-"], input=broken,
                          capture_output=True, text=True, timeout=15)
    assert proc.returncode and f"{child}:2:" in proc.stderr and "missing_in_template" in proc.stderr, proc.stderr
    main.write_text("""fn convert[T](x: T) -> u32 {
    return x;
}
fn nested[T](x: T) -> u32 {
    return convert::[T](x);
}
fn value() -> u32 {
    return nested::[bool](true);
}
""")
    diag = check(main, ok=False)[0][0]
    assert diag["line"] == 2 and [s["line"] for s in diag["related"]] == [5, 8], diag
    generator = folder / "generator.derp"
    generator.write_text("""pub comptime impl[T] Size {
    pub fn size(self) -> u32 {
        var total = 0u32;
        comptime for f in fields_of[T]() {
            total = field(self, f);
        }
        return total;
    }
}
""")
    main.write_text("""@derive(generator.Size)
struct Pair {
    good: u32,
    bad: bool,
}
fn value() -> u32 {
    return Pair { good: 1u32, bad: true }.size();
}
""")
    errors, _ = check(main, ok=False)
    assert len(errors) == 1 and errors[0]["file"] == str(generator) and errors[0]["line"] == 5, errors
    assert errors[0]["related"] == [
        dict(role="field", file=str(main), line=4, name="bad"),
        dict(role="derive", file=str(main), line=1, name="size"),
    ], errors
    diagnostic = lsp_diagnostic(main, main.read_text())
    assert diagnostic["range"]["start"]["line"] == 3, diagnostic
    assert [(r["message"], r["location"]["range"]["start"]["line"]) for r in
            diagnostic["relatedInformation"]] == [("definition", 4), ("derive", 0)], diagnostic
    errors, _ = check(root / "tests/fail/wire_overlap_derive.derp", ok=False)
    assert len(errors) == 1 and errors[0]["code"] == "DL2008", errors
    assert [(r["role"], r["line"]) for r in errors[0]["related"]] == [
        ("field", 6), ("field", 7), ("derive", 2)], errors

    budget = check(root / "tests/fail/expansion_budget.derp", ok=False)[0]
    assert len(budget) == 1 and "expansion exceeds" in budget[0]["message"], budget
    _, trace = check(root / "tests/pass/wire_cached.derp", "--stats")
    for phase in ("lower", "cache", "linearity", "borrows", "escape", "origins"):
        assert re.search(rf"\[derp phase\] mir_{phase}=\d+ns", trace), trace
    assert re.search(r"\[derp comptime\] hits=[1-9]\d* misses=[1-9]", trace), trace

# A cross-module call must see the same CLI state and the same mutable static.
# The same-length body edit changes the exit code in exactly one object.
with tempfile.TemporaryDirectory() as temp:
    folder = Path(temp)
    main = folder / "main.derp"
    child = folder / "child.derp"
    main.write_text("""import child.{step};
fn main() -> i32 {
    let a = step();
    return a + step();
}
""")
    template = """static COUNT: AtomicU32 = AtomicU32.new(0u32);
pub fn step() -> i32 {
    let n = COUNT.fetch_add(1u32, Ordering.Relaxed);
    return (n as i32) + (arg_count() as i32) + VALUE;
}
"""
    child.write_text(template.replace("VALUE", "2i32"))

    def compile_and_run(cache, extra=()):
        exe = folder / "program"
        args = [derp, "build", main, "--stats", "-o", exe, *extra]
        if cache:
            args.extend(["--modular", "--target-dir", folder / cache])
        result = subprocess.run(args, capture_output=True, text=True)
        assert not result.returncode, result.stderr
        run = subprocess.run([exe, "one"], capture_output=True)
        m = re.search(r"units=(\d+) hits=(\d+)", result.stderr)
        return run.returncode, tuple(map(int, m.groups())) if m else None

    assert compile_and_run("objects") == (9, (2, 0))
    assert compile_and_run("objects") == (9, (2, 2))
    child.write_text(template.replace("VALUE", "3i32"))
    assert compile_and_run("objects") == (11, (2, 1))
    assert compile_and_run("clean") == (11, (2, 0))
    assert compile_and_run(None) == (11, None)
    assert compile_and_run("objects", ["--release"]) == (11, (2, 0))
    hdr = folder / "platform.h"
    hdr.write_text("#define TEST_VERSION 1\n")
    flags = ["--cflag", "-include", "--cflag", hdr]
    assert compile_and_run("objects", flags) == (11, (2, 0))
    assert compile_and_run("objects", flags) == (11, (2, 2))
    hdr.write_text("#define TEST_VERSION 2\n")
    assert compile_and_run("objects", flags) == (11, (2, 0))
    (folder / "derp.toml").write_text('[package]\nentry="main.derp"\n[build]\nmodular=true\n')
    assert compile_and_run(None, ["--target-dir", folder / "manifest"]) == (11, (2, 0))
    assert compile_and_run(None, ["--single-unit"]) == (11, None)
    broken = folder / "broken"
    result = subprocess.run([derp, "build", main, "--modular", "--target-dir", broken,
                             "--cflag", "-fderp-invalid-option", "-o", folder / "failed"],
                            capture_output=True, text=True)
    assert result.returncode and "derp-invalid-option" in result.stderr, result.stderr
    assert not list(broken.glob("*.tmp")) and not list(broken.glob("*.c"))
    assert not list(broken.glob("*.o")) and not (folder / "failed").exists()


with tempfile.TemporaryDirectory() as work:
    source = Path(work) / "progress.derp"
    for branches in (1, 2, 4, 8):
        arms = "".join(f"        if n == {i}u32 {{ continue; }}\n" for i in range(1, branches))
        code = f"""pub fn progress(n: u32) {{
    var left = n;
    while left > 0u32 decreases(left) {{
        left -= 1u32;
{arms}    }}
}}
"""
        source.write_text(code)
        records = [json.loads(row) for row in subprocess.check_output(
            [derp, "verify", "--json", source], timeout=15).splitlines()]
        steps = [r for r in records if r.get("check") == "decrease"]
        assert len(steps) == branches and all(r["status"] == "proved" for r in steps), records
    formatted = subprocess.check_output([derp, "fmt", source], text=True)
    assert formatted == code, formatted
    pos = dict(line=2, character=code.splitlines()[2].index("(left)") + 1)
    replies = lsp_replies(source, code, dict(id=3, method="textDocument/definition",
        params=dict(textDocument=dict(uri=source.as_uri()), position=pos)))
    definition = next(m["result"] for m in replies if m.get("id") == 3)
    assert definition["range"]["start"]["line"] == 1, definition
    bad = subprocess.run([derp, "verify", "--json", root / "tests/verify_fail/decreases_defer.derp"],
                         capture_output=True, timeout=15)
    step, = [r for r in map(json.loads, bad.stdout.splitlines()) if r.get("check") == "decrease"]
    assert bad.returncode == 1 and step["line"] == 7 and step["measure_line"] == 4, step
    assert re.search(r"previous = (\d+), next = \1\b", step["counterexample"]), step

    source.write_text("fn walk(n: u32) { while (n > 0u32)invariant(true)decreases(n){ break; } }\n")
    formatted = subprocess.check_output([derp, "fmt", source], text=True)
    assert ") invariant(true) decreases(n) {" in formatted, formatted
    source.write_text(formatted)
    subprocess.run([derp, "fmt", "--check", source], check=True)

    # Inject a real allocation failure at the StrBuf write, outside the compiler.
    source.write_text("""import std.mem.{MemErr};
import std.str.{StrBuf};
import std.url.{percent_decode};
pub fn main() -> i32 can(Alloc) {
    var out = StrBuf.new();
    defer (move out).free();
    return match percent_decode("%41", inout out) {
        Err(MemErr.OutOfMemory) => 0i32,
        _ => 1i32,
    };
}
""")
    obj = source.with_suffix(".o")
    exe = source.with_suffix(".out")
    subprocess.run([derp, "build", "--obj", source, "-o", obj], check=True, timeout=30)
    subprocess.run(["clang", "-Wl,--wrap=realloc", obj, "-x", "c", "-", "-lm", "-o", exe],
                   input=b"#include <stddef.h>\nvoid *__wrap_realloc(void *ptr, size_t n) { return NULL; }\n",
                   check=True, timeout=15)
    subprocess.run([exe], check=True, timeout=5)

print("CLI contract passed")
