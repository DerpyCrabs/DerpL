use derp_diag::{DiagBag, FileId, Span};

#[derive(Clone, Debug, PartialEq)]
pub enum TokenKind {
    // Literals & identifiers
    Ident(String),
    Int { value: u128, suffix: Option<String> },
    Float { value: f64, suffix: Option<String> },
    Char(u8),
    Str(String),

    // Keywords
    Pub,
    Import,
    Const,
    Struct,
    Linear,
    Enum,
    Distinct,
    Type,
    Bitfield,
    Fn,
    Impl,
    Let,
    Var,
    Inout,
    Own,
    Move,
    Can,
    Trust,
    Defer,
    ErrDefer,
    Try,
    If,
    Else,
    Match,
    While,
    Loop,
    For,
    In,
    Return,
    Break,
    Continue,
    As,
    True,
    False,
    Mut,
    SelfKw,

    // Multi-char operators
    WrapPlus,    // +%
    WrapMinus,   // -%
    WrapStar,    // *%
    DotDotDot,   // ...
    DotDotEq,    // ..=
    DotDot,      // ..
    Arrow,       // ->
    FatArrow,    // =>
    EqEq,        // ==
    NotEq,       // !=
    LtEq,        // <=
    GtEq,        // >=
    AndAnd,      // &&
    OrOr,        // ||
    Shl,         // <<
    Shr,         // >>
    PlusEq,      // +=
    MinusEq,     // -=
    StarEq,      // *=
    SlashEq,     // /=
    PercentEq,   // %=
    AmpEq,       // &=
    PipeEq,      // |=
    CaretEq,     // ^=
    ShlEq,       // <<=
    ShrEq,       // >>=

    // Single-char punctuation & operators
    At,
    Dot,
    Comma,
    Colon,
    Semi,
    LParen,
    RParen,
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Amp,
    Pipe,
    Caret,
    Bang,
    Tilde,
    Question,
    Lt,
    Gt,
    Eq,

