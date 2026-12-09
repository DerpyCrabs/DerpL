//! Comprehensive soundness audit & seeded deterministic grammar fuzzer for DerpLang.
//!
//! Covers three verification pillars:
//! 1. No-panic parser & checker fuzzing (1,000+ deterministic seeded `.derp` programs +
//!    200 in-process `derp_check::check_modules` AST fuzz cases).
//! 2. Adversarial soundness oracle (48+ distinct MUST-REJECT attack vectors across
//!    linearity, borrow/aliasing, second-class views, capabilities, exhaustiveness, bitfields).
//! 3. End-to-end C23 + Clang ASan/UBSan oracle (56 deterministic valid generated programs
//!    compiled and executed via `derp test --sanitize`).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

use derp_ast::*;
use derp_check::check_modules;
use derp_diag::{FileId, Span};

// ============================================================================
// Deterministic PRNG (SplitMix64) & Test Harness Utilities
// ============================================================================

#[derive(Clone)]
struct Rng {
    state: u64,
}

impl Rng {
    fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn range(&mut self, n: usize) -> usize {
        if n == 0 {
            0
        } else {
            (self.next_u64() as usize) % n
        }
    }

    fn gen_bool(&mut self, numerator: usize, denominator: usize) -> bool {
        self.range(denominator) < numerator
    }

    fn pick<'a, T>(&mut self, slice: &'a [T]) -> &'a T {
        &slice[self.range(slice.len())]
    }
}

fn derp_bin() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let workspace_root = manifest_dir
        .parent()
        .and_then(Path::parent)
        .expect("workspace root");
    let release = workspace_root.join("target/release/derp");
    if release.exists() {
        return release;
    }
    let debug = workspace_root.join("target/debug/derp");
    if debug.exists() {
        return debug;
    }
    panic!(
        "Could not find compiled `derp` binary at {} or {}",
        release.display(),
        debug.display()
    );
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(tag: &str) -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("derp_soundness_{}_{}_{}", tag, pid, id));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn write(&self, name: &str, content: &str) -> PathBuf {
        let p = self.path.join(name);
        fs::write(&p, content).expect("write temp derp file");
        p
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[derive(Debug)]
struct CheckOutcome {
    ok: bool,
    panicked: bool,
    exit_code: Option<i32>,
    codes: Vec<String>,
    stdout: String,
    stderr: String,
}

fn extract_diag_codes(json: &str) -> Vec<String> {
    // Lightweight parser for `"code":"DLxxxx"` in `derp check --json` output.
    let mut codes = Vec::new();
    let needle = "\"code\":\"";
    let mut rest = json;
    while let Some(idx) = rest.find(needle) {
        let after = &rest[idx + needle.len()..];
        if let Some(end) = after.find('"') {
            codes.push(after[..end].to_string());
            rest = &after[end + 1..];
        } else {
            break;
        }
    }
    codes
}

fn run_derp_check(bin: &Path, dir: &TempDir, filename: &str, src: &str) -> CheckOutcome {
    let file = dir.write(filename, src);
    let output = Command::new(bin)
        .arg("check")
        .arg(&file)
        .arg("--json")
        .output()
        .expect("spawn derp check");

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let exit_code = output.status.code();

    let panicked = exit_code.is_none()
        || !matches!(exit_code, Some(0) | Some(1))
        || stderr.contains("panicked at")
        || stderr.contains("fatal runtime error")
        || stderr.contains("stack overflow")
        || stdout.contains("panicked at");

    let codes = extract_diag_codes(&stdout);
    let ok = exit_code == Some(0) && !panicked;

    CheckOutcome {
        ok,
        panicked,
        exit_code,
        codes,
        stdout,
        stderr,
    }
}

#[derive(Debug)]
struct SanitizeOutcome {
    ok: bool,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    has_warning: bool,
    has_sanitizer_error: bool,
}

fn run_derp_test_sanitize(bin: &Path, dir: &TempDir, filename: &str, src: &str) -> SanitizeOutcome {
    let file = dir.write(filename, src);
    let output = Command::new(bin)
        .arg("test")
        .arg(&file)
        .arg("--sanitize")
        .output()
        .expect("spawn derp test --sanitize");

    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    let exit_code = output.status.code();
    let combined = format!("{}\n{}", stdout, stderr);

    let has_warning = stderr.contains("warning:") || stdout.contains("warning:");
    let has_sanitizer_error = combined.contains("AddressSanitizer")
        || combined.contains("UndefinedBehaviorSanitizer")
        || combined.contains("runtime error:")
        || combined.contains("SUMMARY: AddressSanitizer")
        || combined.contains("SUMMARY: UndefinedBehaviorSanitizer")
        || combined.contains("panicked at");

    let ok = exit_code == Some(0) && !has_warning && !has_sanitizer_error;

    SanitizeOutcome {
        ok,
        exit_code,
        stdout,
        stderr,
        has_warning,
        has_sanitizer_error,
    }
}

fn worker_count() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4)
}

// ============================================================================
// PART 1A: Token-Soup & Syntax-Mutated Fuzzing (500 deterministic cases)
// ============================================================================

const TOKENS: &[&str] = &[
    "fn", "pub", "struct", "linear", "enum", "bitfield", "distinct", "type", "impl", "const",
    "static", "import", "let", "var", "inout", "own", "move", "if", "else", "while", "for", "in",
    "loop", "match", "break", "continue", "return", "defer", "errdefer", "try", "trust", "can",
    "cap", "as", "asm", "true", "false", "u8", "u16", "u32", "u64", "usize", "i32", "i64", "bool",
    "f32", "f64", "Slice", "MutSlice", "Option", "Result", "Some", "None", "Ok", "Err", "AtomicU32",
    "AtomicU64", "AtomicBool", "Ordering", "Alloc", "Block", "IrqUnsafe", "Mmio", "Panic",
    "RawPtr", "Asm", "Transmute", "Ffi", "@repr(C)", "@packed", "@align(16)", "@irq_handler",
    "@test", "@extern(\"C\")", "@export(\"C\")", "x", "y", "z", "a", "b", "T", "E", "N", "Tok",
    "0", "1", "42u64", "0xff", "0b1010", "\"hello\"", "'a'", "(", ")", "{", "}", "[", "]", ";",
    ":", ",", ".", "..", "->", "=>", "=", "==", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/",
    "%", "+%", "-%", "*%", "&", "|", "^", "<<", ">>", "!", "_", "*", "*mut",
];

const SEED_CORPUS: &[&str] = &[
    r#"
linear struct Tok { id: u64 }
fn drop_tok(own t: Tok) { let Tok { id: _ } = move t; }
fn f(c: bool) -> Result[u64, u32] {
    let t = Tok { id: 1 };
    errdefer drop_tok(move t);
    if c { return Err(1); }
    drop_tok(move t);
    return Ok(42);
}
"#,
    r#"
@packed
@align(8)
struct Pair { a: u32, b: u64 }
bitfield Flags(u32) { en: 0, mode: 1..4, tag: 8..16 }
fn apply[T, cap E](x: T, f: fn(T) -> T can(E)) -> T can(E) { return f(x); }
"#,
    r#"
linear enum Res { One(Tok), Two(u64) }
linear struct Tok { v: u32 }
fn main_fn() {
    var p = (Tok { v: 1 }, 2u64);
    let (t, n) = move p;
    let Tok { v } = move t;
    let _ = v + (n as u32);
}
"#,
    r#"
static G: AtomicU64 = AtomicU64.new(0);
@irq_handler
fn isr() can(Mmio) {
    trust(RawPtr) {
        let p = 0x1000usize as *mut u32;
        volatile_write_u32(p, 1);
    }
}
"#,
];

