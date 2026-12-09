use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use derp_ast::{ItemKind, Module, ParamMode};
use derp_check::check_modules;
use derp_diag::{DiagBag, Diagnostic, FileId, Severity, SourceMap, Span, escape_json};
use derp_hir::{HirConstVal, HirFnDef, HirProgram, HirTypeDef, Ty};
use derp_parse::parse_module;

pub fn run_stdio() -> ExitCode {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = stdout.lock();
    run_server(&mut reader, &mut writer)
}

pub fn run_server<R: BufRead, W: Write>(reader: &mut R, writer: &mut W) -> ExitCode {
    let mut server = LspServer::new();
    while let Ok(Some(body)) = read_lsp_message(reader) {
        let msg = match parse_json(&body) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let method = msg
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(JsonVal::Null);

        match method.as_str() {
            "initialize" => {
                if let Some(req_id) = id {
                    let result = format!(
                        "{{\"capabilities\":{{\"textDocumentSync\":1,\"hoverProvider\":true,\"definitionProvider\":true}},\"serverInfo\":{{\"name\":\"derp-lsp\",\"version\":\"0.2\"}}}}"
                    );
                    let resp = jsonrpc_result(&req_id, &result);
                    if write_lsp_message(writer, &resp).is_err() {
                        break;
                    }
                }
            }
            "initialized" => {}
            "shutdown" => {
                server.shutdown_requested = true;
                if let Some(req_id) = id {
                    let resp = jsonrpc_result(&req_id, "null");
                    if write_lsp_message(writer, &resp).is_err() {
                        break;
                    }
                }
            }
            "exit" => {
                return ExitCode::SUCCESS;
            }
            "textDocument/didOpen" => {
                if let Some(td) = params.get("textDocument") {
                    if let (Some(uri), Some(text)) = (
                        td.get("uri").and_then(|v| v.as_str()),
                        td.get("text").and_then(|v| v.as_str()),
                    ) {
                        server.docs.insert(uri.to_string(), text.to_string());
                        let notif = server.check_and_build_diagnostics(uri);
                        if write_lsp_message(writer, &notif).is_err() {
                            break;
                        }
                    }
                }
            }
            "textDocument/didChange" => {
                let uri = params
                    .get("textDocument")
                    .and_then(|td| td.get("uri"))
                    .and_then(|v| v.as_str());
                let changes = params.get("contentChanges").and_then(|v| v.as_arr());
                if let (Some(uri), Some(changes)) = (uri, changes) {
                    if let Some(last) = changes.last() {
                        if let Some(text) = last.get("text").and_then(|v| v.as_str()) {
                            server.docs.insert(uri.to_string(), text.to_string());
                            let notif = server.check_and_build_diagnostics(uri);
                            if write_lsp_message(writer, &notif).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
            "textDocument/didSave" => {
                let uri = params
                    .get("textDocument")
                    .and_then(|td| td.get("uri"))
                    .and_then(|v| v.as_str());
                if let Some(uri) = uri {
                    if let Some(text) = params.get("text").and_then(|v| v.as_str()) {
                        server.docs.insert(uri.to_string(), text.to_string());
                    }
                    let notif = server.check_and_build_diagnostics(uri);
                    if write_lsp_message(writer, &notif).is_err() {
                        break;
                    }
                }
            }
            "textDocument/didClose" => {
                let uri = params
                    .get("textDocument")
                    .and_then(|td| td.get("uri"))
                    .and_then(|v| v.as_str());
                if let Some(uri) = uri {
                    server.docs.remove(uri);
                    server.checked.remove(uri);
                    let notif = format!(
                        "{{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{{\"uri\":\"{}\",\"diagnostics\":[]}}}}",
                        escape_json(uri)
                    );
                    if write_lsp_message(writer, &notif).is_err() {
                        break;
                    }
                }
            }
            "textDocument/hover" => {
                if let Some(req_id) = id {
                    let result = server.handle_hover(&params);
                    let resp = jsonrpc_result(&req_id, &result);
                    if write_lsp_message(writer, &resp).is_err() {
                        break;
                    }
                }
            }
            "textDocument/definition" => {
                if let Some(req_id) = id {
                    let result = server.handle_definition(&params);
                    let resp = jsonrpc_result(&req_id, &result);
                    if write_lsp_message(writer, &resp).is_err() {
                        break;
                    }
                }
            }
            _ => {
                if let Some(req_id) = id {
                    let resp = format!(
                        "{{\"jsonrpc\":\"2.0\",\"id\":{},\"error\":{{\"code\":-32601,\"message\":\"Method not found: {}\"}}}}",
                        req_id.to_json_string(),
                        escape_json(&method)
                    );
                    if write_lsp_message(writer, &resp).is_err() {
                        break;
                    }
                }
            }
        }
    }
    ExitCode::SUCCESS
}

fn jsonrpc_result(id: &JsonVal, result_json: &str) -> String {
    format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{}}}",
        id.to_json_string(),
        result_json
    )
}

pub fn read_lsp_message<R: BufRead>(reader: &mut R) -> io::Result<Option<String>> {
    let mut content_length: Option<usize> = None;
    let mut saw_header = false;
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            if !saw_header {
                return Ok(None);
            }
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "EOF while reading LSP headers",
            ));
        }
        saw_header = true;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, val)) = trimmed.split_once(':') {
            if name.trim().eq_ignore_ascii_case("Content-Length") {
                content_length = val.trim().parse::<usize>().ok();
            }
        }
    }
    let len = content_length.ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidData, "missing Content-Length header")
    })?;
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    String::from_utf8(buf).map(Some).map_err(|e| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid UTF-8 in LSP message: {e}"),
        )
    })
}

