// Generate std/core/unicode_case.derp from official Unicode Character Database (UCD) files.
//
// Download UnicodeData.txt, SpecialCasing.txt, and DerivedCoreProperties.txt from:
//   https://www.unicode.org/Public/17.0.0/ucd/
// into a temporary directory, then run:
//   bun tools/unicode_case.ts <ucd-dir> [-o <output-path>]
//
// Generation runs offline and verifies SHA-256 digests of all input files.
// Source data license: Unicode License v3 (https://www.unicode.org/license.txt),
// Copyright (c) 1991-2026 Unicode, Inc.

import { unicodeData, type UnicodeData } from "./unicode_data";
import { writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type SourceName = "UnicodeData.txt" | "SpecialCasing.txt" | "DerivedCoreProperties.txt";

const DELTA_BIAS = 0x200000; // Fits signed deltas in [-0x10FFFF, +0x10FFFF] inside unsigned 22 bits.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUTPUT = join(ROOT, "std", "core", "unicode_case.derp");

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

function loadSource(ucd: UnicodeData, name: SourceName): { text: string; date: string } {
  const text = ucd.read(name);
  let date = "n/a";
  for (const line of text.split("\n", 20)) {
    if (line.startsWith("# Date:")) {
      date = line.slice("# Date:".length).trim();
      break;
    }
  }
  return { text, date };
}

function packU12(val: number): string {
  assert(val >= 0 && val <= 0xfff, `u12 out of range: ${val}`);
  return (
    String.fromCharCode(48 + ((val >> 6) & 63)) +
    String.fromCharCode(48 + (val & 63))
  );
}

function packU24(val: number): string {
  assert(val >= 0 && val <= 0xffffff, `u24 out of range: ${val}`);
  return (
    String.fromCharCode(48 + ((val >> 18) & 63)) +
    String.fromCharCode(48 + ((val >> 12) & 63)) +
    String.fromCharCode(48 + ((val >> 6) & 63)) +
    String.fromCharCode(48 + (val & 63))
  );
}

function unpackU12(s: string, off: number): number {
  return ((s.charCodeAt(off) - 48) << 6) | (s.charCodeAt(off + 1) - 48);
}

function unpackU24(s: string, off: number): number {
  return (
    ((s.charCodeAt(off) - 48) << 18) |
    ((s.charCodeAt(off + 1) - 48) << 12) |
    ((s.charCodeAt(off + 2) - 48) << 6) |
    (s.charCodeAt(off + 3) - 48)
  );
}

type Range = [number, number];
type Run = { lo: number; span: number; step2: boolean; delta: number };
type Multi = { src: number; dst: number[] };

function mergeRanges(raw: Range[]): Range[] {
  raw.sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const [lo, hi] of raw) {
    assert(lo <= hi && hi <= 0x10ffff, `invalid range ${lo}..${hi}`);
    if (out.length > 0 && out[out.length - 1]![1] + 1 >= lo) {
      out[out.length - 1]![1] = Math.max(out[out.length - 1]![1], hi);
    } else {
      out.push([lo, hi]);
    }
  }
  return out;
}

function buildRuns(map: Map<number, number>): Run[] {
  const entries = [...map.entries()].sort((a, b) => a[0] - b[0]);
  const runs: Run[] = [];
  let i = 0;
  while (i < entries.length) {
    const [lo, dst0] = entries[i]!;
    const delta = dst0 - lo;
    let j = i + 1;
    while (
      j < entries.length &&
      entries[j]![0] === entries[j - 1]![0] + 1 &&
      entries[j]![1] - entries[j]![0] === delta &&
      entries[j]![0] - lo <= 0xfff
    ) {
      j++;
    }
    let k = i + 1;
    while (
      k < entries.length &&
      entries[k]![0] === entries[k - 1]![0] + 2 &&
      entries[k]![1] - entries[k]![0] === delta &&
      entries[k]![0] - lo <= 0xfff
    ) {
      k++;
    }
    if (j - i >= k - i) {
      runs.push({ lo, span: entries[j - 1]![0] - lo, step2: false, delta });
      i = j;
    } else {
      runs.push({ lo, span: entries[k - 1]![0] - lo, step2: true, delta });
      i = k;
    }
  }
  // Verify strict disjointness and ordering.
  for (let idx = 1; idx < runs.length; idx++) {
    const prev = runs[idx - 1]!;
    const cur = runs[idx]!;
    assert(prev.lo + prev.span < cur.lo, `overlapping runs at ${cur.lo.toString(16)}`);
  }
  return runs;
}