fn gen_token_soup(rng: &mut Rng, idx: usize) -> String {
    match idx % 5 {
        // Pure random token soup
        0 => {
            let len = 5 + rng.range(80);
            let mut s = String::new();
            for _ in 0..len {
                s.push_str(rng.pick(TOKENS));
                s.push(if rng.gen_bool(1, 7) { '\n' } else { ' ' });
            }
            s
        }
        // Mutated seed corpus (delete/swap/insert tokens)
        1 => {
            let base = *rng.pick(SEED_CORPUS);
            let mut parts: Vec<&str> = base.split_whitespace().collect();
            let mutations = 1 + rng.range(12);
            for _ in 0..mutations {
                if parts.is_empty() {
                    break;
                }
                match rng.range(4) {
                    0 => {
                        let i = rng.range(parts.len());
                        parts.remove(i);
                    }
                    1 => {
                        let i = rng.range(parts.len());
                        parts.insert(i, rng.pick(TOKENS));
                    }
                    2 => {
                        let i = rng.range(parts.len());
                        let j = rng.range(parts.len());
                        parts.swap(i, j);
                    }
                    _ => {
                        let i = rng.range(parts.len());
                        parts[i] = rng.pick(TOKENS);
                    }
                }
            }
            parts.join(" ")
        }
        // Truncated seed corpus at arbitrary char boundary
        2 => {
            let base = *rng.pick(SEED_CORPUS);
            let cut = rng.range(base.len().max(1));
            base[..cut].to_string()
        }
        // Pathological delimiter / comment / string edge cases
        3 => {
            let depth = 1 + rng.range(24);
            let mut s = String::from("fn f() {\n");
            let opens = ["(", "{", "[", "/* "];
            let closes = [")", "}", "]", " */"];
            let mut stack = Vec::new();
            for _ in 0..depth {
                let k = rng.range(opens.len());
                s.push_str(opens[k]);
                s.push_str(rng.pick(TOKENS));
                s.push(' ');
                if rng.gen_bool(3, 4) {
                    stack.push(closes[k]);
                }
            }
            while let Some(c) = stack.pop() {
                s.push_str(c);
            }
            s.push_str("\n}\n");
            s
        }
        // Raw byte / weird literal edge cases
        _ => {
            let weird = [
                "fn f() { let x = 99999999999999999999999999999999999999999u64; }",
                "fn f() { let x = 0x; let y = 0b; let z = \"unterminated",
                "fn f() { /* nested /* block /* comment */ still open }",
                "bitfield B(u8) { a: 0..999999, b: 999..0, c: 255 }",
                "struct Rec { r: Rec }",
                "linear struct LinRec { a: Option[LinRec] }",
                "fn f[T, T](x: T) -> T { return x; }",
                "fn f[const N: usize](a: [u8; N]) -> [u8; 0] { return a; }",
                "fn f() { match (1, 2, 3) { (1, _, _) => {}, } }",
                "fn f() { let (a, (b, (c, d))) = (1, (2, (3, 4))); }",
                "fn f() { defer defer errdefer return; }",
                "fn f() { trust(RawPtr, Alloc, UnknownCap) { asm(\"\", in(1), out(x)); } }",
            ];
            let mut s = String::from(*rng.pick(&weird));
            if rng.gen_bool(1, 2) {
                s.push('\n');
                s.push_str(rng.pick(&weird));
            }
            s
        }
    }
}

#[test]
fn fuzz_token_soup_no_panic() {
    let bin = derp_bin();
    let dir = TempDir::new("token_soup");
    let mut rng = Rng::new(0xDEAD_BEEF_CAFE_0001);

    let cases: Vec<(usize, String)> = (0..500)
        .map(|i| (i, gen_token_soup(&mut rng, i)))
        .collect();

    let threads = worker_count();
    let chunk_size = (cases.len() + threads - 1) / threads;
    let panics: Vec<(usize, String, CheckOutcome)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in cases.chunks(chunk_size) {
            let bin = &bin;
            let dir = &dir;
            handles.push(s.spawn(move || {
                let mut local_panics = Vec::new();
                for (i, src) in chunk {
                    let res = run_derp_check(bin, dir, &format!("soup_{}.derp", i), src);
                    if res.panicked {
                        local_panics.push((*i, src.clone(), res));
                    }
                }
                local_panics
            }));
        }
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect()
    });

    if !panics.is_empty() {
        let mut msg = format!("Token-soup fuzzing triggered {} panic(s):\n", panics.len());
        for (i, src, res) in panics.iter().take(5) {
            msg.push_str(&format!(
                "\n--- Case #{} (exit={:?}) ---\nSOURCE:\n{}\nSTDERR:\n{}\n",
                i, res.exit_code, src, res.stderr
            ));
        }
        panic!("{}", msg);
    }
}

// ============================================================================
// PART 1B: Well-Structured Grammar-Generated Fuzzing (500 deterministic cases)
// ============================================================================

