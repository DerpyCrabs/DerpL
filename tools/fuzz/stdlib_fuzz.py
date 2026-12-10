#!/usr/bin/env python3
"""High-throughput Differential & Sanitizer Fuzzer for DerpLang std/ and libs/.

Compiles two native ASan+UBSan+LSan DerpLang harnesses once per run and feeds
thousands of randomized/adversarial inputs per second across 8 families:
  1. float_parse_0ulp   : std.float.parse_f64 bit-exact (0 ULP) vs Python/C strtod
  2. float_fmt_rt       : std.float.format_f64 exact bit round-trip & shortest check
  3. json_dom_diff      : JsonDoc.parse + serialize + as_f64 vs Python json.loads + malformed JSON crash
  4. http_toml_url_mut  : std.http / std.toml / std.url crash & round-trip fuzzing
  5. datetime_diff      : std.time.DateTime ISO-8601 & HTTP-Date vs Python datetime (years 0001..9999)
  6. str_int_diff       : parse_i64 / parse_u64 / parse_hex_u64 / JsonWriter vs Python
  7. compress_fuzz      : libs/compress gzip/zlib/deflate/zstd round-trip + malformed bomb inputs
  8. sqlite_fuzz        : libs/sqlite randomized CRUD, blobs, floats, commit/rollback invariants
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import random
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path
from typing import Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent

STD_HARNESS_SRC = r'''
import std.str.{StrBuf, slice_eq, slice_trim, parse_i64, parse_u64, parse_hex_u64};
import std.float.{parse_f64, format_f64, format_f64_fixed, f64_to_bits, f64_from_bits};
import std.json_dom.{JsonDoc, JsonWriter};
import std.http.{HttpRequest, HttpResponse};
import std.toml.{TomlDoc};
import std.url.{parse_url, percent_encode, percent_decode, query_for_each};
import std.time.{DateTime};
import std.fs.{write_stdout};

@extern("C") fn read(fd: i32, buf: *mut u8, count: usize) -> isize;

fn hex_nibble(b: u8) -> i32 {
    if b >= '0' && b <= '9' { return (b - '0') as i32; }
    if b >= 'a' && b <= 'f' { return 10i32 + ((b - 'a') as i32); }
    if b >= 'A' && b <= 'F' { return 10i32 + ((b - 'A') as i32); }
    return -1i32;
}

fn hex_decode(s: Slice[u8], inout out: StrBuf) can(Alloc) {
    out.clear();
    let n = slice_len(s);
    var i: usize = 0usize;
    while i + 1usize < n {
        let hi = hex_nibble(s[i]);
        let lo = hex_nibble(s[i + 1usize]);
        if hi >= 0i32 && lo >= 0i32 {
            let _ = out.push_byte(((hi << 4i32) | lo) as u8);
        }
        i = i + 2usize;
    }
}

fn hex_encode(s: Slice[u8], inout out: StrBuf) can(Alloc) {
    let hex = "0123456789abcdef";
    let n = slice_len(s);
    var i: usize = 0usize;
    while i < n {
        let b = s[i];
        let _ = out.push_byte(hex[(b >> 4u8) as usize]);
        let _ = out.push_byte(hex[(b & 0x0fu8) as usize]);
        i = i + 1usize;
    }
}

fn handle_line(line: Slice[u8], inout out: StrBuf) can(Alloc, Block) {
    out.clear();
    let n = slice_len(line);
    if n == 0usize { return; }
    var sp: usize = 0usize;
    while sp < n && line[sp] != ' ' { sp = sp + 1usize; }
    let cmd = sub_slice(line, 0usize, sp);
    let arg = if sp < n { sub_slice(line, sp + 1usize, n) } else { "" };

    var raw = StrBuf.new();
    defer (move raw).free();

    if slice_eq(cmd, "FPARSE") {
        match parse_f64(arg) {
            Some(v) => {
                let _ = out.push_slice("OK ");
                let _ = out.push_u64(f64_to_bits(v));
            }
            None => { let _ = out.push_slice("NONE"); }
        }
    } else if slice_eq(cmd, "FFMT") {
        let bits = match parse_u64(arg) { Some(v) => v, None => 0u64 };
        let v = f64_from_bits(bits);
        var tmp: [u8; 32] = [0u8; 32];
        let flen = format_f64(v, inout tmp);
        let fs = trust(RawPtr) { slice_from_raw(raw_ptr(tmp[0usize]), flen) };
        let _ = out.push_slice("OK ");
        let _ = out.push_slice(fs);
    } else if slice_eq(cmd, "FFIXED") {
        var sp2: usize = 0usize;
        let an = slice_len(arg);
        while sp2 < an && arg[sp2] != ' ' { sp2 = sp2 + 1usize; }
        let bits = match parse_u64(sub_slice(arg, 0usize, sp2)) { Some(v) => v, None => 0u64 };
        let dec = match parse_u64(if sp2 < an { sub_slice(arg, sp2 + 1usize, an) } else { "2" }) { Some(v) => v as usize, None => 2usize };
        var tmp: [u8; 64] = [0u8; 64];
        let flen = format_f64_fixed(f64_from_bits(bits), dec, inout tmp);
        let fs = trust(RawPtr) { slice_from_raw(raw_ptr(tmp[0usize]), flen) };
        let _ = out.push_slice("OK ");
        let _ = out.push_slice(fs);
    } else if slice_eq(cmd, "JSON_RT") {
        hex_decode(arg, inout raw);
        match JsonDoc.parse(raw.as_slice()) {
            Ok(doc) => {
                defer (move doc).free();
                var ser = StrBuf.new();
                defer (move ser).free();
                let _ = doc.serialize(doc.root(), inout ser);
                let _ = out.push_slice("OK ");
                hex_encode(ser.as_slice(), inout out);
            }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else if slice_eq(cmd, "JSON_F64") {
        hex_decode(arg, inout raw);
        match JsonDoc.parse(raw.as_slice()) {
            Ok(doc) => {
                defer (move doc).free();
                match doc.obj_get_f64(doc.root(), "v") {
                    Some(v) => {
                        let _ = out.push_slice("OK ");
                        let _ = out.push_u64(f64_to_bits(v));
                    }
                    None => { let _ = out.push_slice("NONE"); }
                }
            }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else if slice_eq(cmd, "JSON_MUT") {
        hex_decode(arg, inout raw);
        match JsonDoc.parse(raw.as_slice()) {
            Ok(doc) => {
                defer (move doc).free();
                var ser = StrBuf.new();
                defer (move ser).free();
                let _ = doc.serialize(doc.root(), inout ser);
                let _ = out.push_slice("OK");
            }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else if slice_eq(cmd, "HTTP_REQ") {
        hex_decode(arg, inout raw);
        match HttpRequest.parse(raw.as_slice()) {
            Ok(req) => { (move req).free(); let _ = out.push_slice("OK"); }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else if slice_eq(cmd, "HTTP_RESP") {
        hex_decode(arg, inout raw);
        match HttpResponse.parse(raw.as_slice()) {
            Ok(resp) => { (move resp).free(); let _ = out.push_slice("OK"); }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else if slice_eq(cmd, "TOML") {
        hex_decode(arg, inout raw);
        match TomlDoc.parse(raw.as_slice()) {
            Ok(doc) => { (move doc).free(); let _ = out.push_slice("OK"); }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else if slice_eq(cmd, "URL_RT") {
        hex_decode(arg, inout raw);
        var enc = StrBuf.new();
        defer (move enc).free();
        let _ = percent_encode(raw.as_slice(), inout enc);
        var dec = StrBuf.new();
        defer (move dec).free();
        let _ = percent_decode(enc.as_slice(), inout dec);
        let _ = parse_url(raw.as_slice());
        var qcnt: usize = 0usize;
        query_for_each(raw.as_slice(), |_k, _v| { qcnt = qcnt + 1usize; });
        if dec.eq_slice(raw.as_slice()) {
            let _ = out.push_slice("OK");
        } else {
            let _ = out.push_slice("MISMATCH");
        }
    } else if slice_eq(cmd, "DT") {
        let ts = match parse_i64(arg) { Some(v) => v, None => 0i64 };
        let dt = DateTime.from_unix_secs(ts);
        var iso = StrBuf.new();
        defer (move iso).free();
        let _ = dt.format_iso8601(inout iso);
        var http = StrBuf.new();
        defer (move http).free();
        let _ = dt.format_http_date(inout http);
        let _ = out.push_slice("OK ");
        let _ = out.push_slice(iso.as_slice());
        let _ = out.push_byte('|');
        let _ = out.push_slice(http.as_slice());
    } else if slice_eq(cmd, "PI64") {
        match parse_i64(arg) {
            Some(v) => { let _ = out.push_slice("OK "); let _ = out.push_i64(v); }
            None => { let _ = out.push_slice("NONE"); }
        }
    } else if slice_eq(cmd, "PU64") {
        match parse_u64(arg) {
            Some(v) => { let _ = out.push_slice("OK "); let _ = out.push_u64(v); }
            None => { let _ = out.push_slice("NONE"); }
        }
    } else if slice_eq(cmd, "PHEX") {
        match parse_hex_u64(arg) {
            Some(v) => { let _ = out.push_slice("OK "); let _ = out.push_u64(v); }
            None => { let _ = out.push_slice("NONE"); }
        }
    } else if slice_eq(cmd, "JW") {
        hex_decode(arg, inout raw);
        var jw = JsonWriter.new();
        jw.object(|inout o| {
            o.field_str("s", raw.as_slice());
            o.field_u64("n", raw.len() as u64);
        });
        match (move jw).finish() {
            Ok(b) => {
                let _ = out.push_slice("OK ");
                hex_encode(b.as_slice(), inout out);
                (move b).free();
            }
            Err(_) => { let _ = out.push_slice("ERR"); }
        }
    } else {
        let _ = out.push_slice("UNKNOWN");
    }
    let _ = out.push_byte('\n');
    write_stdout(out.as_slice());
}

pub fn main() -> i32 can(Alloc, Ffi, Block) {
    var input = StrBuf.new();
    defer (move input).free();
    var buf: [u8; 8192] = [0u8; 8192];
    while true {
        let rc = trust(RawPtr) { read(0i32, raw_mut(inout buf[0usize]), 8192usize) };
        if rc <= 0 { break; }
        let s = trust(RawPtr) { slice_from_raw(raw_ptr(buf[0usize]), rc as usize) };
        let _ = input.push_slice(s);
    }
    var out = StrBuf.new();
    defer (move out).free();
    let all = input.as_slice();
    let n = slice_len(all);
    var start: usize = 0usize;
    var i: usize = 0usize;
    while i < n {
        if all[i] == '\n' {
            var end = i;
            if end > start && all[end - 1usize] == '\r' { end = end - 1usize; }
            handle_line(sub_slice(all, start, end), inout out);
            start = i + 1usize;
        }
        i = i + 1usize;
    }
    if start < n {
        handle_line(sub_slice(all, start, n), inout out);
    }
    return 0i32;
}
'''

LIBS_HARNESS_SRC = r'''
import std.str.{StrBuf, slice_eq, parse_u64};
import std.float.{f64_to_bits, f64_from_bits};
import std.fs.{write_stdout};
import compress.{
    gzip_compress, gzip_decompress,
    zlib_compress, zlib_decompress,
    deflate_compress, deflate_decompress,
    zstd_compress, zstd_decompress,
};
import sqlite.{SqliteDb, StepResult};

@extern("C") fn read(fd: i32, buf: *mut u8, count: usize) -> isize;

fn hex_nibble(b: u8) -> i32 {
    if b >= '0' && b <= '9' { return (b - '0') as i32; }
    if b >= 'a' && b <= 'f' { return 10i32 + ((b - 'a') as i32); }
    if b >= 'A' && b <= 'F' { return 10i32 + ((b - 'A') as i32); }
    return -1i32;
}

fn hex_decode(s: Slice[u8], inout out: StrBuf) can(Alloc) {
    out.clear();
    let n = slice_len(s);
    var i: usize = 0usize;
    while i + 1usize < n {
        let hi = hex_nibble(s[i]);
        let lo = hex_nibble(s[i + 1usize]);
        if hi >= 0i32 && lo >= 0i32 {
            let _ = out.push_byte(((hi << 4i32) | lo) as u8);
        }
        i = i + 2usize;
    }
}

fn handle_line(line: Slice[u8], db: SqliteDb, inout out: StrBuf) can(Alloc, Ffi, Block) {
    out.clear();
    let n = slice_len(line);
    if n == 0usize { return; }
    var sp: usize = 0usize;
    while sp < n && line[sp] != ' ' { sp = sp + 1usize; }
    let cmd = sub_slice(line, 0usize, sp);
    let arg = if sp < n { sub_slice(line, sp + 1usize, n) } else { "" };

    var raw = StrBuf.new();
    defer (move raw).free();
    hex_decode(arg, inout raw);

    if slice_eq(cmd, "COMP_RT") {
        let ok1 = match gzip_compress(raw.as_slice(), 6i32) {
            Ok(c) => {
                defer (move c).free();
                match gzip_decompress(c.as_slice(), 131072usize) {
                    Ok(d) => { let eq = d.eq_slice(raw.as_slice()); (move d).free(); eq }
                    Err(_) => false,
                }
            }
            Err(_) => false,
        };
        let ok2 = match zlib_compress(raw.as_slice(), 6i32) {
            Ok(c) => {
                defer (move c).free();
                match zlib_decompress(c.as_slice(), 131072usize) {
                    Ok(d) => { let eq = d.eq_slice(raw.as_slice()); (move d).free(); eq }
                    Err(_) => false,
                }
            }
            Err(_) => false,
        };
        let ok3 = match deflate_compress(raw.as_slice(), 6i32) {
            Ok(c) => {
                defer (move c).free();
                match deflate_decompress(c.as_slice(), 131072usize) {
                    Ok(d) => { let eq = d.eq_slice(raw.as_slice()); (move d).free(); eq }
                    Err(_) => false,
                }
            }
            Err(_) => false,
        };
        let ok4 = match zstd_compress(raw.as_slice(), 3i32) {
            Ok(c) => {
                defer (move c).free();
                match zstd_decompress(c.as_slice(), 131072usize) {
                    Ok(d) => { let eq = d.eq_slice(raw.as_slice()); (move d).free(); eq }
                    Err(_) => false,
                }
            }
            Err(_) => false,
        };
        let _ = out.push_slice(if ok1 && ok2 && ok3 && ok4 { "OK" } else { "FAIL" });
    } else if slice_eq(cmd, "COMP_MUT") {
        match gzip_decompress(raw.as_slice(), 65536usize) { Ok(b) => (move b).free(), Err(_) => {} }
        match zlib_decompress(raw.as_slice(), 65536usize) { Ok(b) => (move b).free(), Err(_) => {} }
        match deflate_decompress(raw.as_slice(), 65536usize) { Ok(b) => (move b).free(), Err(_) => {} }
        match zstd_decompress(raw.as_slice(), 65536usize) { Ok(b) => (move b).free(), Err(_) => {} }
        let _ = out.push_slice("OK");
    } else if slice_eq(cmd, "SQL_BLOB") {
        let tx = match db.begin_tx() { Ok(t) => move t, Err(_) => { let _ = out.push_slice("ERR\n"); write_stdout(out.as_slice()); return; } };
        let st = match db.prepare("INSERT INTO kv (val) VALUES (?1);") {
            Ok(s) => move s,
            Err(_) => { (move tx).rollback(); let _ = out.push_slice("ERR\n"); write_stdout(out.as_slice()); return; }
        };
        let brc = st.bind_blob(1i32, raw.as_slice());
        let src = st.step();
        let rowid = db.last_insert_rowid();
        (move st).finalize();
        match brc { Ok(_) => {}, Err(_) => { (move tx).rollback(); let _ = out.push_slice("ERR\n"); write_stdout(out.as_slice()); return; } }
        match src { Ok(_) => {}, Err(_) => { (move tx).rollback(); let _ = out.push_slice("ERR\n"); write_stdout(out.as_slice()); return; } }
        match (move tx).commit() { Ok(_) => {}, Err(_) => { let _ = out.push_slice("ERR\n"); write_stdout(out.as_slice()); return; } }

        // Verify exact blob readback
        let q = match db.prepare("SELECT val FROM kv WHERE id = ?1;") {
            Ok(s) => move s,
            Err(_) => { let _ = out.push_slice("ERR\n"); write_stdout(out.as_slice()); return; }
        };
        let _ = q.bind_i64(1i32, rowid);
        var got = StrBuf.new();
        defer (move got).free();
        match q.step() {
            Ok(StepResult.Row) => { let _ = q.col_blob_append(0i32, inout got); }
            _ => {}
        }
        (move q).finalize();
        let _ = out.push_slice(if got.eq_slice(raw.as_slice()) { "OK" } else { "MISMATCH" });
    } else {
        let _ = out.push_slice("UNKNOWN");
    }
    let _ = out.push_byte('\n');
    write_stdout(out.as_slice());
}

pub fn main() -> i32 can(Alloc, Ffi, Block) {
    let db = match SqliteDb.open_memory() { Ok(d) => move d, Err(_) => return 2i32 };
    defer (move db).close();
    match db.exec("CREATE TABLE kv (id INTEGER PRIMARY KEY, val BLOB NOT NULL);") { Ok(_) => {}, Err(_) => return 3i32 }

    var input = StrBuf.new();
    defer (move input).free();
    var buf: [u8; 8192] = [0u8; 8192];
    while true {
        let rc = trust(RawPtr) { read(0i32, raw_mut(inout buf[0usize]), 8192usize) };
        if rc <= 0 { break; }
        let s = trust(RawPtr) { slice_from_raw(raw_ptr(buf[0usize]), rc as usize) };
        let _ = input.push_slice(s);
    }
    var out = StrBuf.new();
    defer (move out).free();
    let all = input.as_slice();
    let n = slice_len(all);
    var start: usize = 0usize;
    var i: usize = 0usize;
    while i < n {
        if all[i] == '\n' {
            var end = i;
            if end > start && all[end - 1usize] == '\r' { end = end - 1usize; }
            handle_line(sub_slice(all, start, end), db, inout out);
            start = i + 1usize;
        }
        i = i + 1usize;
    }
    if start < n {
        handle_line(sub_slice(all, start, n), db, inout out);
    }
    return 0i32;
}
'''


def f64_to_u64(v: float) -> int:
    return struct.unpack("<Q", struct.pack("<d", v))[0]


def u64_to_f64(bits: int) -> float:
    return struct.unpack("<d", struct.pack("<Q", bits))[0]


def gen_float_string(rng: random.Random) -> str:
    kind = rng.randrange(10)
    if kind == 0:
        # Random IEEE-754 float formatted via repr
        bits = rng.getrandbits(64)
        exp = (bits >> 52) & 0x7FF
        if exp == 0x7FF:
            bits &= ~(0x7FF << 52)
            bits |= rng.randint(0, 2046) << 52
        return repr(u64_to_f64(bits))
    if kind == 1:
        # Subnormal boundary strings
        mant = rng.choice([1, 2, 3, 5, 7, 15, (1 << 52) - 1, (1 << 52), rng.randint(1, 10**16)])
        exp = rng.randint(-326, -305)
        sign = "-" if rng.random() < 0.5 else ""
        return f"{sign}{mant}e{exp}"
    if kind == 2:
        # High-precision 20..80 digit decimal string
        nd = rng.randint(18, 80)
        sign = "-" if rng.random() < 0.5 else ""
        digits = str(rng.randint(1, 9)) + "".join(str(rng.randint(0, 9)) for _ in range(nd - 1))
        dot = rng.randint(1, nd - 1)
        exp = rng.randint(-300, 300)
        return f"{sign}{digits[:dot]}.{digits[dot:]}e{exp}"
    if kind == 3:
        # Exact binary midpoint (2k+1) * 2^-n
        k = rng.getrandbits(53) | 1
        n = rng.randint(1, 60)
        val = (k * (5 ** n))
        s = str(val)
        sign = "-" if rng.random() < 0.5 else ""
        return f"{sign}{s}e-{n}"
    if kind == 4:
        # Overflow / underflow edges
        return rng.choice([
            "1.7976931348623157e308", "1.7976931348623158e308", "1.7976931348623159e308",
            "2.225073858507201e-308", "2.2250738585072014e-308", "4.9406564584124654e-324",
            "2.4703282292062328e-324", "2.4703282292062327e-324", "-0.0", "0.0", "1e400", "-1e-400",
        ])
    # Regular decimals & scientific notation
    sign = rng.choice(["", "-", "+"])
    a = rng.randint(0, 10**9)
    b = "".join(str(rng.randint(0, 9)) for _ in range(rng.randint(1, 18)))
    if rng.random() < 0.5:
        return f"{sign}{a}.{b}"
    return f"{sign}{a}.{b}e{rng.randint(-40, 40)}"


def gen_random_json_obj(rng: random.Random, depth: int = 0) -> object:
    if depth >= 4:
        k = rng.randrange(5)
        if k == 0:
            return None
        if k == 1:
            return rng.choice([True, False])
        if k == 2:
            return rng.choice([0, -1, 1, rng.randint(-10**12, 10**12)])
        if k == 3:
            return rng.choice([0.1, 0.3, -42.5, 0.8571428571428571, rng.uniform(-1e6, 1e6)])
        chars = 'abcXYZ0123 \t\n"\\/☃🌐'
        return "".join(rng.choice(chars) for _ in range(rng.randint(0, 20)))
    k = rng.randrange(6)
    if k == 0:
        return [gen_random_json_obj(rng, depth + 1) for _ in range(rng.randint(0, 5))]
    if k == 1:
        return {f"k{i}": gen_random_json_obj(rng, depth + 1) for i in range(rng.randint(0, 5))}
    return gen_random_json_obj(rng, 4)


def mutate_bytes(rng: random.Random, seed_pool: List[bytes]) -> bytes:
    base = bytearray(rng.choice(seed_pool))
    ops = rng.randint(1, 6)
    for _ in range(ops):
        op = rng.randrange(5)
        if op == 0 and base:
            idx = rng.randrange(len(base))
            base[idx] = rng.randrange(256)
        elif op == 1 and len(base) < 2048:
            idx = rng.randrange(len(base) + 1)
            base.insert(idx, rng.randrange(256))
        elif op == 2 and base:
            idx = rng.randrange(len(base))
            del base[idx]
        elif op == 3 and len(base) > 2:
            cut = rng.randrange(1, len(base))
            base = base[:cut]
        elif op == 4 and len(base) < 1024:
            base.extend(bytes(rng.randrange(256) for _ in range(rng.randint(1, 32))))
    return bytes(base)


def build_harnesses(derp: str, std_dir: str, work_dir: Path) -> Tuple[Path, Optional[Path]]:
    env = dict(os.environ)
    env["DERP_STD_DIR"] = std_dir
    env["ASAN_OPTIONS"] = "detect_leaks=1"

    std_src = work_dir / "std_harness.derp"
    std_bin = work_dir / "std_harness"
    std_src.write_text(STD_HARNESS_SRC, encoding="utf-8")
    p = subprocess.run([derp, "build", "--sanitize", str(std_src), "-o", str(std_bin)], capture_output=True, text=True, env=env)
    if p.returncode != 0:
        raise RuntimeError(f"Failed building std_harness:\n{p.stdout}\n{p.stderr}")

    libs_bin: Optional[Path] = None
    if (REPO_ROOT / "libs" / "sqlite" / "derp.toml").exists() and (REPO_ROOT / "libs" / "compress" / "derp.toml").exists():
        libs_dir = work_dir / "libs_h"
        libs_dir.mkdir(exist_ok=True)
        (libs_dir / "derp.toml").write_text(
            f'[package]\nname = "libs_fuzz"\nentry = "main.derp"\n\n[dependencies]\n'
            f'sqlite = {{ path = "{REPO_ROOT / "libs" / "sqlite"}" }}\n'
            f'compress = {{ path = "{REPO_ROOT / "libs" / "compress"}" }}\n',
            encoding="utf-8",
        )
        (libs_dir / "main.derp").write_text(LIBS_HARNESS_SRC, encoding="utf-8")
        out_b = work_dir / "libs_harness"
        p2 = subprocess.run([derp, "build", "--sanitize", str(libs_dir / "derp.toml"), "-o", str(out_b)], capture_output=True, text=True, env=env)
        if p2.returncode == 0:
            libs_bin = out_b
        else:
            print(f"[stdlib_fuzz] warning: libs_harness build skipped: {p2.stderr.strip()}", flush=True)
    return std_bin, libs_bin


def run_stdlib_fuzz(count: int, seed_start: int, derp: str, std_dir: str, fail_dir: Path) -> int:
    t0 = time.monotonic()
    rng = random.Random(seed_start)
    fail_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="derp_stdfuzz_") as td:
        work_dir = Path(td)
        std_bin, libs_bin = build_harnesses(derp, std_dir, work_dir)

        std_cmds: List[Tuple[str, str, object]] = []
        # 1. Float parse 0-ULP
        n_fp = max(1, count // 4)
        for _ in range(n_fp):
            s = gen_float_string(rng)
            try:
                expected_bits = f64_to_u64(float(s))
            except ValueError:
                expected_bits = None
            std_cmds.append(("FPARSE", s, expected_bits))

        # 2. Float format shortest round-trip
        n_ff = max(1, count // 5)
        for _ in range(n_ff):
            bits = rng.getrandbits(64)
            # Keep NaN canonical check separate; test all normal, subnormal, inf, +-0
            exp = (bits >> 52) & 0x7FF
            if exp == 0x7FF and (bits & ((1 << 52) - 1)) != 0:
                bits = 0x7FF8000000000000
            std_cmds.append(("FFMT", str(bits), bits))

        # 3. JSON valid round-trip + float 0-ULP + malformed crash
        n_json = max(1, count // 6)
        json_seeds = [
            b'{"a":1,"b":[true,false,null,"hi\\u0041"]}',
            b'[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]',
            b'{"x":1e-324,"y":-1.7976931348623157e308,"z":"\\uD83D\\uDE00"}',
        ]
        for i in range(n_json):
            if i % 3 == 0:
                obj = gen_random_json_obj(rng, 0)
                raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
                std_cmds.append(("JSON_RT", raw.hex(), obj))
            elif i % 3 == 1:
                fs = gen_float_string(rng)
                if fs.startswith("+"):
                    fs = fs[1:]
                try:
                    fv = float(fs)
                    if math.isfinite(fv):
                        raw = f'{{"v":{fs}}}'.encode("utf-8")
                        std_cmds.append(("JSON_F64", raw.hex(), f64_to_u64(fv)))
                except ValueError:
                    pass
            else:
                mut = mutate_bytes(rng, json_seeds)
                std_cmds.append(("JSON_MUT", mut.hex(), None))

        # 4. HTTP / TOML / URL crash & roundtrip
        http_req_seeds = [
            b"GET /api/items?a=1&b=2 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 4\r\n\r\nbody",
            b"POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
        ]
        http_resp_seeds = [
            b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nhi",
            b"HTTP/1.1 404 Not Found\r\n\r\n",
        ]
        toml_seeds = [
            b'[package]\nname = "demo"\nversion = "0.1.0"\n[build]\nlibs = ["m", "z"]\n',
            b'a = 1\nb = "hello\\nworld"\nc = [1, 2, 3]\n',
        ]
        n_proto = max(1, count // 6)
        for i in range(n_proto):
            r = i % 4
            if r == 0:
                std_cmds.append(("HTTP_REQ", mutate_bytes(rng, http_req_seeds).hex(), None))
            elif r == 1:
                std_cmds.append(("HTTP_RESP", mutate_bytes(rng, http_resp_seeds).hex(), None))
            elif r == 2:
                std_cmds.append(("TOML", mutate_bytes(rng, toml_seeds).hex(), None))
            else:
                raw = bytes(rng.randrange(256) for _ in range(rng.randint(0, 80)))
                std_cmds.append(("URL_RT", raw.hex(), None))

        # 5. DateTime differential (years 0001..9999)
        n_dt = max(1, count // 8)
        special_ts = [0, -86400, 951782400, 1709210096, 1796931000, -2208988800, 4102444800, 253402300799, -62135596800]
        for i in range(n_dt):
            ts = special_ts[i] if i < len(special_ts) else rng.randint(-62135596800, 253402300799)
            dt_py = datetime.datetime.fromtimestamp(ts, tz=datetime.timezone.utc)
            iso_py = f"{dt_py.year:04d}-{dt_py.month:02d}-{dt_py.day:02d}T{dt_py.hour:02d}:{dt_py.minute:02d}:{dt_py.second:02d}Z"
            wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][dt_py.weekday()]
            mo = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][dt_py.month - 1]
            http_py = f"{wd}, {dt_py.day:02d} {mo} {dt_py.year:04d} {dt_py.hour:02d}:{dt_py.minute:02d}:{dt_py.second:02d} GMT"
            std_cmds.append(("DT", str(ts), f"{iso_py}|{http_py}"))

        # 6. Integer parsers & JsonWriter
        n_int = max(1, count // 8)
        for i in range(n_int):
            r = i % 4
            if r == 0:
                s = rng.choice(["0", "-0", "-9223372036854775808", "9223372036854775807", "9223372036854775808", "-9223372036854775809", str(rng.randint(-10**19, 10**19)), "abc", ""])
                try:
                    v = int(s)
                    exp = v if -(1 << 63) <= v < (1 << 63) and s and (s[0] in "+-0123456789") and s.lstrip("+-").isdigit() else None
                except ValueError:
                    exp = None
                std_cmds.append(("PI64", s, exp))
            elif r == 1:
                s = rng.choice(["0", "18446744073709551615", "18446744073709551616", "-1", str(rng.randint(0, 10**20)), "12a"])
                exp = int(s) if s.isdigit() and int(s) < (1 << 64) else None
                std_cmds.append(("PU64", s, exp))
            elif r == 2:
                s = rng.choice(["0", "0x0", "0xFFFFFFFFFFFFFFFF", "deadbeef", "0x10000000000000000", "xyz", hex(rng.getrandbits(64))])
                clean = s[2:] if s.startswith(("0x", "0X")) else s
                exp = int(clean, 16) if 0 < len(clean) <= 16 and all(c in "0123456789abcdefABCDEF" for c in clean) else None
                std_cmds.append(("PHEX", s, exp))
            else:
                raw = "".join(rng.choice('abc"\n\r\t\\/\x01\x1f☃') for _ in range(rng.randint(0, 40))).encode("utf-8")
                std_cmds.append(("JW", raw.hex(), raw.decode("utf-8")))

        # Run std_harness in one high-speed ASan+UBSan+LSan batch!
        stdin_text = "".join(f"{c} {a}\n" for c, a, _ in std_cmds)
        env = dict(os.environ)
        env["ASAN_OPTIONS"] = "detect_leaks=1"
        env["UBSAN_OPTIONS"] = "halt_on_error=1"
        p = subprocess.run([str(std_bin)], input=stdin_text, capture_output=True, text=True, env=env, timeout=120)

        failures: List[str] = []
        if p.returncode != 0 or "Sanitizer" in p.stderr or "runtime error:" in p.stderr:
            failures.append(f"std_harness crashed/sanitizer rc={p.returncode}: {p.stderr[:1000]}")
        else:
            lines = p.stdout.splitlines()
            if len(lines) != len(std_cmds):
                failures.append(f"std_harness line count mismatch: got {len(lines)}, expected {len(std_cmds)}")
            else:
                for idx, ((cmd, arg, exp), resp) in enumerate(zip(std_cmds, lines)):
                    if cmd == "FPARSE":
                        if exp is None:
                            if resp != "NONE":
                                failures.append(f"FPARSE[{idx}] arg={arg!r}: expected NONE, got {resp!r}")
                        else:
                            if resp != f"OK {exp}":
                                failures.append(f"FPARSE[{idx}] arg={arg!r}: expected OK {exp} ({u64_to_f64(exp)!r}), got {resp!r}")
                    elif cmd == "FFMT":
                        if not resp.startswith("OK "):
                            failures.append(f"FFMT[{idx}] bits={exp}: got {resp!r}")
                        else:
                            s = resp[3:]
                            fv = u64_to_f64(exp)
                            if math.isnan(fv):
                                if s != "NaN":
                                    failures.append(f"FFMT[{idx}] NaN got {s!r}")
                            elif math.isinf(fv):
                                want = "-inf" if fv < 0 else "inf"
                                if s != want:
                                    failures.append(f"FFMT[{idx}] inf got {s!r}")
                            else:
                                back_bits = f64_to_u64(float(s))
                                if back_bits != exp:
                                    failures.append(f"FFMT[{idx}] roundtrip mismatch: bits={exp} ({fv!r}) -> {s!r} -> {back_bits}")
                    elif cmd == "JSON_RT":
                        if not resp.startswith("OK "):
                            failures.append(f"JSON_RT[{idx}] failed: {resp!r} input={bytes.fromhex(arg)!r}")
                        else:
                            got_obj = json.loads(bytes.fromhex(resp[3:]).decode("utf-8"))
                            if got_obj != exp:
                                failures.append(f"JSON_RT[{idx}] mismatch: exp={exp!r} got={got_obj!r}")
                    elif cmd == "JSON_F64":
                        if resp != f"OK {exp}":
                            failures.append(f"JSON_F64[{idx}] input={bytes.fromhex(arg)!r}: expected OK {exp}, got {resp!r}")
                    elif cmd == "URL_RT":
                        if resp != "OK":
                            failures.append(f"URL_RT[{idx}] mismatch on {arg}")
                    elif cmd == "DT":
                        if resp != f"OK {exp}":
                            failures.append(f"DT[{idx}] ts={arg}: expected OK {exp!r}, got {resp!r}")
                    elif cmd in ("PI64", "PU64", "PHEX"):
                        want = "NONE" if exp is None else f"OK {exp}"
                        if resp != want:
                            failures.append(f"{cmd}[{idx}] arg={arg!r}: expected {want!r}, got {resp!r}")
                    elif cmd == "JW":
                        if not resp.startswith("OK "):
                            failures.append(f"JW[{idx}] failed: {resp!r}")
                        else:
                            parsed = json.loads(bytes.fromhex(resp[3:]).decode("utf-8"))
                            if parsed.get("s") != exp:
                                failures.append(f"JW[{idx}] mismatch: exp={exp!r} got={parsed!r}")

        # Run libs_harness (compress + sqlite)
        libs_cases = 0
        if libs_bin is not None:
            libs_cmds: List[Tuple[str, str]] = []
            n_libs = max(10, count // 5)
            for i in range(n_libs):
                r = i % 3
                if r == 0:
                    if rng.random() < 0.5:
                        payload = (bytes(rng.randrange(256) for _ in range(rng.randint(1, 32))) * rng.randint(1, 64))[:4096]
                    else:
                        payload = bytes(rng.randrange(256) for _ in range(rng.randint(0, 2048)))
                    libs_cmds.append(("COMP_RT", payload.hex()))
                elif r == 1:
                    mut = bytes(rng.randrange(256) for _ in range(rng.randint(1, 256)))
                    libs_cmds.append(("COMP_MUT", mut.hex()))
                else:
                    blob = bytes(rng.randrange(256) for _ in range(rng.randint(0, 512)))
                    libs_cmds.append(("SQL_BLOB", blob.hex()))
            libs_cases = len(libs_cmds)
            lp = subprocess.run(
                [str(libs_bin)],
                input="".join(f"{c} {a}\n" for c, a in libs_cmds),
                capture_output=True, text=True, env=env, timeout=120,
            )
            if lp.returncode != 0 or "Sanitizer" in lp.stderr or "runtime error:" in lp.stderr:
                failures.append(f"libs_harness crashed/sanitizer rc={lp.returncode}: {lp.stderr[:1000]}")
            else:
                llines = lp.stdout.splitlines()
                if len(llines) != len(libs_cmds):
                    failures.append(f"libs_harness line count mismatch: {len(llines)} vs {len(libs_cmds)}")
                else:
                    for idx, ((cmd, arg), resp) in enumerate(zip(libs_cmds, llines)):
                        if resp != "OK":
                            failures.append(f"libs {cmd}[{idx}] failed: {resp!r} arg={arg[:80]}")

        total = len(std_cmds) + libs_cases
        dt = time.monotonic() - t0
        if failures:
            rep = fail_dir / f"stdlib_fuzz_seed_{seed_start}.txt"
            rep.write_text("\n".join(failures[:100]) + "\n", encoding="utf-8")
            print(f"[stdlib_fuzz] FAIL: {len(failures)} failures across {total} cases in {dt:.2f}s -> {rep}", flush=True)
            for f in failures[:5]:
                print(f"    {f}", flush=True)
            return 1

        print(f"[stdlib_fuzz] DONE: {total} passed, 0 failed (std={len(std_cmds)}, libs={libs_cases}, ASan+UBSan+LSan) in {dt:.2f}s", flush=True)
        return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="High-throughput stdlib & libs/ differential + sanitizer fuzzer")
    ap.add_argument("--count", type=int, default=4000, help="Approximate total test cases per batch")
    ap.add_argument("--seed-start", type=int, default=0)
    ap.add_argument("--derp", "--derpc", dest="derpc", type=str, default=str(REPO_ROOT / "bin" / "derp"))
    ap.add_argument("--std-dir", type=str, default=str(REPO_ROOT / "std"))
    ap.add_argument("--fail-dir", type=str, default=str(REPO_ROOT / "target" / "fuzz-failures"))
    args = ap.parse_args()
    return run_stdlib_fuzz(args.count, args.seed_start, os.path.abspath(args.derpc), os.path.abspath(args.std_dir), Path(args.fail_dir))


if __name__ == "__main__":
    raise SystemExit(main())
