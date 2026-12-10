use derp_ast::*;
use derp_diag::{DiagBag, FileId, Span};

use crate::lexer::{Token, TokenKind};

pub struct Parser<'a> {
    file: FileId,
    tokens: Vec<Token>,
    pos: usize,
    diags: &'a mut DiagBag,
}

impl<'a> Parser<'a> {
    pub fn new(file: FileId, tokens: Vec<Token>, diags: &'a mut DiagBag) -> Self {
        Self {
            file,
            tokens,
            pos: 0,
            diags,
        }
    }

    // -------------------------------------------------------------------------
    // Token helpers
    // -------------------------------------------------------------------------

    fn peek(&self) -> &Token {
        self.tokens
            .get(self.pos)
            .unwrap_or_else(|| self.tokens.last().expect("token stream has Eof"))
    }

    fn peek_kind(&self) -> &TokenKind {
        &self.peek().kind
    }

    fn peek_nth_kind(&self, offset: usize) -> &TokenKind {
        self.tokens
            .get(self.pos + offset)
            .map(|t| &t.kind)
            .unwrap_or(&TokenKind::Eof)
    }

    fn peek_span(&self) -> Span {
        self.peek().span
    }

    fn prev_span(&self) -> Span {
        if self.pos > 0 {
            self.tokens[self.pos - 1].span
        } else {
            self.peek_span()
        }
    }

    fn at(&self, kind: &TokenKind) -> bool {
        self.peek_kind() == kind
    }

    fn at_eof(&self) -> bool {
        matches!(self.peek_kind(), TokenKind::Eof)
    }

    fn bump(&mut self) -> Token {
        let tok = self.peek().clone();
        if self.pos + 1 < self.tokens.len() {
            self.pos += 1;
        }
        tok
    }

    fn eat(&mut self, kind: &TokenKind) -> bool {
        if self.at(kind) {
            self.bump();
            true
        } else {
            false
        }
    }

    fn expect(&mut self, kind: &TokenKind, expected_desc: &str) -> Span {
        if self.at(kind) {
            self.bump().span
        } else {
            let span = self.peek_span();
            let got = token_desc(self.peek_kind());
            self.diags.error(
                "DL1001",
                span,
                format!("expected {expected_desc}, found {got}"),
            );
            span
        }
    }

    fn peek_ident_name(&self) -> Option<String> {
        match self.peek_kind() {
            TokenKind::Ident(name) => Some(name.clone()),
            _ => None,
        }
    }

    fn expect_ident(&mut self, desc: &str) -> Ident {
        if let Some(name) = self.peek_ident_name() {
            let span = self.bump().span;
            Ident { name, span }
        } else {
            let span = self.peek_span();
            let got = token_desc(self.peek_kind());
            self.diags.error("DL1001", span, format!("expected {desc}, found {got}"));
            Ident {
                name: "<error>".to_string(),
                span,
            }
        }
    }

    // -------------------------------------------------------------------------
    // Module & Items
    // -------------------------------------------------------------------------

    pub fn parse_module(&mut self, source_len: usize) -> Module {
        let mut items = Vec::new();
        while !self.at_eof() {
            let before = self.pos;
            if let Some(item) = self.parse_item() {
                items.push(item);
            } else {
                self.sync_to_item();
                if self.pos == before && !self.at_eof() {
                    self.bump();
                }
            }
        }
        Module {
            items,
            span: Span::new(self.file, 0, source_len as u32),
        }
    }

    fn sync_to_item(&mut self) {
        while !self.at_eof() {
            if matches!(
                self.peek_kind(),
                TokenKind::At
                    | TokenKind::Pub
                    | TokenKind::Import
                    | TokenKind::Const
                    | TokenKind::Struct
                    | TokenKind::Linear
                    | TokenKind::Enum
                    | TokenKind::Distinct
                    | TokenKind::Bitfield
                    | TokenKind::Fn
                    | TokenKind::Impl
            ) || matches!(self.peek_kind(), TokenKind::Ident(s) if s == "static" || s == "static_assert" || s == "interface")
            {
                break;
            }
            self.bump();
        }
    }

    fn parse_attrs(&mut self) -> Vec<Attr> {
        let mut attrs = Vec::new();
        while self.at(&TokenKind::At) {
            attrs.push(self.parse_attr());
        }
        attrs
    }

    fn parse_attr(&mut self) -> Attr {
        let start = self.bump().span; // '@'
        let name = if let Some(n) = self.peek_ident_name() {
            let sp = self.bump().span;
            Ident { name: n, span: sp }
        } else {
            let sp = self.peek_span();
            let got = token_desc(self.peek_kind());
            self.diags.error(
                "DL1003",
                sp,
                format!("expected attribute name after `@`, found {got}"),
            );
            Ident {
                name: "<error>".to_string(),
                span: sp,
            }
        };

        let mut args = Vec::new();
        let mut end = name.span;

        if self.eat(&TokenKind::LParen) {
            while !self.at(&TokenKind::RParen) && !self.at_eof() {
                let arg = match self.peek_kind().clone() {
                    TokenKind::Ident(s) => {
                        let sp = self.bump().span;
                        let key = Ident { name: s, span: sp };
                        if self.eat(&TokenKind::Eq) {
                            let val = match self.peek_kind().clone() {
                                TokenKind::Str(vs) => {
                                    let vsp = self.bump().span;
                                    Some((AttrArg::Str(vs, vsp), vsp))
                                }
                                TokenKind::Ident(vs) => {
                                    let vsp = self.bump().span;
                                    Some((AttrArg::Ident(Ident { name: vs, span: vsp }), vsp))
                                }
                                TokenKind::Int { value, suffix } => {
                                    let vsp = self.bump().span;
                                    if suffix.is_some() || value > u64::MAX as u128 {
                                        self.diags.error(
                                            "DL1003",
                                            vsp,
                                            "attribute integer argument must be an unsuffixed u64",
                                        );
                                    }
                                    Some((AttrArg::Int(value as u64, vsp), vsp))
                                }
                                other => {
                                    let vsp = self.bump().span;
                                    self.diags.error(
                                        "DL1003",
                                        vsp,
                                        format!("invalid attribute value {}", token_desc(&other)),
                                    );
                                    None
                                }
                            };
                            val.map(|(v, vsp)| AttrArg::KeyValue {
                                key,
                                value: Box::new(v),
                                span: sp.merge(vsp),
                            })
                        } else {
                            Some(AttrArg::Ident(key))
                        }
                    }
                    TokenKind::Int { value, suffix } => {
                        let sp = self.bump().span;
                        if suffix.is_some() || value > u64::MAX as u128 {
                            self.diags.error(
                                "DL1003",
                                sp,
                                "attribute integer argument must be an unsuffixed u64",
                            );
                        }
                        Some(AttrArg::Int(value as u64, sp))
                    }
                    TokenKind::Str(s) => {
                        let sp = self.bump().span;
                        Some(AttrArg::Str(s, sp))
                    }
                    other => {
                        let sp = self.bump().span;
                        self.diags.error(
                            "DL1003",
                            sp,
                            format!("invalid attribute argument {}", token_desc(&other)),
                        );
                        None
                    }
                };
                if let Some(a) = arg {
                    args.push(a);
                }
                if !self.eat(&TokenKind::Comma) {
                    break;
                }
            }
            end = self.expect(&TokenKind::RParen, "`)`");
        }

        Attr {
            name,
            args,
            span: start.merge(end),
        }
    }

    fn parse_item(&mut self) -> Option<Item> {
        let start = self.peek_span();
        let attrs = self.parse_attrs();
        let is_pub = self.eat(&TokenKind::Pub);

        let kind = match self.peek_kind() {
            TokenKind::Import => ItemKind::Import(self.parse_import()),
            TokenKind::Const => ItemKind::Const(self.parse_const()),
            TokenKind::Ident(s) if s == "static" => ItemKind::Static(self.parse_static()),
            TokenKind::Ident(s) if s == "static_assert" => {
                ItemKind::StaticAssert(self.parse_static_assert_item())
            }
            TokenKind::Ident(s) if s == "interface" => {
                ItemKind::Interface(self.parse_interface())
            }
            TokenKind::Linear => {
                self.bump();
                match self.peek_kind() {
                    TokenKind::Struct => ItemKind::Struct(self.parse_struct(true)),
                    TokenKind::Enum => ItemKind::Enum(self.parse_enum(true)),
                    other => {
                        let sp = self.peek_span();
                        self.diags.error(
                            "DL1001",
                            sp,
                            format!(
                                "expected `struct` or `enum` after `linear`, found {}",
                                token_desc(other)
                            ),
                        );
                        return None;
                    }
                }
            }
            TokenKind::Struct => ItemKind::Struct(self.parse_struct(false)),
            TokenKind::Enum => ItemKind::Enum(self.parse_enum(false)),
            TokenKind::Distinct => ItemKind::DistinctType(self.parse_distinct_type()),
            TokenKind::Ident(s) if s == "opaque" && matches!(self.peek_nth_kind(1), TokenKind::Type) => {
                self.bump(); // 'opaque'
                self.bump(); // 'type'
                let name = self.expect_ident("opaque type name");
                self.expect(&TokenKind::Semi, "`;`");
                ItemKind::OpaqueType(OpaqueTypeItem { name })
            }
            TokenKind::Bitfield => ItemKind::Bitfield(self.parse_bitfield()),
            TokenKind::Fn => ItemKind::Fn(self.parse_fn()),
            TokenKind::Impl => ItemKind::Impl(self.parse_impl()),
            other => {
                let sp = self.peek_span();
                self.diags.error(
                    "DL1001",
                    sp,
                    format!("expected item declaration, found {}", token_desc(other)),
                );
                return None;
            }
        };

        let end = self.prev_span();
        Some(Item {
            attrs,
            is_pub,
            kind,
            span: start.merge(end),
        })
    }