fn gen_structured_program(rng: &mut Rng, idx: usize) -> String {
    let mut out = String::new();

    // Shared preamble with rich types
    out.push_str("linear struct Tok { id: u64 }\n");
    out.push_str("linear struct OuterTok { inner: Tok, tag: u32 }\n");
    out.push_str("linear enum TokChoice { One(Tok), Empty }\n");
    out.push_str("@packed\n@align(8)\nstruct Pair { a: u64, b: u64 }\n");
    out.push_str("bitfield Reg(u32) { en: 0, mode: 1..4, val: 8..16 }\n");
    out.push_str("static COUNTER: AtomicU64 = AtomicU64.new(0);\n");
    out.push_str("fn drop_tok(own t: Tok) { let Tok { id: _ } = move t; }\n");
    out.push_str("fn drop_outer(own o: OuterTok) { let OuterTok { inner, tag: _ } = move o; drop_tok(move inner); }\n");
    out.push_str("fn drop_choice(own c: TokChoice) {\n");
    out.push_str("    match move c {\n");
    out.push_str("        TokChoice.One(t) => { drop_tok(move t); },\n");
    out.push_str("        TokChoice.Empty => {},\n");
    out.push_str("    }\n");
    out.push_str("}\n");
    out.push_str("fn bump(inout x: u64, inout y: u64) { x = x + 1; y = y + 2; }\n");
    out.push_str("fn apply_cap[T, cap E](x: T, f: fn(T) -> T can(E)) -> T can(E) { return f(x); }\n");
    out.push_str("fn pure_inc(x: u64) -> u64 { return x + 1; }\n");
    out.push_str("fn alloc_fn() can(Alloc) {}\n");
    out.push_str("fn may_fail(flag: bool) -> Result[u64, u32] { if flag { return Err(1); } return Ok(7); }\n");

    // Optional @irq_handler
    if rng.gen_bool(1, 3) {
        let irq_cap = *rng.pick(&["", "can(Mmio)", "can(Alloc)", "can(Block)", "can(RawPtr)"]);
        out.push_str(&format!("@irq_handler\nfn isr_{}() {} {{\n", idx, irq_cap));
        if rng.gen_bool(1, 2) {
            out.push_str("    trust(RawPtr) { let p = 0x1000usize as *mut u32; let _ = ptr_is_null(p); }\n");
        }
        if rng.gen_bool(1, 4) {
            out.push_str("    alloc_fn();\n");
        }
        out.push_str("}\n");
    }

    // Main fuzz function with randomly composed features
    let fn_caps = *rng.pick(&[
        "",
        "can(Panic)",
        "can(Alloc, Panic)",
        "can(RawPtr, Panic)",
        "can(Mmio, RawPtr, Panic)",
    ]);
    let returns_result = rng.gen_bool(1, 2);
    if returns_result {
        out.push_str(&format!(
            "fn fuzz_{}(cond: bool, n: u64) -> Result[u64, u32] {} {{\n",
            idx, fn_caps
        ));
    } else {
        out.push_str(&format!(
            "fn fuzz_{}(cond: bool, n: u64) -> u64 {} {{\n",
            idx, fn_caps
        ));
    }

    out.push_str("    var acc: u64 = n;\n");
    out.push_str("    var pair = Pair { a: 1, b: 2 };\n");
    out.push_str("    var reg = Reg.zero();\n");

    let num_blocks = 2 + rng.range(5);
    for b in 0..num_blocks {
        match rng.range(10) {
            // 0: Linear struct + defer or errdefer + try
            0 => {
                out.push_str(&format!("    let t_{} = Tok {{ id: acc }};\n", b));
                match rng.range(4) {
                    0 => {
                        out.push_str(&format!("    defer drop_tok(move t_{});\n", b));
                    }
                    1 if returns_result => {
                        out.push_str(&format!("    errdefer drop_tok(move t_{});\n", b));
                        out.push_str("    let v = try may_fail(cond);\n");
                        out.push_str("    acc = acc + v;\n");
                        if rng.gen_bool(3, 4) {
                            out.push_str(&format!("    drop_tok(move t_{});\n", b));
                        }
                    }
                    2 => {
                        out.push_str(&format!(
                            "    if cond {{ drop_tok(move t_{}); }} else {{ drop_tok(move t_{}); }}\n",
                            b, b
                        ));
                    }
                    _ => {
                        // Occasionally omit consumption or double-move to stress error paths
                        if rng.gen_bool(1, 2) {
                            out.push_str(&format!("    drop_tok(move t_{});\n", b));
                        }
                    }
                }
            }
            // 1: Tuple containing linear value + destructuring
            1 => {
                out.push_str(&format!(
                    "    let tup_{} = (Tok {{ id: 10 }}, acc + 1);\n",
                    b
                ));
                if rng.gen_bool(2, 3) {
                    out.push_str(&format!(
                        "    let (tk_{}, num_{}) = move tup_{};\n    drop_tok(move tk_{});\n    acc = acc + num_{};\n",
                        b, b, b, b, b
                    ));
                } else {
                    out.push_str(&format!("    let (_, num_{}) = move tup_{};\n    acc = acc + num_{};\n", b, b, b));
                }
            }
            // 2: Option[Tok] / Result[Tok, u32] + match
            2 => {
                if rng.gen_bool(1, 2) {
                    out.push_str(&format!(
                        "    let opt_{}: Option[Tok] = if cond {{ Some(Tok {{ id: 3 }}) }} else {{ None }};\n",
                        b
                    ));
                    out.push_str(&format!(
                        "    match move opt_{} {{ Some(x) => {{ drop_tok(move x); }}, None => {{}} }}\n",
                        b
                    ));
                } else {
                    out.push_str(&format!(
                        "    let res_{}: Result[Tok, u32] = if cond {{ Ok(Tok {{ id: 4 }}) }} else {{ Err(9) }};\n",
                        b
                    ));
                    out.push_str(&format!(
                        "    match move res_{} {{ Ok(x) => {{ drop_tok(move x); }}, Err(e) => {{ acc = acc + (e as u64); }} }}\n",
                        b
                    ));
                }
            }
            // 3: Nested linear struct / linear enum
            3 => {
                out.push_str(&format!(
                    "    let o_{} = OuterTok {{ inner: Tok {{ id: 5 }}, tag: 1 }};\n",
                    b
                ));
                out.push_str(&format!("    drop_outer(move o_{});\n", b));
                out.push_str(&format!(
                    "    let ch_{} = TokChoice.One(Tok {{ id: 6 }});\n",
                    b
                ));
                out.push_str(&format!("    drop_choice(move ch_{});\n", b));
            }
            // 4: Loops (while / for / loop) with break, continue, linear inside
            4 => {
                match rng.range(3) {
                    0 => {
                        out.push_str(&format!("    var i_{}: u64 = 0;\n", b));
                        out.push_str(&format!("    while i_{} < 3 {{\n", b));
                        out.push_str(&format!("        let lt_{} = Tok {{ id: i_{} }};\n", b, b));
                        out.push_str(&format!("        i_{} = i_{} + 1;\n", b, b));
                        if rng.gen_bool(1, 2) {
                            out.push_str(&format!("        drop_tok(move lt_{});\n", b));
                            out.push_str("        if cond { continue; }\n");
                        } else {
                            out.push_str(&format!("        defer drop_tok(move lt_{});\n", b));
                            out.push_str("        if cond { break; }\n");
                        }
                        out.push_str("    }\n");
                    }
                    1 => {
                        out.push_str(&format!("    for k_{} in 0usize..4usize {{\n", b));
                        out.push_str(&format!("        acc = acc + (k_{} as u64);\n", b));
                        out.push_str(&format!("        if k_{} == 2usize {{ break; }}\n", b));
                        out.push_str("    }\n");
                    }
                    _ => {
                        out.push_str("    loop {\n");
                        out.push_str("        acc = acc + 1;\n");
                        out.push_str("        break;\n");
                        out.push_str("    }\n");
                    }
                }
            }
            // 5: Lexical inout borrows + disjoint vs overlapping borrows
            5 => {
                out.push_str("    {\n");
                out.push_str(&format!("        let p_{} = inout pair.a;\n", b));
                out.push_str(&format!("        p_{} = p_{} + 1;\n", b, b));
                if rng.gen_bool(1, 4) {
                    // Intentional locked-root access in some fuzz cases
                    out.push_str("        acc = acc + pair.b;\n");
                }
                out.push_str("    }\n");
                if rng.gen_bool(3, 4) {
                    out.push_str("    bump(inout pair.a, inout pair.b);\n");
                } else {
                    out.push_str("    bump(inout pair.a, inout pair.a);\n");
                }
            }
            // 6: Bitfield + atomics
            6 => {
                out.push_str("    reg.set_en(true);\n");
                out.push_str("    reg.set_mode(5);\n");
                out.push_str("    let r2 = reg.with_val(12);\n");
                out.push_str("    acc = acc + (r2.raw() as u64);\n");
                out.push_str("    let _old = COUNTER.fetch_add(1, Ordering.Relaxed);\n");
                out.push_str("    atomic_fence(Ordering.SeqCst);\n");
            }
            // 7: Capability-polymorphic generics & function pointers
            7 => {
                out.push_str("    acc = apply_cap[u64](acc, pure_inc);\n");
                if rng.gen_bool(1, 3) {
                    out.push_str("    let fp: fn(u64) -> u64 can(Alloc) = pure_inc;\n");
                    out.push_str("    acc = fp(acc);\n");
                }
            }
            // 8: Trust blocks & pointer intrinsics
            8 => {
                let tcap = *rng.pick(&["RawPtr", "Asm", "Alloc", "Transmute"]);
                out.push_str(&format!("    trust({}) {{\n", tcap));
                out.push_str("        let p = raw_ptr(acc);\n");
                out.push_str("        let q = ptr_add(p, 0usize);\n");
                out.push_str("        if !ptr_is_null(q) { acc = volatile_read(q); }\n");
                out.push_str("    }\n");
            }
            // 9: assert_eq, wrapping/checked ops, slices
            _ => {
                out.push_str("    var buf: [u8; 8] = [1, 2, 3, 4, 5, 6, 7, 8];\n");
                out.push_str("    let sl = as_slice(buf);\n");
                out.push_str("    let v32 = read_u32_le(sl, 0usize);\n");
                out.push_str("    acc = acc +% (v32 as u64);\n");
                out.push_str("    assert_eq(slice_len(sl), 8usize);\n");
            }
        }
    }

    if returns_result {
        out.push_str("    return Ok(acc);\n");
    } else {
        out.push_str("    return acc;\n");
    }
    out.push_str("}\n");
    out
}

#[test]
fn fuzz_structured_grammar_no_panic() {
    let bin = derp_bin();
    let dir = TempDir::new("structured_fuzz");
    let mut rng = Rng::new(0x500D_1E55_F022_0002);

    let cases: Vec<(usize, String)> = (0..500)
        .map(|i| (i, gen_structured_program(&mut rng, i)))
        .collect();

    let threads = worker_count();
    let chunk_size = (cases.len() + threads - 1) / threads;
    let panics: Vec<(usize, String, CheckOutcome)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in cases.chunks(chunk_size) {
            let bin = &bin;
            let dir = &dir;
            handles.push(s.spawn(move || {
                let mut local_panics = Vec::new();
                for (i, src) in chunk {
                    let res = run_derp_check(bin, dir, &format!("gram_{}.derp", i), src);
                    if res.panicked {
                        local_panics.push((*i, src.clone(), res));
                    }
                }
                local_panics
            }));
        }
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect()
    });

    if !panics.is_empty() {
        let mut msg = format!(
            "Structured grammar fuzzing triggered {} panic(s):\n",
            panics.len()
        );
        for (i, src, res) in panics.iter().take(5) {
            msg.push_str(&format!(
                "\n--- Case #{} (exit={:?}) ---\nSOURCE:\n{}\nSTDERR:\n{}\n",
                i, res.exit_code, src, res.stderr
            ));
        }
        panic!("{}", msg);
    }
}