pub fn write_lsp_message<W: Write>(writer: &mut W, body: &str) -> io::Result<()> {
    write!(writer, "Content-Length: {}\r\n\r\n{}", body.len(), body)?;
    writer.flush()
}

struct CheckedDoc {
    sources: SourceMap,
    program: HirProgram,
    file_id: FileId,
}

struct LspServer {
    docs: HashMap<String, String>,
    checked: HashMap<String, CheckedDoc>,
    shutdown_requested: bool,
}

impl LspServer {
    fn new() -> Self {
        Self {
            docs: HashMap::new(),
            checked: HashMap::new(),
            shutdown_requested: false,
        }
    }

    fn check_and_build_diagnostics(&mut self, uri: &str) -> String {
        let text = self.docs.get(uri).cloned().unwrap_or_default();
        let (checked_doc, diags) = self.analyze_document(uri, &text);
        let diag_json = format_lsp_diagnostics(&diags, &checked_doc.sources, checked_doc.file_id);
        self.checked.insert(uri.to_string(), checked_doc);
        format!(
            "{{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{{\"uri\":\"{}\",\"diagnostics\":{}}}}}",
            escape_json(uri),
            diag_json
        )
    }

    fn analyze_document(&self, uri: &str, text: &str) -> (CheckedDoc, DiagBag) {
        let entry_path = uri_to_path(uri).unwrap_or_else(|| PathBuf::from(uri));
        let base_dir = entry_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let std_dir = crate::find_std_dir(&base_dir);
        let deps = crate::load_nearest_manifest_from(&base_dir)
            .or_else(crate::load_nearest_manifest)
            .map(|m| m.dependencies)
            .unwrap_or_default();

        let mut sources = SourceMap::new();
        let mut loaded: Vec<(String, Module)> = Vec::new();
        let mut visited: HashSet<PathBuf> = HashSet::new();
        let mut diags = DiagBag::new();

        let entry_key = fs::canonicalize(&entry_path).unwrap_or_else(|_| entry_path.clone());
        visited.insert(entry_key.clone());

        let file_id = sources.add_file(uri.to_string(), text.to_string());
        let (entry_mod, parse_diags) = parse_module(file_id, text);
        diags.extend(parse_diags);

        let entry_mod_name = entry_path
            .file_stem()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("main")
            .to_string();

        let mut imports: Vec<(String, PathBuf, Span)> = Vec::new();
        for item in &entry_mod.items {
            if let ItemKind::Import(imp) = &item.kind {
                let rel_parts: Vec<&str> = imp.path.iter().map(|id| id.name.as_str()).collect();
                if !rel_parts.is_empty() {
                    let dep_name = rel_parts.join(".");
                    let dep_path = crate::resolve_import_path(
                        &rel_parts,
                        &base_dir,
                        &base_dir,
                        std_dir.as_deref(),
                        &deps,
                    );
                    imports.push((dep_name, dep_path, item.span));
                }
            }
        }

        for (dep_name, dep_path, imp_span) in imports {
            self.load_dep_recursive(
                &dep_path,
                &base_dir,
                std_dir.as_deref(),
                &deps,
                &dep_name,
                imp_span,
                &mut sources,
                &mut loaded,
                &mut visited,
                &mut diags,
            );
        }

        loaded.push((entry_mod_name, entry_mod));

        let program = if !diags.has_errors() {
            let module_refs: Vec<(&str, &Module)> = loaded
                .iter()
                .map(|(name, m)| (name.as_str(), m))
                .collect();
            let (prog, check_diags) = check_modules(&module_refs);
            diags.extend(check_diags);
            prog
        } else {
            HirProgram::default()
        };

        (
            CheckedDoc {
                sources,
                program,
                file_id,
            },
            diags,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn load_dep_recursive(
        &self,
        path: &Path,
        base_dir: &Path,
        std_dir: Option<&Path>,
        deps: &BTreeMap<String, PathBuf>,
        mod_name: &str,
        import_span: Span,
        sources: &mut SourceMap,
        loaded: &mut Vec<(String, Module)>,
        visited: &mut HashSet<PathBuf>,
        diags: &mut DiagBag,
    ) {
        let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !visited.insert(canon.clone()) {
            return;
        }

        let dep_uri = path_to_uri(&canon);
        let src = if let Some(in_mem) = self.docs.get(&dep_uri) {
            in_mem.clone()
        } else {
            match fs::read_to_string(&canon) {
                Ok(s) => s,
                Err(e) => {
                    diags.push(Diagnostic::error(
                        "DL1000",
                        import_span,
                        format!("failed to load module `{mod_name}` at `{}`: {e}", path.display()),
                    ));
                    return;
                }
            }
        };

        let file_id = sources.add_file(dep_uri, src.clone());
        let (module, parse_diags) = parse_module(file_id, &src);
        diags.extend(parse_diags);

        let current_dir = canon.parent().unwrap_or(base_dir);
        let mut sub_imports: Vec<(String, PathBuf, Span)> = Vec::new();
        for item in &module.items {
            if let ItemKind::Import(imp) = &item.kind {
                let rel_parts: Vec<&str> = imp.path.iter().map(|id| id.name.as_str()).collect();
                if !rel_parts.is_empty() {
                    let dep_name = rel_parts.join(".");
                    let dep_path = crate::resolve_import_path(
                        &rel_parts,
                        base_dir,
                        current_dir,
                        std_dir,
                        deps,
                    );
                    sub_imports.push((dep_name, dep_path, item.span));
                }
            }
        }

        for (sub_name, sub_path, sub_span) in sub_imports {
            self.load_dep_recursive(
                &sub_path,
                base_dir,
                std_dir,
                deps,
                &sub_name,
                sub_span,
                sources,
                loaded,
                visited,
                diags,
            );
        }

        loaded.push((mod_name.to_string(), module));
    }

    fn handle_hover(&self, params: &JsonVal) -> String {
        let (uri, line, character) = match extract_text_doc_position(params) {
            Some(v) => v,
            None => return "null".to_string(),
        };
        let text = match self.docs.get(uri) {
            Some(t) => t,
            None => return "null".to_string(),
        };
        let checked = match self.checked.get(uri) {
            Some(c) => c,
            None => return "null".to_string(),
        };
        let (ident, qual, byte_offset) = match ident_at_position(text, line, character) {
            Some(v) => v,
            None => return "null".to_string(),
        };

        let md = match lookup_hover(&checked.program, checked.file_id, &ident, qual.as_deref(), byte_offset) {
            Some(s) => s,
            None => return "null".to_string(),
        };

        format!(
            "{{\"contents\":{{\"kind\":\"markdown\",\"value\":\"{}\"}}}}",
            escape_json(&md)
        )
    }

    fn handle_definition(&self, params: &JsonVal) -> String {
        let (uri, line, character) = match extract_text_doc_position(params) {
            Some(v) => v,
            None => return "null".to_string(),
        };
        let text = match self.docs.get(uri) {
            Some(t) => t,
            None => return "null".to_string(),
        };
        let checked = match self.checked.get(uri) {
            Some(c) => c,
            None => return "null".to_string(),
        };
        let (ident, qual, byte_offset) = match ident_at_position(text, line, character) {
            Some(v) => v,
            None => return "null".to_string(),
        };

        let span = match lookup_definition_span(
            &checked.program,
            checked.file_id,
            &ident,
            qual.as_deref(),
            byte_offset,
        ) {
            Some(sp) => sp,
            None => return "null".to_string(),
        };

        let file = match checked.sources.get(span.file) {
            Some(f) => f,
            None => return "null".to_string(),
        };
        let target_uri = if file.name.starts_with("file://") {
            file.name.clone()
        } else {
            path_to_uri(Path::new(&file.name))
        };
        let (sl, sc) = file.line_col(span.start);
        let (el, ec) = file.line_col(span.end.max(span.start));

        format!(
            "{{\"uri\":\"{}\",\"range\":{{\"start\":{{\"line\":{},\"character\":{}}},\"end\":{{\"line\":{},\"character\":{}}}}}}}",
            escape_json(&target_uri),
            sl.saturating_sub(1),
            sc.saturating_sub(1),
            el.saturating_sub(1),
            ec.saturating_sub(1),
        )
    }
}

fn format_lsp_diagnostics(diags: &DiagBag, sources: &SourceMap, target_file: FileId) -> String {
    let mut items = Vec::new();
    for d in &diags.items {
        if d.span.file != target_file && sources.get(d.span.file).is_some() {
            continue;
        }
        let (sl, sc, el, ec) = if let Some(f) = sources.get(d.span.file) {
            let (sl, sc) = f.line_col(d.span.start);
            let (el, ec) = f.line_col(d.span.end.max(d.span.start));
            (
                sl.saturating_sub(1),
                sc.saturating_sub(1),
                el.saturating_sub(1),
                ec.saturating_sub(1),
            )
        } else {
            (0, 0, 0, 0)
        };
        let severity = match d.severity {
            Severity::Error => 1,
            Severity::Warning => 2,
        };
        let msg = if let Some(ref help) = d.help {
            format!("{}\nhelp: {}", d.message, help)
        } else {
            d.message.clone()
        };
        items.push(format!(
            "{{\"range\":{{\"start\":{{\"line\":{},\"character\":{}}},\"end\":{{\"line\":{},\"character\":{}}}}},\"severity\":{},\"code\":\"{}\",\"source\":\"derp\",\"message\":\"{}\"}}",
            sl,
            sc,
            el,
            ec,
            severity,
            escape_json(d.code),
            escape_json(&msg),
        ));
    }
    format!("[{}]", items.join(","))
}

fn extract_text_doc_position(params: &JsonVal) -> Option<(&str, u32, u32)> {
    let uri = params
        .get("textDocument")?
        .get("uri")?
        .as_str()?;
    let pos = params.get("position")?;
    let line = pos.get("line")?.as_u64()? as u32;
    let character = pos.get("character")?.as_u64()? as u32;
    Some((uri, line, character))
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn ident_at_position(text: &str, line: u32, character: u32) -> Option<(String, Option<String>, u32)> {
    let mut line_start = 0usize;
    let mut cur_line = 0u32;
    for (idx, b) in text.bytes().enumerate() {
        if cur_line == line {
            line_start = idx;
            break;
        }
        if b == b'\n' {
            cur_line += 1;
            if cur_line == line {
                line_start = idx + 1;
                break;
            }
        }
    }
    if cur_line != line {
        return None;
    }

    let rest = &text[line_start..];
    let line_len = rest
        .find('\n')
        .unwrap_or(rest.len());
    let line_str = rest[..line_len].trim_end_matches('\r');
    let bytes = line_str.as_bytes();
    if bytes.is_empty() {
        return None;
    }

    let mut pos = (character as usize).min(bytes.len());
    if pos == bytes.len() || !is_ident_byte(bytes[pos]) {
        if pos > 0 && is_ident_byte(bytes[pos - 1]) {
            pos -= 1;
        } else {
            return None;
        }
    }

    let mut start = pos;
    while start > 0 && is_ident_byte(bytes[start - 1]) {
        start -= 1;
    }
    let mut end = pos + 1;
    while end < bytes.len() && is_ident_byte(bytes[end]) {
        end += 1;
    }

    let ident = line_str[start..end].to_string();
    let qual = if start >= 2 && bytes[start - 1] == b'.' && is_ident_byte(bytes[start - 2]) {
        let mut q_start = start - 2;
        while q_start > 0 && is_ident_byte(bytes[q_start - 1]) {
            q_start -= 1;
        }
        Some(line_str[q_start..start - 1].to_string())
    } else {
        None
    };

    Some((ident, qual, (line_start + start) as u32))
}

fn format_ty(program: &HirProgram, ty: &Ty) -> String {
    match ty {
        Ty::Prim(p) => p.name().to_string(),
        Ty::Atomic(a) => a.name().to_string(),
        Ty::UnsafeCell(elem) => format!("UnsafeCell[{}]", format_ty(program, elem)),
        Ty::Tuple(elems) => {
            let parts: Vec<String> = elems.iter().map(|e| format_ty(program, e)).collect();
            format!("({})", parts.join(", "))
        }
        Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
            program.get_type(*id).name().to_string()
        }
        Ty::Array { elem, len } => format!("[{}; {}]", format_ty(program, elem), len),
        Ty::Slice(elem) => format!("Slice[{}]", format_ty(program, elem)),
        Ty::MutSlice(elem) => format!("MutSlice[{}]", format_ty(program, elem)),
        Ty::Ptr { is_mut, elem } => {
            if *is_mut {
                format!("*mut {}", format_ty(program, elem))
            } else {
                format!("*const {}", format_ty(program, elem))
            }
        }
        Ty::FnPtr { params, ret, caps, .. } => {
            let ps: Vec<String> = params
                .iter()
                .map(|(m, t)| {
                    let pfx = match m {
                        ParamMode::Read => "",
                        ParamMode::Inout => "inout ",
                        ParamMode::Own => "own ",
                    };
                    format!("{pfx}{}", format_ty(program, t))
                })
                .collect();
            let mut s = format!("fn({})", ps.join(", "));
            if *ret.as_ref() != Ty::UNIT {
                s.push_str(&format!(" -> {}", format_ty(program, ret)));
            }
            if !caps.is_empty() {
                s.push_str(&format!(" can({})", caps.names().join(", ")));
            }
            s
        }
        Ty::Never => "!".to_string(),
    }
}

fn format_fn_signature(program: &HirProgram, f: &HirFnDef) -> String {
    let mut prefix = String::new();
    if f.is_test {
        prefix.push_str("@test\n");
    }
    if f.is_extern {
        prefix.push_str("@extern(\"C\")\n");
    }
    if f.is_export {
        prefix.push_str("@export\n");
    }
    if f.is_irq_handler {
        prefix.push_str("@irq_handler\n");
    }
    let params: Vec<String> = f
        .params
        .iter()
        .map(|p| {
            let mode = match p.mode {
                ParamMode::Read => "",
                ParamMode::Inout => "inout ",
                ParamMode::Own => "own ",
            };
            format!("{mode}{}: {}", p.name, format_ty(program, &p.ty))
        })
        .collect();
    let mut sig = format!("{prefix}fn {}({})", f.name, params.join(", "));
    if f.ret != Ty::UNIT {
        sig.push_str(&format!(" -> {}", format_ty(program, &f.ret)));
    }
    if !f.caps.is_empty() {
        sig.push_str(&format!(" can({})", f.caps.names().join(", ")));
    }
    if !f.trusted_caps.is_empty() {
        sig.push_str(&format!(" trust({})", f.trusted_caps.names().join(", ")));
    }
    sig
}

fn find_fn<'a>(program: &'a HirProgram, ident: &str, qual: Option<&str>) -> Option<&'a HirFnDef> {
    if let Some(q) = qual {
        let dot = format!("{q}.{ident}");
        let colon = format!("{q}::{ident}");
        if let Some(f) = program
            .functions
            .iter()
            .find(|f| f.name == dot || f.name == colon)
        {
            return Some(f);
        }
    }
    program
        .functions
        .iter()
        .find(|f| f.name == ident)
        .or_else(|| {
            let suffix = format!(".{ident}");
            program
                .functions
                .iter()
                .find(|f| f.name.ends_with(&suffix))
        })
}

