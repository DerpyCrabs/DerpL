mod bindgen;
mod fmt;
mod lsp;

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use derp_ast::{ItemKind, Module};
use derp_c23::{EmitOptions, emit_c23, emit_c23_modular, emit_c_header};
use derp_check::{check_modules_with_policy, CheckPolicy};
use derp_diag::{DiagBag, SourceMap, escape_json, format_diagnostics_json};
use derp_hir::{HirProgram, HirTypeDef};
use derp_parse::parse_module;

#[derive(Default)]
struct CliFlags {
    json: bool,
    sanitize: bool,
    freestanding: bool,
    release: bool,
    no_line_directives: bool,
    output: Option<PathBuf>,
    emit_header: Option<PathBuf>,
    cc: Option<String>,
    target: Option<String>,
    emit_obj: bool,
    emit_lib: bool,
    in_place: bool,
    modular: bool,
    cache_dir: Option<PathBuf>,
    jobs: Option<usize>,
    stats: bool,
    test_filter: Option<String>,
    test_list: bool,
    link_libs: Vec<String>,
    link_dirs: Vec<String>,
    extra_args: Vec<String>,
}

fn usage() -> &'static str {
    "DerpLang compiler (derp v0.2)\n\n\
Usage:\n\
  derp check <file.derp> [--json]\n\
  derp emit-c <file.derp> [-o <out.c>] [--freestanding] [--no-lines]\n\
  derp emit-h <file.derp> [-o <out.h>]\n\
  derp bindgen <header.h> [-o <out.derp>] [-- <clang-flags>...]\n\
  derp fmt <file.derp> [--write]\n\
  derp build [file.derp] [-o <out>] [--obj|--lib] [--emit-h <out.h>] [--modular] [--target-dir <dir>] [--jobs <n>] [--stats] [--release] [--sanitize] [--freestanding] [--target <triple>] [--cc <cc>]\n\
  derp run [file.derp] [--modular] [--target-dir <dir>] [--jobs <n>] [--stats] [--release] [--sanitize] [--cc <cc>] [-- <args>...]\n\
  derp test [file.derp] [--filter <substr>] [--list] [--modular] [--target-dir <dir>] [--jobs <n>] [--stats] [--release] [--sanitize] [--cc <cc>]\n\
  derp lsp\n\
  derp clean [--target-dir <dir>]\n\
  derp inspect <file.derp>\n"
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args[0] == "-h" || args[0] == "--help" {
        print!("{}", usage());
        return ExitCode::SUCCESS;
    }

    let cmd = args[0].as_str();
    let mut file: Option<PathBuf> = None;
    let mut flags = CliFlags::default();

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--" => {
                flags.extra_args.extend(args[i + 1..].iter().cloned());
                break;
            }
            "--json" => flags.json = true,
            "--sanitize" => flags.sanitize = true,
            "--freestanding" => flags.freestanding = true,
            "--release" => flags.release = true,
            "--no-lines" => flags.no_line_directives = true,
            "--obj" => flags.emit_obj = true,
            "--lib" => flags.emit_lib = true,
            "--write" | "-w" => flags.in_place = true,
            "--modular" => flags.modular = true,
            "--stats" => flags.stats = true,
            "--list" => flags.test_list = true,
            "--filter" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after --filter");
                    return ExitCode::FAILURE;
                }
                flags.test_filter = Some(args[i].clone());
            }
            "-o" | "--output" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after -o");
                    return ExitCode::FAILURE;
                }
                flags.output = Some(PathBuf::from(&args[i]));
            }
            "--emit-h" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after --emit-h");
                    return ExitCode::FAILURE;
                }
                flags.emit_header = Some(PathBuf::from(&args[i]));
            }
            "--cc" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after --cc");
                    return ExitCode::FAILURE;
                }
                flags.cc = Some(args[i].clone());
            }
            "--target" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after --target");
                    return ExitCode::FAILURE;
                }
                flags.target = Some(args[i].clone());
            }
            "--target-dir" | "--cache-dir" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after --target-dir");
                    return ExitCode::FAILURE;
                }
                flags.cache_dir = Some(PathBuf::from(&args[i]));
            }
            "--jobs" | "-j" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after --jobs");
                    return ExitCode::FAILURE;
                }
                match args[i].parse::<usize>() {
                    Ok(n) if n > 0 => flags.jobs = Some(n),
                    _ => {
                        eprintln!("error: invalid --jobs value `{}`", args[i]);
                        return ExitCode::FAILURE;
                    }
                }
            }
            "-l" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after -l");
                    return ExitCode::FAILURE;
                }
                flags.link_libs.push(args[i].clone());
            }
            arg if arg.starts_with("-l") && arg.len() > 2 => {
                flags.link_libs.push(arg[2..].to_string());
            }
            "-L" => {
                i += 1;
                if i >= args.len() {
                    eprintln!("error: missing argument after -L");
                    return ExitCode::FAILURE;
                }
                flags.link_dirs.push(args[i].clone());
            }
            arg if arg.starts_with("-L") && arg.len() > 2 => {
                flags.link_dirs.push(arg[2..].to_string());
            }
            arg if arg.starts_with('-') => {
                eprintln!("error: unknown flag `{arg}`\n\n{}", usage());
                return ExitCode::FAILURE;
            }
            arg => {
                if file.is_some() {
                    eprintln!("error: unexpected positional argument `{arg}`");
                    return ExitCode::FAILURE;
                }
                file = Some(PathBuf::from(arg));
            }
        }
        i += 1;
    }

    if cmd == "clean" {
        return cmd_clean(&flags);
    }
    if cmd == "lsp" {
        return lsp::run_stdio();
    }

    let manifest = load_nearest_manifest();
    if let Some(ref m) = manifest {
        if !flags.modular && m.modular {
            flags.modular = true;
        }
        if !flags.freestanding && m.freestanding {
            flags.freestanding = true;
        }
        if !flags.release && m.release {
            flags.release = true;
        }
        for lib in &m.libs {
            if !flags.link_libs.contains(lib) {
                flags.link_libs.push(lib.clone());
            }
        }
    }

    let entry_path = if let Some(p) = file {
        p
    } else if let Some(ref m) = manifest {
        let rel = if cmd == "test" {
            m.test.as_deref().or(m.entry.as_deref())
        } else {
            m.entry.as_deref()
        };
        if let Some(rel_path) = rel {
            m.root.join(rel_path)
        } else {
            eprintln!("error: `derp.toml` missing `entry` (or `test`) path\n\n{}", usage());
            return ExitCode::FAILURE;
        }
    } else {
        eprintln!("error: missing input file (and no `derp.toml` found)\n\n{}", usage());
        return ExitCode::FAILURE;
    };

    match cmd {
        "check" => cmd_check(&entry_path, &flags),
        "emit-c" => cmd_emit_c(&entry_path, &flags),
        "emit-h" => cmd_emit_h(&entry_path, &flags),
        "bindgen" => cmd_bindgen(&entry_path, &flags),
        "fmt" => cmd_fmt(&entry_path, &flags),
        "build" => cmd_build(&entry_path, &flags, false),
        "run" => cmd_run(&entry_path, &flags, false),
        "test" => cmd_run(&entry_path, &flags, true),
        "inspect" => cmd_inspect(&entry_path, &flags),
        _ => {
            eprintln!("error: unknown command `{cmd}`\n\n{}", usage());
            ExitCode::FAILURE
        }
    }
}