// ============================================================================
// PART 1C: Direct In-Process `derp_check::check_modules` AST Fuzzing (200 cases)
// ============================================================================

fn sp() -> Span {
    Span::new(FileId(0), 0, 1)
}

fn id(name: &str) -> Ident {
    Ident::new(name, sp())
}

fn ty_named(name: &str) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Named {
            path: vec![id(name)],
            args: Vec::new(),
        },
        span: sp(),
    }
}

fn gen_ast_expr(rng: &mut Rng, depth: usize, locals: &[&str]) -> Expr {
    if depth == 0 {
        return match rng.range(4) {
            0 => Expr {
                kind: ExprKind::Int {
                    value: rng.range(100) as u128,
                    suffix: Some("u64".into()),
                },
                span: sp(),
            },
            1 => Expr {
                kind: ExprKind::Bool(rng.gen_bool(1, 2)),
                span: sp(),
            },
            2 if !locals.is_empty() => Expr {
                kind: ExprKind::Ident(id(rng.pick(locals))),
                span: sp(),
            },
            _ => Expr {
                kind: ExprKind::Unit,
                span: sp(),
            },
        };
    }
    match rng.range(7) {
        0 => Expr {
            kind: ExprKind::Binary {
                op: *rng.pick(&[
                    BinaryOp::Add,
                    BinaryOp::Sub,
                    BinaryOp::Eq,
                    BinaryOp::Lt,
                    BinaryOp::And,
                    BinaryOp::BitXor,
                ]),
                lhs: Box::new(gen_ast_expr(rng, depth - 1, locals)),
                rhs: Box::new(gen_ast_expr(rng, depth - 1, locals)),
            },
            span: sp(),
        },
        1 => Expr {
            kind: ExprKind::TupleLit(vec![
                gen_ast_expr(rng, depth - 1, locals),
                gen_ast_expr(rng, depth - 1, locals),
            ]),
            span: sp(),
        },
        2 => Expr {
            kind: ExprKind::Move(Box::new(gen_ast_expr(rng, depth - 1, locals))),
            span: sp(),
        },
        3 => Expr {
            kind: ExprKind::Try {
                expr: Box::new(gen_ast_expr(rng, depth - 1, locals)),
                else_handler: None,
            },
            span: sp(),
        },
        4 => Expr {
            kind: ExprKind::StructLit {
                path: vec![id("Tok")],
                generic_args: Vec::new(),
                fields: vec![(id("id"), gen_ast_expr(rng, depth - 1, locals))],
            },
            span: sp(),
        },
        5 => Expr {
            kind: ExprKind::Call {
                callee: Box::new(Expr {
                    kind: ExprKind::Ident(id(*rng.pick(&["drop_tok", "helper", "unknown_fn"]))),
                    span: sp(),
                }),
                args: vec![CallArg {
                    mode: *rng.pick(&[CallArgMode::Read, CallArgMode::Inout, CallArgMode::Move]),
                    expr: gen_ast_expr(rng, depth - 1, locals),
                    span: sp(),
                }],
            },
            span: sp(),
        },
        _ => gen_ast_expr(rng, 0, locals),
    }
}

fn gen_ast_module(rng: &mut Rng) -> Module {
    let mut items = Vec::new();
    items.push(Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Struct(StructItem {
            is_linear: true,
            name: id("Tok"),
            generics: Vec::new(),
            fields: vec![StructField {
                attrs: vec![],
                is_pub: true,
                name: id("id"),
                ty: ty_named("u64"),
                span: sp(),
            }],
        }),
        span: sp(),
    });
    items.push(Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("drop_tok"),
            generics: Vec::new(),
            params: vec![Param {
                mode: ParamMode::Own,
                name: id("t"),
                ty: Some(ty_named("Tok")),
                span: sp(),
            }],
            is_variadic: false,
            ret: None,
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block {
                stmts: vec![Stmt {
                    kind: StmtKind::Unpack {
                        path: vec![id("Tok")],
                        fields: vec![(id("id"), id("_"))],
                        value: Expr {
                            kind: ExprKind::Move(Box::new(Expr {
                                kind: ExprKind::Ident(id("t")),
                                span: sp(),
                            })),
                            span: sp(),
                        },
                    },
                    span: sp(),
                }],
                span: sp(),
            }),
        }),
        span: sp(),
    });

    let local_names = ["a", "b", "c", "t"];
    let mut stmts = Vec::new();
    let n_stmts = 2 + rng.range(8);
    for i in 0..n_stmts {
        let name = local_names[i % local_names.len()];
        let st = match rng.range(7) {
            0 => StmtKind::Let {
                name: id(name),
                ty: None,
                value: gen_ast_expr(rng, 2, &local_names),
            },
            1 => StmtKind::Var {
                name: id(name),
                ty: None,
                value: gen_ast_expr(rng, 2, &local_names),
            },
            2 => StmtKind::Defer(Box::new(Stmt {
                kind: StmtKind::Expr(gen_ast_expr(rng, 2, &local_names)),
                span: sp(),
            })),
            3 => StmtKind::ErrDefer(Box::new(Stmt {
                kind: StmtKind::Expr(gen_ast_expr(rng, 2, &local_names)),
                span: sp(),
            })),
            4 => StmtKind::If {
                cond: gen_ast_expr(rng, 1, &local_names),
                then_block: Block {
                    stmts: vec![Stmt {
                        kind: StmtKind::Expr(gen_ast_expr(rng, 1, &local_names)),
                        span: sp(),
                    }],
                    span: sp(),
                },
                else_branch: None,
            },
            5 => StmtKind::Return(Some(gen_ast_expr(rng, 1, &local_names))),
            _ => StmtKind::Expr(gen_ast_expr(rng, 2, &local_names)),
        };
        stmts.push(Stmt {
            kind: st,
            span: sp(),
        });
    }

    items.push(Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("helper"),
            generics: Vec::new(),
            params: vec![Param {
                mode: ParamMode::Read,
                name: id("x"),
                ty: Some(ty_named("u64")),
                span: sp(),
            }],
            is_variadic: false,
            ret: Some(ty_named("u64")),
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block { stmts, span: sp() }),
        }),
        span: sp(),
    });

    Module { items, span: sp() }
}

#[test]
fn fuzz_in_process_ast_checker_no_panic() {
    let mut rng = Rng::new(0xA57F_0220_0003);
    for _ in 0..200 {
        let module = gen_ast_module(&mut rng);
        let (_prog, _diags) = check_modules(&[("fuzz_ast", &module)]);
    }
}

// ============================================================================
// PART 2: Adversarial Soundness Oracle (48 MUST-REJECT attack vectors)
// ============================================================================

struct AttackVector {
    name: &'static str,
    expected_codes: &'static [&'static str],
    source: &'static str,
}

const PREAMBLE_LIN: &str = r#"
linear struct Tok { id: u64 }
linear struct Wrap { t: Tok, v: u64 }
linear enum LinEnum { Hold(Tok), Empty }
fn consume(own t: Tok) { let Tok { id: _ } = move t; }
fn make_tok() -> Tok { return Tok { id: 1 }; }
fn fail_u32() -> Result[u64, u32] { return Err(1); }
"#;