fn lookup_hover(
    program: &HirProgram,
    file_id: FileId,
    ident: &str,
    qual: Option<&str>,
    byte_offset: u32,
) -> Option<String> {
    if let Some(f) = find_fn(program, ident, qual) {
        return Some(format!("```derp\n{}\n```", format_fn_signature(program, f)));
    }

    if let Some(ty) = program.types.iter().find(|t| t.name() == ident) {
        let body = match ty {
            HirTypeDef::Struct(s) => {
                let kw = if s.is_linear { "linear struct" } else { "struct" };
                let mut out = format!("{kw} {} {{", s.name);
                for field in &s.fields {
                    out.push_str(&format!("\n    {}: {},", field.name, format_ty(program, &field.ty)));
                }
                if !s.fields.is_empty() {
                    out.push('\n');
                }
                out.push_str(&format!("}} // kind: {:?}", s.kind));
                out
            }
            HirTypeDef::Enum(e) => {
                let kw = if e.is_linear { "linear enum" } else { "enum" };
                let mut out = format!("{kw} {} {{", e.name);
                for v in &e.variants {
                    if v.fields.is_empty() {
                        out.push_str(&format!("\n    {},", v.name));
                    } else {
                        let fs: Vec<String> = v
                            .fields
                            .iter()
                            .map(|t| format_ty(program, t))
                            .collect();
                        out.push_str(&format!("\n    {}({}),", v.name, fs.join(", ")));
                    }
                }
                if !e.variants.is_empty() {
                    out.push('\n');
                }
                out.push_str(&format!("}} // kind: {:?}", e.kind));
                out
            }
            HirTypeDef::Distinct(d) => {
                format!(
                    "type {} = distinct {}; // kind: {:?}",
                    d.name,
                    format_ty(program, &d.underlying),
                    d.kind
                )
            }
            HirTypeDef::Bitfield(b) => {
                let mut out = format!("bitfield {}: {} {{", b.name, b.repr.name());
                for field in &b.fields {
                    out.push_str(&format!("\n    {}: {}..{},", field.name, field.lo, field.hi));
                }
                if !b.fields.is_empty() {
                    out.push('\n');
                }
                out.push('}');
                out
            }
        };
        return Some(format!("```derp\n{body}\n```"));
    }

    if let Some(c) = program.consts.iter().find(|c| c.name == ident) {
        let val = format_const_val(&c.value);
        return Some(format!(
            "```derp\nconst {}: {} = {};\n```",
            c.name,
            format_ty(program, &c.ty),
            val
        ));
    }

    if let Some(s) = program.statics.iter().find(|s| s.name == ident) {
        return Some(format!(
            "```derp\nstatic {}: {};\n```",
            s.name,
            format_ty(program, &s.ty)
        ));
    }

    // Check locals/params in enclosing function
    for f in &program.functions {
        if f.span.file == file_id && byte_offset >= f.span.start && byte_offset <= f.span.end {
            if let Some(local) = f.locals.iter().find(|l| l.name == ident) {
                let mut_kw = if local.is_mut { "mut " } else { "" };
                return Some(format!(
                    "```derp\nlet {}{}: {}\n```",
                    mut_kw,
                    local.name,
                    format_ty(program, &local.ty)
                ));
            }
        }
    }

    None
}