pub(crate) struct DerpManifest {
    pub(crate) root: PathBuf,
    pub(crate) entry: Option<String>,
    pub(crate) test: Option<String>,
    pub(crate) modular: bool,
    pub(crate) freestanding: bool,
    pub(crate) release: bool,
    pub(crate) libs: Vec<String>,
    pub(crate) dependencies: BTreeMap<String, PathBuf>,
    pub(crate) policy: CheckPolicy,
}

fn parse_dep_path_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') && trimmed.ends_with('}') {
        let inner = &trimmed[1..trimmed.len() - 1];
        for part in inner.split(',') {
            if let Some((k, v)) = part.split_once('=') {
                if k.trim() == "path" {
                    let p = v.trim().trim_matches('"').trim_matches('\'');
                    if !p.is_empty() {
                        return Some(p.to_string());
                    }
                }
            }
        }
        None
    } else {
        let p = trimmed.trim_matches('"').trim_matches('\'');
        if p.is_empty() {
            None
        } else {
            Some(p.to_string())
        }
    }
}

fn parse_toml_string_array(raw: &str) -> Vec<String> {
    let trimmed = raw.trim().trim_start_matches('[').trim_end_matches(']');
    let mut out = Vec::new();
    for part in trimmed.split(',') {
        let item = part.trim().trim_matches('"').trim_matches('\'');
        if !item.is_empty() {
            out.push(item.to_string());
        }
    }
    out
}

pub(crate) fn parse_manifest(root: &Path, text: &str) -> DerpManifest {
    let mut m = DerpManifest {
        root: root.to_path_buf(),
        entry: None,
        test: None,
        modular: false,
        freestanding: false,
        release: false,
        libs: Vec::new(),
        dependencies: BTreeMap::new(),
        policy: CheckPolicy::default(),
    };
    let mut section = String::new();
    for raw_line in text.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim();
            if section == "dependencies" {
                if let Some(rel_or_abs) = parse_dep_path_value(v) {
                    let dep_path = Path::new(&rel_or_abs);
                    let resolved = if dep_path.is_absolute() {
                        dep_path.to_path_buf()
                    } else {
                        m.root.join(dep_path)
                    };
                    m.dependencies.insert(key.to_string(), resolved);
                }
                continue;
            }
            let val = v.trim().trim_matches('"');
            match (section.as_str(), key) {
                ("package", "entry") => m.entry = Some(val.to_string()),
                ("package", "test") => m.test = Some(val.to_string()),
                ("build", "modular") => m.modular = val == "true",
                ("build", "freestanding") => m.freestanding = val == "true",
                ("build", "release") => m.release = val == "true",
                ("build", "libs") => {
                    m.libs.extend(parse_toml_string_array(v));
                }
                ("policy", "forbid_caps") => {
                    m.policy.forbid_caps.extend(parse_toml_string_array(v));
                }
                ("policy", "allow_caps") => {
                    m.policy.allow_caps.extend(parse_toml_string_array(v));
                }
                ("policy", "allow_imports") => {
                    m.policy.allow_imports.extend(parse_toml_string_array(v));
                }
                ("policy", "warn_large_copy_bytes") => {
                    if let Ok(n) = val.parse::<usize>() {
                        m.policy.warn_large_copy_bytes = Some(n);
                    }
                }
                _ => {}
            }
        }
    }
    m
}

pub(crate) fn load_nearest_manifest_from(start_dir: &Path) -> Option<DerpManifest> {
    for ancestor in start_dir.ancestors() {
        let candidate = ancestor.join("derp.toml");
        if candidate.is_file() {
            let text = fs::read_to_string(&candidate).ok()?;
            return Some(parse_manifest(ancestor, &text));
        }
    }
    None
}