    fn parse_import(&mut self) -> ImportItem {
        self.bump(); // 'import'
        let mut path = vec![self.expect_ident("module path segment")];
        let mut names = None;

        while self.eat(&TokenKind::Dot) {
            if self.eat(&TokenKind::LBrace) {
                let mut list = Vec::new();
                while !self.at(&TokenKind::RBrace) && !self.at_eof() {
                    let name = self.expect_ident("imported symbol name");
                    let alias = if self.eat(&TokenKind::As) {
                        Some(self.expect_ident("imported symbol alias"))
                    } else {
                        None
                    };
                    list.push(ImportSymbol { name, alias });
                    if !self.eat(&TokenKind::Comma) {
                        break;
                    }
                }
                self.expect(&TokenKind::RBrace, "`}`");
                names = Some(list);
                break;
            } else {
                path.push(self.expect_ident("module path segment"));
            }
        }

        self.expect(&TokenKind::Semi, "`;`");
        ImportItem { path, names }
    }

    fn parse_const(&mut self) -> ConstItem {
        self.bump(); // 'const'
        let name = self.expect_ident("constant name");
        self.expect(&TokenKind::Colon, "`:`");
        let ty = self.parse_type();
        self.expect(&TokenKind::Eq, "`=`");
        let value = self.parse_expr();
        self.expect(&TokenKind::Semi, "`;`");
        ConstItem { name, ty, value }
    }

    fn parse_static(&mut self) -> StaticItem {
        self.bump(); // 'static'
        let name = self.expect_ident("static name");
        self.expect(&TokenKind::Colon, "`:`");
        let ty = self.parse_type();
        let value = if self.eat(&TokenKind::Eq) {
            Some(self.parse_expr())
        } else {
            None
        };
        self.expect(&TokenKind::Semi, "`;`");
        StaticItem { name, ty, value }
    }

    fn parse_static_assert_item(&mut self) -> StaticAssertItem {
        self.bump(); // 'static_assert'
        self.expect(&TokenKind::LParen, "`(`");
        let cond = self.parse_expr();
        let msg = if self.eat(&TokenKind::Comma) {
            if let TokenKind::Str(s) = self.peek_kind().clone() {
                self.bump();
                Some(s)
            } else {
                let sp = self.peek_span();
                self.diags.error("DL1001", sp, "expected string literal message in `static_assert`");
                None
            }
        } else {
            None
        };
        self.expect(&TokenKind::RParen, "`)`");
        self.expect(&TokenKind::Semi, "`;`");
        StaticAssertItem { cond, msg }
    }

