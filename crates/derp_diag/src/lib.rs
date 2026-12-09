use std::fmt;

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Default)]
pub struct FileId(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Default)]
pub struct Span {
    pub file: FileId,
    pub start: u32,
    pub end: u32,
}

impl Span {
    pub const fn new(file: FileId, start: u32, end: u32) -> Self {
        Self { file, start, end }
    }

    pub const fn merge(self, other: Span) -> Span {
        Span {
            file: self.file,
            start: if self.start < other.start { self.start } else { other.start },
            end: if self.end > other.end { self.end } else { other.end },
        }
    }
}

#[derive(Clone, Debug)]
pub struct SourceFile {
    pub id: FileId,
    pub name: String,
    pub source: String,
    line_starts: Vec<u32>,
}

impl SourceFile {
    pub fn new(id: FileId, name: impl Into<String>, source: impl Into<String>) -> Self {
        let source = source.into();
        let mut line_starts = vec![0u32];
        for (idx, b) in source.bytes().enumerate() {
            if b == b'\n' {
                line_starts.push((idx + 1) as u32);
            }
        }
        Self {
            id,
            name: name.into(),
            source,
            line_starts,
        }
    }

    /// Returns 1-based (line, column).
    pub fn line_col(&self, offset: u32) -> (u32, u32) {
        let idx = match self.line_starts.binary_search(&offset) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        };
        let line_start = self.line_starts[idx];
        (idx as u32 + 1, offset.saturating_sub(line_start) + 1)
    }

    pub fn line_text(&self, line_1based: u32) -> &str {
        let idx = line_1based.saturating_sub(1) as usize;
        if idx >= self.line_starts.len() {
            return "";
        }
        let start = self.line_starts[idx] as usize;
        let end = if idx + 1 < self.line_starts.len() {
            self.line_starts[idx + 1] as usize
        } else {
            self.source.len()
        };
        self.source[start..end].trim_end_matches(['\r', '\n'])
    }
}

#[derive(Clone, Debug, Default)]
pub struct SourceMap {
    files: Vec<SourceFile>,
}

impl SourceMap {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_file(&mut self, name: impl Into<String>, source: impl Into<String>) -> FileId {
        let id = FileId(self.files.len() as u32);
        self.files.push(SourceFile::new(id, name, source));
        id
    }

    pub fn get(&self, id: FileId) -> Option<&SourceFile> {
        self.files.get(id.0 as usize)
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Severity {
    Error,
    Warning,
}

impl fmt::Display for Severity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Severity::Error => f.write_str("error"),
            Severity::Warning => f.write_str("warning"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Diagnostic {
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
    pub span: Span,
    pub help: Option<String>,
}

impl Diagnostic {
    pub fn error(code: &'static str, span: Span, message: impl Into<String>) -> Self {
        Self {
            code,
            severity: Severity::Error,
            message: message.into(),
            span,
            help: None,
        }
    }

    pub fn warning(code: &'static str, span: Span, message: impl Into<String>) -> Self {
        Self {
            code,
            severity: Severity::Warning,
            message: message.into(),
            span,
            help: None,
        }
    }

    pub fn with_help(mut self, help: impl Into<String>) -> Self {
        self.help = Some(help.into());
        self
    }

    pub fn format_human(&self, map: &SourceMap) -> String {
        let mut out = String::new();
        out.push_str(&format!("{}[{}]: {}\n", self.severity, self.code, self.message));
        if let Some(file) = map.get(self.span.file) {
            let (line, col) = file.line_col(self.span.start);
            out.push_str(&format!("  --> {}:{}:{}\n", file.name, line, col));
            let text = file.line_text(line);
            if !text.is_empty() {
                out.push_str(&format!("   |\n{:>3} | {}\n", line, text));
                let width = self.span.end.saturating_sub(self.span.start).max(1) as usize;
                let pad = col.saturating_sub(1) as usize;
                let clamped_w = width.min(text.len().saturating_sub(pad).max(1));
                out.push_str(&format!("   | {}{}\n", " ".repeat(pad), "^".repeat(clamped_w)));
            }
        }
        if let Some(help) = &self.help {
            out.push_str(&format!("   = help: {}\n", help));
        }
        out
    }

    pub fn format_json(&self, map: &SourceMap) -> String {
        let (file_name, line, col) = map
            .get(self.span.file)
            .map(|f| {
                let (l, c) = f.line_col(self.span.start);
                (f.name.as_str(), l, c)
            })
            .unwrap_or(("<unknown>", 0, 0));
        let help_json = match &self.help {
            Some(h) => format!("\"{}\"", escape_json(h)),
            None => "null".to_string(),
        };
        format!(
            "{{\"code\":\"{}\",\"severity\":\"{}\",\"message\":\"{}\",\"file\":\"{}\",\"line\":{},\"col\":{},\"start\":{},\"end\":{},\"help\":{}}}",
            escape_json(self.code),
            self.severity,
            escape_json(&self.message),
            escape_json(file_name),
            line,
            col,
            self.span.start,
            self.span.end,
            help_json,
        )
    }
}

pub fn format_diagnostics_json(diags: &[Diagnostic], map: &SourceMap) -> String {
    let items: Vec<String> = diags.iter().map(|d| d.format_json(map)).collect();
    format!("[{}]", items.join(","))
}

pub fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

#[derive(Clone, Debug, Default)]
pub struct DiagBag {
    pub items: Vec<Diagnostic>,
}

impl DiagBag {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, diag: Diagnostic) {
        self.items.push(diag);
    }

    pub fn error(&mut self, code: &'static str, span: Span, message: impl Into<String>) {
        self.items.push(Diagnostic::error(code, span, message));
    }

    pub fn has_errors(&self) -> bool {
        self.items.iter().any(|d| d.severity == Severity::Error)
    }

    pub fn extend(&mut self, other: DiagBag) {
        self.items.extend(other.items);
    }
}