fn attack_vectors() -> Vec<AttackVector> {
    vec![
        // --- A. Linear leak attacks ---
        AttackVector {
            name: "01_leak_linear_local",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let t = Tok { id: 1 };
}
"#,
        },
        AttackVector {
            name: "02_leak_linear_in_tuple",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let tup = (Tok { id: 1 }, 42u64);
}
"#,
        },
        AttackVector {
            name: "03_leak_linear_tuple_wildcard",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let tup = (42u64, Tok { id: 1 });
    let (a, _) = move tup;
    let _ = a;
}
"#,
        },
        AttackVector {
            name: "04_leak_linear_struct_unpack_wildcard",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let w = Wrap { t: Tok { id: 1 }, v: 5 };
    let Wrap { t: _, v } = move w;
    let _ = v;
}
"#,
        },
        AttackVector {
            name: "05_leak_linear_in_option",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let o: Option[Tok] = Some(Tok { id: 1 });
}
"#,
        },
        AttackVector {
            name: "06_leak_linear_in_result",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let r: Result[Tok, u32] = Ok(Tok { id: 1 });
}
"#,
        },
        AttackVector {
            name: "07_leak_linear_in_enum",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let e = LinEnum.Hold(Tok { id: 1 });
}
"#,
        },
        AttackVector {
            name: "08_leak_linear_discarded_call_temp",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    make_tok();
}
"#,
        },
        AttackVector {
            name: "09_leak_linear_shadowed",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let x = Tok { id: 1 };
    let x = Tok { id: 2 };
    consume(move x);
}
"#,
        },
        AttackVector {
            name: "10_leak_linear_loop_break",
            expected_codes: &["DL3101"],
            source: r#"
fn bad(c: bool) {
    loop {
        let t = Tok { id: 1 };
        if c { break; }
        consume(move t);
        break;
    }
}
"#,
        },
        AttackVector {
            name: "11_leak_linear_loop_continue",
            expected_codes: &["DL3101"],
            source: r#"
fn bad(c: bool) {
    var i: u64 = 0;
    while i < 2 {
        i = i + 1;
        let t = Tok { id: 1 };
        if c { continue; }
        consume(move t);
    }
}
"#,
        },
        AttackVector {
            name: "12_leak_linear_try_early_return",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() -> Result[u64, u32] {
    let t = Tok { id: 1 };
    let v = try fail_u32();
    consume(move t);
    return Ok(v);
}
"#,
        },
        AttackVector {
            name: "13_leak_linear_if_without_else",
            expected_codes: &["DL3103", "DL3101"],
            source: r#"
fn bad(c: bool) {
    let t = Tok { id: 1 };
    if c {
        consume(move t);
    }
}
"#,
        },
        AttackVector {
            name: "14_leak_linear_match_arm_divergence",
            expected_codes: &["DL3103", "DL3101"],
            source: r#"
fn bad(c: bool) {
    let t = Tok { id: 1 };
    match c {
        true => { consume(move t); },
        false => {},
    }
}
"#,
        },
        AttackVector {
            name: "15_leak_linear_overwrite_before_consume",
            expected_codes: &["DL3102"],
            source: r#"
fn bad() {
    var t = Tok { id: 1 };
    t = Tok { id: 2 };
    consume(move t);
}
"#,
        },
        AttackVector {
            name: "16_leak_linear_only_errdefer_on_ok_return",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() -> Result[u64, u32] {
    let t = Tok { id: 1 };
    errdefer consume(move t);
    return Ok(1);
}
"#,
        },
        AttackVector {
            name: "17_leak_linear_passed_to_nonlinear_generic",
            expected_codes: &["DL3105"],
            source: r#"
fn drop_any[T](own x: T) {}
fn bad() {
    let t = Tok { id: 1 };
    drop_any[Tok](move t);
}
"#,
        },
        // --- B. Double-move / use-after-move attacks ---
        AttackVector {
            name: "18_double_move_linear_sequential",
            expected_codes: &["DL3001", "DL3102"],
            source: r#"
fn bad() {
    let t = Tok { id: 1 };
    let a = move t;
    let b = move t;
    consume(move a);
    consume(move b);
}
"#,
        },
        AttackVector {
            name: "19_double_move_outer_linear_in_loop",
            expected_codes: &["DL3001", "DL3102", "DL3103"],
            source: r#"
fn bad() {
    let t = Tok { id: 1 };
    for i in 0usize..3usize {
        consume(move t);
    }
}
"#,
        },
        AttackVector {
            name: "20_double_move_defer_plus_manual",
            expected_codes: &["DL3102", "DL3001"],
            source: r#"
fn bad() {
    let t = Tok { id: 1 };
    defer consume(move t);
    consume(move t);
}
"#,
        },
        AttackVector {
            name: "21_loop_errdefer_captures_outer_linear",
            expected_codes: &["DL3104"],
            source: r#"
fn bad() -> Result[(), u32] {
    let t = Tok { id: 1 };
    for i in 0usize..2usize {
        errdefer consume(move t);
    }
    consume(move t);
    return Ok(());
}
"#,
        },
        AttackVector {
            name: "22_branch_move_while_errdefer_attached",
            expected_codes: &["DL3103"],
            source: r#"
fn bad(c: bool) -> Result[(), u32] {
    let t = Tok { id: 1 };
    errdefer consume(move t);
    if c {
        consume(move t);
    }
    return Err(1);
}
"#,
        },
        AttackVector {
            name: "23_missing_move_keyword_at_callsite",
            expected_codes: &["DL3004"],
            source: r#"
fn bad() {
    let t = Tok { id: 1 };
    consume(t);
}
"#,
        },
        AttackVector {
            name: "24_double_move_linear_in_while_loop",
            expected_codes: &["DL3001", "DL3102", "DL3103"],
            source: r#"
fn bad(c: bool) {
    let t = Tok { id: 1 };
    while c {
        consume(move t);
    }
}
"#,
        },
        // --- C. Second-class view (Slice / MutSlice) escape attacks ---
        AttackVector {
            name: "25_slice_in_struct",
            expected_codes: &["DL2005"],
            source: r#"
struct BadSlice { s: Slice[u8] }
"#,
        },
        AttackVector {
            name: "26_slice_in_tuple_in_struct",
            expected_codes: &["DL2005"],
            source: r#"
struct BadTupleSlice { t: (Slice[u8], u64) }
"#,
        },
        AttackVector {
            name: "27_mut_slice_in_enum",
            expected_codes: &["DL2005"],
            source: r#"
enum BadEnumSlice { Hold(MutSlice[u8]), None }
"#,
        },
        AttackVector {
            name: "28_slice_in_array_in_struct",
            expected_codes: &["DL2005"],
            source: r#"
struct BadArrSlice { a: [Slice[u8]; 2] }
"#,
        },
        AttackVector {
            name: "29_mut_slice_return_escape",
            expected_codes: &["DL2005"],
            source: r#"
fn bad() -> MutSlice[u8] {
    var a: [u8; 4] = [1, 2, 3, 4];
    return as_mut_slice(inout a);
}
"#,
        },
        AttackVector {
            name: "30_slice_in_tuple_return_escape",
            expected_codes: &["DL2005"],
            source: r#"
fn bad() -> (Slice[u8], u64) {
    let a: [u8; 4] = [1, 2, 3, 4];
    return (as_slice(a), 4);
}
"#,
        },
        // --- D. `inout` aliasing & mutability attacks ---
        AttackVector {
            name: "31_inout_same_var_twice",
            expected_codes: &["DL3002"],
            source: r#"
fn two(inout a: u64, inout b: u64) { a = a + 1; b = b + 1; }
fn bad() {
    var x: u64 = 1;
    two(inout x, inout x);
}
"#,
        },
        AttackVector {
            name: "32_inout_field_and_root",
            expected_codes: &["DL3002"],
            source: r#"
struct S { a: u64, b: u64 }
fn take(inout x: u64, inout s: S) { x = 1; s.b = 2; }
fn bad() {
    var s = S { a: 0, b: 0 };
    take(inout s.a, inout s);
}
"#,
        },
        AttackVector {
            name: "33_inout_and_read_overlap",
            expected_codes: &["DL3002"],
            source: r#"
fn copy_v(inout dst: u64, src: u64) { dst = src; }
fn bad() {
    var x: u64 = 1;
    copy_v(inout x, x);
}
"#,
        },
        AttackVector {
            name: "34_inout_array_index_overlap",
            expected_codes: &["DL3002"],
            source: r#"
fn two(inout a: u64, inout b: u64) { a = 1; b = 2; }
fn bad(i: usize, j: usize) {
    var arr: [u64; 4] = [0, 0, 0, 0];
    two(inout arr[i], inout arr[j]);
}
"#,
        },
        AttackVector {
            name: "35_lexical_inout_read_locked_root",
            expected_codes: &["DL3002"],
            source: r#"
struct S { a: u64, b: u64 }
fn bad() -> u64 {
    var s = S { a: 1, b: 2 };
    let p = inout s.a;
    let v = s.b;
    return p + v;
}
"#,
        },
        AttackVector {
            name: "36_lexical_inout_write_locked_root",
            expected_codes: &["DL3002"],
            source: r#"
struct S { a: u64, b: u64 }
fn bad() {
    var s = S { a: 1, b: 2 };
    let p = inout s.a;
    s.b = 10;
    p = 20;
}
"#,
        },
        AttackVector {
            name: "37_mutate_immutable_via_inout",
            expected_codes: &["DL3003"],
            source: r#"
fn inc(inout x: u64) { x = x + 1; }
fn bad() {
    let x: u64 = 1;
    inc(inout x);
}
"#,
        },
        // --- E. Capability smuggling attacks ---
        AttackVector {
            name: "38_cap_smuggle_fn_ptr_alloc_to_pure",
            expected_codes: &["DL2002", "DL4001"],
            source: r#"
fn do_alloc() can(Alloc) {}
fn call_pure(f: fn() -> ()) { f(); }
fn bad() {
    call_pure(do_alloc);
}
"#,
        },
        AttackVector {
            name: "39_cap_trust_alloc",
            expected_codes: &["DL4002"],
            source: r#"
fn do_alloc() can(Alloc) {}
fn bad() {
    trust(Alloc) { do_alloc(); }
}
"#,
        },
        AttackVector {
            name: "40_cap_trust_block",
            expected_codes: &["DL4002"],
            source: r#"
fn do_block() can(Block) {}
fn bad() {
    trust(Block) { do_block(); }
}
"#,
        },
        AttackVector {
            name: "41_cap_irq_handler_alloc",
            expected_codes: &["DL4003"],
            source: r#"
fn do_alloc() can(Alloc) {}
@irq_handler
fn bad_isr() {
    do_alloc();
}
"#,
        },
        AttackVector {
            name: "42_cap_irq_handler_block",
            expected_codes: &["DL4003"],
            source: r#"
fn do_block() can(Block) {}
@irq_handler
fn bad_isr() can(Block) {
    do_block();
}
"#,
        },
        AttackVector {
            name: "43_cap_raw_ptr_deref_without_cap",
            expected_codes: &["DL4001"],
            source: r#"
fn bad(p: *u64) -> u64 {
    return *p;
}
"#,
        },
        AttackVector {
            name: "44_cap_ptr_add_without_cap",
            expected_codes: &["DL4001"],
            source: r#"
fn bad(p: *u64) -> *u64 {
    return ptr_add(p, 1usize);
}
"#,
        },
        AttackVector {
            name: "45_cap_asm_without_cap",
            expected_codes: &["DL4001"],
            source: r#"
fn bad() {
    asm("nop");
}
"#,
        },
        AttackVector {
            name: "46_cap_ffi_without_cap",
            expected_codes: &["DL4001"],
            source: r#"
@extern("C")
fn ext_fn(x: u32) -> u32;
fn bad() -> u32 {
    return ext_fn(1);
}
"#,
        },
        // --- F. Exhaustiveness & Bitfield attacks ---
        AttackVector {
            name: "47_non_exhaustive_tuple_match",
            expected_codes: &["DL2004"],
            source: r#"
fn bad(a: bool, b: bool) -> u32 {
    return match (a, b) {
        (true, true) => 1,
        (false, false) => 2,
    };
}
"#,
        },
        AttackVector {
            name: "48_non_exhaustive_enum_match",
            expected_codes: &["DL2004"],
            source: r#"
enum Color { Red, Green, Blue }
fn bad(c: Color) -> u32 {
    return match c {
        Color.Red => 1,
        Color.Green => 2,
    };
}
"#,
        },
        AttackVector {
            name: "49_bitfield_overlapping_bits",
            expected_codes: &["DL2007"],
            source: r#"
bitfield BadBf(u32) {
    a: 0..4,
    b: 3..8,
}
"#,
        },
        AttackVector {
            name: "50_bitfield_zero_width_range",
            expected_codes: &["DL2007"],
            source: r#"
bitfield BadBfZero(u32) {
    a: 4..4,
}
"#,
        },
        // --- G. Deep adversarial red-team vectors ---
        AttackVector {
            name: "51_slice_return_local_array_uaf",
            expected_codes: &["DL2005"],
            source: r#"
fn bad() -> Slice[u8] {
    let a: [u8; 4] = [1, 2, 3, 4];
    return as_slice(a);
}
"#,
        },
        AttackVector {
            name: "52_mut_slice_in_tuple_return_escape",
            expected_codes: &["DL2005"],
            source: r#"
fn bad() -> (MutSlice[u8], u64) {
    var a: [u8; 4] = [1, 2, 3, 4];
    return (as_mut_slice(inout a), 4);
}
"#,
        },
        AttackVector {
            name: "53_slice_smuggled_via_generic_struct",
            expected_codes: &["DL2005"],
            source: r#"
struct GenericBox[T] { val: T }
fn bad() {
    let a: [u8; 4] = [1, 2, 3, 4];
    let b = GenericBox[Slice[u8]] { val: as_slice(a) };
    let _ = b;
}
"#,
        },
        AttackVector {
            name: "54_double_errdefer_same_linear",
            expected_codes: &["DL3102", "DL3001"],
            source: r#"
fn bad() -> Result[(), u32] {
    let t = Tok { id: 1 };
    errdefer consume(move t);
    errdefer consume(move t);
    consume(move t);
    return Ok(());
}
"#,
        },
        AttackVector {
            name: "55_defer_and_errdefer_same_linear",
            expected_codes: &["DL3102", "DL3001"],
            source: r#"
fn bad() -> Result[(), u32] {
    let t = Tok { id: 1 };
    defer consume(move t);
    errdefer consume(move t);
    return Ok(());
}
"#,
        },
        AttackVector {
            name: "56_loop_defer_captures_outer_linear",
            expected_codes: &["DL3104", "DL3102", "DL3001"],
            source: r#"
fn bad() {
    let t = Tok { id: 1 };
    for i in 0usize..2usize {
        defer consume(move t);
    }
}
"#,
        },
        AttackVector {
            name: "57_inout_and_move_overlap",
            expected_codes: &["DL3002"],
            source: r#"
fn take_both(inout a: u64, own b: u64) { a = b; }
fn bad() {
    var x: u64 = 1;
    take_both(inout x, move x);
}
"#,
        },
        AttackVector {
            name: "58_mutate_const_slice_element",
            expected_codes: &["DL3003"],
            source: r#"
fn bad(s: Slice[u8]) {
    s[0] = 1;
}
"#,
        },
        AttackVector {
            name: "59_cap_poly_smuggle_alloc_in_pure",
            expected_codes: &["DL4001"],
            source: r#"
fn do_alloc() can(Alloc) {}
fn run[cap E](f: fn() -> () can(E)) can(E) { f(); }
fn bad() {
    run(do_alloc);
}
"#,
        },
        AttackVector {
            name: "60_cap_trust_mmio",
            expected_codes: &["DL4002"],
            source: r#"
fn bad() {
    trust(Mmio) {}
}
"#,
        },
        AttackVector {
            name: "61_cap_trust_panic",
            expected_codes: &["DL4002"],
            source: r#"
fn bad() {
    trust(Panic) { panic("nope"); }
}
"#,
        },
        AttackVector {
            name: "62_cap_irq_handler_irqunsafe",
            expected_codes: &["DL4003"],
            source: r#"
fn unsafe_irq() can(IrqUnsafe) {}
@irq_handler
fn bad_isr() {
    unsafe_irq();
}
"#,
        },
        AttackVector {
            name: "63_cap_int_to_ptr_cast_without_rawptr",
            expected_codes: &["DL4001"],
            source: r#"
fn bad() -> *u8 {
    return 0x1000usize as *u8;
}
"#,
        },
        AttackVector {
            name: "64_cap_panic_without_cap",
            expected_codes: &["DL4001"],
            source: r#"
fn bad() {
    panic("boom");
}
"#,
        },
        AttackVector {
            name: "65_linear_in_array_unconsumed",
            expected_codes: &["DL3101"],
            source: r#"
fn bad() {
    let arr: [Tok; 2] = [Tok { id: 1 }, Tok { id: 2 }];
}
"#,
        },
        AttackVector {
            name: "66_match_option_linear_without_move",
            expected_codes: &["DL3004", "DL3101", "DL3102"],
            source: r#"
fn bad() {
    let o: Option[Tok] = Some(Tok { id: 1 });
    match o {
        Some(t) => { consume(move t); },
        None => {},
    }
    match move o {
        Some(t) => { consume(move t); },
        None => {},
    }
}
"#,
        },
        AttackVector {
            name: "67_struct_fn_ptr_cap_smuggle",
            expected_codes: &["DL2002", "DL4001"],
            source: r#"
fn do_alloc() can(Alloc) {}
struct FnBox { f: fn() -> () }
fn bad() {
    let b = FnBox { f: do_alloc };
    let fp = b.f;
    fp();
}
"#,
        },
        AttackVector {
            name: "68_method_inout_self_aliasing",
            expected_codes: &["DL3002"],
            source: r#"
struct Counter { n: u64 }
impl Counter {
    fn add_from(inout self, inout other: Counter) {
        self.n = self.n + other.n;
    }
}
fn bad() {
    var c = Counter { n: 1 };
    c.add_from(inout c);
}
"#,
        },
        AttackVector {
            name: "69_option_mut_slice_return_escape",
            expected_codes: &["DL2005"],
            source: r#"
fn bad() -> Option[MutSlice[u8]] {
    return None;
}
"#,
        },
        AttackVector {
            name: "70_slice_u64_return_escape",
            expected_codes: &["DL2005"],
            source: r#"
fn bad() -> Slice[u64] {
    let a: [u64; 2] = [1, 2];
    return as_slice(a);
}
"#,
        },
        AttackVector {
            name: "71_linear_tuple_field_read_leak",
            expected_codes: &["DL3101", "DL3001", "DL3004"],
            source: r#"
fn bad() {
    let tup = (Tok { id: 1 }, 42u64);
    let t = tup.0;
    consume(move t);
}
"#,
        },
        AttackVector {
            name: "72_linear_struct_field_read_copy_attack",
            expected_codes: &["DL3101", "DL3001", "DL3004"],
            source: r#"
fn bad() {
    let w = Wrap { t: Tok { id: 1 }, v: 2 };
    let t1 = w.t;
    let t2 = w.t;
    consume(move t1);
    consume(move t2);
    let Wrap { t, v: _ } = move w;
    consume(move t);
}
"#,
        },
        AttackVector {
            name: "73_linear_tuple_index_read_copy_attack",
            expected_codes: &["DL3101", "DL3001", "DL3004"],
            source: r#"
fn bad() {
    let tup = (Tok { id: 1 }, 42u64);
    let t1 = tup.0;
    let t2 = tup.0;
    consume(move t1);
    consume(move t2);
    let (t3, _) = move tup;
    consume(move t3);
}
"#,
        },
        AttackVector {
            name: "74_linear_array_index_read_copy_attack",
            expected_codes: &["DL3101", "DL3001", "DL3004"],
            source: r#"
fn bad() -> [Tok; 1] {
    let arr: [Tok; 1] = [Tok { id: 1 }];
    let t1 = arr[0];
    let t2 = arr[0];
    consume(move t1);
    consume(move t2);
    return move arr;
}
"#,
        },
    ]
}