fn format_const_val(val: &HirConstVal) -> String {
    match val {
        HirConstVal::Int(v) => v.to_string(),
        HirConstVal::Uint(v) => v.to_string(),
        HirConstVal::Float(v) => v.to_string(),
        HirConstVal::Bool(v) => v.to_string(),
        HirConstVal::Str(s) => format!("{s:?}"),
        HirConstVal::Array(elems) => {
            let parts: Vec<String> = elems.iter().map(format_const_val).collect();
            format!("[{}]", parts.join(", "))
        }
        HirConstVal::Tuple(elems) => {
            let parts: Vec<String> = elems.iter().map(format_const_val).collect();
            format!("({})", parts.join(", "))
        }
        HirConstVal::Struct(_) => "{ ... }".to_string(),
        HirConstVal::Atomic(v) | HirConstVal::UnsafeCell(v) => format_const_val(v),
        HirConstVal::FnRef(id) => format!("<fn#{}>", id.0),
    }
}

fn lookup_definition_span(
    program: &HirProgram,
    file_id: FileId,
    ident: &str,
    qual: Option<&str>,
    byte_offset: u32,
) -> Option<Span> {
    // Check locals/params in enclosing function first for local shadowing
    for f in &program.functions {
        if f.span.file == file_id && byte_offset >= f.span.start && byte_offset <= f.span.end {
            if let Some(local) = f.locals.iter().find(|l| l.name == ident) {
                return Some(local.span);
            }
        }
    }

    if let Some(f) = find_fn(program, ident, qual) {
        return Some(f.span);
    }

    if let Some(ty) = program.types.iter().find(|t| t.name() == ident) {
        let sp = match ty {
            HirTypeDef::Struct(s) => s.span,
            HirTypeDef::Enum(e) => e.span,
            HirTypeDef::Distinct(d) => d.span,
            HirTypeDef::Bitfield(b) => b.span,
        };
        return Some(sp);
    }

    if let Some(c) = program.consts.iter().find(|c| c.name == ident) {
        return Some(c.span);
    }

    if let Some(s) = program.statics.iter().find(|s| s.name == ident) {
        return Some(s.span);
    }

    None
}