    fn parse_interface(&mut self) -> InterfaceItem {
        self.bump(); // 'interface'
        let name = self.expect_ident("interface name");
        self.expect(&TokenKind::LBrace, "`{`");
        let mut methods = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let before = self.pos;
            let _attrs = self.parse_attrs();
            let _is_pub = self.eat(&TokenKind::Pub);
            if self.at(&TokenKind::Fn) {
                methods.push(self.parse_fn());
            } else {
                let sp = self.peek_span();
                let got = token_desc(self.peek_kind());
                self.diags.error(
                    "DL1001",
                    sp,
                    format!("expected `fn` method inside `interface`, found {got}"),
                );
                if self.pos == before && !self.at(&TokenKind::RBrace) && !self.at_eof() {
                    self.bump();
                }
            }
        }
        self.expect(&TokenKind::RBrace, "`}`");
        InterfaceItem { name, methods }
    }

    fn parse_type_param_bounds(&mut self) -> Vec<Ident> {
        let mut bounds = Vec::new();
        if self.eat(&TokenKind::Colon) {
            bounds.push(self.expect_ident("generic bound name"));
            while self.eat(&TokenKind::Plus) {
                bounds.push(self.expect_ident("generic bound name"));
            }
        }
        bounds
    }

    fn parse_generic_params(&mut self) -> Vec<GenericParam> {
        if !self.eat(&TokenKind::LBracket) {
            return Vec::new();
        }
        let mut params = Vec::new();
        while !self.at(&TokenKind::RBracket) && !self.at_eof() {
            let start = self.peek_span();
            if self.eat(&TokenKind::Const) {
                let name = self.expect_ident("const generic parameter name");
                self.expect(&TokenKind::Colon, "`:`");
                let ty = self.parse_type();
                let span = start.merge(ty.span);
                params.push(GenericParam::Const { name, ty, span });
            } else if matches!(self.peek_kind(), TokenKind::Ident(s) if s == "cap")
                && matches!(self.peek_nth_kind(1), TokenKind::Ident(_))
            {
                self.bump();
                let name = self.expect_ident("capability parameter name");
                let span = start.merge(name.span);
                params.push(GenericParam::Cap { name, span });
            } else if self.eat(&TokenKind::Linear) {
                let name = self.expect_ident("type parameter name");
                let bounds = self.parse_type_param_bounds();
                let end = bounds.last().map(|b| b.span).unwrap_or(name.span);
                let span = start.merge(end);
                params.push(GenericParam::Type {
                    name,
                    is_linear: true,
                    bounds,
                    span,
                });
            } else {
                let name = self.expect_ident("generic parameter name");
                let bounds = self.parse_type_param_bounds();
                let end = bounds.last().map(|b| b.span).unwrap_or(name.span);
                let span = start.merge(end);
                params.push(GenericParam::Type {
                    name,
                    is_linear: false,
                    bounds,
                    span,
                });
            }
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        self.expect(&TokenKind::RBracket, "`]`");
        params
    }

    fn parse_struct(&mut self, is_linear: bool) -> StructItem {
        self.bump(); // 'struct'
        let name = self.expect_ident("struct name");
        let generics = self.parse_generic_params();
        self.expect(&TokenKind::LBrace, "`{`");
        let mut fields = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let fstart = self.peek_span();
            let attrs = self.parse_attrs();
            let is_pub = self.eat(&TokenKind::Pub);
            let fname = self.expect_ident("field name");
            self.expect(&TokenKind::Colon, "`:`");
            let ty = self.parse_type();
            let fspan = fstart.merge(ty.span);
            fields.push(StructField {
                attrs,
                is_pub,
                name: fname,
                ty,
                span: fspan,
            });
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        self.expect(&TokenKind::RBrace, "`}`");
        StructItem {
            is_linear,
            name,
            generics,
            fields,
        }
    }

    fn parse_enum(&mut self, is_linear: bool) -> EnumItem {
        self.bump(); // 'enum'
        let name = self.expect_ident("enum name");
        let generics = self.parse_generic_params();
        self.expect(&TokenKind::LBrace, "`{`");
        let mut variants = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let vname = self.expect_ident("variant name");
            let vstart = vname.span;
            let mut fields = Vec::new();
            let mut vend = vname.span;
            if self.eat(&TokenKind::LParen) {
                while !self.at(&TokenKind::RParen) && !self.at_eof() {
                    fields.push(self.parse_type());
                    if !self.eat(&TokenKind::Comma) {
                        break;
                    }
                }
                vend = self.expect(&TokenKind::RParen, "`)`");
            }
            variants.push(EnumVariant {
                name: vname,
                fields,
                span: vstart.merge(vend),
            });
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        self.expect(&TokenKind::RBrace, "`}`");
        EnumItem {
            is_linear,
            name,
            generics,
            variants,
        }
    }

    fn parse_distinct_type(&mut self) -> DistinctTypeItem {
        self.bump(); // 'distinct'
        self.expect(&TokenKind::Type, "`type`");
        let name = self.expect_ident("distinct type name");
        self.expect(&TokenKind::Eq, "`=`");
        let underlying = self.parse_type();
        self.expect(&TokenKind::Semi, "`;`");
        DistinctTypeItem { name, underlying }
    }

    fn parse_bitfield(&mut self) -> BitfieldItem {
        self.bump(); // 'bitfield'
        let name = self.expect_ident("bitfield name");
        self.expect(&TokenKind::LParen, "`(`");
        let repr = self.parse_type();
        self.expect(&TokenKind::RParen, "`)`");
        self.expect(&TokenKind::LBrace, "`{`");

        let mut fields = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let fname = self.expect_ident("bitfield field name");
            let fstart = fname.span;
            self.expect(&TokenKind::Colon, "`:`");

            let (lo, lo_span) = self.expect_u8_bit("bit position");
            let (hi, is_bool, fend) = if self.eat(&TokenKind::DotDot) {
                let (hi_val, hi_span) = self.expect_u8_bit("upper bit bound");
                (hi_val, false, hi_span)
            } else if self.eat(&TokenKind::DotDotEq) {
                let (hi_val, hi_span) = self.expect_u8_bit("inclusive upper bit bound");
                (hi_val.saturating_add(1), false, hi_span)
            } else {
                (lo.saturating_add(1), true, lo_span)
            };

            fields.push(BitfieldField {
                name: fname,
                lo,
                hi,
                is_bool,
                span: fstart.merge(fend),
            });
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        self.expect(&TokenKind::RBrace, "`}`");
        BitfieldItem { name, repr, fields }
    }

    fn expect_u8_bit(&mut self, desc: &str) -> (u8, Span) {
        if let TokenKind::Int { value, .. } = self.peek_kind().clone() {
            let sp = self.bump().span;
            if value > u8::MAX as u128 {
                self.diags.error("DL1001", sp, format!("{desc} out of range for bitfield"));
                (0, sp)
            } else {
                (value as u8, sp)
            }
        } else {
            let sp = self.peek_span();
            let got = token_desc(self.peek_kind());
            self.diags.error("DL1001", sp, format!("expected {desc}, found {got}"));
            (0, sp)
        }
    }

    fn parse_fn(&mut self) -> FnItem {
        self.bump(); // 'fn'
        let name = self.expect_ident("function name");
        let generics = self.parse_generic_params();
        let (params, is_variadic) = self.parse_params();
        let ret = if self.eat(&TokenKind::Arrow) {
            Some(self.parse_type())
        } else {
            None
        };
        let caps = if self.at(&TokenKind::Can) {
            Some(self.parse_cap_spec())
        } else {
            None
        };
        let mut requires = Vec::new();
        let mut ensures = Vec::new();
        loop {
            if matches!(self.peek_kind(), TokenKind::Ident(s) if s == "requires")
                && matches!(self.peek_nth_kind(1), TokenKind::LParen)
            {
                self.bump();
                self.expect(&TokenKind::LParen, "`(`");
                requires.push(self.parse_expr());
                self.expect(&TokenKind::RParen, "`)`");
            } else if matches!(self.peek_kind(), TokenKind::Ident(s) if s == "ensures")
                && matches!(self.peek_nth_kind(1), TokenKind::LParen)
            {
                self.bump();
                self.expect(&TokenKind::LParen, "`(`");
                ensures.push(self.parse_expr());
                self.expect(&TokenKind::RParen, "`)`");
            } else {
                break;
            }
        }
        let body = if self.eat(&TokenKind::Semi) {
            None
        } else {
            Some(self.parse_block())
        };
        FnItem {
            name,
            generics,
            params,
            is_variadic,
            ret,
            caps,
            requires,
            ensures,
            body,
        }
    }

    fn parse_params(&mut self) -> (Vec<Param>, bool) {
        self.expect(&TokenKind::LParen, "`(`");
        let mut params = Vec::new();
        let mut is_variadic = false;
        while !self.at(&TokenKind::RParen) && !self.at_eof() {
            if self.eat(&TokenKind::DotDotDot) {
                is_variadic = true;
                self.eat(&TokenKind::Comma);
                if !self.at(&TokenKind::RParen) {
                    let sp = self.peek_span();
                    self.diags.error(
                        "DL1001",
                        sp,
                        "`...` variadic parameter must be the last parameter",
                    );
                }
                break;
            }
            let pstart = self.peek_span();
            let mode = if self.eat(&TokenKind::Inout) {
                ParamMode::Inout
            } else if self.eat(&TokenKind::Own) {
                ParamMode::Own
            } else {
                ParamMode::Read
            };

            if self.at(&TokenKind::SelfKw) {
                let sp = self.bump().span;
                let name = Ident::new("self", sp);
                params.push(Param {
                    mode,
                    name,
                    ty: None,
                    span: pstart.merge(sp),
                });
            } else {
                let name = self.expect_ident("parameter name");
                self.expect(&TokenKind::Colon, "`:`");
                let ty = self.parse_type();
                let pspan = pstart.merge(ty.span);
                params.push(Param {
                    mode,
                    name,
                    ty: Some(ty),
                    span: pspan,
                });
            }

            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        self.expect(&TokenKind::RParen, "`)`");
        (params, is_variadic)
    }

    fn parse_cap_spec(&mut self) -> CapSpec {
        let start = self.expect(&TokenKind::Can, "`can`");
        self.expect(&TokenKind::LParen, "`(`");
        let mut entries = Vec::new();
        while !self.at(&TokenKind::RParen) && !self.at_eof() {
            if self.eat(&TokenKind::DotDot) {
                let name = self.expect_ident("capability row variable");
                entries.push(CapEntry::Spread(name));
            } else {
                let name = self.expect_ident("capability name");
                if name.name == "LockLevel" && self.eat(&TokenKind::LtEq) {
                    if let TokenKind::Int { value, .. } = self.peek_kind().clone() {
                        let sp = self.bump().span;
                        entries.push(CapEntry::LockLevel(value.min(u16::MAX as u128) as u16, name.span.merge(sp)));
                    } else {
                        let sp = self.peek_span();
                        self.diags.error("DL1001", sp, "expected integer lock level after `LockLevel <=`");
                    }
                } else {
                    entries.push(CapEntry::Name(name));
                }
            }
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        let end = self.expect(&TokenKind::RParen, "`)`");
        CapSpec {
            entries,
            span: start.merge(end),
        }
    }

    fn parse_impl(&mut self) -> ImplItem {
        self.bump(); // 'impl'
        let generics = self.parse_generic_params();
        let first_ident = self.expect_ident("impl target type name");
        let (interface_name, target) = if self.eat(&TokenKind::For) {
            let t = self.expect_ident("impl target type name");
            (Some(first_ident), t)
        } else {
            (None, first_ident)
        };
        // Optional generic args on target (e.g. `impl[T] Ring[T] { ... }`)
        if self.at(&TokenKind::LBracket) {
            let _ = self.parse_generic_args();
        }
        self.expect(&TokenKind::LBrace, "`{`");

        let mut methods = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let before = self.pos;
            let mstart = self.peek_span();
            let attrs = self.parse_attrs();
            let is_pub = self.eat(&TokenKind::Pub);
            if self.at(&TokenKind::Fn) {
                let fn_item = self.parse_fn();
                let mend = self.prev_span();
                methods.push(Item {
                    attrs,
                    is_pub,
                    kind: ItemKind::Fn(fn_item),
                    span: mstart.merge(mend),
                });
            } else if matches!(self.peek_kind(), TokenKind::Ident(s) if s == "subscript") {
                // Stage 0 seed skips Stage 2+ `subscript` declarations in stdlib impl blocks.
                while !self.at(&TokenKind::LBrace) && !self.at(&TokenKind::Semi) && !self.at_eof() {
                    self.bump();
                }
                if self.eat(&TokenKind::Semi) {
                    // declaration without body
                } else if self.eat(&TokenKind::LBrace) {
                    let mut depth = 1usize;
                    while depth > 0 && !self.at_eof() {
                        if self.eat(&TokenKind::LBrace) {
                            depth += 1;
                        } else if self.eat(&TokenKind::RBrace) {
                            depth -= 1;
                        } else {
                            self.bump();
                        }
                    }
                }
            } else {
                let sp = self.peek_span();
                let got = token_desc(self.peek_kind());
                self.diags.error(
                    "DL1001",
                    sp,
                    format!("expected `fn` method inside `impl` block, found {got}"),
                );
                if self.pos == before && !self.at(&TokenKind::RBrace) && !self.at_eof() {
                    self.bump();
                }
            }
        }
        self.expect(&TokenKind::RBrace, "`}`");
        ImplItem {
            interface_name,
            target,
            generics,
            methods,
        }
    }

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    pub fn parse_type(&mut self) -> TypeExpr {
        let start = self.peek_span();

        // Stage 0 seed accepts Stage 2+ `[inout|linear] scoped fn(...)` closure types in stdlib.
        if matches!(self.peek_kind(), TokenKind::Inout | TokenKind::Linear)
            && matches!(self.peek_nth_kind(1), TokenKind::Ident(s) if s == "scoped")
            && matches!(self.peek_nth_kind(2), TokenKind::Fn)
        {
            self.bump();
            self.bump();
        } else if matches!(self.peek_kind(), TokenKind::Ident(s) if s == "scoped")
            && matches!(self.peek_nth_kind(1), TokenKind::Fn)
        {
            self.bump();
        }

        // Reject `inout` / `own` in type position with DL1004
        if matches!(self.peek_kind(), TokenKind::Inout | TokenKind::Own) {
            let kw_tok = self.bump();
            let kw = match kw_tok.kind {
                TokenKind::Inout => "inout",
                TokenKind::Own => "own",
                _ => unreachable!(),
            };
            self.diags.error(
                "DL1004",
                kw_tok.span,
                format!("`{kw}` is a parameter passing mode and cannot be used in type position"),
            );
            return self.parse_type();
        }

        match self.peek_kind() {
            TokenKind::LParen => {
                self.bump();
                if self.at(&TokenKind::RParen) {
                    let end = self.bump().span;
                    TypeExpr {
                        kind: TypeExprKind::Unit,
                        span: start.merge(end),
                    }
                } else {
                    let first = self.parse_type();
                    if self.eat(&TokenKind::Comma) {
                        let mut elems = vec![first];
                        while !self.at(&TokenKind::RParen) && !self.at_eof() {
                            elems.push(self.parse_type());
                            if !self.eat(&TokenKind::Comma) {
                                break;
                            }
                        }
                        let end = self.expect(&TokenKind::RParen, "`)`");
                        if elems.len() < 2 {
                            self.diags.error(
                                "DL1001",
                                start.merge(end),
                                "tuple type must have at least 2 elements",
                            );
                        }
                        TypeExpr {
                            kind: TypeExprKind::Tuple(elems),
                            span: start.merge(end),
                        }
                    } else {
                        let end = self.expect(&TokenKind::RParen, "`)`");
                        TypeExpr {
                            kind: first.kind,
                            span: start.merge(end),
                        }
                    }
                }
            }
            TokenKind::Star => {
                self.bump();
                let is_mut = self.eat(&TokenKind::Mut);
                let elem = self.parse_type();
                let span = start.merge(elem.span);
                TypeExpr {
                    kind: TypeExprKind::Ptr {
                        is_mut,
                        elem: Box::new(elem),
                    },
                    span,
                }
            }
            TokenKind::LBracket => {
                self.bump();
                let elem = self.parse_type();
                self.expect(&TokenKind::Semi, "`;`");
                let len = self.parse_expr();
                let end = self.expect(&TokenKind::RBracket, "`]`");
                TypeExpr {
                    kind: TypeExprKind::Array {
                        elem: Box::new(elem),
                        len: Box::new(len),
                    },
                    span: start.merge(end),
                }
            }
            TokenKind::Fn => {
                self.bump();
                self.expect(&TokenKind::LParen, "`(`");
                let mut params = Vec::new();
                while !self.at(&TokenKind::RParen) && !self.at_eof() {
                    let mode = if self.eat(&TokenKind::Inout) {
                        ParamMode::Inout
                    } else if self.eat(&TokenKind::Own) {
                        ParamMode::Own
                    } else {
                        ParamMode::Read
                    };
                    // Allow optional `name: Type` in fn pointer types
                    if matches!(self.peek_kind(), TokenKind::Ident(_))
                        && matches!(self.peek_nth_kind(1), TokenKind::Colon)
                    {
                        self.bump();
                        self.bump();
                    }
                    let ty = self.parse_type();
                    params.push((mode, ty));
                    if !self.eat(&TokenKind::Comma) {
                        break;
                    }
                }
                let mut end = self.expect(&TokenKind::RParen, "`)`");
                let ret = if self.eat(&TokenKind::Arrow) {
                    let r = self.parse_type();
                    end = r.span;
                    Some(Box::new(r))
                } else {
                    None
                };
                let caps = if self.at(&TokenKind::Can) {
                    let c = self.parse_cap_spec();
                    end = c.span;
                    Some(c)
                } else {
                    None
                };
                TypeExpr {
                    kind: TypeExprKind::FnPtr { params, ret, caps },
                    span: start.merge(end),
                }
            }
            TokenKind::Ident(s) if s == "dyn" && matches!(self.peek_nth_kind(1), TokenKind::Ident(_)) => {
                self.bump();
                let iface = self.expect_ident("interface name");
                let span = start.merge(iface.span);
                TypeExpr {
                    kind: TypeExprKind::DynInterface(iface),
                    span,
                }
            }
            TokenKind::Ident(_) => {
                let first = self.expect_ident("type name");
                let mut end = first.span;
                let mut path = vec![first];
                while self.eat(&TokenKind::Dot) {
                    let seg = self.expect_ident("type path segment");
                    end = seg.span;
                    path.push(seg);
                }
                let args = if self.at(&TokenKind::LBracket) {
                    let (a, bracket_end) = self.parse_generic_args();
                    end = bracket_end;
                    a
                } else {
                    Vec::new()
                };
                TypeExpr {
                    kind: TypeExprKind::Named { path, args },
                    span: start.merge(end),
                }
            }
            other => {
                let sp = self.peek_span();
                self.diags.error(
                    "DL1001",
                    sp,
                    format!("expected type, found {}", token_desc(other)),
                );
                TypeExpr {
                    kind: TypeExprKind::Unit,
                    span: sp,
                }
            }
        }
    }

    fn parse_generic_args(&mut self) -> (Vec<GenericArg>, Span) {
        self.expect(&TokenKind::LBracket, "`[`");
        let mut args = Vec::new();
        while !self.at(&TokenKind::RBracket) && !self.at_eof() {
            let arg = if self.is_const_generic_arg_start() {
                GenericArg::Const(self.parse_expr())
            } else {
                GenericArg::Type(self.parse_type())
            };
            args.push(arg);
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        let end = self.expect(&TokenKind::RBracket, "`]`");
        (args, end)
    }

    fn is_const_generic_arg_start(&self) -> bool {
        match self.peek_kind() {
            TokenKind::Int { .. }
            | TokenKind::Float { .. }
            | TokenKind::True
            | TokenKind::False
            | TokenKind::Char(_)
            | TokenKind::Str(_)
            | TokenKind::Minus
            | TokenKind::Bang
            | TokenKind::Tilde => true,
            TokenKind::Ident(_) => is_binary_op_token(self.peek_nth_kind(1)),
            _ => false,
        }
    }

    // -------------------------------------------------------------------------
    // Blocks & Statements
    // -------------------------------------------------------------------------

    fn parse_block(&mut self) -> Block {
        let start = self.expect(&TokenKind::LBrace, "`{`");
        let mut stmts = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let before = self.pos;
            if let Some(stmt) = self.parse_stmt() {
                stmts.push(stmt);
            } else {
                self.sync_to_stmt();
            }
            if self.pos == before && !self.at(&TokenKind::RBrace) && !self.at_eof() {
                self.bump();
            }
        }
        let end = self.expect(&TokenKind::RBrace, "`}`");
        Block {
            stmts,
            span: start.merge(end),
        }
    }

    fn sync_to_stmt(&mut self) {
        while !self.at_eof() && !self.at(&TokenKind::RBrace) {
            if self.eat(&TokenKind::Semi) {
                break;
            }
            if matches!(
                self.peek_kind(),
                TokenKind::Let
                    | TokenKind::Var
                    | TokenKind::Return
                    | TokenKind::Defer
                    | TokenKind::ErrDefer
                    | TokenKind::If
                    | TokenKind::While
                    | TokenKind::Loop
                    | TokenKind::For
                    | TokenKind::Break
                    | TokenKind::Continue
                    | TokenKind::Trust
            ) {
                break;
            }
            self.bump();
        }
    }

    fn parse_stmt(&mut self) -> Option<Stmt> {
        let start = self.peek_span();
        match self.peek_kind() {
            TokenKind::Let => {
                self.bump();
                if self.eat(&TokenKind::LParen) {
                    let mut names = Vec::new();
                    while !self.at(&TokenKind::RParen) && !self.at_eof() {
                        names.push(self.expect_ident("variable name"));
                        if !self.eat(&TokenKind::Comma) {
                            break;
                        }
                    }
                    let rparen = self.expect(&TokenKind::RParen, "`)`");
                    if names.len() < 2 {
                        self.diags.error(
                            "DL1001",
                            start.merge(rparen),
                            "tuple destructuring `let` must bind at least 2 names",
                        );
                    }
                    self.expect(&TokenKind::Eq, "`=`");
                    let value = self.parse_expr();
                    let end = self.expect(&TokenKind::Semi, "`;`");
                    return Some(Stmt {
                        kind: StmtKind::LetTuple { names, value },
                        span: start.merge(end),
                    });
                }
                let name = self.expect_ident("variable name");
                if self.at(&TokenKind::LBrace) || self.at(&TokenKind::Dot) {
                    let mut path = vec![name];
                    while self.eat(&TokenKind::Dot) {
                        path.push(self.expect_ident("type name"));
                    }
                    self.expect(&TokenKind::LBrace, "`{`");
                    let mut fields = Vec::new();
                    while !self.at(&TokenKind::RBrace) && !self.at_eof() {
                        let field = self.expect_ident("field name");
                        let binding = if self.eat(&TokenKind::Colon) {
                            self.expect_ident("binding name")
                        } else {
                            field.clone()
                        };
                        fields.push((field, binding));
                        if !self.eat(&TokenKind::Comma) {
                            break;
                        }
                    }
                    self.expect(&TokenKind::RBrace, "`}`");
                    self.expect(&TokenKind::Eq, "`=`");
                    let value = self.parse_expr();
                    let end = self.expect(&TokenKind::Semi, "`;`");
                    return Some(Stmt {
                        kind: StmtKind::Unpack {
                            path,
                            fields,
                            value,
                        },
                        span: start.merge(end),
                    });
                }
                let ty = if self.eat(&TokenKind::Colon) {
                    Some(self.parse_type())
                } else {
                    None
                };
                self.expect(&TokenKind::Eq, "`=`");
                if self.eat(&TokenKind::Inout) {
                    if let Some(t) = ty {
                        self.diags.error(
                            "DL1004",
                            t.span,
                            "lexical `inout` borrow binding cannot have a type annotation",
                        );
                    }
                    let place = self.parse_expr();
                    let end = self.expect(&TokenKind::Semi, "`;`");
                    Some(Stmt {
                        kind: StmtKind::LetInout { name, place },
                        span: start.merge(end),
                    })
                } else {
                    let value = self.parse_expr();
                    let end = self.expect(&TokenKind::Semi, "`;`");
                    Some(Stmt {
                        kind: StmtKind::Let { name, ty, value },
                        span: start.merge(end),
                    })
                }
            }
            TokenKind::Var => {
                self.bump();
                let name = self.expect_ident("variable name");
                let ty = if self.eat(&TokenKind::Colon) {
                    Some(self.parse_type())
                } else {
                    None
                };
                self.expect(&TokenKind::Eq, "`=`");
                let value = self.parse_expr();
                let end = self.expect(&TokenKind::Semi, "`;`");
                Some(Stmt {
                    kind: StmtKind::Var { name, ty, value },
                    span: start.merge(end),
                })
            }
            TokenKind::Return => {
                self.bump();
                let val = if self.at(&TokenKind::Semi) {
                    None
                } else {
                    Some(self.parse_expr())
                };
                let end = self.expect(&TokenKind::Semi, "`;`");
                Some(Stmt {
                    kind: StmtKind::Return(val),
                    span: start.merge(end),
                })
            }
            TokenKind::Defer => {
                self.bump();
                let inner = self.parse_stmt()?;
                let mut end = inner.span;
                if matches!(inner.kind, StmtKind::Block(_)) && self.eat(&TokenKind::Semi) {
                    end = self.prev_span();
                }
                Some(Stmt {
                    kind: StmtKind::Defer(Box::new(inner)),
                    span: start.merge(end),
                })
            }
            TokenKind::ErrDefer => {
                self.bump();
                let inner = self.parse_stmt()?;
                let mut end = inner.span;
                if matches!(inner.kind, StmtKind::Block(_)) && self.eat(&TokenKind::Semi) {
                    end = self.prev_span();
                }
                Some(Stmt {
                    kind: StmtKind::ErrDefer(Box::new(inner)),
                    span: start.merge(end),
                })
            }
            TokenKind::If => Some(self.parse_if_stmt()),
            TokenKind::While => {
                self.bump();
                let cond = self.parse_expr_with_opts(0, false);
                let body = self.parse_block();
                let end = body.span;
                Some(Stmt {
                    kind: StmtKind::While { cond, body },
                    span: start.merge(end),
                })
            }
            TokenKind::Loop => {
                self.bump();
                let body = self.parse_block();
                let end = body.span;
                Some(Stmt {
                    kind: StmtKind::Loop { body },
                    span: start.merge(end),
                })
            }
            TokenKind::For => {
                self.bump();
                let first_var = self.expect_ident("loop variable name");
                let (index_var, var) = if self.eat(&TokenKind::Comma) {
                    let elem_var = self.expect_ident("loop element variable name");
                    (Some(first_var), elem_var)
                } else {
                    (None, first_var)
                };
                self.expect(&TokenKind::In, "`in`");
                let first_expr = self.parse_expr_with_opts(0, false);
                if index_var.is_none() && (self.at(&TokenKind::DotDotEq) || self.at(&TokenKind::DotDot)) {
                    let inclusive = self.eat(&TokenKind::DotDotEq);
                    if !inclusive {
                        self.expect(&TokenKind::DotDot, "`..` or `..=`");
                    }
                    let range_end = self.parse_expr_with_opts(0, false);
                    let body = self.parse_block();
                    let end = body.span;
                    Some(Stmt {
                        kind: StmtKind::For {
                            var,
                            start: first_expr,
                            end: range_end,
                            inclusive,
                            body,
                        },
                        span: start.merge(end),
                    })
                } else {
                    let body = self.parse_block();
                    let end = body.span;
                    Some(Stmt {
                        kind: StmtKind::ForEach {
                            index_var,
                            var,
                            iterable: first_expr,
                            body,
                        },
                        span: start.merge(end),
                    })
                }
            }
            TokenKind::Break => {
                self.bump();
                let end = self.expect(&TokenKind::Semi, "`;`");
                Some(Stmt {
                    kind: StmtKind::Break,
                    span: start.merge(end),
                })
            }
            TokenKind::Continue => {
                self.bump();
                let end = self.expect(&TokenKind::Semi, "`;`");
                Some(Stmt {
                    kind: StmtKind::Continue,
                    span: start.merge(end),
                })
            }
            TokenKind::Trust => {
                let (caps, body, span) = self.parse_trust_parts();
                Some(Stmt {
                    kind: StmtKind::Trust { caps, body },
                    span,
                })
            }
            TokenKind::Ident(s)
                if s == "asm" && matches!(self.peek_nth_kind(1), TokenKind::LParen) =>
            {
                Some(self.parse_asm_stmt())
            }
            TokenKind::Ident(s)
                if s == "static_assert" && matches!(self.peek_nth_kind(1), TokenKind::LParen) =>
            {
                let sa = self.parse_static_assert_item();
                let end = self.prev_span();
                Some(Stmt {
                    kind: StmtKind::StaticAssert {
                        cond: sa.cond,
                        msg: sa.msg,
                    },
                    span: start.merge(end),
                })
            }
            TokenKind::Ident(s)
                if s == "lock_scope" && matches!(self.peek_nth_kind(1), TokenKind::LParen) =>
            {
                self.bump();
                self.expect(&TokenKind::LParen, "`(`");
                let level = if let TokenKind::Int { value, .. } = self.peek_kind().clone() {
                    self.bump();
                    value.min(u16::MAX as u128) as u16
                } else {
                    let sp = self.peek_span();
                    self.diags.error("DL1001", sp, "expected integer lock level in `lock_scope(...)`");
                    0
                };
                self.expect(&TokenKind::RParen, "`)`");
                let body = self.parse_block();
                let end = body.span;
                Some(Stmt {
                    kind: StmtKind::LockScope { level, body },
                    span: start.merge(end),
                })
            }
            TokenKind::LBrace => {
                let block = self.parse_block();
                let span = block.span;
                Some(Stmt {
                    kind: StmtKind::Block(block),
                    span,
                })
            }
            TokenKind::Semi => {
                // Stray semicolon: report unexpected token and skip
                let sp = self.bump().span;
                self.diags
                    .error("DL1001", sp, "unexpected `;` statement");
                None
            }
            _ => {
                let expr = self.parse_expr();
                if let Some(op) = assign_op_from_token(self.peek_kind()) {
                    self.bump();
                    let value = self.parse_expr();
                    let end = self.expect(&TokenKind::Semi, "`;`");
                    Some(Stmt {
                        kind: StmtKind::Assign {
                            target: expr,
                            op,
                            value,
                        },
                        span: start.merge(end),
                    })
                } else {
                    let is_block_like = matches!(
                        expr.kind,
                        ExprKind::Match { .. }
                            | ExprKind::IfExpr { .. }
                            | ExprKind::TrustBlock { .. }
                            | ExprKind::Block(_)
                    );
                    let end = if self.eat(&TokenKind::Semi) {
                        self.prev_span()
                    } else if is_block_like || self.at(&TokenKind::RBrace) {
                        expr.span
                    } else {
                        self.expect(&TokenKind::Semi, "`;`")
                    };
                    Some(Stmt {
                        kind: StmtKind::Expr(expr),
                        span: start.merge(end),
                    })
                }
            }
        }
    }

    fn parse_if_stmt(&mut self) -> Stmt {
        let start = self.expect(&TokenKind::If, "`if`");
        let cond = self.parse_expr_with_opts(0, false);
        let then_block = self.parse_block();
        let mut end = then_block.span;
        let else_branch = if self.eat(&TokenKind::Else) {
            if self.at(&TokenKind::If) {
                let elif = self.parse_if_stmt();
                end = elif.span;
                Some(ElseBranch::If(Box::new(elif)))
            } else {
                let blk = self.parse_block();
                end = blk.span;
                Some(ElseBranch::Block(blk))
            }
        } else {
            None
        };
        Stmt {
            kind: StmtKind::If {
                cond,
                then_block,
                else_branch,
            },
            span: start.merge(end),
        }
    }

    fn parse_trust_parts(&mut self) -> (Vec<Ident>, Block, Span) {
        let start = self.expect(&TokenKind::Trust, "`trust`");
        self.expect(&TokenKind::LParen, "`(`");
        let mut caps = Vec::new();
        while !self.at(&TokenKind::RParen) && !self.at_eof() {
            caps.push(self.expect_ident("capability name"));
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        self.expect(&TokenKind::RParen, "`)`");
        let body = self.parse_block();
        let span = start.merge(body.span);
        (caps, body, span)
    }

    fn parse_asm_stmt(&mut self) -> Stmt {
        let start = self.bump().span; // 'asm'
        self.expect(&TokenKind::LParen, "`(`");

        let template = match self.peek_kind().clone() {
            TokenKind::Str(s) => {
                self.bump();
                s
            }
            other => {
                let sp = self.peek_span();
                self.diags.error(
                    "DL1001",
                    sp,
                    format!(
                        "expected assembly template string literal, found {}",
                        token_desc(&other)
                    ),
                );
                String::new()
            }
        };

        let mut operands = Vec::new();
        let mut clobbers = Vec::new();

        while self.eat(&TokenKind::Comma) {
            if self.at(&TokenKind::RParen) || self.at_eof() {
                break;
            }
            let op_start = self.peek_span();
            match self.peek_kind().clone() {
                TokenKind::In => {
                    self.bump();
                    self.expect(&TokenKind::LParen, "`(`");
                    let expr = self.parse_expr();
                    let op_end = self.expect(&TokenKind::RParen, "`)`");
                    operands.push(AsmOperand::In {
                        expr,
                        span: op_start.merge(op_end),
                    });
                }
                TokenKind::Ident(ref kw) if kw == "out" => {
                    self.bump();
                    self.expect(&TokenKind::LParen, "`(`");
                    let place = self.parse_expr();
                    let op_end = self.expect(&TokenKind::RParen, "`)`");
                    operands.push(AsmOperand::Out {
                        place,
                        span: op_start.merge(op_end),
                    });
                }
                TokenKind::Ident(ref kw) if kw == "clobber" => {
                    self.bump();
                    self.expect(&TokenKind::LParen, "`(`");
                    match self.peek_kind().clone() {
                        TokenKind::Str(s) => {
                            self.bump();
                            clobbers.push(s);
                        }
                        other => {
                            let sp = self.peek_span();
                            self.diags.error(
                                "DL1001",
                                sp,
                                format!(
                                    "expected clobber string literal, found {}",
                                    token_desc(&other)
                                ),
                            );
                        }
                    }
                    self.expect(&TokenKind::RParen, "`)`");
                }
                other => {
                    let sp = self.peek_span();
                    self.diags.error(
                        "DL1001",
                        sp,
                        format!(
                            "expected `in(...)`, `out(...)`, or `clobber(...)`, found {}",
                            token_desc(&other)
                        ),
                    );
                    while !matches!(
                        self.peek_kind(),
                        TokenKind::Comma | TokenKind::RParen | TokenKind::Semi | TokenKind::Eof
                    ) {
                        self.bump();
                    }
                }
            }
        }

        self.expect(&TokenKind::RParen, "`)`");
        let end = self.expect(&TokenKind::Semi, "`;`");
        Stmt {
            kind: StmtKind::Asm {
                template,
                operands,
                clobbers,
            },
            span: start.merge(end),
        }
    }

    // -------------------------------------------------------------------------
    // Expressions (Pratt parser)
    // -------------------------------------------------------------------------

    pub fn parse_expr(&mut self) -> Expr {
        self.parse_expr_with_opts(0, true)
    }

    fn parse_expr_with_opts(&mut self, min_bp: u8, allow_struct_lit: bool) -> Expr {
        let mut lhs = self.parse_prefix_expr(allow_struct_lit);

        loop {
            // Postfix operators (highest precedence: 23)
            match self.peek_kind() {
                TokenKind::Dot => {
                    self.bump();
                    match self.peek_kind().clone() {
                        TokenKind::Ident(name) => {
                            let sp = self.bump().span;
                            let span = lhs.span.merge(sp);
                            lhs = Expr {
                                kind: ExprKind::Field {
                                    base: Box::new(lhs),
                                    field: Ident { name, span: sp },
                                },
                                span,
                            };
                        }
                        TokenKind::Int {
                            value,
                            suffix: None,
                        } => {
                            let sp = self.bump().span;
                            let span = lhs.span.merge(sp);
                            lhs = Expr {
                                kind: ExprKind::TupleIndex {
                                    base: Box::new(lhs),
                                    index: value as u32,
                                },
                                span,
                            };
                        }
                        other => {
                            let sp = self.peek_span();
                            self.diags.error(
                                "DL1001",
                                sp,
                                format!("expected field name or tuple index after `.`, found {}", token_desc(&other)),
                            );
                            break;
                        }
                    }
                    continue;
                }
                TokenKind::LParen
                    if !matches!(
                        lhs.kind,
                        ExprKind::Match { .. }
                            | ExprKind::IfExpr { .. }
                            | ExprKind::TrustBlock { .. }
                            | ExprKind::Block(_)
                    ) =>
                {
                    self.bump();
                    let mut args = Vec::new();
                    while !self.at(&TokenKind::RParen) && !self.at_eof() {
                        let astart = self.peek_span();
                        let mode = if self.eat(&TokenKind::Inout) {
                            CallArgMode::Inout
                        } else if self.eat(&TokenKind::Move) {
                            CallArgMode::Move
                        } else {
                            CallArgMode::Read
                        };
                        let arg_expr = self.parse_expr();
                        let aspan = astart.merge(arg_expr.span);
                        args.push(CallArg {
                            mode,
                            expr: arg_expr,
                            span: aspan,
                        });
                        if !self.eat(&TokenKind::Comma) {
                            break;
                        }
                    }
                    let end = self.expect(&TokenKind::RParen, "`)`");
                    let span = lhs.span.merge(end);
                    lhs = Expr {
                        kind: ExprKind::Call {
                            callee: Box::new(lhs),
                            args,
                        },
                        span,
                    };
                    continue;
                }
                TokenKind::LBracket => {
                    self.bump();
                    if self.eat(&TokenKind::DotDot) {
                        let end_expr = if !self.at(&TokenKind::RBracket) && !self.at_eof() {
                            Some(Box::new(self.parse_expr()))
                        } else {
                            None
                        };
                        let end = self.expect(&TokenKind::RBracket, "`]`");
                        let span = lhs.span.merge(end);
                        lhs = Expr {
                            kind: ExprKind::SliceRange {
                                base: Box::new(lhs),
                                start: None,
                                end: end_expr,
                            },
                            span,
                        };
                        continue;
                    }
                    let mut args = Vec::new();
                    if !self.at(&TokenKind::RBracket) && !self.at_eof() {
                        let first = self.parse_expr();
                        if self.eat(&TokenKind::DotDot) {
                            let end_expr = if !self.at(&TokenKind::RBracket) && !self.at_eof() {
                                Some(Box::new(self.parse_expr()))
                            } else {
                                None
                            };
                            let end = self.expect(&TokenKind::RBracket, "`]`");
                            let span = lhs.span.merge(end);
                            lhs = Expr {
                                kind: ExprKind::SliceRange {
                                    base: Box::new(lhs),
                                    start: Some(Box::new(first)),
                                    end: end_expr,
                                },
                                span,
                            };
                            continue;
                        }
                        args.push(first);
                        while self.eat(&TokenKind::Comma) {
                            if self.at(&TokenKind::RBracket) {
                                break;
                            }
                            args.push(self.parse_expr());
                        }
                    }
                    let end = self.expect(&TokenKind::RBracket, "`]`");
                    let span = lhs.span.merge(end);
                    lhs = Expr {
                        kind: ExprKind::Bracket {
                            lhs: Box::new(lhs),
                            args,
                        },
                        span,
                    };
                    continue;
                }
                TokenKind::Question => {
                    let sp = self.bump().span;
                    let span = lhs.span.merge(sp);
                    lhs = Expr {
                        kind: ExprKind::Try {
                            expr: Box::new(lhs),
                            else_handler: None,
                        },
                        span,
                    };
                    continue;
                }
                TokenKind::LBrace if allow_struct_lit => {
                    if let Some((path, generic_args)) = try_expr_to_struct_head(&lhs) {
                        let (fields, end) = self.parse_struct_lit_fields();
                        let span = lhs.span.merge(end);
                        lhs = Expr {
                            kind: ExprKind::StructLit {
                                path,
                                generic_args,
                                fields,
                            },
                            span,
                        };
                        continue;
                    }
                }
                _ => {}
            }

            // `as Type` cast (precedence 20)
            if self.at(&TokenKind::As) {
                let l_bp = 20;
                if l_bp < min_bp {
                    break;
                }
                self.bump();
                let ty = self.parse_type();
                let span = lhs.span.merge(ty.span);
                lhs = Expr {
                    kind: ExprKind::Cast {
                        expr: Box::new(lhs),
                        ty,
                    },
                    span,
                };
                continue;
            }

            // Binary infix operators
            if let Some((op, l_bp, r_bp)) = infix_binding_power(self.peek_kind()) {
                if l_bp < min_bp {
                    break;
                }
                self.bump();
                let rhs = self.parse_expr_with_opts(r_bp, allow_struct_lit);
                let span = lhs.span.merge(rhs.span);
                lhs = Expr {
                    kind: ExprKind::Binary {
                        op,
                        lhs: Box::new(lhs),
                        rhs: Box::new(rhs),
                    },
                    span,
                };
                continue;
            }

            break;
        }

        lhs
    }

    fn parse_prefix_expr(&mut self, allow_struct_lit: bool) -> Expr {
        let start = self.peek_span();
        match self.peek_kind().clone() {
            TokenKind::Int { value, suffix } => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Int { value, suffix },
                    span: sp,
                }
            }
            TokenKind::Float { value, suffix } => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Float { value, suffix },
                    span: sp,
                }
            }
            TokenKind::True => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Bool(true),
                    span: sp,
                }
            }
            TokenKind::False => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Bool(false),
                    span: sp,
                }
            }
            TokenKind::Char(c) => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Char(c),
                    span: sp,
                }
            }
            TokenKind::Str(s) => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Str(s),
                    span: sp,
                }
            }
            TokenKind::Ident(name) => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Ident(Ident { name, span: sp }),
                    span: sp,
                }
            }
            TokenKind::SelfKw => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::Ident(Ident::new("self", sp)),
                    span: sp,
                }
            }
            TokenKind::LParen => {
                self.bump();
                if self.at(&TokenKind::RParen) {
                    let end = self.bump().span;
                    Expr {
                        kind: ExprKind::Unit,
                        span: start.merge(end),
                    }
                } else {
                    let first = self.parse_expr();
                    if self.eat(&TokenKind::Comma) {
                        let mut elems = vec![first];
                        while !self.at(&TokenKind::RParen) && !self.at_eof() {
                            elems.push(self.parse_expr());
                            if !self.eat(&TokenKind::Comma) {
                                break;
                            }
                        }
                        let end = self.expect(&TokenKind::RParen, "`)`");
                        if elems.len() < 2 {
                            self.diags.error(
                                "DL1001",
                                start.merge(end),
                                "tuple literal must have at least 2 elements",
                            );
                        }
                        Expr {
                            kind: ExprKind::TupleLit(elems),
                            span: start.merge(end),
                        }
                    } else {
                        let end = self.expect(&TokenKind::RParen, "`)`");
                        Expr {
                            kind: first.kind,
                            span: start.merge(end),
                        }
                    }
                }
            }
            TokenKind::LBracket => {
                self.bump();
                if self.at(&TokenKind::RBracket) {
                    let end = self.bump().span;
                    return Expr {
                        kind: ExprKind::ArrayLit(Vec::new()),
                        span: start.merge(end),
                    };
                }
                let first = self.parse_expr();
                if self.eat(&TokenKind::Semi) {
                    let count = self.parse_expr();
                    let end = self.expect(&TokenKind::RBracket, "`]`");
                    Expr {
                        kind: ExprKind::ArrayRepeat {
                            value: Box::new(first),
                            count: Box::new(count),
                        },
                        span: start.merge(end),
                    }
                } else {
                    let mut elems = vec![first];
                    while self.eat(&TokenKind::Comma) {
                        if self.at(&TokenKind::RBracket) {
                            break;
                        }
                        elems.push(self.parse_expr());
                    }
                    let end = self.expect(&TokenKind::RBracket, "`]`");
                    Expr {
                        kind: ExprKind::ArrayLit(elems),
                        span: start.merge(end),
                    }
                }
            }
            TokenKind::Minus => {
                self.bump();
                let operand = self.parse_expr_with_opts(21, allow_struct_lit);
                let span = start.merge(operand.span);
                Expr {
                    kind: ExprKind::Unary {
                        op: UnaryOp::Neg,
                        expr: Box::new(operand),
                    },
                    span,
                }
            }
            TokenKind::Bang => {
                self.bump();
                let operand = self.parse_expr_with_opts(21, allow_struct_lit);
                let span = start.merge(operand.span);
                Expr {
                    kind: ExprKind::Unary {
                        op: UnaryOp::Not,
                        expr: Box::new(operand),
                    },
                    span,
                }
            }
            TokenKind::Tilde => {
                self.bump();
                let operand = self.parse_expr_with_opts(21, allow_struct_lit);
                let span = start.merge(operand.span);
                Expr {
                    kind: ExprKind::Unary {
                        op: UnaryOp::BitNot,
                        expr: Box::new(operand),
                    },
                    span,
                }
            }
            TokenKind::Star => {
                self.bump();
                let operand = self.parse_expr_with_opts(21, allow_struct_lit);
                let span = start.merge(operand.span);
                Expr {
                    kind: ExprKind::Deref(Box::new(operand)),
                    span,
                }
            }
            TokenKind::Move => {
                self.bump();
                let operand = self.parse_expr_with_opts(21, allow_struct_lit);
                let span = start.merge(operand.span);
                Expr {
                    kind: ExprKind::Move(Box::new(operand)),
                    span,
                }
            }
            TokenKind::Try => {
                self.bump();
                let inner = self.parse_expr_with_opts(21, allow_struct_lit);
                let mut end = inner.span;
                let else_handler = if self.eat(&TokenKind::Else) {
                    self.expect(&TokenKind::Pipe, "`|`");
                    let err_ident = self.expect_ident("error binding name");
                    self.expect(&TokenKind::Pipe, "`|`");
                    let handler = self.parse_expr_with_opts(0, allow_struct_lit);
                    end = handler.span;
                    Some((err_ident, Box::new(handler)))
                } else if matches!(self.peek_kind(), TokenKind::Ident(s) if s == "map") {
                    self.bump();
                    let transform = self.parse_expr_with_opts(21, allow_struct_lit);
                    end = transform.span;
                    let err_span = transform.span;
                    let err_ident = Ident::new("__try_map_err", err_span);
                    let call_transform = Expr {
                        kind: ExprKind::Call {
                            callee: Box::new(transform),
                            args: vec![CallArg {
                                mode: CallArgMode::Read,
                                expr: Expr {
                                    kind: ExprKind::Ident(err_ident.clone()),
                                    span: err_span,
                                },
                                span: err_span,
                            }],
                        },
                        span: err_span,
                    };
                    let err_wrap = Expr {
                        kind: ExprKind::Call {
                            callee: Box::new(Expr {
                                kind: ExprKind::Ident(Ident::new("Err", err_span)),
                                span: err_span,
                            }),
                            args: vec![CallArg {
                                mode: CallArgMode::Read,
                                expr: call_transform,
                                span: err_span,
                            }],
                        },
                        span: err_span,
                    };
                    let ret_expr = Expr {
                        kind: ExprKind::ReturnExpr(Some(Box::new(err_wrap))),
                        span: err_span,
                    };
                    Some((err_ident, Box::new(ret_expr)))
                } else {
                    None
                };
                Expr {
                    kind: ExprKind::Try {
                        expr: Box::new(inner),
                        else_handler,
                    },
                    span: start.merge(end),
                }
            }
            TokenKind::Return => {
                self.bump();
                if matches!(
                    self.peek_kind(),
                    TokenKind::Semi
                        | TokenKind::Comma
                        | TokenKind::RBrace
                        | TokenKind::RParen
                        | TokenKind::RBracket
                        | TokenKind::Eof
                ) {
                    Expr {
                        kind: ExprKind::ReturnExpr(None),
                        span: start,
                    }
                } else {
                    let val = self.parse_expr_with_opts(0, allow_struct_lit);
                    let span = start.merge(val.span);
                    Expr {
                        kind: ExprKind::ReturnExpr(Some(Box::new(val))),
                        span,
                    }
                }
            }
            TokenKind::Break => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::BreakExpr,
                    span: sp,
                }
            }
            TokenKind::Continue => {
                let sp = self.bump().span;
                Expr {
                    kind: ExprKind::ContinueExpr,
                    span: sp,
                }
            }
            TokenKind::Match => self.parse_match_expr(),
            TokenKind::If => self.parse_if_expr(),
            TokenKind::Trust => {
                let (caps, body, span) = self.parse_trust_parts();
                Expr {
                    kind: ExprKind::TrustBlock { caps, body },
                    span,
                }
            }
            TokenKind::LBrace => {
                let blk = self.parse_block();
                let span = blk.span;
                Expr {
                    kind: ExprKind::Block(blk),
                    span,
                }
            }
            other => {
                let sp = self.peek_span();
                self.diags.error(
                    "DL1001",
                    sp,
                    format!("expected expression, found {}", token_desc(&other)),
                );
                Expr {
                    kind: ExprKind::Unit,
                    span: sp,
                }
            }
        }
    }

    fn parse_struct_lit_fields(&mut self) -> (Vec<(Ident, Expr)>, Span) {
        self.expect(&TokenKind::LBrace, "`{`");
        let mut fields = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let fname = self.expect_ident("field name");
            self.expect(&TokenKind::Colon, "`:`");
            let val = self.parse_expr();
            fields.push((fname, val));
            if !self.eat(&TokenKind::Comma) {
                break;
            }
        }
        let end = self.expect(&TokenKind::RBrace, "`}`");
        (fields, end)
    }

    fn parse_match_expr(&mut self) -> Expr {
        let start = self.expect(&TokenKind::Match, "`match`");
        let scrutinee = self.parse_expr_with_opts(0, false);
        self.expect(&TokenKind::LBrace, "`{`");

        let mut arms = Vec::new();
        while !self.at(&TokenKind::RBrace) && !self.at_eof() {
            let before = self.pos;
            let pattern = self.parse_pattern();
            let astart = pattern.span;
            let guard = if self.eat(&TokenKind::If) {
                Some(self.parse_expr_with_opts(0, false))
            } else {
                None
            };
            self.expect(&TokenKind::FatArrow, "`=>`");
            let body = self.parse_expr();
            let aend = body.span;
            let is_block_like = matches!(
                body.kind,
                ExprKind::Block(_)
                    | ExprKind::IfExpr { .. }
                    | ExprKind::Match { .. }
                    | ExprKind::TrustBlock { .. }
            );
            arms.push(MatchArm {
                pattern,
                guard,
                body,
                span: astart.merge(aend),
            });
            if !self.eat(&TokenKind::Comma) && !is_block_like && !self.at(&TokenKind::RBrace) {
                self.expect(&TokenKind::Comma, "`,` or `}`");
            }
            if self.pos == before && !self.at(&TokenKind::RBrace) && !self.at_eof() {
                self.bump();
            }
        }
        let end = self.expect(&TokenKind::RBrace, "`}`");
        Expr {
            kind: ExprKind::Match {
                scrutinee: Box::new(scrutinee),
                arms,
            },
            span: start.merge(end),
        }
    }

    fn parse_if_expr(&mut self) -> Expr {
        let start = self.expect(&TokenKind::If, "`if`");
        let cond = self.parse_expr_with_opts(0, false);
        let then_blk = self.parse_block();
        let then_span = then_blk.span;
        let then_expr = Expr {
            kind: ExprKind::Block(then_blk),
            span: then_span,
        };
        self.expect(&TokenKind::Else, "`else`");
        let else_expr = if self.at(&TokenKind::If) {
            self.parse_if_expr()
        } else {
            let blk = self.parse_block();
            let sp = blk.span;
            Expr {
                kind: ExprKind::Block(blk),
                span: sp,
            }
        };
        let span = start.merge(else_expr.span);
        Expr {
            kind: ExprKind::IfExpr {
                cond: Box::new(cond),
                then_expr: Box::new(then_expr),
                else_expr: Box::new(else_expr),
            },
            span,
        }
    }

    // -------------------------------------------------------------------------
    // Patterns
    // -------------------------------------------------------------------------

    fn parse_pattern(&mut self) -> Pattern {
        let first = self.parse_single_pattern();
        if !self.at(&TokenKind::Pipe) {
            return first;
        }
        let start = first.span;
        let mut end = first.span;
        let mut alts = vec![first];
        while self.eat(&TokenKind::Pipe) {
            let next = self.parse_single_pattern();
            end = next.span;
            alts.push(next);
        }
        Pattern {
            kind: PatternKind::Or(alts),
            span: start.merge(end),
        }
    }

    fn parse_single_pattern(&mut self) -> Pattern {
        let start = self.peek_span();
        match self.peek_kind().clone() {
            TokenKind::Ident(name) if name == "_" => {
                let sp = self.bump().span;
                Pattern {
                    kind: PatternKind::Wildcard,
                    span: sp,
                }
            }
            TokenKind::LParen => {
                self.bump();
                if self.at(&TokenKind::RParen) {
                    let end = self.bump().span;
                    Pattern {
                        kind: PatternKind::Wildcard,
                        span: start.merge(end),
                    }
                } else {
                    let first = self.parse_pattern();
                    if self.eat(&TokenKind::Comma) {
                        let mut pats = vec![first];
                        while !self.at(&TokenKind::RParen) && !self.at_eof() {
                            pats.push(self.parse_pattern());
                            if !self.eat(&TokenKind::Comma) {
                                break;
                            }
                        }
                        let end = self.expect(&TokenKind::RParen, "`)`");
                        if pats.len() < 2 {
                            self.diags.error(
                                "DL1001",
                                start.merge(end),
                                "tuple pattern must have at least 2 elements",
                            );
                        }
                        Pattern {
                            kind: PatternKind::Tuple(pats),
                            span: start.merge(end),
                        }
                    } else {
                        let end = self.expect(&TokenKind::RParen, "`)`");
                        Pattern {
                            kind: first.kind,
                            span: start.merge(end),
                        }
                    }
                }
            }
            TokenKind::Int { value, .. } => {
                let sp = self.bump().span;
                Pattern {
                    kind: PatternKind::Int(value),
                    span: sp,
                }
            }
            TokenKind::Minus => {
                let msp = self.bump().span;
                if let TokenKind::Int { value, .. } = self.peek_kind().clone() {
                    let isp = self.bump().span;
                    Pattern {
                        kind: PatternKind::NegInt(value),
                        span: msp.merge(isp),
                    }
                } else {
                    self.diags.error(
                        "DL1001",
                        msp,
                        "expected integer literal after `-` in pattern",
                    );
                    Pattern {
                        kind: PatternKind::Wildcard,
                        span: msp,
                    }
                }
            }
            TokenKind::True => {
                let sp = self.bump().span;
                Pattern {
                    kind: PatternKind::Bool(true),
                    span: sp,
                }
            }
            TokenKind::False => {
                let sp = self.bump().span;
                Pattern {
                    kind: PatternKind::Bool(false),
                    span: sp,
                }
            }
            TokenKind::Char(c) => {
                let sp = self.bump().span;
                Pattern {
                    kind: PatternKind::Char(c),
                    span: sp,
                }
            }
            TokenKind::Ident(_) => {
                let first = self.expect_ident("pattern");
                let sp = first.span;
                let mut end = sp;
                let mut path = vec![first];
                while self.eat(&TokenKind::Dot) {
                    let seg = self.expect_ident("variant name");
                    end = seg.span;
                    path.push(seg);
                }
                if self.eat(&TokenKind::LParen) {
                    let mut bindings = Vec::new();
                    while !self.at(&TokenKind::RParen) && !self.at_eof() {
                        bindings.push(self.parse_pattern());
                        if !self.eat(&TokenKind::Comma) {
                            break;
                        }
                    }
                    end = self.expect(&TokenKind::RParen, "`)`");
                    Pattern {
                        kind: PatternKind::Variant { path, bindings },
                        span: start.merge(end),
                    }
                } else if path.len() > 1 {
                    Pattern {
                        kind: PatternKind::Variant {
                            path,
                            bindings: Vec::new(),
                        },
                        span: start.merge(end),
                    }
                } else {
                    Pattern {
                        kind: PatternKind::Ident(path.into_iter().next().unwrap()),
                        span: sp,
                    }
                }
            }
            other => {
                let sp = self.peek_span();
                self.diags.error(
                    "DL1001",
                    sp,
                    format!("expected pattern, found {}", token_desc(&other)),
                );
                Pattern {
                    kind: PatternKind::Wildcard,
                    span: sp,
                }
            }
        }
    }
}

