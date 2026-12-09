#!/usr/bin/env python3
"""Objective 1:1 file-by-file Rust -> DerpLang parity checker."""
import sys, os, re

def rust_stats(path):
    lines = open(path, errors='replace').readlines()
    prod_loc = 0
    fns = []
    skip_cfg_test = False
    cfg_brace_depth = 0
    saw_open_brace = False
    for ln in lines:
        s = ln.strip()
        # Strip inline // comments for brace tracking
        code_part = s.split('//', 1)[0]
        if skip_cfg_test:
            opens = code_part.count('{')
            closes = code_part.count('}')
            if opens > 0:
                saw_open_brace = True
            cfg_brace_depth += opens - closes
            if saw_open_brace and cfg_brace_depth <= 0:
                skip_cfg_test = False
                cfg_brace_depth = 0
                saw_open_brace = False
            elif not saw_open_brace and code_part.rstrip().endswith(';'):
                skip_cfg_test = False
                cfg_brace_depth = 0
            continue
        if s.startswith('#[cfg(test)]') or s == '#[cfg(test)]':
            skip_cfg_test = True
            cfg_brace_depth = 0
            saw_open_brace = False
            rest = code_part.replace('#[cfg(test)]', '', 1).strip()
            if rest:
                opens = rest.count('{')
                closes = rest.count('}')
                if opens > 0:
                    saw_open_brace = True
                cfg_brace_depth += opens - closes
                if (saw_open_brace and cfg_brace_depth <= 0) or (not saw_open_brace and rest.endswith(';')):
                    skip_cfg_test = False
                    cfg_brace_depth = 0
                    saw_open_brace = False
            continue
        if s and not s.startswith('//'):
            prod_loc += 1
        m = re.match(r'(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]+"\s+)?fn\s+([A-Za-z0-9_]+)', s)
        if m:
            fns.append(m.group(1))
    return prod_loc, fns

def derp_stats(path):
    lines = open(path, errors='replace').readlines()
    prod_loc = 0
    fns = []
    for ln in lines:
        s = ln.strip()
        if s and not s.startswith('//'):
            prod_loc += 1
        m = re.match(r'(?:@[A-Za-z0-9_]+(?:\([^)]*\))?\s+)*(?:pub\s+)?fn\s+([A-Za-z0-9_]+)', s)
        if m:
            fns.append(m.group(1))
    return prod_loc, fns

if __name__ == '__main__':
    if len(sys.argv) != 3:
        print("Usage: parity_check.py <upstream.rs> <ported.derp>")
        sys.exit(2)
    rs_loc, rs_fns = rust_stats(sys.argv[1])
    dp_loc, dp_fns = derp_stats(sys.argv[2])
    rs_set = set(rs_fns)
    dp_set = set(dp_fns)
    matched = rs_set & dp_set
    missing = sorted(rs_set - dp_set)
    loc_pct = (100.0 * dp_loc / rs_loc) if rs_loc else 100.0
    fn_pct = (100.0 * len(dp_fns) / len(rs_fns)) if rs_fns else 100.0
    exact_pct = (100.0 * len(matched) / len(rs_set)) if rs_set else 100.0
    print(f"Rust:  {sys.argv[1]} -> {rs_loc} prod LOC, {len(rs_fns)} fns ({len(rs_set)} unique)")
    print(f"Derp:  {sys.argv[2]} -> {dp_loc} prod LOC, {len(dp_fns)} fns ({len(dp_set)} unique)")
    print(f"Ratio: LOC={loc_pct:.1f}%, fn_count={fn_pct:.1f}%, exact_name_match={exact_pct:.1f}% ({len(matched)}/{len(rs_set)})")
    if missing:
        print(f"Missing exact names ({len(missing)}): {', '.join(missing[:30])}" + (" ..." if len(missing) > 30 else ""))