pub(crate) fn load_nearest_manifest() -> Option<DerpManifest> {
    let cwd = env::current_dir().ok()?;
    load_nearest_manifest_from(&cwd)
}

fn cmd_clean(flags: &CliFlags) -> ExitCode {
    let dir = if let Some(d) = &flags.cache_dir {
        d.clone()
    } else if let Ok(env_dir) = env::var("DERP_TARGET_DIR") {
        PathBuf::from(env_dir).join("derp")
    } else if let Ok(cwd) = env::current_dir() {
        find_project_root(&cwd.join("dummy")).join("target").join("derp")
    } else {
        PathBuf::from("target/derp")
    };
    if dir.exists() {
        if let Err(e) = fs::remove_dir_all(&dir) {
            eprintln!("error: failed to clean `{}`: {e}", dir.display());
            return ExitCode::FAILURE;
        }
    }
    ExitCode::SUCCESS
}

struct LoadedModule {
    name: String,
    module: Module,
}

pub(crate) fn find_std_dir(base_dir: &Path) -> Option<PathBuf> {
    if let Ok(env_dir) = env::var("DERP_STD_DIR") {
        let p = PathBuf::from(env_dir);
        if p.is_dir() {
            return Some(p);
        }
    }
    for ancestor in base_dir.ancestors() {
        let candidate = ancestor.join("std");
        if candidate.is_dir() {
            return Some(candidate);
        }
    }
    if let Ok(exe) = env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("std");
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    None
}

fn load_and_check(entry_path: &Path) -> Result<(SourceMap, HirProgram, DiagBag), String> {
    let entry_path = fs::canonicalize(entry_path)
        .map_err(|e| format!("failed to open `{}`: {e}", entry_path.display()))?;
    let base_dir = entry_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let std_dir = find_std_dir(&base_dir);
    let manifest = load_nearest_manifest_from(&base_dir).or_else(load_nearest_manifest);
    let deps = manifest
        .as_ref()
        .map(|m| m.dependencies.clone())
        .unwrap_or_default();
    let policy = manifest
        .as_ref()
        .map(|m| m.policy.clone())
        .unwrap_or_default();

    let mut sources = SourceMap::new();
    let mut loaded: Vec<LoadedModule> = Vec::new();
    let mut visited: HashMap<PathBuf, String> = HashMap::new();
    let mut diags = DiagBag::new();

    let entry_mod_name = entry_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("main");

    let _ = load_recursive(
        &entry_path,
        &base_dir,
        std_dir.as_deref(),
        &deps,
        entry_mod_name,
        &mut sources,
        &mut loaded,
        &mut visited,
        &mut diags,
    )?;

    if diags.has_errors() {
        return Ok((sources, HirProgram::default(), diags));
    }

    let module_refs: Vec<(&str, &Module)> = loaded
        .iter()
        .map(|m| (m.name.as_str(), &m.module))
        .collect();
    let (program, check_diags) = check_modules_with_policy(&module_refs, &policy);
    diags.extend(check_diags);
    Ok((sources, program, diags))
}

#[allow(clippy::too_many_arguments)]
fn load_recursive(
    path: &Path,
    base_dir: &Path,
    std_dir: Option<&Path>,
    deps: &BTreeMap<String, PathBuf>,
    mod_name: &str,
    sources: &mut SourceMap,
    loaded: &mut Vec<LoadedModule>,
    visited: &mut HashMap<PathBuf, String>,
    diags: &mut DiagBag,
) -> Result<String, String> {
    let canon = fs::canonicalize(path)
        .map_err(|e| format!("failed to load module `{mod_name}` at `{}`: {e}", path.display()))?;
    if let Some(existing_name) = visited.get(&canon) {
        return Ok(existing_name.clone());
    }
    visited.insert(canon.clone(), mod_name.to_string());

    let src = fs::read_to_string(&canon)
        .map_err(|e| format!("failed to read `{}`: {e}", canon.display()))?;
    let file_id = sources.add_file(canon.display().to_string(), src.clone());
    let (mut module, parse_diags) = parse_module(file_id, &src);
    diags.extend(parse_diags);

    let current_dir = canon.parent().unwrap_or(base_dir);
    let mut imports: Vec<(usize, String, PathBuf)> = Vec::new();
    for (idx, item) in module.items.iter().enumerate() {
        if let ItemKind::Import(imp) = &item.kind {
            let rel_parts: Vec<&str> = imp.path.iter().map(|id| id.name.as_str()).collect();
            if !rel_parts.is_empty() {
                let dep_name = rel_parts.join(".");
                let dep_path =
                    resolve_import_path(&rel_parts, base_dir, current_dir, std_dir, deps);
                imports.push((idx, dep_name, dep_path));
            }
        }
    }

    for (idx, dep_name, dep_path) in imports {
        let actual_name = load_recursive(
            &dep_path,
            base_dir,
            std_dir,
            deps,
            &dep_name,
            sources,
            loaded,
            visited,
            diags,
        )?;
        if actual_name != dep_name {
            let sp = module.items[idx].span;
            if let ItemKind::Import(imp) = &mut module.items[idx].kind {
                imp.path = actual_name
                    .split('.')
                    .map(|seg| derp_ast::Ident::new(seg, sp))
                    .collect();
            }
        }
    }

    loaded.push(LoadedModule {
        name: mod_name.to_string(),
        module,
    });
    Ok(mod_name.to_string())
}