// -----------------------------------------------------------------------------
// Static helper functions
// -----------------------------------------------------------------------------

fn infix_binding_power(kind: &TokenKind) -> Option<(BinaryOp, u8, u8)> {
    let (op, bp) = match kind {
        TokenKind::OrOr => (BinaryOp::Or, 2),
        TokenKind::AndAnd => (BinaryOp::And, 4),
        TokenKind::EqEq => (BinaryOp::Eq, 6),
        TokenKind::NotEq => (BinaryOp::Ne, 6),
        TokenKind::Lt => (BinaryOp::Lt, 6),
        TokenKind::LtEq => (BinaryOp::Le, 6),
        TokenKind::Gt => (BinaryOp::Gt, 6),
        TokenKind::GtEq => (BinaryOp::Ge, 6),
        TokenKind::Pipe => (BinaryOp::BitOr, 8),
        TokenKind::Caret => (BinaryOp::BitXor, 10),
        TokenKind::Amp => (BinaryOp::BitAnd, 12),
        TokenKind::Shl => (BinaryOp::Shl, 14),
        TokenKind::Shr => (BinaryOp::Shr, 14),
        TokenKind::Plus => (BinaryOp::Add, 16),
        TokenKind::Minus => (BinaryOp::Sub, 16),
        TokenKind::WrapPlus => (BinaryOp::WrapAdd, 16),
        TokenKind::WrapMinus => (BinaryOp::WrapSub, 16),
        TokenKind::Star => (BinaryOp::Mul, 18),
        TokenKind::Slash => (BinaryOp::Div, 18),
        TokenKind::Percent => (BinaryOp::Rem, 18),
        TokenKind::WrapStar => (BinaryOp::WrapMul, 18),
        _ => return None,
    };
    Some((op, bp, bp + 1))
}

