#!/usr/bin/env python3
"""Source-mapped JSON line coverage runner for DerpL tests.

Emits C23 with `#line` directives (or uses `derp test`), compiles with Clang
`-fprofile-instr-generate -fcoverage-mapping`, executes the `@test` binary,
merges with `llvm-profdata`, exports LCOV with `llvm-cov`, and maps every C
line hit back to its exact `.derp` source file and line via `#line` directives.
"""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess as sp
import sys
import tempfile

LINE_DIR_FULL_RE = re.compile(r'^#line\s+(\d+)\s+"([^"]+)"')
LINE_DIR_NUM_RE = re.compile(r'^#line\s+(\d+)\s*$')


def run_cmd(cmd, env=None, cwd=None):
    return sp.run(cmd, env=env, cwd=cwd, stdout=sp.PIPE, stderr=sp.PIPE, text=True)


def build_c_to_derp_map(c_path: Path) -> dict[int, tuple[str, int]]:
    mapping: dict[int, tuple[str, int]] = {}
    cur_file: str | None = None
    cur_line = 0
    for c_line_no, raw in enumerate(c_path.read_text(errors="replace").splitlines(), start=1):
        m = LINE_DIR_FULL_RE.match(raw)
        if m:
            cur_line = int(m.group(1))
            cur_file = m.group(2)
            continue
        m2 = LINE_DIR_NUM_RE.match(raw)
        if m2:
            cur_line = int(m2.group(1))
            continue
        if cur_file and cur_file.endswith(".derp") and cur_line > 0:
            mapping[c_line_no] = (cur_file, cur_line)
    return mapping


def parse_lcov(lcov_text: str) -> dict[str, dict[int, int]]:
    files: dict[str, dict[int, int]] = {}
    current = None
    for raw in lcov_text.splitlines():
        if raw.startswith("SF:"):
            path = raw[3:].strip()
            current = files.setdefault(path, {})
        elif raw.startswith("DA:") and current is not None:
            parts = raw[3:].split(",")
            if len(parts) >= 2:
                ln = int(parts[0])
                hits = int(parts[1])
                current[ln] = current.get(ln, 0) + hits
        elif raw == "end_of_record":
            current = None
    return files


def summarize(derp_lines: dict[str, dict[int, int]]):
    report_files = {}
    total_lines = 0
    covered_lines = 0
    for path, lines in sorted(derp_lines.items()):
        if not lines:
            continue
        executed = sorted(ln for ln, cnt in lines.items() if cnt > 0)
        uncovered = sorted(ln for ln, cnt in lines.items() if cnt == 0)
        total = len(lines)
        cov = len(executed)
        total_lines += total
        covered_lines += cov
        report_files[path] = {
            "total_lines": total,
            "covered_lines": cov,
            "coverage_pct": round((100.0 * cov / total) if total else 100.0, 2),
            "uncovered_lines": uncovered,
        }
    return {
        "schema": 1,
        "summary": {
            "files": len(report_files),
            "total_lines": total_lines,
            "covered_lines": covered_lines,
            "coverage_pct": round((100.0 * covered_lines / total_lines) if total_lines else 100.0, 2),
        },
        "files": report_files,
    }


def find_manifest(target_path: Path) -> Path | None:
    if target_path.name == "derp.toml" and target_path.is_file():
        return target_path
    cur = target_path.parent if target_path.is_file() else target_path
    for d in (cur, *cur.parents):
        cand = d / "derp.toml"
        if cand.is_file():
            return cand
    return None


def collect_build_flags(manifest_path: Path | None) -> tuple[list[str], list[str]]:
    """Return (cflags, link_flags) parsed from [build] in derp.toml."""
    cflags: list[str] = []
    link_flags: list[str] = []
    if manifest_path is None:
        return cflags, link_flags
    import shlex
    import tomllib
    manifest = tomllib.loads(manifest_path.read_text())
    build = manifest.get("build", {})
    for cf in build.get("cflags", []):
        if cf not in cflags:
            cflags.append(cf)
    for ldir in build.get("lib_dirs", []):
        resolved = str((manifest_path.parent / ldir).resolve())
        flag = f"-L{resolved}"
        if flag not in link_flags:
            link_flags.append(flag)
    for ldf in build.get("ldflags", []):
        if ldf not in link_flags:
            link_flags.append(ldf)
    for lib in build.get("libs", []):
        flag = f"-l{lib}"
        if flag not in link_flags:
            link_flags.append(flag)
    for pc in build.get("pkg_config", []):
        r_cf = run_cmd(["pkg-config", "--cflags", pc])
        if r_cf.returncode != 0:
            raise RuntimeError(f"pkg-config --cflags failed for '{pc}': {r_cf.stderr.strip()}")
        for tok in shlex.split(r_cf.stdout):
            if tok not in cflags:
                cflags.append(tok)
        r_lb = run_cmd(["pkg-config", "--libs", pc])
        if r_lb.returncode != 0:
            raise RuntimeError(f"pkg-config --libs failed for '{pc}': {r_lb.stderr.strip()}")
        for tok in shlex.split(r_lb.stdout):
            if tok not in link_flags:
                link_flags.append(tok)
    return cflags, link_flags