    Eof,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Token {
    pub kind: TokenKind,
    pub span: Span,
}

pub fn lex(file: FileId, source: &str, diags: &mut DiagBag) -> Vec<Token> {
    let bytes = source.as_bytes();
    let mut pos = 0usize;
    let mut tokens = Vec::new();

    while pos < bytes.len() {
        let start = pos;
        let b = bytes[pos];

        // Whitespace
        if b.is_ascii_whitespace() {
            pos += 1;
            continue;
        }

        // Comments
        if b == b'/' && pos + 1 < bytes.len() && bytes[pos + 1] == b'/' {
            pos += 2;
            while pos < bytes.len() && bytes[pos] != b'\n' {
                pos += 1;
            }
            continue;
        }
        if b == b'/' && pos + 1 < bytes.len() && bytes[pos + 1] == b'*' {
            pos += 2;
            let mut depth = 1usize;
            while pos < bytes.len() && depth > 0 {
                if pos + 1 < bytes.len() && bytes[pos] == b'/' && bytes[pos + 1] == b'*' {
                    depth += 1;
                    pos += 2;
                } else if pos + 1 < bytes.len() && bytes[pos] == b'*' && bytes[pos + 1] == b'/' {
                    depth -= 1;
                    pos += 2;
                } else {
                    pos += 1;
                }
            }
            if depth > 0 {
                diags.error(
                    "DL1002",
                    Span::new(file, start as u32, pos as u32),
                    "unterminated block comment",
                );
            }
            continue;
        }

        // Identifiers & keywords
        if b.is_ascii_alphabetic() || b == b'_' {
            pos += 1;
            while pos < bytes.len() && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'_') {
                pos += 1;
            }
            let text = &source[start..pos];
            let kind = match text {
                "pub" => TokenKind::Pub,
                "import" => TokenKind::Import,
                "const" => TokenKind::Const,
                "struct" => TokenKind::Struct,
                "linear" => TokenKind::Linear,
                "enum" => TokenKind::Enum,
                "distinct" => TokenKind::Distinct,
                "type" => TokenKind::Type,
                "bitfield" => TokenKind::Bitfield,
                "fn" => TokenKind::Fn,
                "impl" => TokenKind::Impl,
                "let" => TokenKind::Let,
                "var" => TokenKind::Var,
                "inout" => TokenKind::Inout,
                "own" => TokenKind::Own,
                "move" => TokenKind::Move,
                "can" => TokenKind::Can,
                "trust" => TokenKind::Trust,
                "defer" => TokenKind::Defer,
                "errdefer" => TokenKind::ErrDefer,
                "try" => TokenKind::Try,
                "if" => TokenKind::If,
                "else" => TokenKind::Else,
                "match" => TokenKind::Match,
                "while" => TokenKind::While,
                "loop" => TokenKind::Loop,
                "for" => TokenKind::For,
                "in" => TokenKind::In,
                "return" => TokenKind::Return,
                "break" => TokenKind::Break,
                "continue" => TokenKind::Continue,
                "as" => TokenKind::As,
                "true" => TokenKind::True,
                "false" => TokenKind::False,
                "mut" => TokenKind::Mut,
                "self" => TokenKind::SelfKw,
                _ => TokenKind::Ident(text.to_string()),
            };
            tokens.push(Token {
                kind,
                span: Span::new(file, start as u32, pos as u32),
            });
            continue;
        }

        // Numeric literals
        if b.is_ascii_digit() {
            let (kind, next_pos) = lex_number(file, source, pos, diags);
            pos = next_pos;
            tokens.push(Token {
                kind,
                span: Span::new(file, start as u32, pos as u32),
            });
            continue;
        }

        // String literal
        if b == b'"' {
            pos += 1;
            let mut val = String::new();
            let mut closed = false;
            while pos < bytes.len() {
                let c = bytes[pos];
                if c == b'"' {
                    pos += 1;
                    closed = true;
                    break;
                }
                if c == b'\\' {
                    pos += 1;
                    if let Some(esc) = lex_escape(file, bytes, &mut pos, start, diags) {
                        val.push(esc as char);
                    }
                } else {
                    let ch = source[pos..].chars().next().unwrap();
                    val.push(ch);
                    pos += ch.len_utf8();
                }
            }
            if !closed {
                diags.error(
                    "DL1002",
                    Span::new(file, start as u32, pos as u32),
                    "unterminated string literal",
                );
            }
            tokens.push(Token {
                kind: TokenKind::Str(val),
                span: Span::new(file, start as u32, pos as u32),
            });
            continue;
        }

        // Char / byte literal
        if b == b'\'' {
            pos += 1;
            let ch_val = if pos < bytes.len() && bytes[pos] == b'\\' {
                pos += 1;
                lex_escape(file, bytes, &mut pos, start, diags).unwrap_or(0)
            } else if pos < bytes.len() && bytes[pos] != b'\'' {
                let v = bytes[pos];
                pos += 1;
                v
            } else {
                diags.error(
                    "DL1002",
                    Span::new(file, start as u32, pos as u32),
                    "empty character literal",
                );
                0
            };
            if pos < bytes.len() && bytes[pos] == b'\'' {
                pos += 1;
            } else {
                diags.error(
                    "DL1002",
                    Span::new(file, start as u32, pos as u32),
                    "unterminated character literal",
                );
            }
            tokens.push(Token {
                kind: TokenKind::Char(ch_val),
                span: Span::new(file, start as u32, pos as u32),
            });
            continue;
        }

        // Operators and punctuation (3-char, then 2-char, then 1-char)
        let rem = &bytes[pos..];
        let (kind, len) = if rem.starts_with(b"...") {
            (TokenKind::DotDotDot, 3)
        } else if rem.starts_with(b"..=") {
            (TokenKind::DotDotEq, 3)
        } else if rem.starts_with(b"<<=") {
            (TokenKind::ShlEq, 3)
        } else if rem.starts_with(b">>=") {
            (TokenKind::ShrEq, 3)
        } else if rem.starts_with(b"+%") {
            (TokenKind::WrapPlus, 2)
        } else if rem.starts_with(b"-%") {
            (TokenKind::WrapMinus, 2)
        } else if rem.starts_with(b"*%") {
            (TokenKind::WrapStar, 2)
        } else if rem.starts_with(b"..") {
            (TokenKind::DotDot, 2)
        } else if rem.starts_with(b"->") {
            (TokenKind::Arrow, 2)
        } else if rem.starts_with(b"=>") {
            (TokenKind::FatArrow, 2)
        } else if rem.starts_with(b"==") {
            (TokenKind::EqEq, 2)
        } else if rem.starts_with(b"!=") {
            (TokenKind::NotEq, 2)
        } else if rem.starts_with(b"<=") {
            (TokenKind::LtEq, 2)
        } else if rem.starts_with(b">=") {
            (TokenKind::GtEq, 2)
        } else if rem.starts_with(b"&&") {
            (TokenKind::AndAnd, 2)
        } else if rem.starts_with(b"||") {
            (TokenKind::OrOr, 2)
        } else if rem.starts_with(b"<<") {
            (TokenKind::Shl, 2)
        } else if rem.starts_with(b">>") {
            (TokenKind::Shr, 2)
        } else if rem.starts_with(b"+=") {
            (TokenKind::PlusEq, 2)
        } else if rem.starts_with(b"-=") {
            (TokenKind::MinusEq, 2)
        } else if rem.starts_with(b"*=") {
            (TokenKind::StarEq, 2)
        } else if rem.starts_with(b"/=") {
            (TokenKind::SlashEq, 2)
        } else if rem.starts_with(b"%=") {
            (TokenKind::PercentEq, 2)
        } else if rem.starts_with(b"&=") {
            (TokenKind::AmpEq, 2)
        } else if rem.starts_with(b"|=") {
            (TokenKind::PipeEq, 2)
        } else if rem.starts_with(b"^=") {
            (TokenKind::CaretEq, 2)
        } else {
            match b {
                b'@' => (TokenKind::At, 1),
                b'.' => (TokenKind::Dot, 1),
                b',' => (TokenKind::Comma, 1),
                b':' => (TokenKind::Colon, 1),
                b';' => (TokenKind::Semi, 1),
                b'(' => (TokenKind::LParen, 1),
                b')' => (TokenKind::RParen, 1),
                b'[' => (TokenKind::LBracket, 1),
                b']' => (TokenKind::RBracket, 1),
                b'{' => (TokenKind::LBrace, 1),
                b'}' => (TokenKind::RBrace, 1),
                b'+' => (TokenKind::Plus, 1),
                b'-' => (TokenKind::Minus, 1),
                b'*' => (TokenKind::Star, 1),
                b'/' => (TokenKind::Slash, 1),
                b'%' => (TokenKind::Percent, 1),
                b'&' => (TokenKind::Amp, 1),
                b'|' => (TokenKind::Pipe, 1),
                b'^' => (TokenKind::Caret, 1),
                b'!' => (TokenKind::Bang, 1),
                b'~' => (TokenKind::Tilde, 1),
                b'?' => (TokenKind::Question, 1),
                b'<' => (TokenKind::Lt, 1),
                b'>' => (TokenKind::Gt, 1),
                b'=' => (TokenKind::Eq, 1),
                _ => {
                    let ch = source[pos..].chars().next().unwrap();
                    pos += ch.len_utf8();
                    diags.error(
                        "DL1001",
                        Span::new(file, start as u32, pos as u32),
                        format!("unexpected character `{ch}`"),
                    );
                    continue;
                }
            }
        };

        pos += len;
        tokens.push(Token {
            kind,
            span: Span::new(file, start as u32, pos as u32),
        });
    }