function encodeRanges(ranges: Range[]): string {
  return ranges.map(([lo, hi]) => packU24(lo) + packU24(hi)).join("");
}

function encodeRuns(runs: Run[]): string {
  return runs
    .map((r) => {
      const head = r.lo | (r.step2 ? 1 << 21 : 0);
      const biased = r.delta + DELTA_BIAS;
      assert(biased >= 0 && biased <= 0xffffff, `delta out of range: ${r.delta}`);
      return packU24(head) + packU12(r.span) + packU24(biased);
    })
    .join("");
}

function encodeMulti(items: Multi[]): string {
  items.sort((a, b) => a.src - b.src);
  return items
    .map(({ src, dst }) => {
      assert(dst.length >= 1 && dst.length <= 3, `unsupported multi length ${dst.length}`);
      for (const c of dst) assert(c > 0 && c <= 0x10ffff, `invalid target cp ${c}`);
      return (
        packU24(src) +
        packU24(dst[0] ?? 0) +
        packU24(dst[1] ?? 0) +
        packU24(dst[2] ?? 0)
      );
    })
    .join("");
}

function lookupRange(table: string, cp: number): boolean {
  let lo = 0;
  let hi = table.length / 8;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const off = mid * 8;
    const start = unpackU24(table, off);
    const end = unpackU24(table, off + 4);
    if (cp < start) hi = mid;
    else if (cp > end) lo = mid + 1;
    else return true;
  }
  return false;
}

function lookupRun(table: string, cp: number): number {
  let lo = 0;
  let hi = table.length / 10;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const off = mid * 10;
    const head = unpackU24(table, off);
    const start = head & 0x1fffff;
    const span = unpackU12(table, off + 4);
    if (cp < start) {
      hi = mid;
    } else if (cp > start + span) {
      lo = mid + 1;
    } else {
      const step2 = (head >> 21) & 1;
      if (step2 === 1 && ((cp - start) & 1) !== 0) return cp;
      const delta = unpackU24(table, off + 6) - DELTA_BIAS;
      return cp + delta;
    }
  }
  return cp;
}

function lookupMulti(table: string, cp: number): number[] | null {
  let lo = 0;
  let hi = table.length / 16;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const off = mid * 16;
    const src = unpackU24(table, off);
    if (cp < src) hi = mid;
    else if (cp > src) lo = mid + 1;
    else {
      const c0 = unpackU24(table, off + 4);
      const c1 = unpackU24(table, off + 8);
      const c2 = unpackU24(table, off + 12);
      if (c1 === 0) return [c0];
      if (c2 === 0) return [c0, c1];
      return [c0, c1, c2];
    }
  }
  return null;
}

function formatConstString(name: string, packed: string): string {
  return `const ${name}: Slice[u8] = ${JSON.stringify(packed)};`;
}