def main():
    ap = argparse.ArgumentParser(description="Generate source-mapped JSON line coverage for DerpL tests")
    ap.add_argument("target", help="Path to .derp test file or derp.toml manifest")
    ap.add_argument("--derp", default="bin/derp", help="Path to derp compiler binary")
    ap.add_argument("-o", "--out", help="Write JSON report to file instead of stdout")
    ap.add_argument("--filter", help="Optional test filter passed to test binary")
    ap.add_argument("--include-std", action="store_true", help="Include transitive stdlib files in report")
    args = ap.parse_args()

    derp_bin = str(Path(args.derp).resolve())
    target_path = Path(args.target).resolve()
    entry_for_emit = str(target_path)
    extra_inc: list[str] = []
    manifest_path = find_manifest(target_path)
    if target_path.name == "derp.toml":
        import tomllib
        manifest = tomllib.loads(target_path.read_text())
        test_entry = manifest.get("package", {}).get("test") or manifest.get("package", {}).get("entry")
        if test_entry:
            entry_for_emit = str((target_path.parent / test_entry).resolve())
            extra_inc = ["-I", str(target_path.parent)]
    try:
        build_cflags, build_link_flags = collect_build_flags(manifest_path)
    except RuntimeError as exc:
        sys.stderr.write(f"coverage error: {exc}\n")
        return 1

    with tempfile.TemporaryDirectory(prefix="derp-cov-") as tmp:
        tmp_path = Path(tmp)
        c_file = tmp_path / "test_unit.c"
        exe = tmp_path / "test_bin"
        profraw = tmp_path / "default.profraw"
        profdata = tmp_path / "merged.profdata"

        cov_env = dict(os.environ)
        cov_env["LLVM_PROFILE_FILE"] = str(profraw)

        # Emit C23 with `#line` directives and test harness if supported, otherwise run `derp test` with `-o`.
        c_map: dict[int, tuple[str, int]] = {}
        emit = run_cmd([derp_bin, "emit-c", "--test", *extra_inc, entry_for_emit, "-o", str(c_file)], env=cov_env)
        if emit.returncode == 0 and c_file.exists():
            c_map = build_c_to_derp_map(c_file)
            cc_cmd = [
                "clang", "-std=c23", "-fno-strict-aliasing", "-fwrapv",
                "-fprofile-instr-generate", "-fcoverage-mapping", "-O0", "-g",
                *build_cflags,
                str(c_file), "-o", str(exe),
                *build_link_flags,
            ]
            if "-lm" not in build_link_flags:
                cc_cmd.append("-lm")
            if "-lpthread" not in build_link_flags and "-pthread" not in build_link_flags:
                cc_cmd.append("-lpthread")
            cc = run_cmd(cc_cmd, env=cov_env)
            if cc.returncode != 0:
                sys.stderr.write(f"coverage error: clang failed:\n{cc.stderr}\n")
                return 1
            run_args = [str(exe)]
            if args.filter:
                run_args.extend(["--filter", args.filter])
            run_exe = run_cmd(run_args, env=cov_env)
            if run_exe.returncode != 0:
                sys.stderr.write(f"coverage error: tests failed:\n{run_exe.stdout}\n{run_exe.stderr}\n")
                return run_exe.returncode
        else:
            cmd = [
                derp_bin, "test", str(target_path),
                "--cflag", "-fprofile-instr-generate",
                "--cflag", "-fcoverage-mapping",
                "--cflag", "-O0",
                "--cflag", "-g",
                "-o", str(exe),
            ]
            if args.filter:
                cmd.extend(["--filter", args.filter])
            r = run_cmd(cmd, env=cov_env)
            if r.returncode != 0 or not exe.exists():
                sys.stderr.write(f"coverage error: derp test failed:\n{r.stdout}\n{r.stderr}\n")
                return 1

        if not profraw.exists():
            sys.stderr.write("coverage error: no .profraw file generated\n")
            return 1

        pm = run_cmd(["llvm-profdata", "merge", "-sparse", str(profraw), "-o", str(profdata)])
        if pm.returncode != 0:
            sys.stderr.write(f"llvm-profdata failed:\n{pm.stderr}\n")
            return 1

        lc = run_cmd(["llvm-cov", "export", str(exe), f"-instr-profile={profdata}", "-format=lcov"])
        if lc.returncode != 0:
            sys.stderr.write(f"llvm-cov failed:\n{lc.stderr}\n")
            return 1

        raw_files = parse_lcov(lc.stdout)
        derp_lines: dict[str, dict[int, int]] = {}
        line_counts: dict[str, int] = {}
        for sf, line_hits in raw_files.items():
            if sf.endswith(".derp"):
                p = Path(sf)
                max_ln = line_counts.setdefault(sf, len(p.read_text(errors="replace").splitlines()) if p.is_file() else 10**9)
                dst = derp_lines.setdefault(sf, {})
                for ln, hits in line_hits.items():
                    if 1 <= ln <= max_ln:
                        dst[ln] = max(dst.get(ln, 0), hits)
            elif c_map and Path(sf).name == c_file.name:
                for c_ln, hits in line_hits.items():
                    mapped = c_map.get(c_ln)
                    if mapped is not None:
                        dfile, dline = mapped
                        p = Path(dfile)
                        max_ln = line_counts.setdefault(dfile, len(p.read_text(errors="replace").splitlines()) if p.is_file() else 10**9)
                        if 1 <= dline <= max_ln:
                            dst = derp_lines.setdefault(dfile, {})
                            dst[dline] = max(dst.get(dline, 0), hits)

        if not args.include_std:
            std_root = str((Path(os.environ.get("DERP_STD_DIR", str(Path(__file__).resolve().parents[1] / "std")))).resolve())
            if not str(target_path).startswith(std_root + os.sep):
                derp_lines = {k: v for k, v in derp_lines.items() if not str(Path(k).resolve()).startswith(std_root + os.sep)}

        data = summarize(derp_lines)
        out_json = json.dumps(data, indent=2, sort_keys=True) + "\n"
        if args.out:
            Path(args.out).write_text(out_json)
        else:
            sys.stdout.write(out_json)
        return 0


if __name__ == "__main__":
    sys.exit(main())