pub(crate) fn resolve_import_path(
    rel_parts: &[&str],
    base_dir: &Path,
    current_dir: &Path,
    std_dir: Option<&Path>,
    deps: &BTreeMap<String, PathBuf>,
) -> PathBuf {
    let build_rel = |root: &Path, parts: &[&str]| {
        let mut p = root.to_path_buf();
        for part in &parts[..parts.len() - 1] {
            p.push(part);
        }
        p.push(format!("{}.derp", parts[parts.len() - 1]));
        p
    };

    let local = build_rel(base_dir, rel_parts);
    if local.exists() {
        return local;
    }

    if current_dir != base_dir {
        let sibling = build_rel(current_dir, rel_parts);
        if sibling.exists() {
            return sibling;
        }
    }

    if let Some((&pkg_name, rest)) = rel_parts.split_first() {
        if let Some(dep_dir) = deps.get(pkg_name) {
            if rest.is_empty() {
                if dep_dir.is_file() {
                    return dep_dir.clone();
                }
                let candidates = [
                    dep_dir.join("lib.derp"),
                    dep_dir.join("mod.derp"),
                    dep_dir.join(format!("{pkg_name}.derp")),
                    dep_dir.join("src").join("lib.derp"),
                    dep_dir.join("src").join("mod.derp"),
                    dep_dir.join("src").join(format!("{pkg_name}.derp")),
                ];
                for c in &candidates {
                    if c.exists() {
                        return c.clone();
                    }
                }
                return candidates[0].clone();
            } else {
                let direct = build_rel(dep_dir, rest);
                if direct.exists() {
                    return direct;
                }
                let in_src = build_rel(&dep_dir.join("src"), rest);
                if in_src.exists() {
                    return in_src;
                }
                let mut dir_mod = dep_dir.clone();
                for part in rest {
                    dir_mod.push(part);
                }
                dir_mod.push("mod.derp");
                if dir_mod.exists() {
                    return dir_mod;
                }
                return direct;
            }
        }
    }

    if rel_parts.len() >= 2 && rel_parts[0] == "std" {
        if let Some(sd) = std_dir {
            let std_candidate = build_rel(sd, &rel_parts[1..]);
            if std_candidate.exists() {
                return std_candidate;
            }
        }
    }

    local
}

fn print_diags(diags: &DiagBag, sources: &SourceMap, json: bool) {
    if json {
        println!("{}", format_diagnostics_json(&diags.items, sources));
    } else {
        for d in &diags.items {
            eprint!("{}", d.format_human(sources));
        }
    }
}