fn is_binary_op_token(kind: &TokenKind) -> bool {
    infix_binding_power(kind).is_some()
}

fn assign_op_from_token(kind: &TokenKind) -> Option<AssignOp> {
    match kind {
        TokenKind::Eq => Some(AssignOp::Assign),
        TokenKind::PlusEq => Some(AssignOp::AddAssign),
        TokenKind::MinusEq => Some(AssignOp::SubAssign),
        TokenKind::StarEq => Some(AssignOp::MulAssign),
        TokenKind::SlashEq => Some(AssignOp::DivAssign),
        TokenKind::PercentEq => Some(AssignOp::RemAssign),
        TokenKind::AmpEq => Some(AssignOp::BitAndAssign),
        TokenKind::PipeEq => Some(AssignOp::BitOrAssign),
        TokenKind::CaretEq => Some(AssignOp::BitXorAssign),
        TokenKind::ShlEq => Some(AssignOp::ShlAssign),
        TokenKind::ShrEq => Some(AssignOp::ShrAssign),
        _ => None,
    }
}

fn try_expr_to_path(expr: &Expr) -> Option<Vec<Ident>> {
    match &expr.kind {
        ExprKind::Ident(id) => Some(vec![id.clone()]),
        ExprKind::Field { base, field } => {
            let mut path = try_expr_to_path(base)?;
            path.push(field.clone());
            Some(path)
        }
        _ => None,
    }
}