    tokens.push(Token {
        kind: TokenKind::Eof,
        span: Span::new(file, bytes.len() as u32, bytes.len() as u32),
    });
    tokens
}

fn lex_escape(
    file: FileId,
    bytes: &[u8],
    pos: &mut usize,
    start: usize,
    diags: &mut DiagBag,
) -> Option<u8> {
    if *pos >= bytes.len() {
        return None;
    }
    let c = bytes[*pos];
    *pos += 1;
    match c {
        b'n' => Some(b'\n'),
        b'r' => Some(b'\r'),
        b't' => Some(b'\t'),
        b'\\' => Some(b'\\'),
        b'"' => Some(b'"'),
        b'\'' => Some(b'\''),
        b'0' => Some(0),
        b'x' => {
            if *pos + 2 <= bytes.len() {
                let hex = std::str::from_utf8(&bytes[*pos..*pos + 2]).ok()?;
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    *pos += 2;
                    return Some(v);
                }
            }
            diags.error(
                "DL1002",
                Span::new(file, start as u32, *pos as u32),
                "invalid hex escape sequence",
            );
            None
        }
        other => {
            diags.error(
                "DL1002",
                Span::new(file, start as u32, *pos as u32),
                format!("unknown escape sequence `\\{}`", other as char),
            );
            None
        }
    }
}