fn cmd_bindgen(header_path: &Path, flags: &CliFlags) -> ExitCode {
    match bindgen::generate_bindings(header_path, &flags.extra_args) {
        Ok(derp_src) => {
            if let Some(out_path) = &flags.output {
                if let Err(e) = fs::write(out_path, derp_src) {
                    eprintln!("error: failed to write `{}`: {e}", out_path.display());
                    return ExitCode::FAILURE;
                }
            } else {
                print!("{derp_src}");
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

fn cmd_fmt(entry_path: &Path, flags: &CliFlags) -> ExitCode {
    let src = match fs::read_to_string(entry_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("error: failed to read `{}`: {e}", entry_path.display());
            return ExitCode::FAILURE;
        }
    };
    let mut sources = SourceMap::new();
    let fid = sources.add_file(entry_path.display().to_string(), src.clone());
    let (module, diags) = parse_module(fid, &src);
    if diags.has_errors() {
        print_diags(&diags, &sources, flags.json);
        return ExitCode::FAILURE;
    }
    let formatted = fmt::format_module(&module);
    if flags.in_place {
        if let Err(e) = fs::write(entry_path, formatted) {
            eprintln!("error: failed to write `{}`: {e}", entry_path.display());
            return ExitCode::FAILURE;
        }
    } else {
        print!("{formatted}");
    }
    ExitCode::SUCCESS
}

fn cmd_check(entry_path: &Path, flags: &CliFlags) -> ExitCode {
    match load_and_check(entry_path) {
        Ok((sources, _program, diags)) => {
            if flags.json || !diags.items.is_empty() {
                print_diags(&diags, &sources, flags.json);
            }
            if diags.has_errors() {
                ExitCode::FAILURE
            } else {
                ExitCode::SUCCESS
            }
        }
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

fn cmd_emit_c(entry_path: &Path, flags: &CliFlags) -> ExitCode {
    let (sources, program, diags) = match load_and_check(entry_path) {
        Ok(res) => res,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    if diags.has_errors() {
        print_diags(&diags, &sources, flags.json);
        return ExitCode::FAILURE;
    }

    let opts = EmitOptions {
        emit_line_directives: !flags.no_line_directives,
        emit_test_harness: false,
        freestanding: flags.freestanding,
    };
    let c_code = emit_c23(&program, &sources, &opts);

    if let Some(out_path) = &flags.output {
        if let Err(e) = fs::write(out_path, c_code) {
            eprintln!("error: failed to write `{}`: {e}", out_path.display());
            return ExitCode::FAILURE;
        }
    } else {
        print!("{c_code}");
    }
    ExitCode::SUCCESS
}

fn cmd_emit_h(entry_path: &Path, flags: &CliFlags) -> ExitCode {
    let (sources, program, diags) = match load_and_check(entry_path) {
        Ok(res) => res,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    if diags.has_errors() {
        print_diags(&diags, &sources, flags.json);
        return ExitCode::FAILURE;
    }

    let header = emit_c_header(&program);
    if let Some(out_path) = &flags.output {
        if let Err(e) = fs::write(out_path, header) {
            eprintln!("error: failed to write `{}`: {e}", out_path.display());
            return ExitCode::FAILURE;
        }
    } else {
        print!("{header}");
    }
    ExitCode::SUCCESS
}

fn add_common_cc_flags(cmd: &mut Command, flags: &CliFlags) {
    cmd.arg("-std=c23")
        .arg("-fno-strict-aliasing")
        .arg("-fwrapv")
        .arg("-Wall")
        .arg("-Wextra")
        .arg("-Wno-unused-parameter")
        .arg("-Wno-unused-variable")
        .arg("-Wno-unused-function");

    if let Some(target) = &flags.target {
        cmd.arg(format!("--target={target}"));
        if target.starts_with("x86_64") && flags.freestanding {
            cmd.arg("-mno-red-zone")
                .arg("-mno-mmx")
                .arg("-mno-sse")
                .arg("-mno-sse2")
                .arg("-mcmodel=kernel");
        }
        if target.starts_with("aarch64") && flags.freestanding {
            cmd.arg("-mgeneral-regs-only");
        }
    }

    if flags.release {
        cmd.arg("-O3");
    } else {
        cmd.arg("-O0").arg("-g");
    }

    if flags.freestanding {
        cmd.arg("-ffreestanding")
            .arg("-fno-builtin")
            .arg("-fno-stack-protector");
    }

    if flags.sanitize && !flags.freestanding {
        cmd.arg("-fsanitize=address,undefined")
            .arg("-fno-sanitize-recover=all");
    }
}

fn compile_c_file(
    c_path: &Path,
    out_path: &Path,
    flags: &CliFlags,
    force_obj: bool,
    include_dir: Option<&Path>,
) -> Result<(), String> {
    let cc = flags.cc.as_deref().unwrap_or("clang");
    let mut cmd = Command::new(cc);
    add_common_cc_flags(&mut cmd, flags);
    if let Some(inc) = include_dir {
        cmd.arg("-I").arg(inc);
    }
    let is_obj_only = force_obj || flags.emit_obj || flags.emit_lib || flags.freestanding;
    if is_obj_only {
        cmd.arg("-c");
    }
    cmd.arg(c_path).arg("-o").arg(out_path);
    if !is_obj_only {
        for dir in &flags.link_dirs {
            cmd.arg(format!("-L{dir}"));
        }
        for lib in &flags.link_libs {
            cmd.arg(format!("-l{lib}"));
        }
    }

    let output = cmd
        .output()
        .map_err(|e| format!("DL5001: failed to spawn C compiler `{cc}`: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(format!(
            "DL5001: C compiler `{cc}` failed:\n{stdout}{stderr}"
        ));
    }
    Ok(())
}

fn link_objects(obj_paths: &[PathBuf], out_path: &Path, flags: &CliFlags) -> Result<(), String> {
    let cc = flags.cc.as_deref().unwrap_or("clang");
    let mut cmd = Command::new(cc);
    if let Some(target) = &flags.target {
        cmd.arg(format!("--target={target}"));
    }
    if flags.sanitize && !flags.freestanding {
        cmd.arg("-fsanitize=address,undefined")
            .arg("-fno-sanitize-recover=all");
    }
    for obj in obj_paths {
        cmd.arg(obj);
    }
    for dir in &flags.link_dirs {
        cmd.arg(format!("-L{dir}"));
    }
    for lib in &flags.link_libs {
        cmd.arg(format!("-l{lib}"));
    }
    cmd.arg("-o").arg(out_path);

    let output = cmd
        .output()
        .map_err(|e| format!("DL5001: failed to spawn linker `{cc}`: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(format!("DL5001: linker `{cc}` failed:\n{stdout}{stderr}"));
    }
    Ok(())
}

fn archive_objects(obj_paths: &[PathBuf], out_path: &Path) -> Result<(), String> {
    let _ = fs::remove_file(out_path);
    let mut cmd = Command::new("ar");
    cmd.arg("rcs").arg(out_path);
    for obj in obj_paths {
        cmd.arg(obj);
    }
    let output = cmd
        .output()
        .map_err(|e| format!("DL5001: failed to spawn `ar`: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "DL5001: `ar` failed:\n{}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Ok(())
}

fn fnv1a_64_chunks(chunks: &[&[u8]]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for chunk in chunks {
        for &b in *chunk {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0xff;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

struct ModularBuildStats {
    total_units: usize,
    cache_hits: usize,
    compiled: usize,
    compile_ms: f64,
}

fn find_project_root(entry_path: &Path) -> PathBuf {
    let start = fs::canonicalize(entry_path)
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| {
            entry_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .to_path_buf()
        });
    for ancestor in start.ancestors() {
        if ancestor.join("derp.toml").is_file() {
            return ancestor.to_path_buf();
        }
    }
    for ancestor in start.ancestors() {
        if ancestor.join(".git").exists() {
            return ancestor.to_path_buf();
        }
    }
    start
}

fn resolve_cache_dir(flags: &CliFlags, entry_path: &Path) -> PathBuf {
    if let Some(dir) = &flags.cache_dir {
        return dir.clone();
    }
    if let Ok(env_dir) = env::var("DERP_TARGET_DIR") {
        return PathBuf::from(env_dir).join("derp").join("cache");
    }
    find_project_root(entry_path)
        .join("target")
        .join("derp")
        .join("cache")
}

fn compile_modular_objects(
    program: &HirProgram,
    sources: &SourceMap,
    opts: &EmitOptions,
    flags: &CliFlags,
    entry_path: &Path,
) -> Result<(Vec<PathBuf>, ModularBuildStats), String> {
    let modular = emit_c23_modular(program, sources, opts);
    let cache_dir = resolve_cache_dir(flags, entry_path);
    fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("failed to create cache dir `{}`: {e}", cache_dir.display()))?;

    let header_hash = fnv1a_64_chunks(&[modular.shared_header.as_bytes()]);
    let hdr_dir = cache_dir.join(format!("h_{header_hash:016x}"));
    let hdr_path = hdr_dir.join("dl_shared.h");
    if !hdr_path.exists() {
        fs::create_dir_all(&hdr_dir)
            .map_err(|e| format!("failed to create header cache dir: {e}"))?;
        let tmp_hdr = hdr_dir.join(format!("dl_shared.h.tmp.{}", std::process::id()));
        fs::write(&tmp_hdr, &modular.shared_header)
            .map_err(|e| format!("failed to write shared header: {e}"))?;
        fs::rename(&tmp_hdr, &hdr_path)
            .map_err(|e| format!("failed to commit shared header: {e}"))?;
    }

    let cc_sig = format!(
        "cc={}|target={:?}|rel={}|fs={}|san={}",
        flags.cc.as_deref().unwrap_or("clang"),
        flags.target,
        flags.release,
        flags.freestanding,
        flags.sanitize
    );

    let mut obj_paths = Vec::with_capacity(modular.units.len());
    let mut to_compile: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut cache_hits = 0usize;

    for (unit_name, unit_src) in &modular.units {
        let unit_hash = fnv1a_64_chunks(&[
            cc_sig.as_bytes(),
            &header_hash.to_le_bytes(),
            unit_src.as_bytes(),
        ]);
        let obj_path = cache_dir.join(format!("{unit_name}_{unit_hash:016x}.o"));
        if obj_path.exists() {
            cache_hits += 1;
        } else {
            let c_path = cache_dir.join(format!("{unit_name}_{unit_hash:016x}.c"));
            if !c_path.exists() {
                fs::write(&c_path, unit_src)
                    .map_err(|e| format!("failed to write `{}`: {e}", c_path.display()))?;
            }
            to_compile.push((c_path, obj_path.clone()));
        }
        obj_paths.push(obj_path);
    }

    let compiled = to_compile.len();
    let t_compile = Instant::now();

    if !to_compile.is_empty() {
        let max_threads = flags
            .jobs
            .unwrap_or_else(|| {
                std::thread::available_parallelism()
                    .map(|n| n.get())
                    .unwrap_or(4)
            })
            .min(to_compile.len());

        let next_idx = AtomicUsize::new(0);
        let first_err: Mutex<Option<String>> = Mutex::new(None);
        let pid = std::process::id();

        std::thread::scope(|s| {
            for worker in 0..max_threads {
                let next_idx = &next_idx;
                let first_err = &first_err;
                let to_compile = &to_compile;
                let hdr_dir = &hdr_dir;
                s.spawn(move || {
                    loop {
                        if first_err.lock().unwrap().is_some() {
                            break;
                        }
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= to_compile.len() {
                            break;
                        }
                        let (ref c_path, ref obj_path) = to_compile[idx];
                        let tmp_obj = obj_path.with_extension(format!("o.tmp.{pid}.{worker}"));
                        match compile_c_file(c_path, &tmp_obj, flags, true, Some(hdr_dir)) {
                            Ok(()) => {
                                if let Err(e) = fs::rename(&tmp_obj, obj_path) {
                                    let _ = fs::remove_file(&tmp_obj);
                                    let mut guard = first_err.lock().unwrap();
                                    if guard.is_none() {
                                        *guard = Some(format!(
                                            "failed to commit `{}`: {e}",
                                            obj_path.display()
                                        ));
                                    }
                                }
                            }
                            Err(err) => {
                                let _ = fs::remove_file(&tmp_obj);
                                let mut guard = first_err.lock().unwrap();
                                if guard.is_none() {
                                    *guard = Some(err);
                                }
                            }
                        }
                    }
                });
            }
        });

        if let Some(err) = first_err.into_inner().unwrap() {
            return Err(err);
        }
    }

    let stats = ModularBuildStats {
        total_units: modular.units.len(),
        cache_hits,
        compiled,
        compile_ms: t_compile.elapsed().as_secs_f64() * 1000.0,
    };
    Ok((obj_paths, stats))
}

fn cmd_build(entry_path: &Path, flags: &CliFlags, test_mode: bool) -> ExitCode {
    let t_start = Instant::now();
    let (sources, program, diags) = match load_and_check(entry_path) {
        Ok(res) => res,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    let check_ms = t_start.elapsed().as_secs_f64() * 1000.0;
    if diags.has_errors() {
        print_diags(&diags, &sources, flags.json);
        return ExitCode::FAILURE;
    }

    if let Some(ref h_path) = flags.emit_header {
        let header = emit_c_header(&program);
        if let Err(e) = fs::write(h_path, header) {
            eprintln!("error: failed to write `{}`: {e}", h_path.display());
            return ExitCode::FAILURE;
        }
    }

    let opts = EmitOptions {
        emit_line_directives: !flags.no_line_directives,
        emit_test_harness: test_mode,
        freestanding: flags.freestanding,
    };

    let stem = entry_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("derp_out");
    let out_path = flags.output.clone().unwrap_or_else(|| {
        let ext = if flags.emit_lib {
            "a"
        } else if flags.emit_obj || flags.freestanding {
            "o"
        } else {
            "out"
        };
        if flags.emit_lib {
            PathBuf::from(format!("lib{stem}.{ext}"))
        } else {
            PathBuf::from(format!("{stem}.{ext}"))
        }
    });

    if flags.modular && !flags.emit_obj && !(flags.freestanding && !flags.emit_lib) {
        let (obj_paths, stats) =
            match compile_modular_objects(&program, &sources, &opts, flags, entry_path) {
                Ok(res) => res,
                Err(err) => {
                    eprintln!("{err}");
                    return ExitCode::FAILURE;
                }
            };
        let t_link = Instant::now();
        if flags.emit_lib {
            if let Err(err) = archive_objects(&obj_paths, &out_path) {
                eprintln!("{err}");
                return ExitCode::FAILURE;
            }
            let h_path = out_path.with_extension("h");
            let header = emit_c_header(&program);
            if let Err(e) = fs::write(&h_path, header) {
                eprintln!("error: failed to write header `{}`: {e}", h_path.display());
                return ExitCode::FAILURE;
            }
        } else if let Err(err) = link_objects(&obj_paths, &out_path, flags) {
            eprintln!("{err}");
            return ExitCode::FAILURE;
        }
        if flags.stats {
            let link_ms = t_link.elapsed().as_secs_f64() * 1000.0;
            let total_ms = t_start.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "[derp modular] check={:.1}ms units={} hits={} compiled={} cc={:.1}ms link={:.1}ms total={:.1}ms",
                check_ms,
                stats.total_units,
                stats.cache_hits,
                stats.compiled,
                stats.compile_ms,
                link_ms,
                total_ms
            );
        }
        return ExitCode::SUCCESS;
    }

    let c_code = emit_c23(&program, &sources, &opts);
    let c_path = out_path.with_extension("c");

    if let Err(e) = fs::write(&c_path, c_code) {
        eprintln!("error: failed to write `{}`: {e}", c_path.display());
        return ExitCode::FAILURE;
    }

    if flags.emit_lib {
        let obj_path = out_path.with_extension("o");
        if let Err(err) = compile_c_file(&c_path, &obj_path, flags, true, None) {
            eprintln!("{err}");
            return ExitCode::FAILURE;
        }
        let ar_res = archive_objects(&[obj_path.clone()], &out_path);
        let _ = fs::remove_file(&obj_path);
        if let Err(err) = ar_res {
            eprintln!("{err}");
            return ExitCode::FAILURE;
        }
        let h_path = out_path.with_extension("h");
        let header = emit_c_header(&program);
        if let Err(e) = fs::write(&h_path, header) {
            eprintln!("error: failed to write header `{}`: {e}", h_path.display());
            return ExitCode::FAILURE;
        }
    } else if let Err(err) = compile_c_file(&c_path, &out_path, flags, false, None) {
        eprintln!("{err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

fn cmd_run(entry_path: &Path, flags: &CliFlags, test_mode: bool) -> ExitCode {
    let t_start = Instant::now();
    let (sources, mut program, diags) = match load_and_check(entry_path) {
        Ok(res) => res,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    let check_ms = t_start.elapsed().as_secs_f64() * 1000.0;
    if diags.has_errors() {
        print_diags(&diags, &sources, flags.json);
        return ExitCode::FAILURE;
    }

    if test_mode {
        if flags.test_list {
            for f in &program.functions {
                if !f.is_test {
                    continue;
                }
                if let Some(ref substr) = flags.test_filter {
                    if !f.name.contains(substr.as_str()) {
                        continue;
                    }
                }
                println!("{}", f.name);
            }
            return ExitCode::SUCCESS;
        }

        if let Some(ref substr) = flags.test_filter {
            let mut matched = 0usize;
            for f in &mut program.functions {
                if f.is_test {
                    if f.name.contains(substr.as_str()) {
                        matched += 1;
                    } else {
                        f.is_test = false;
                    }
                }
            }
            if matched == 0 {
                println!("0 passed, 0 failed");
                return ExitCode::SUCCESS;
            }
        }
    }

    let opts = EmitOptions {
        emit_line_directives: !flags.no_line_directives,
        emit_test_harness: test_mode,
        freestanding: false,
    };

    let tmp_dir = env::temp_dir().join(format!("derplang-run-{}", std::process::id()));
    if let Err(e) = fs::create_dir_all(&tmp_dir) {
        eprintln!("error: failed to create temp dir: {e}");
        return ExitCode::FAILURE;
    }
    let bin_path = tmp_dir.join("main.out");

    if flags.modular {
        let (obj_paths, stats) =
            match compile_modular_objects(&program, &sources, &opts, flags, entry_path) {
                Ok(res) => res,
                Err(err) => {
                    eprintln!("{err}");
                    let _ = fs::remove_dir_all(&tmp_dir);
                    return ExitCode::FAILURE;
                }
            };
        let t_link = Instant::now();
        if let Err(err) = link_objects(&obj_paths, &bin_path, flags) {
            eprintln!("{err}");
            let _ = fs::remove_dir_all(&tmp_dir);
            return ExitCode::FAILURE;
        }
        if flags.stats {
            let link_ms = t_link.elapsed().as_secs_f64() * 1000.0;
            eprintln!(
                "[derp modular] check={:.1}ms units={} hits={} compiled={} cc={:.1}ms link={:.1}ms",
                check_ms, stats.total_units, stats.cache_hits, stats.compiled, stats.compile_ms, link_ms
            );
        }
    } else {
        let c_code = emit_c23(&program, &sources, &opts);
        let c_path = tmp_dir.join("main.c");
        if let Err(e) = fs::write(&c_path, c_code) {
            eprintln!("error: failed to write temp C file: {e}");
            let _ = fs::remove_dir_all(&tmp_dir);
            return ExitCode::FAILURE;
        }
        if let Err(err) = compile_c_file(&c_path, &bin_path, flags, false, None) {
            eprintln!("{err}");
            let _ = fs::remove_dir_all(&tmp_dir);
            return ExitCode::FAILURE;
        }
    }

    let mut run_cmd = Command::new(&bin_path);
    for arg in &flags.extra_args {
        run_cmd.arg(arg);
    }
    let status = run_cmd.status();
    let _ = fs::remove_dir_all(&tmp_dir);

    match status {
        Ok(st) if st.success() => ExitCode::SUCCESS,
        Ok(st) => {
            if let Some(code) = st.code() {
                ExitCode::from(code as u8)
            } else {
                ExitCode::FAILURE
            }
        }
        Err(e) => {
            eprintln!("error: failed to run compiled binary: {e}");
            ExitCode::FAILURE
        }
    }
}

fn cmd_inspect(entry_path: &Path, _flags: &CliFlags) -> ExitCode {
    let (sources, program, diags) = match load_and_check(entry_path) {
        Ok(res) => res,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    let types_json: Vec<String> = program
        .types
        .iter()
        .map(|ty| {
            let (kind_tag, linear) = match ty {
                HirTypeDef::Struct(s) => ("struct", s.is_linear),
                HirTypeDef::Enum(e) => ("enum", e.is_linear),
                HirTypeDef::Distinct(_) => ("distinct", false),
                HirTypeDef::Bitfield(_) => ("bitfield", false),
            };
            format!(
                "{{\"name\":\"{}\",\"c_name\":\"{}\",\"def\":\"{}\",\"linear\":{},\"kind\":\"{:?}\"}}",
                escape_json(ty.name()),
                escape_json(ty.c_name()),
                kind_tag,
                linear,
                ty.kind(),
            )
        })
        .collect();

    let fns_json: Vec<String> = program
        .functions
        .iter()
        .map(|f| {
            let caps: Vec<String> = f.caps.names().into_iter().map(|c| format!("\"{c}\"")).collect();
            let trusted: Vec<String> = f
                .trusted_caps
                .names()
                .into_iter()
                .map(|c| format!("\"{c}\""))
                .collect();
            format!(
                "{{\"name\":\"{}\",\"c_name\":\"{}\",\"module\":\"{}\",\"extern\":{},\"export\":{},\"test\":{},\"irq_handler\":{},\"caps\":[{}],\"trusted_caps\":[{}]}}",
                escape_json(&f.name),
                escape_json(&f.c_name),
                escape_json(&f.module_name),
                f.is_extern,
                f.is_export,
                f.is_test,
                f.is_irq_handler,
                caps.join(","),
                trusted.join(","),
            )
        })
        .collect();

    let diags_json = format_diagnostics_json(&diags.items, &sources);
    println!(
        "{{\"types\":[{}],\"functions\":[{}],\"diagnostics\":{}}}",
        types_json.join(","),
        fns_json.join(","),
        diags_json,
    );

    if diags.has_errors() {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_manifest_dependencies_table_and_shorthand() {
        let root = PathBuf::from("/workspace/myapp");
        let toml = r#"
[package]
entry = "src/main.derp"
test = "tests/all.derp"

[build]
modular = true
release = false

[dependencies]
math = { path = "../math_pkg" }
util = "vendor/util"
abs_lib = { path = "/opt/derp/abs_lib" }
"#;
        let m = parse_manifest(&root, toml);
        assert_eq!(m.entry.as_deref(), Some("src/main.derp"));
        assert_eq!(m.test.as_deref(), Some("tests/all.derp"));
        assert!(m.modular);
        assert!(!m.release);
        assert_eq!(
            m.dependencies.get("math"),
            Some(&PathBuf::from("/workspace/myapp/../math_pkg"))
        );
        assert_eq!(
            m.dependencies.get("util"),
            Some(&PathBuf::from("/workspace/myapp/vendor/util"))
        );
        assert_eq!(
            m.dependencies.get("abs_lib"),
            Some(&PathBuf::from("/opt/derp/abs_lib"))
        );
    }

    #[test]
    fn resolve_import_from_dependency_dir() {
        let tmp = env::temp_dir().join(format!("derp-dep-unit-{}", std::process::id()));
        let app_dir = tmp.join("app");
        let pkg_dir = tmp.join("mylib");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&pkg_dir).unwrap();
        fs::write(pkg_dir.join("lib.derp"), "pub fn answer() -> u32 { return 42u32; }\n").unwrap();
        fs::write(pkg_dir.join("sub.derp"), "pub fn sub_val() -> u32 { return 7u32; }\n").unwrap();

        let mut deps = BTreeMap::new();
        deps.insert("mylib".to_string(), pkg_dir.clone());

        let root_imp = resolve_import_path(&["mylib"], &app_dir, &app_dir, None, &deps);
        assert_eq!(root_imp, pkg_dir.join("lib.derp"));

        let sub_imp = resolve_import_path(&["mylib", "sub"], &app_dir, &app_dir, None, &deps);
        assert_eq!(sub_imp, pkg_dir.join("sub.derp"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parse_manifest_policy_table() {
        let root = PathBuf::from("/workspace/myapp");
        let toml = r#"
[package]
entry = "src/main.derp"

[policy]
forbid_caps = ["RawPtr", "Asm", "Ffi"]
allow_caps = ["Alloc", "Panic"]
allow_imports = ["std.*", "myapp.*"]
warn_large_copy_bytes = 256
"#;
        let m = parse_manifest(&root, toml);
        assert_eq!(m.policy.forbid_caps, vec!["RawPtr", "Asm", "Ffi"]);
        assert_eq!(m.policy.allow_caps, vec!["Alloc", "Panic"]);
        assert_eq!(m.policy.allow_imports, vec!["std.*", "myapp.*"]);
        assert_eq!(m.policy.warn_large_copy_bytes, Some(256));
    }
}