fn try_expr_to_struct_head(expr: &Expr) -> Option<(Vec<Ident>, Vec<GenericArg>)> {
    match &expr.kind {
        ExprKind::Bracket { lhs, args } => {
            let path = try_expr_to_path(lhs)?;
            let generic_args = args.iter().map(expr_to_generic_arg).collect();
            Some((path, generic_args))
        }
        _ => {
            let path = try_expr_to_path(expr)?;
            Some((path, Vec::new()))
        }
    }
}

fn expr_to_generic_arg(expr: &Expr) -> GenericArg {
    match &expr.kind {
        ExprKind::Unit => GenericArg::Type(TypeExpr {
            kind: TypeExprKind::Unit,
            span: expr.span,
        }),
        ExprKind::TupleLit(elems) => {
            let mut ty_elems = Vec::with_capacity(elems.len());
            for elem in elems {
                match expr_to_generic_arg(elem) {
                    GenericArg::Type(ty) => ty_elems.push(ty),
                    GenericArg::Const(_) => return GenericArg::Const(expr.clone()),
                }
            }
            GenericArg::Type(TypeExpr {
                kind: TypeExprKind::Tuple(ty_elems),
                span: expr.span,
            })
        }
        ExprKind::Ident(id) => GenericArg::Type(TypeExpr {
            kind: TypeExprKind::Named {
                path: vec![id.clone()],
                args: Vec::new(),
            },
            span: expr.span,
        }),
        ExprKind::Field { .. } => {
            if let Some(path) = try_expr_to_path(expr) {
                GenericArg::Type(TypeExpr {
                    kind: TypeExprKind::Named {
                        path,
                        args: Vec::new(),
                    },
                    span: expr.span,
                })
            } else {
                GenericArg::Const(expr.clone())
            }
        }
        ExprKind::Bracket { lhs, args } => {
            if let Some(path) = try_expr_to_path(lhs) {
                GenericArg::Type(TypeExpr {
                    kind: TypeExprKind::Named {
                        path,
                        args: args.iter().map(expr_to_generic_arg).collect(),
                    },
                    span: expr.span,
                })
            } else {
                GenericArg::Const(expr.clone())
            }
        }
        _ => GenericArg::Const(expr.clone()),
    }
}