export function caseTables(ucd: UnicodeData): string {
  const { version: UNICODE_VERSION, digests } = ucd;
  const baseURL = `https://www.unicode.org/Public/${UNICODE_VERSION}/ucd/`;
  const ud = loadSource(ucd, "UnicodeData.txt");
  const sc = loadSource(ucd, "SpecialCasing.txt");
  const dcp = loadSource(ucd, "DerivedCoreProperties.txt");

  // 1. Parse UnicodeData.txt (Simple_Uppercase_Mapping = field 12, Simple_Lowercase_Mapping = field 13).
  const simpleUpper = new Map<number, number>();
  const simpleLower = new Map<number, number>();
  for (const line of ud.text.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const f = line.split(";");
    const cp = parseInt(f[0]!, 16);
    if (f[12]) {
      const target = parseInt(f[12], 16);
      if (target !== cp) simpleUpper.set(cp, target);
    }
    if (f[13]) {
      const target = parseInt(f[13], 16);
      if (target !== cp) simpleLower.set(cp, target);
    }
  }

  // 2. Parse SpecialCasing.txt (unconditional + verify language-insensitive conditional rules).
  const specialLower: Multi[] = [];
  const specialUpper: Multi[] = [];
  const specialLowerMap = new Map<number, number[]>();
  const specialUpperMap = new Map<number, number[]>();
  let sawFinalSigma = false;

  for (const line of sc.text.split("\n")) {
    const clean = line.split("#")[0]!.trim();
    if (!clean) continue;
    const f = clean.split(";").map((s) => s.trim());
    const cp = parseInt(f[0]!, 16);
    const lower = f[1] ? f[1].split(/\s+/).map((x) => parseInt(x, 16)) : [];
    const upper = f[3] ? f[3].split(/\s+/).map((x) => parseInt(x, 16)) : [];
    const cond = f[4] || "";

    if (!cond) {
      const sl = simpleLower.get(cp) ?? cp;
      if (lower.length !== 1 || lower[0] !== sl) {
        specialLower.push({ src: cp, dst: lower });
        specialLowerMap.set(cp, lower);
      }
      const su = simpleUpper.get(cp) ?? cp;
      if (upper.length !== 1 || upper[0] !== su) {
        specialUpper.push({ src: cp, dst: upper });
        specialUpperMap.set(cp, upper);
      }
    } else {
      const tokens = cond.split(/\s+/);
      const isLocaleSpecific = tokens.some((t) => t === "lt" || t === "tr" || t === "az");
      if (!isLocaleSpecific) {
        // Unicode Default Case Conversion only defines Final_Sigma as language-insensitive conditional.
        assert(
          cp === 0x03a3 && cond === "Final_Sigma" && lower.length === 1 && lower[0] === 0x03c2 && upper.length === 1 && upper[0] === 0x03a3,
          `Unexpected language-insensitive conditional SpecialCasing entry: ${clean}`
        );
        sawFinalSigma = true;
      }
    }
  }
  assert(sawFinalSigma, "Missing Final_Sigma entry in SpecialCasing.txt");

  // 3. Parse DerivedCoreProperties.txt for Cased and Case_Ignorable.
  const casedRaw: Range[] = [];
  const ciRaw: Range[] = [];
  const casedSet = new Set<number>();
  const ciSet = new Set<number>();
  for (const line of dcp.text.split("\n")) {
    const clean = line.split("#")[0]!.trim();
    if (!clean) continue;
    const [rangePart, prop] = clean.split(";").map((s) => s.trim());
    if (prop !== "Cased" && prop !== "Case_Ignorable") continue;
    const parts = rangePart!.split("..");
    const lo = parseInt(parts[0]!, 16);
    const hi = parts.length > 1 ? parseInt(parts[1]!, 16) : lo;
    (prop === "Cased" ? casedRaw : ciRaw).push([lo, hi]);
    const set = prop === "Cased" ? casedSet : ciSet;
    for (let cp = lo; cp <= hi; cp++) set.add(cp);
  }

  // 4. Verify invariants relied upon by ASCII fast-paths and O(N) Final_Sigma.
  assert(casedSet.has(0x03a3) && !ciSet.has(0x03a3), "U+03A3 must be Cased and not Case_Ignorable");
  for (let cp = 0; cp < 0x80; cp++) {
    const expectedCased = (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
    assert(casedSet.has(cp) === expectedCased, `Unexpected ASCII Cased at U+${cp.toString(16)}`);
    const expectedCi = cp === 0x27 || cp === 0x2e || cp === 0x3a || cp === 0x5e || cp === 0x60;
    assert(ciSet.has(cp) === expectedCi, `Unexpected ASCII Case_Ignorable at U+${cp.toString(16)}`);
    assert(!specialLowerMap.has(cp) && !specialUpperMap.has(cp), `Unexpected ASCII SpecialCasing at U+${cp.toString(16)}`);
  }
  for (let cp = 0xd800; cp <= 0xdfff; cp++) {
    assert(
      !casedSet.has(cp) && !ciSet.has(cp) && !simpleLower.has(cp) && !simpleUpper.has(cp) && !specialLowerMap.has(cp) && !specialUpperMap.has(cp),
      `Unexpected property/mapping on surrogate U+${cp.toString(16)}`
    );
  }

  // 5. Build and pack tables.
  const casedRanges = mergeRanges(casedRaw);
  const ciRanges = mergeRanges(ciRaw);
  const lowerRuns = buildRuns(simpleLower);
  const upperRuns = buildRuns(simpleUpper);

  const packedCased = encodeRanges(casedRanges);
  const packedCi = encodeRanges(ciRanges);
  const packedLowerRuns = encodeRuns(lowerRuns);
  const packedUpperRuns = encodeRuns(upperRuns);
  const packedLowerMulti = encodeMulti(specialLower);
  const packedUpperMulti = encodeMulti(specialUpper);

  // 6. Exhaustively self-verify every Unicode code point 0..=0x10FFFF.
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    assert(lookupRange(packedCased, cp) === casedSet.has(cp), `Cased mismatch at U+${cp.toString(16)}`);
    assert(lookupRange(packedCi, cp) === ciSet.has(cp), `Case_Ignorable mismatch at U+${cp.toString(16)}`);
    const sl = simpleLower.get(cp) ?? cp;
    assert(lookupRun(packedLowerRuns, cp) === sl, `simple_lowercase mismatch at U+${cp.toString(16)}`);
    const su = simpleUpper.get(cp) ?? cp;
    assert(lookupRun(packedUpperRuns, cp) === su, `simple_uppercase mismatch at U+${cp.toString(16)}`);

    const fullL = lookupMulti(packedLowerMulti, cp) ?? [lookupRun(packedLowerRuns, cp)];
    const expL = specialLowerMap.get(cp) ?? [sl];
    assert(fullL.join(",") === expL.join(","), `full lower mismatch at U+${cp.toString(16)}`);

    const fullU = lookupMulti(packedUpperMulti, cp) ?? [lookupRun(packedUpperRuns, cp)];
    const expU = specialUpperMap.get(cp) ?? [su];
    assert(fullU.join(",") === expU.join(","), `full upper mismatch at U+${cp.toString(16)}`);
  }

  const lines = [
    `// Generated by bun tools/unicode_case.ts <ucd-dir>.`,
    `// Official Unicode Character Database (UCD) ${UNICODE_VERSION} default case conversion tables.`,
    `// Specification: https://www.unicode.org/versions/Unicode${UNICODE_VERSION}/ (Chapter 3, Default Case Algorithms)`,
    `//`,
    `// Provenance:`,
    `//   UnicodeData.txt:           ${baseURL}UnicodeData.txt`,
    `//     SHA-256:                 ${digests["UnicodeData.txt"]}`,
    `//   SpecialCasing.txt:         ${baseURL}SpecialCasing.txt`,
    `//     Date:                    ${sc.date}`,
    `//     SHA-256:                 ${digests["SpecialCasing.txt"]}`,
    `//   DerivedCoreProperties.txt: ${baseURL}DerivedCoreProperties.txt`,
    `//     Date:                    ${dcp.date}`,
    `//     SHA-256:                 ${digests["DerivedCoreProperties.txt"]}`,
    `//`,
    `// License: UNICODE LICENSE V3 (https://www.unicode.org/license.txt)`,
    `// Copyright (c) 1991-2026 Unicode, Inc. All rights reserved.`,
    `// Permission is hereby granted, free of charge, to any person obtaining a copy of`,
    `// Unicode data files and associated documentation to deal in the Data Files without`,
    `// restriction, provided this copyright and permission notice appear with all copies.`,
    `//`,
    `// Table statistics (UCD ${UNICODE_VERSION}):`,
    `//   CASED_RANGES:          ${casedRanges.length} ranges (${packedCased.length} bytes)`,
    `//   CASE_IGNORABLE_RANGES: ${ciRanges.length} ranges (${packedCi.length} bytes)`,
    `//   SIMPLE_LOWER_RUNS:     ${lowerRuns.length} runs (${packedLowerRuns.length} bytes)`,
    `//   SIMPLE_UPPER_RUNS:     ${upperRuns.length} runs (${packedUpperRuns.length} bytes)`,
    `//   SPECIAL_LOWER_MULTI:   ${specialLower.length} entries (${packedLowerMulti.length} bytes)`,
    `//   SPECIAL_UPPER_MULTI:   ${specialUpper.length} entries (${packedUpperMulti.length} bytes)`,
    ``,
    `pub const UNICODE_VERSION: Slice[u8] = "${UNICODE_VERSION}";`,
    ``,
    `const DELTA_BIAS: i32 = ${DELTA_BIAS}i32;`,
    ``,
    `/// Result of mapping a single Unicode scalar value under default case conversion (1..=3 scalars).`,
    `pub struct CaseMapping {`,
    `    pub code_points: [u32; 3],`,
    `    pub len: usize,`,
    `}`,
    ``,
    `impl CaseMapping {`,
    `    pub fn single(cp: u32) -> CaseMapping {`,
    `        return CaseMapping { code_points: [cp, 0u32, 0u32], len: 1usize };`,
    `    }`,
    ``,
    `    pub fn get(self, index: usize) -> Option[u32] {`,
    `        if index >= self.len { return None; }`,
    `        return Some(self.code_points[index]);`,
    `    }`,
    `}`,
    ``,
    `fn unpack_u12(table: Slice[u8], off: usize) -> u32 {`,
    `    return (((table[off] - 48u8) as u32) << 6u32) | ((table[off + 1usize] - 48u8) as u32);`,
    `}`,
    ``,
    `fn unpack_u24(table: Slice[u8], off: usize) -> u32 {`,
    `    return (((table[off] - 48u8) as u32) << 18u32)`,
    `        | (((table[off + 1usize] - 48u8) as u32) << 12u32)`,
    `        | (((table[off + 2usize] - 48u8) as u32) << 6u32)`,
    `        | ((table[off + 3usize] - 48u8) as u32);`,
    `}`,
    ``,
    `fn range_contains(table: Slice[u8], cp: u32) -> bool {`,
    `    var lo = 0usize;`,
    `    var hi = table.len() / 8usize;`,
    `    while lo < hi {`,
    `        let mid = lo + (hi - lo) / 2usize;`,
    `        let off = mid * 8usize;`,
    `        let start = unpack_u24(table, off);`,
    `        let end = unpack_u24(table, off + 4usize);`,
    `        if cp < start {`,
    `            hi = mid;`,
    `        } else if cp > end {`,
    `            lo = mid + 1usize;`,
    `        } else {`,
    `            return true;`,
    `        }`,
    `    }`,
    `    return false;`,
    `}`,
    ``,
    `fn lookup_simple_run(table: Slice[u8], cp: u32) -> u32 {`,
    `    var lo = 0usize;`,
    `    var hi = table.len() / 10usize;`,
    `    while lo < hi {`,
    `        let mid = lo + (hi - lo) / 2usize;`,
    `        let off = mid * 10usize;`,
    `        let head = unpack_u24(table, off);`,
    `        let start = head & 0x1FFFFFu32;`,
    `        let span = unpack_u12(table, off + 4usize);`,
    `        if cp < start {`,
    `            hi = mid;`,
    `        } else if cp > start + span {`,
    `            lo = mid + 1usize;`,
    `        } else {`,
    `            let step2 = (head >> 21u32) & 1u32;`,
    `            if step2 == 1u32 && ((cp - start) & 1u32) != 0u32 {`,
    `                return cp;`,
    `            }`,
    `            let delta = (unpack_u24(table, off + 6usize) as i32) - DELTA_BIAS;`,
    `            return ((cp as i32) + delta) as u32;`,
    `        }`,
    `    }`,
    `    return cp;`,
    `}`,
    ``,
    `fn lookup_special(table: Slice[u8], cp: u32) -> Option[CaseMapping] {`,
    `    var lo = 0usize;`,
    `    var hi = table.len() / 16usize;`,
    `    while lo < hi {`,
    `        let mid = lo + (hi - lo) / 2usize;`,
    `        let off = mid * 16usize;`,
    `        let src = unpack_u24(table, off);`,
    `        if cp < src {`,
    `            hi = mid;`,
    `        } else if cp > src {`,
    `            lo = mid + 1usize;`,
    `        } else {`,
    `            let c0 = unpack_u24(table, off + 4usize);`,
    `            let c1 = unpack_u24(table, off + 8usize);`,
    `            let c2 = unpack_u24(table, off + 12usize);`,
    `            let len = if c1 == 0u32 { 1usize } else if c2 == 0u32 { 2usize } else { 3usize };`,
    `            return Some(CaseMapping { code_points: [c0, c1, c2], len: len });`,
    `        }`,
    `    }`,
    `    return None;`,
    `}`,
    ``,
    `/// DerivedCoreProperties.txt: Cased property (Unicode ${UNICODE_VERSION}).`,
    `pub fn is_cased(cp: u32) -> bool {`,
    `    if cp < 0x80u32 {`,
    `        return (cp >= 0x41u32 && cp <= 0x5Au32) || (cp >= 0x61u32 && cp <= 0x7Au32);`,
    `    }`,
    `    if cp > 0x10FFFFu32 { return false; }`,
    `    return range_contains(CASED_RANGES, cp);`,
    `}`,
    ``,
    `/// DerivedCoreProperties.txt: Case_Ignorable property (Unicode ${UNICODE_VERSION}).`,
    `pub fn is_case_ignorable(cp: u32) -> bool {`,
    `    if cp < 0x80u32 {`,
    `        return cp == 0x27u32 || cp == 0x2Eu32 || cp == 0x3Au32 || cp == 0x5Eu32 || cp == 0x60u32;`,
    `    }`,
    `    if cp > 0x10FFFFu32 { return false; }`,
    `    return range_contains(CASE_IGNORABLE_RANGES, cp);`,
    `}`,
    ``,
    `/// UnicodeData.txt: Simple_Lowercase_Mapping (1-to-1).`,
    `pub fn simple_lowercase(cp: u32) -> u32 {`,
    `    if cp < 0x80u32 {`,
    `        return if cp >= 0x41u32 && cp <= 0x5Au32 { cp + 32u32 } else { cp };`,
    `    }`,
    `    if cp > 0x10FFFFu32 { return cp; }`,
    `    return lookup_simple_run(SIMPLE_LOWER_RUNS, cp);`,
    `}`,
    ``,
    `/// UnicodeData.txt: Simple_Uppercase_Mapping (1-to-1).`,
    `pub fn simple_uppercase(cp: u32) -> u32 {`,
    `    if cp < 0x80u32 {`,
    `        return if cp >= 0x61u32 && cp <= 0x7Au32 { cp - 32u32 } else { cp };`,
    `    }`,
    `    if cp > 0x10FFFFu32 { return cp; }`,
    `    return lookup_simple_run(SIMPLE_UPPER_RUNS, cp);`,
    `}`,
    ``,
    `/// Unconditional full lowercase mapping (SpecialCasing.txt + UnicodeData.txt).`,
    `pub fn to_lowercase_mapping(cp: u32) -> CaseMapping {`,
    `    if cp < 0x80u32 {`,
    `        return CaseMapping.single(if cp >= 0x41u32 && cp <= 0x5Au32 { cp + 32u32 } else { cp });`,
    `    }`,
    `    if cp > 0x10FFFFu32 { return CaseMapping.single(cp); }`,
    `    match lookup_special(SPECIAL_LOWER_MULTI, cp) {`,
    `        Some(m) => return m,`,
    `        None => return CaseMapping.single(lookup_simple_run(SIMPLE_LOWER_RUNS, cp)),`,
    `    }`,
    `}`,
    ``,
    `/// Full lowercase mapping with Unicode Final_Sigma context (SpecialCasing.txt).`,
    `pub fn to_lowercase_mapping_with_context(cp: u32, final_sigma: bool) -> CaseMapping {`,
    `    if cp == 0x03A3u32 && final_sigma {`,
    `        return CaseMapping.single(0x03C2u32);`,
    `    }`,
    `    return to_lowercase_mapping(cp);`,
    `}`,
    ``,
    `/// Unconditional full uppercase mapping (SpecialCasing.txt + UnicodeData.txt).`,
    `pub fn to_uppercase_mapping(cp: u32) -> CaseMapping {`,
    `    if cp < 0x80u32 {`,
    `        return CaseMapping.single(if cp >= 0x61u32 && cp <= 0x7Au32 { cp - 32u32 } else { cp });`,
    `    }`,
    `    if cp > 0x10FFFFu32 { return CaseMapping.single(cp); }`,
    `    match lookup_special(SPECIAL_UPPER_MULTI, cp) {`,
    `        Some(m) => return m,`,
    `        None => return CaseMapping.single(lookup_simple_run(SIMPLE_UPPER_RUNS, cp)),`,
    `    }`,
    `}`,
    ``,
    `// Decodes one UTF-8 scalar value, returning U+FFFD on ill-formed byte sequences.`,
    `fn decode_utf8(s: Slice[u8], inout i: usize) -> u32 {`,
    `    let b0 = s[i];`,
    `    if b0 < 0x80u8 {`,
    `        i += 1usize;`,
    `        return b0 as u32;`,
    `    }`,
    `    let n = s.len();`,
    `    if b0 >= 0xC2u8 && b0 <= 0xDFu8 && i + 1usize < n {`,
    `        let b1 = s[i + 1usize];`,
    `        if (b1 & 0xC0u8) == 0x80u8 {`,
    `            i += 2usize;`,
    `            return (((b0 & 0x1Fu8) as u32) << 6u32) | ((b1 & 0x3Fu8) as u32);`,
    `        }`,
    `    } else if b0 >= 0xE0u8 && b0 <= 0xEFu8 && i + 2usize < n {`,
    `        let b1 = s[i + 1usize];`,
    `        let b2 = s[i + 2usize];`,
    `        let valid_b1 = if b0 == 0xE0u8 { b1 >= 0xA0u8 && b1 <= 0xBFu8 }`,
    `            else if b0 == 0xEDu8 { b1 >= 0x80u8 && b1 <= 0x9Fu8 }`,
    `            else { (b1 & 0xC0u8) == 0x80u8 };`,
    `        if valid_b1 && (b2 & 0xC0u8) == 0x80u8 {`,
    `            i += 3usize;`,
    `            return (((b0 & 0x0Fu8) as u32) << 12u32)`,
    `                | (((b1 & 0x3Fu8) as u32) << 6u32)`,
    `                | ((b2 & 0x3Fu8) as u32);`,
    `        }`,
    `    } else if b0 >= 0xF0u8 && b0 <= 0xF4u8 && i + 3usize < n {`,
    `        let b1 = s[i + 1usize];`,
    `        let b2 = s[i + 2usize];`,
    `        let b3 = s[i + 3usize];`,
    `        let valid_b1 = if b0 == 0xF0u8 { b1 >= 0x90u8 && b1 <= 0xBFu8 }`,
    `            else if b0 == 0xF4u8 { b1 >= 0x80u8 && b1 <= 0x8Fu8 }`,
    `            else { (b1 & 0xC0u8) == 0x80u8 };`,
    `        if valid_b1 && (b2 & 0xC0u8) == 0x80u8 && (b3 & 0xC0u8) == 0x80u8 {`,
    `            i += 4usize;`,
    `            return (((b0 & 0x07u8) as u32) << 18u32)`,
    `                | (((b1 & 0x3Fu8) as u32) << 12u32)`,
    `                | (((b2 & 0x3Fu8) as u32) << 6u32)`,
    `                | ((b3 & 0x3Fu8) as u32);`,
    `        }`,
    `    }`,
    `    i += 1usize;`,
    `    return 0xFFFDu32;`,
    `}`,
    ``,
    `// Decodes one WTF-8 code point (UTF-8 scalars plus 3-byte lone surrogates U+D800..U+DFFF).`,
    `fn decode_wtf8(s: Slice[u8], inout i: usize) -> u32 {`,
    `    let b0 = s[i];`,
    `    if b0 < 0x80u8 {`,
    `        i += 1usize;`,
    `        return b0 as u32;`,
    `    }`,
    `    let n = s.len();`,
    `    if b0 == 0xEDu8 && i + 2usize < n {`,
    `        let b1 = s[i + 1usize];`,
    `        let b2 = s[i + 2usize];`,
    `        if (b1 & 0xC0u8) == 0x80u8 && (b2 & 0xC0u8) == 0x80u8 {`,
    `            i += 3usize;`,
    `            return (((b0 & 0x0Fu8) as u32) << 12u32)`,
    `                | (((b1 & 0x3Fu8) as u32) << 6u32)`,
    `                | ((b2 & 0x3Fu8) as u32);`,
    `        }`,
    `    }`,
    `    return decode_utf8(s, inout i);`,
    `}`,
    ``,
    `// Unicode Standard ${UNICODE_VERSION} Section 3.13, Table 3-17 (Final_Sigma):`,
    `// Checks whether C is NOT followed by (Case_Ignorable)* Cased.`,
    `// Because U+03A3 is not Case_Ignorable, any forward lookahead terminates at or before`,
    `// the next U+03A3, making total lookahead across the entire input strictly O(N).`,
    `fn followed_by_cased(s: Slice[u8], start: usize, allow_surrogates: bool) -> bool {`,
    `    var j = start;`,
    `    while j < s.len() {`,
    `        let cp = if allow_surrogates { decode_wtf8(s, inout j) } else { decode_utf8(s, inout j) };`,
    `        if !is_case_ignorable(cp) {`,
    `            return is_cased(cp);`,
    `        }`,
    `    }`,
    `    return false;`,
    `}`,
    ``,
    `fn map_lowercase_impl[cap E](input: Slice[u8], allow_surrogates: bool, emit: inout scoped fn(u32) -> () can(E)) can(E) {`,
    `    var i = 0usize;`,
    `    var before_cased = false;`,
    `    while i < input.len() {`,
    `        let b0 = input[i];`,
    `        if b0 < 0x80u8 {`,
    `            i += 1usize;`,
    `            let cp = b0 as u32;`,
    `            if cp >= 0x41u32 && cp <= 0x5Au32 {`,
    `                emit(cp + 32u32);`,
    `                before_cased = true;`,
    `            } else if cp >= 0x61u32 && cp <= 0x7Au32 {`,
    `                emit(cp);`,
    `                before_cased = true;`,
    `            } else {`,
    `                emit(cp);`,
    `                if !(cp == 0x27u32 || cp == 0x2Eu32 || cp == 0x3Au32 || cp == 0x5Eu32 || cp == 0x60u32) {`,
    `                    before_cased = false;`,
    `                }`,
    `            }`,
    `            continue;`,
    `        }`,
    `        let cp = if allow_surrogates { decode_wtf8(input, inout i) } else { decode_utf8(input, inout i) };`,
    `        if cp == 0x03A3u32 {`,
    `            if before_cased && !followed_by_cased(input, i, allow_surrogates) {`,
    `                emit(0x03C2u32);`,
    `            } else {`,
    `                emit(0x03C3u32);`,
    `            }`,
    `            before_cased = true;`,
    `            continue;`,
    `        }`,
    `        let mapped = to_lowercase_mapping(cp);`,
    `        for k in 0usize..mapped.len {`,
    `            emit(mapped.code_points[k]);`,
    `        }`,
    `        if !is_case_ignorable(cp) {`,
    `            before_cased = is_cased(cp);`,
    `        }`,
    `    }`,
    `}`,
    ``,
    `fn map_uppercase_impl[cap E](input: Slice[u8], allow_surrogates: bool, emit: inout scoped fn(u32) -> () can(E)) can(E) {`,
    `    var i = 0usize;`,
    `    while i < input.len() {`,
    `        let b0 = input[i];`,
    `        if b0 < 0x80u8 {`,
    `            i += 1usize;`,
    `            let cp = b0 as u32;`,
    `            emit(if cp >= 0x61u32 && cp <= 0x7Au32 { cp - 32u32 } else { cp });`,
    `            continue;`,
    `        }`,
    `        let cp = if allow_surrogates { decode_wtf8(input, inout i) } else { decode_utf8(input, inout i) };`,
    `        let mapped = to_uppercase_mapping(cp);`,
    `        for k in 0usize..mapped.len {`,
    `            emit(mapped.code_points[k]);`,
    `        }`,
    `    }`,
    `}`,
    ``,
    `/// Unicode Default Case Conversion toLowercase(X) over UTF-8, emitting mapped scalar values.`,
    `pub fn map_lowercase_utf8[cap E](input: Slice[u8], emit: inout scoped fn(u32) -> () can(E)) can(E) {`,
    `    map_lowercase_impl(input, false, emit);`,
    `}`,
    ``,
    `/// Unicode Default Case Conversion toUppercase(X) over UTF-8, emitting mapped scalar values.`,
    `pub fn map_uppercase_utf8[cap E](input: Slice[u8], emit: inout scoped fn(u32) -> () can(E)) can(E) {`,
    `    map_uppercase_impl(input, false, emit);`,
    `}`,
    ``,
    `/// Unicode Default Case Conversion toLowercase(X) over WTF-8, strictly preserving lone surrogates.`,
    `pub fn map_lowercase_wtf8[cap E](input: Slice[u8], emit: inout scoped fn(u32) -> () can(E)) can(E) {`,
    `    map_lowercase_impl(input, true, emit);`,
    `}`,
    ``,
    `/// Unicode Default Case Conversion toUppercase(X) over WTF-8, strictly preserving lone surrogates.`,
    `pub fn map_uppercase_wtf8[cap E](input: Slice[u8], emit: inout scoped fn(u32) -> () can(E)) can(E) {`,
    `    map_uppercase_impl(input, true, emit);`,
    `}`,
    ``,
    formatConstString("CASED_RANGES", packedCased),
    formatConstString("CASE_IGNORABLE_RANGES", packedCi),
    formatConstString("SIMPLE_LOWER_RUNS", packedLowerRuns),
    formatConstString("SIMPLE_UPPER_RUNS", packedUpperRuns),
    formatConstString("SPECIAL_LOWER_MULTI", packedLowerMulti),
    formatConstString("SPECIAL_UPPER_MULTI", packedUpperMulti),
    ``,
  ];
  return lines.join("\n");
}

function main() {
  const argv = Bun.argv.slice(2);
  let ucdDir = "";
  let output = DEFAULT_OUTPUT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-o" || arg === "--output") {
      output = resolve(argv[++i] ?? "");
    } else if (!arg.startsWith("-")) {
      ucdDir = resolve(arg);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!ucdDir) {
    throw new Error("Usage: bun tools/unicode_case.ts <ucd-dir> [-o <output-path>]");
  }
  const ucd = unicodeData(ucdDir);
  const code = caseTables(ucd);
  writeFileSync(output, code, "utf8");
  console.log(`Wrote ${output} (${code.length} bytes, Unicode ${ucd.version}, verified 0..=0x10FFFF)`);
}

if (import.meta.main) main();