#[test]
fn adversarial_soundness_must_reject_matrix() {
    let bin = derp_bin();
    let dir = TempDir::new("adversarial");
    let vectors = attack_vectors();
    assert!(
        vectors.len() >= 30,
        "expected at least 30 attack vectors, got {}",
        vectors.len()
    );

    let mut soundness_holes = Vec::new();
    let mut panics = Vec::new();
    let mut unexpected_parse_only = Vec::new();

    for vec in &vectors {
        let full_src = format!("{}\n{}", PREAMBLE_LIN, vec.source);
        let res = run_derp_check(&bin, &dir, &format!("{}.derp", vec.name), &full_src);
        if res.panicked {
            panics.push((vec.name, res));
            continue;
        }
        if res.ok {
            soundness_holes.push((vec.name, vec.expected_codes, vec.source));
            continue;
        }
        // Check that it wasn't accidentally rejected ONLY by a syntax error (DL1xxx)
        // when we expected a semantic soundness error (DL2xxx/DL3xxx/DL4xxx).
        let has_semantic = res
            .codes
            .iter()
            .any(|c| !c.starts_with("DL1"));
        if !has_semantic {
            unexpected_parse_only.push((vec.name, res.codes, res.stdout));
        }
    }

    if !panics.is_empty() || !soundness_holes.is_empty() || !unexpected_parse_only.is_empty() {
        let mut report = String::new();
        if !panics.is_empty() {
            report.push_str(&format!("\n=== COMPILER PANICS ({}) ===\n", panics.len()));
            for (name, res) in &panics {
                report.push_str(&format!(
                    "- {} (exit={:?}):\n{}\n",
                    name, res.exit_code, res.stderr
                ));
            }
        }
        if !soundness_holes.is_empty() {
            report.push_str(&format!(
                "\n=== SOUNDNESS HOLES — ACCEPTED INVALID CODE ({}) ===\n",
                soundness_holes.len()
            ));
            for (name, expected, src) in &soundness_holes {
                report.push_str(&format!(
                    "- {} (expected one of {:?}):\n{}\n",
                    name, expected, src
                ));
            }
        }
        if !unexpected_parse_only.is_empty() {
            report.push_str(&format!(
                "\n=== REJECTED ONLY BY PARSER (DL1xxx) — CHECK TEST SYNTAX ({}) ===\n",
                unexpected_parse_only.len()
            ));
            for (name, codes, out) in &unexpected_parse_only {
                report.push_str(&format!("- {} (codes={:?}): {}\n", name, codes, out));
            }
        }
        panic!("{}", report);
    }
}