fn token_desc(kind: &TokenKind) -> &'static str {
    match kind {
        TokenKind::Ident(_) => "identifier",
        TokenKind::Int { .. } => "integer literal",
        TokenKind::Float { .. } => "float literal",
        TokenKind::Char(_) => "character literal",
        TokenKind::Str(_) => "string literal",
        TokenKind::Pub => "`pub`",
        TokenKind::Import => "`import`",
        TokenKind::Const => "`const`",
        TokenKind::Struct => "`struct`",
        TokenKind::Linear => "`linear`",
        TokenKind::Enum => "`enum`",
        TokenKind::Distinct => "`distinct`",
        TokenKind::Type => "`type`",
        TokenKind::Bitfield => "`bitfield`",
        TokenKind::Fn => "`fn`",
        TokenKind::Impl => "`impl`",
        TokenKind::Let => "`let`",
        TokenKind::Var => "`var`",
        TokenKind::Inout => "`inout`",
        TokenKind::Own => "`own`",
        TokenKind::Move => "`move`",
        TokenKind::Can => "`can`",
        TokenKind::Trust => "`trust`",
        TokenKind::Defer => "`defer`",
        TokenKind::ErrDefer => "`errdefer`",
        TokenKind::Try => "`try`",
        TokenKind::If => "`if`",
        TokenKind::Else => "`else`",
        TokenKind::Match => "`match`",
        TokenKind::While => "`while`",
        TokenKind::Loop => "`loop`",
        TokenKind::For => "`for`",
        TokenKind::In => "`in`",
        TokenKind::Return => "`return`",
        TokenKind::Break => "`break`",
        TokenKind::Continue => "`continue`",
        TokenKind::As => "`as`",
        TokenKind::True => "`true`",
        TokenKind::False => "`false`",
        TokenKind::Mut => "`mut`",
        TokenKind::SelfKw => "`self`",
        TokenKind::WrapPlus => "`+%`",
        TokenKind::WrapMinus => "`-%`",
        TokenKind::WrapStar => "`*%`",
        TokenKind::DotDotDot => "`...`",
        TokenKind::DotDotEq => "`..=`",
        TokenKind::DotDot => "`..`",
        TokenKind::Arrow => "`->`",
        TokenKind::FatArrow => "`=>`",
        TokenKind::EqEq => "`==`",
        TokenKind::NotEq => "`!=`",
        TokenKind::LtEq => "`<=`",
        TokenKind::GtEq => "`>=`",
        TokenKind::AndAnd => "`&&`",
        TokenKind::OrOr => "`||`",
        TokenKind::Shl => "`<<`",
        TokenKind::Shr => "`>>`",
        TokenKind::PlusEq => "`+=`",
        TokenKind::MinusEq => "`-=`",
        TokenKind::StarEq => "`*=`",
        TokenKind::SlashEq => "`/=`",
        TokenKind::PercentEq => "`%=`",
        TokenKind::AmpEq => "`&=`",
        TokenKind::PipeEq => "`|=`",
        TokenKind::CaretEq => "`^=`",
        TokenKind::ShlEq => "`<<=`",
        TokenKind::ShrEq => "`>>=`",
        TokenKind::At => "`@`",
        TokenKind::Dot => "`.`",
        TokenKind::Comma => "`,`",
        TokenKind::Colon => "`:`",
        TokenKind::Semi => "`;`",
        TokenKind::LParen => "`(`",
        TokenKind::RParen => "`)`",
        TokenKind::LBracket => "`[`",
        TokenKind::RBracket => "`]`",
        TokenKind::LBrace => "`{`",
        TokenKind::RBrace => "`}`",
        TokenKind::Plus => "`+`",
        TokenKind::Minus => "`-`",
        TokenKind::Star => "`*`",
        TokenKind::Slash => "`/`",
        TokenKind::Percent => "`%`",
        TokenKind::Amp => "`&`",
        TokenKind::Pipe => "`|`",
        TokenKind::Caret => "`^`",
        TokenKind::Bang => "`!`",
        TokenKind::Tilde => "`~`",
        TokenKind::Question => "`?`",
        TokenKind::Lt => "`<`",
        TokenKind::Gt => "`>`",
        TokenKind::Eq => "`=`",
        TokenKind::Eof => "end of file",
    }
}