fn uri_to_path(uri: &str) -> Option<PathBuf> {
    let stripped = uri.strip_prefix("file://")?;
    let decoded = percent_decode(stripped);
    Some(PathBuf::from(decoded))
}

fn path_to_uri(path: &Path) -> String {
    let s = path.to_string_lossy();
    let mut out = String::from("file://");
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b'~' | b':') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Minimal zero-dependency JSON parser / serializer
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq)]
pub enum JsonVal {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    pub fn get(&self, key: &str) -> Option<&JsonVal> {
        match self {
            JsonVal::Obj(map) => map.get(key),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    pub fn as_u64(&self) -> Option<u64> {
        match self {
            JsonVal::Int(n) if *n >= 0 => Some(*n as u64),
            JsonVal::Float(f) if *f >= 0.0 => Some(*f as u64),
            _ => None,
        }
    }

    pub fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(v) => Some(v.as_slice()),
            _ => None,
        }
    }

    pub fn to_json_string(&self) -> String {
        match self {
            JsonVal::Null => "null".to_string(),
            JsonVal::Bool(b) => if *b { "true" } else { "false" }.to_string(),
            JsonVal::Int(n) => n.to_string(),
            JsonVal::Float(f) => f.to_string(),
            JsonVal::Str(s) => format!("\"{}\"", escape_json(s)),
            JsonVal::Arr(arr) => {
                let parts: Vec<String> = arr.iter().map(JsonVal::to_json_string).collect();
                format!("[{}]", parts.join(","))
            }
            JsonVal::Obj(map) => {
                let parts: Vec<String> = map
                    .iter()
                    .map(|(k, v)| format!("\"{}\":{}", escape_json(k), v.to_json_string()))
                    .collect();
                format!("{{{}}}", parts.join(","))
            }
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

pub fn parse_json(input: &str) -> Result<JsonVal, String> {
    let mut p = JsonParser {
        bytes: input.as_bytes(),
        pos: 0,
    };
    p.skip_ws();
    let val = p.parse_val()?;
    p.skip_ws();
    if p.pos != p.bytes.len() {
        return Err("trailing characters in JSON".to_string());
    }
    Ok(val)
}

impl<'a> JsonParser<'a> {
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\r' | b'\n')
        {
            self.pos += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_val(&mut self) -> Result<JsonVal, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'n') => self.parse_lit(b"null", JsonVal::Null),
            Some(b't') => self.parse_lit(b"true", JsonVal::Bool(true)),
            Some(b'f') => self.parse_lit(b"false", JsonVal::Bool(false)),
            Some(b'"') => self.parse_string().map(JsonVal::Str),
            Some(b'[') => self.parse_array(),
            Some(b'{') => self.parse_object(),
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            Some(c) => Err(format!("unexpected byte `{}` in JSON", c as char)),
            None => Err("unexpected EOF in JSON".to_string()),
        }
    }

    fn parse_lit(&mut self, lit: &[u8], val: JsonVal) -> Result<JsonVal, String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(val)
        } else {
            Err("invalid JSON literal".to_string())
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') {
            return Err("expected '\"'".to_string());
        }
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            match b {
                b'"' => return Ok(out),
                b'\\' => {
                    if self.pos >= self.bytes.len() {
                        return Err("unterminated escape".to_string());
                    }
                    let esc = self.bytes[self.pos];
                    self.pos += 1;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&code)
                                && self.pos + 2 <= self.bytes.len()
                                && self.bytes[self.pos] == b'\\'
                                && self.bytes[self.pos + 1] == b'u'
                            {
                                self.pos += 2;
                                let lo = self.parse_hex4()?;
                                if (0xDC00..=0xDFFF).contains(&lo) {
                                    let cp = 0x10000
                                        + (((code as u32 - 0xD800) << 10) | (lo as u32 - 0xDC00));
                                    if let Some(ch) = char::from_u32(cp) {
                                        out.push(ch);
                                    }
                                }
                            } else if let Some(ch) = char::from_u32(code as u32) {
                                out.push(ch);
                            }
                        }
                        _ => return Err("unknown JSON escape".to_string()),
                    }
                }
                _ => {
                    // Decode UTF-8 char starting at pos - 1
                    let start = self.pos - 1;
                    let s = std::str::from_utf8(&self.bytes[start..])
                        .map_err(|_| "invalid UTF-8 in JSON string".to_string())?;
                    let ch = s.chars().next().ok_or_else(|| "EOF in string".to_string())?;
                    out.push(ch);
                    self.pos = start + ch.len_utf8();
                }
            }
        }
        Err("unterminated JSON string".to_string())
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err("truncated \\u escape".to_string());
        }
        let mut val: u16 = 0;
        for _ in 0..4 {
            let d = hex_val(self.bytes[self.pos])
                .ok_or_else(|| "invalid hex digit in \\u escape".to_string())?;
            val = (val << 4) | (d as u16);
            self.pos += 1;
        }
        Ok(val)
    }

    fn parse_number(&mut self) -> Result<JsonVal, String> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.pos += 1;
        }
        let mut is_float = false;
        if self.peek() == Some(b'.') {
            is_float = true;
            self.pos += 1;
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            is_float = true;
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| "invalid number".to_string())?;
        if is_float {
            slice
                .parse::<f64>()
                .map(JsonVal::Float)
                .map_err(|_| "invalid float".to_string())
        } else {
            slice
                .parse::<i64>()
                .map(JsonVal::Int)
                .map_err(|_| "invalid int".to_string())
        }
    }

    fn parse_array(&mut self) -> Result<JsonVal, String> {
        self.pos += 1; // '['
        let mut elems = Vec::new();
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(JsonVal::Arr(elems));
        }
        loop {
            elems.push(self.parse_val()?);
            self.skip_ws();
            match self.peek() {
                Some(b',') => {
                    self.pos += 1;
                }
                Some(b']') => {
                    self.pos += 1;
                    return Ok(JsonVal::Arr(elems));
                }
                _ => return Err("expected ',' or ']' in array".to_string()),
            }
        }
    }

    fn parse_object(&mut self) -> Result<JsonVal, String> {
        self.pos += 1; // '{'
        let mut map = BTreeMap::new();
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(JsonVal::Obj(map));
        }
        loop {
            self.skip_ws();
            let key = self.parse_string()?;
            self.skip_ws();
            if self.peek() != Some(b':') {
                return Err("expected ':' in object".to_string());
            }
            self.pos += 1;
            let val = self.parse_val()?;
            map.insert(key, val);
            self.skip_ws();
            match self.peek() {
                Some(b',') => {
                    self.pos += 1;
                }
                Some(b'}') => {
                    self.pos += 1;
                    return Ok(JsonVal::Obj(map));
                }
                _ => return Err("expected ',' or '}' in object".to_string()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn frame(body: &str) -> Vec<u8> {
        format!("Content-Length: {}\r\n\r\n{}", body.len(), body).into_bytes()
    }

    fn read_all_messages(raw: &[u8]) -> Vec<JsonVal> {
        let mut cur = Cursor::new(raw);
        let mut out = Vec::new();
        while let Some(body) = read_lsp_message(&mut cur).unwrap() {
            out.push(parse_json(&body).unwrap());
        }
        out
    }

    #[test]
    fn framing_round_trip() {
        let mut buf = Vec::new();
        write_lsp_message(&mut buf, "{\"hello\":\"world\"}").unwrap();
        write_lsp_message(&mut buf, "{\"n\":42}").unwrap();

        let mut cur = Cursor::new(&buf);
        let m1 = read_lsp_message(&mut cur).unwrap().unwrap();
        let m2 = read_lsp_message(&mut cur).unwrap().unwrap();
        let m3 = read_lsp_message(&mut cur).unwrap();
        assert_eq!(m1, "{\"hello\":\"world\"}");
        assert_eq!(m2, "{\"n\":42}");
        assert_eq!(m3, None);
    }

    #[test]
    fn lsp_initialize_didopen_hover_definition_shutdown() {
        let valid_src = "\
linear struct Handle {
    fd: i32,
}

fn allocate_it(x: u32) -> u32 can(Alloc, Panic) {
    return x + 1u32;
}

fn caller() -> u32 can(Alloc, Panic) {
    return allocate_it(10u32);
}
";
        let invalid_src = "\
fn broken() -> u32 {
    return true;
}
";

        let mut input = Vec::new();
        input.extend(frame(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"processId":null,"rootUri":null,"capabilities":{}}}"#,
        ));
        input.extend(frame(
            r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#,
        ));
        input.extend(frame(&format!(
            r#"{{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{{"textDocument":{{"uri":"file:///tmp/test_valid.derp","languageId":"derp","version":1,"text":"{}"}}}}}}"#,
            escape_json(valid_src)
        )));
        // Hover over `allocate_it` on line 9 (`    return allocate_it(10u32);`), char 12
        input.extend(frame(
            r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/hover","params":{"textDocument":{"uri":"file:///tmp/test_valid.derp"},"position":{"line":9,"character":12}}}"#,
        ));
        // Hover over `Handle` on line 0 (`linear struct Handle {`), char 15
        input.extend(frame(
            r#"{"jsonrpc":"2.0","id":3,"method":"textDocument/hover","params":{"textDocument":{"uri":"file:///tmp/test_valid.derp"},"position":{"line":0,"character":15}}}"#,
        ));
        // Definition of `allocate_it` on line 9, char 12
        input.extend(frame(
            r#"{"jsonrpc":"2.0","id":4,"method":"textDocument/definition","params":{"textDocument":{"uri":"file:///tmp/test_valid.derp"},"position":{"line":9,"character":12}}}"#,
        ));
        // Open invalid file -> should publish DLxxxx diagnostic
        input.extend(frame(&format!(
            r#"{{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{{"textDocument":{{"uri":"file:///tmp/test_invalid.derp","languageId":"derp","version":1,"text":"{}"}}}}}}"#,
            escape_json(invalid_src)
        )));
        input.extend(frame(
            r#"{"jsonrpc":"2.0","id":5,"method":"shutdown","params":null}"#,
        ));
        input.extend(frame(
            r#"{"jsonrpc":"2.0","method":"exit","params":null}"#,
        ));

        let mut reader = Cursor::new(input);
        let mut output = Vec::new();
        let code = run_server(&mut reader, &mut output);
        assert_eq!(code, ExitCode::SUCCESS);

        let msgs = read_all_messages(&output);
        assert_eq!(msgs.len(), 7, "expected 7 LSP messages, got: {msgs:?}");

        // 0: initialize response
        assert_eq!(msgs[0].get("id"), Some(&JsonVal::Int(1)));
        let server_info = msgs[0].get("result").unwrap().get("serverInfo").unwrap();
        assert_eq!(server_info.get("name").unwrap().as_str(), Some("derp-lsp"));
        assert_eq!(server_info.get("version").unwrap().as_str(), Some("0.2"));
        let caps = msgs[0].get("result").unwrap().get("capabilities").unwrap();
        assert_eq!(caps.get("textDocumentSync"), Some(&JsonVal::Int(1)));
        assert_eq!(caps.get("hoverProvider"), Some(&JsonVal::Bool(true)));
        assert_eq!(caps.get("definitionProvider"), Some(&JsonVal::Bool(true)));

        // 1: publishDiagnostics for valid file -> empty
        assert_eq!(
            msgs[1].get("method").unwrap().as_str(),
            Some("textDocument/publishDiagnostics")
        );
        let valid_diags = msgs[1]
            .get("params")
            .unwrap()
            .get("diagnostics")
            .unwrap()
            .as_arr()
            .unwrap();
        assert!(valid_diags.is_empty(), "expected 0 diagnostics, got {valid_diags:?}");

        // 2: hover on allocate_it
        assert_eq!(msgs[2].get("id"), Some(&JsonVal::Int(2)));
        let hover_val = msgs[2]
            .get("result")
            .unwrap()
            .get("contents")
            .unwrap()
            .get("value")
            .unwrap()
            .as_str()
            .unwrap();
        assert!(
            hover_val.contains("fn allocate_it(x: u32) -> u32 can(Alloc, Panic)"),
            "unexpected hover: {hover_val}"
        );

        // 3: hover on Handle (linear struct)
        assert_eq!(msgs[3].get("id"), Some(&JsonVal::Int(3)));
        let handle_hover = msgs[3]
            .get("result")
            .unwrap()
            .get("contents")
            .unwrap()
            .get("value")
            .unwrap()
            .as_str()
            .unwrap();
        assert!(
            handle_hover.contains("linear struct Handle"),
            "unexpected struct hover: {handle_hover}"
        );

        // 4: definition of allocate_it -> line 4
        assert_eq!(msgs[4].get("id"), Some(&JsonVal::Int(4)));
        let def_res = msgs[4].get("result").unwrap();
        assert_eq!(
            def_res.get("uri").unwrap().as_str(),
            Some("file:///tmp/test_valid.derp")
        );
        let def_line = def_res
            .get("range")
            .unwrap()
            .get("start")
            .unwrap()
            .get("line")
            .unwrap()
            .as_u64()
            .unwrap();
        assert_eq!(def_line, 4);

        // 5: publishDiagnostics for invalid file -> DLxxxx error
        assert_eq!(
            msgs[5].get("method").unwrap().as_str(),
            Some("textDocument/publishDiagnostics")
        );
        let inv_diags = msgs[5]
            .get("params")
            .unwrap()
            .get("diagnostics")
            .unwrap()
            .as_arr()
            .unwrap();
        assert!(!inv_diags.is_empty(), "expected diagnostics for invalid code");
        let first_diag = &inv_diags[0];
        let diag_code = first_diag.get("code").unwrap().as_str().unwrap();
        assert!(diag_code.starts_with("DL"), "expected DLxxxx code, got {diag_code}");
        assert_eq!(first_diag.get("severity"), Some(&JsonVal::Int(1)));
        assert_eq!(first_diag.get("source").unwrap().as_str(), Some("derp"));

        // 6: shutdown -> null
        assert_eq!(msgs[6].get("id"), Some(&JsonVal::Int(5)));
        assert_eq!(msgs[6].get("result"), Some(&JsonVal::Null));
    }
}