// ============================================================================
// PART 3: End-to-End C23 + Clang ASan/UBSan Oracle (56 valid generated programs)
// ============================================================================

fn gen_valid_e2e_program(rng: &mut Rng, idx: usize) -> String {
    let a = 1 + (rng.range(200) as u64);
    let b = 1 + (rng.range(200) as u64);
    let k = 1 + (rng.range(10) as u64);

    match idx % 8 {
        // 0: Tuples (nested, destructuring, equality, linear element inside tuple)
        0 => format!(
            r#"
linear struct Res {{ v: u64 }}
fn consume_res(own r: Res) -> u64 {{
    let Res {{ v }} = move r;
    return v;
}}
fn make_pair(x: u64, y: u64) -> (Res, u64) {{
    return (Res {{ v: x + 1 }}, y * 2);
}}
@test
fn test_tuples_{idx}() can(Panic) {{
    let p = make_pair({a}u64, {b}u64);
    let (r, n) = move p;
    let rv = consume_res(move r);
    assert_eq(rv, {a}u64 + 1u64);
    assert_eq(n, {b}u64 * 2u64);
    let t1 = ({a}u64, true, {b}u64);
    let t2 = ({a}u64, true, {b}u64);
    assert(t1 == t2);
    assert_eq(t1.0 + t1.2, {a}u64 + {b}u64);
}}
"#,
            idx = idx,
            a = a,
            b = b
        ),
        // 1: Linear resources + defer + typestate-disarmed errdefer + try
        1 => format!(
            r#"
linear struct Guard {{ id: u64 }}
fn close_guard(own g: Guard, inout log: u64) {{
    let Guard {{ id }} = move g;
    log = log + id;
}}
fn step(fail: bool, v: u64) -> Result[u64, u32] {{
    if fail {{ return Err(7); }}
    return Ok(v + 3);
}}
fn run_tx(fail: bool, inout log: u64) -> Result[u64, u32] {{
    let g = Guard {{ id: {a}u64 }};
    errdefer close_guard(move g, inout log);
    let x = try step(fail, {b}u64);
    let Guard {{ id }} = move g;
    return Ok(x + id);
}}
@test
fn test_linear_errdefer_{idx}() can(Panic) {{
    var log: u64 = 0;
    let ok_res = run_tx(false, inout log);
    assert_eq(log, 0u64);
    match ok_res {{
        Ok(v) => {{ assert_eq(v, {b}u64 + 3u64 + {a}u64); }},
        Err(_) => {{ assert(false); }},
    }}
    let err_res = run_tx(true, inout log);
    assert_eq(log, {a}u64);
    match err_res {{
        Ok(_) => {{ assert(false); }},
        Err(e) => {{ assert_eq(e, 7u32); }},
    }}
}}
"#,
            idx = idx,
            a = a,
            b = b
        ),
        // 2: Bitfields (zero, from_raw, getters, set_*, with_*, raw)
        2 => {
            let mode = rng.range(8) as u32;
            let tag = rng.range(255) as u32;
            format!(
                r#"
bitfield Ctrl(u32) {{
    enable: 0,
    mode: 1..4,
    tag: 8..16,
    hi: 31,
}}
@test
fn test_bitfield_{idx}() can(Panic) {{
    var c = Ctrl.zero();
    c.set_enable(true);
    c.set_mode({mode}u32);
    c.set_tag({tag}u32);
    c.set_hi(true);
    assert(c.enable());
    assert_eq(c.mode(), {mode}u32);
    assert_eq(c.tag(), {tag}u32);
    assert(c.hi());
    let c2 = Ctrl.from_raw(c.raw());
    assert(c == c2);
    let c3 = c2.with_enable(false);
    assert(!c3.enable());
    assert_eq(c3.tag(), {tag}u32);
}}
"#,
                idx = idx,
                mode = mode,
                tag = tag
            )
        }
        // 3: Atomics + static + Ordering + fence
        3 => format!(
            r#"
static G_U64: AtomicU64 = AtomicU64.new({a}u64);
static G_BOOL: AtomicBool = AtomicBool.new(false);
@test
fn test_atomics_{idx}() can(Panic) {{
    let prev = G_U64.fetch_add({b}u64, Ordering.SeqCst);
    assert_eq(prev, {a}u64);
    assert_eq(G_U64.load(Ordering.Acquire), {a}u64 + {b}u64);
    let cx = G_U64.compare_exchange({a}u64 + {b}u64, {k}u64, Ordering.AcqRel, Ordering.Acquire);
    match cx {{
        Ok(old) => {{ assert_eq(old, {a}u64 + {b}u64); }},
        Err(_) => {{ assert(false); }},
    }}
    assert_eq(G_U64.load(Ordering.Relaxed), {k}u64);
    let was = G_BOOL.swap(true, Ordering.AcqRel);
    assert(!was);
    assert(G_BOOL.load(Ordering.Acquire));
    atomic_fence(Ordering.SeqCst);
}}
"#,
            idx = idx,
            a = a,
            b = b,
            k = k
        ),
        // 4: Slices + endianness intrinsics + sub_slice
        4 => {
            let v32 = (a as u32) * 0x0101_0101u32 + (b as u32);
            format!(
                r#"
fn sum_slice(s: Slice[u8]) -> u64 {{
    var total: u64 = 0;
    for i in 0usize..slice_len(s) {{
        total = total + (s[i] as u64);
    }}
    return total;
}}
@test
fn test_slices_{idx}() can(Panic) {{
    var buf: [u8; 8] = [0, 0, 0, 0, 1, 2, 3, 4];
    var ms = as_mut_slice(inout buf);
    write_u32_le(inout ms, 0usize, {v32}u32);
    let sl = as_slice(buf);
    assert_eq(read_u32_le(sl, 0usize), {v32}u32);
    let tail = sub_slice(sl, 4usize, 8usize);
    assert_eq(slice_len(tail), 4usize);
    assert_eq(sum_slice(tail), 10u64);
}}
"#,
                idx = idx,
                v32 = v32
            )
        }
        // 5: Generics + const generics + capability polymorphism
        5 => format!(
            r#"
struct BoxPair[T, const N: usize] {{
    items: [T; N],
    tag: u64,
}}
fn apply[T, cap E](x: T, f: fn(T) -> T can(E)) -> T can(E) {{
    return f(x);
}}
fn add_k(x: u64) -> u64 {{
    return x + {k}u64;
}}
@test
fn test_generics_{idx}() can(Panic) {{
    let bp = BoxPair[u64, 3] {{ items: [{a}u64, {b}u64, {k}u64], tag: 99u64 }};
    assert_eq(bp.items[0] + bp.items[1] + bp.items[2], {a}u64 + {b}u64 + {k}u64);
    let r = apply[u64]({a}u64, add_k);
    assert_eq(r, {a}u64 + {k}u64);
}}
"#,
            idx = idx,
            a = a,
            b = b,
            k = k
        ),
        // 6: Disjoint inout borrows + lexical inout + loops + defer
        6 => format!(
            r#"
@align(16)
struct State {{ x: u64, y: u64 }}
fn mix(inout p: u64, inout q: u64) {{
    p = p + {a}u64;
    q = q + {b}u64;
}}
@test
fn test_borrows_loops_{idx}() can(Panic) {{
    var st = State {{ x: 1, y: 2 }};
    mix(inout st.x, inout st.y);
    assert_eq(st.x, 1u64 + {a}u64);
    assert_eq(st.y, 2u64 + {b}u64);
    {{
        let rx = inout st.x;
        rx = rx + {k}u64;
    }}
    var sum: u64 = 0;
    for i in 0usize..5usize {{
        if i == 2usize {{ continue; }}
        sum = sum + (i as u64);
    }}
    assert_eq(sum, 8u64);
    assert_eq(st.x, 1u64 + {a}u64 + {k}u64);
}}
"#,
            idx = idx,
            a = a,
            b = b,
            k = k
        ),
        // 7: Wrapping/checked arithmetic, bit builtins, distinct types, Option/Result linear
        _ => format!(
            r#"
distinct type Addr = u64;
linear struct Frame {{ addr: Addr }}
fn unwrap_or_zero(own opt: Option[Frame]) -> u64 {{
    return match move opt {{
        Some(f) => {{
            let Frame {{ addr }} = move f;
            addr.0
        }},
        None => 0u64,
    }};
}}
@test
fn test_arith_distinct_opt_{idx}() can(Panic) {{
    let f = Frame {{ addr: Addr({a}u64) }};
    let v = unwrap_or_zero(Some(move f));
    assert_eq(v, {a}u64);
    assert_eq(unwrap_or_zero(None), 0u64);
    let w = {a}u64 +% {b}u64;
    assert_eq(w, {a}u64 + {b}u64);
    match checked_add({a}u64, {b}u64) {{
        Some(s) => {{ assert_eq(s, {a}u64 + {b}u64); }},
        None => {{ assert(false); }},
    }}
    let bits = count_ones(0x0F0Fu32);
    assert_eq(bits, 8u32);
    assert_eq(trailing_zeros(16u32), 4u32);
    assert_eq(bswap(0x12345678u32), 0x78563412u32);
}}
"#,
            idx = idx,
            a = a,
            b = b
        ),
    }
}