fn lex_number(file: FileId, source: &str, start: usize, diags: &mut DiagBag) -> (TokenKind, usize) {
    let bytes = source.as_bytes();
    let mut pos = start;

    let (radix, digit_start) = if bytes[pos] == b'0' && pos + 1 < bytes.len() {
        match bytes[pos + 1] {
            b'x' | b'X' => (16u32, pos + 2),
            b'o' | b'O' => (8u32, pos + 2),
            b'b' | b'B' => (2u32, pos + 2),
            _ => (10u32, pos),
        }
    } else {
        (10u32, pos)
    };

    pos = digit_start;
    let mut is_float = false;

    while pos < bytes.len() {
        let b = bytes[pos];
        let valid = match radix {
            16 => b.is_ascii_hexdigit() || b == b'_',
            8 => (b'0'..=b'7').contains(&b) || b == b'_',
            2 => b == b'0' || b == b'1' || b == b'_',
            _ => b.is_ascii_digit() || b == b'_',
        };
        if valid {
            pos += 1;
        } else {
            break;
        }
    }

    // Float decimal point (only for radix 10 and not `..` range)
    if radix == 10
        && pos + 1 < bytes.len()
        && bytes[pos] == b'.'
        && bytes[pos + 1].is_ascii_digit()
    {
        is_float = true;
        pos += 1;
        while pos < bytes.len() && (bytes[pos].is_ascii_digit() || bytes[pos] == b'_') {
            pos += 1;
        }
    }

    // Float scientific exponent (only for radix 10, e.g. `1e-9`, `1.5E+2f64`)
    if radix == 10 && pos < bytes.len() && (bytes[pos] == b'e' || bytes[pos] == b'E') {
        let mut exp_pos = pos + 1;
        if exp_pos < bytes.len() && (bytes[exp_pos] == b'+' || bytes[exp_pos] == b'-') {
            exp_pos += 1;
        }
        if exp_pos < bytes.len() && bytes[exp_pos].is_ascii_digit() {
            is_float = true;
            pos = exp_pos;
            while pos < bytes.len() && (bytes[pos].is_ascii_digit() || bytes[pos] == b'_') {
                pos += 1;
            }
        }
    }

    let num_end = pos;

    // Optional type suffix (starts with letter, e.g. u64, usize, i32, f32)
    let suffix = if pos < bytes.len() && bytes[pos].is_ascii_alphabetic() {
        let suf_start = pos;
        while pos < bytes.len() && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'_') {
            pos += 1;
        }
        Some(source[suf_start..pos].to_string())
    } else {
        None
    };

    let clean: String = source[digit_start..num_end]
        .chars()
        .filter(|&c| c != '_')
        .collect();

    if is_float {
        let val = clean.parse::<f64>().unwrap_or_else(|_| {
            diags.error(
                "DL1002",
                Span::new(file, start as u32, pos as u32),
                "invalid floating-point literal",
            );
            0.0
        });
        (
            TokenKind::Float {
                value: val,
                suffix,
            },
            pos,
        )
    } else {
        let val = u128::from_str_radix(&clean, radix).unwrap_or_else(|_| {
            diags.error(
                "DL1002",
                Span::new(file, start as u32, pos as u32),
                "invalid integer literal",
            );
            0
        });
        (
            TokenKind::Int {
                value: val,
                suffix,
            },
            pos,
        )
    }
}