#[test]
fn e2e_c23_sanitize_56_generated_programs() {
    let bin = derp_bin();
    let dir = TempDir::new("e2e_sanitize");
    let mut rng = Rng::new(0xC23A_5A4B_0004);

    let cases: Vec<(usize, String)> = (0..56)
        .map(|i| (i, gen_valid_e2e_program(&mut rng, i)))
        .collect();

    let threads = worker_count();
    let chunk_size = (cases.len() + threads - 1) / threads;
    let failures: Vec<(usize, String, SanitizeOutcome)> = std::thread::scope(|s| {
        let mut handles = Vec::new();
        for chunk in cases.chunks(chunk_size) {
            let bin = &bin;
            let dir = &dir;
            handles.push(s.spawn(move || {
                let mut local_fail = Vec::new();
                for (i, src) in chunk {
                    let res =
                        run_derp_test_sanitize(bin, dir, &format!("e2e_{}.derp", i), src);
                    if !res.ok {
                        local_fail.push((*i, src.clone(), res));
                    }
                }
                local_fail
            }));
        }
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect()
    });

    if !failures.is_empty() {
        let mut msg = format!(
            "E2E C23 + ASan/UBSan oracle failed on {}/56 programs:\n",
            failures.len()
        );
        for (i, src, res) in failures.iter().take(5) {
            msg.push_str(&format!(
                "\n--- E2E Case #{} (exit={:?}, warn={}, san={}) ---\nSOURCE:\n{}\nSTDOUT:\n{}\nSTDERR:\n{}\n",
                i, res.exit_code, res.has_warning, res.has_sanitizer_error, src, res.stdout, res.stderr
            ));
        }
        panic!("{}", msg);
    }
}
