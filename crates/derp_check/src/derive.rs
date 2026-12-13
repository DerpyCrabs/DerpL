use derp_ast::*;
use derp_diag::{DiagBag, Span};

/// Expand all `@derive(Eq, Default, Clone, Json)` attributes on `struct` and `enum`
/// items into synthesized inherent `impl` blocks.
pub fn expand_module_derives(module: &Module, diags: &mut DiagBag) -> Module {
    let mut items = Vec::with_capacity(module.items.len());
    for item in &module.items {
        items.push(item.clone());
        let derives = collect_derives(&item.attrs, diags);
        if derives.is_empty() {
            continue;
        }
        match &item.kind {
            ItemKind::Struct(s) => {
                let mut methods = Vec::new();
                for (d, sp) in &derives {
                    match d.as_str() {
                        "Eq" => methods.push(gen_struct_eq(s, *sp)),
                        "Default" => methods.push(gen_struct_default(s, *sp)),
                        "Clone" => methods.push(gen_clone(*sp)),
                        "Json" => methods.push(gen_struct_json(s, *sp)),
                        _ => {}
                    }
                }
                if !methods.is_empty() {
                    items.push(Item {
                        attrs: Vec::new(),
                        is_pub: false,
                        kind: ItemKind::Impl(ImplItem {
                            interface_name: None,
                            target: s.name.clone(),
                            generics: s.generics.clone(),
                            methods,
                        }),
                        span: item.span,
                    });
                }
            }
            ItemKind::Enum(e) => {
                let mut methods = Vec::new();
                for (d, sp) in &derives {
                    match d.as_str() {
                        "Eq" => methods.push(gen_enum_eq(e, *sp)),
                        "Default" => {
                            if let Some(m) = gen_enum_default(e, *sp, diags) {
                                methods.push(m);
                            }
                        }
                        "Clone" => methods.push(gen_clone(*sp)),
                        "Json" => methods.push(gen_enum_json(e, *sp)),
                        _ => {}
                    }
                }
                if !methods.is_empty() {
                    items.push(Item {
                        attrs: Vec::new(),
                        is_pub: false,
                        kind: ItemKind::Impl(ImplItem {
                            interface_name: None,
                            target: e.name.clone(),
                            generics: e.generics.clone(),
                            methods,
                        }),
                        span: item.span,
                    });
                }
            }
            _ => {
                for (_, sp) in &derives {
                    diags.error(
                        "DL2002",
                        *sp,
                        "`@derive` is only supported on `struct` and `enum` declarations",
                    );
                }
            }
        }
    }
    Module {
        items,
        span: module.span,
    }
}

fn collect_derives(attrs: &[Attr], diags: &mut DiagBag) -> Vec<(String, Span)> {
    let mut out = Vec::new();
    for attr in attrs {
        if attr.name.name != "derive" {
            continue;
        }
        for arg in &attr.args {
            match arg {
                AttrArg::Ident(id) => match id.name.as_str() {
                    "Eq" | "Default" | "Clone" | "Json" => {
                        if !out.iter().any(|(n, _)| n == &id.name) {
                            out.push((id.name.clone(), id.span));
                        }
                    }
                    other => {
                        diags.error(
                            "DL2002",
                            id.span,
                            format!(
                                "unknown `@derive` target `{}`; expected one of `Eq`, `Default`, `Clone`, `Json`",
                                other
                            ),
                        );
                    }
                },
                _ => {
                    diags.error(
                        "DL2002",
                        attr.span,
                        "`@derive` expects identifier arguments (`Eq`, `Default`, `Clone`, `Json`)",
                    );
                }
            }
        }
    }
    out
}

fn id(name: &str, span: Span) -> Ident {
    Ident::new(name, span)
}

fn expr_ident(name: &str, span: Span) -> Expr {
    Expr {
        kind: ExprKind::Ident(id(name, span)),
        span,
    }
}

fn expr_field(base: Expr, field: &str, span: Span) -> Expr {
    Expr {
        kind: ExprKind::Field {
            base: Box::new(base),
            field: id(field, span),
        },
        span,
    }
}

fn expr_call(callee: Expr, args: Vec<CallArg>, span: Span) -> Expr {
    Expr {
        kind: ExprKind::Call {
            callee: Box::new(callee),
            args,
        },
        span,
    }
}

fn arg_read(expr: Expr) -> CallArg {
    let span = expr.span;
    CallArg {
        mode: CallArgMode::Read,
        expr,
        span,
    }
}

fn arg_inout(expr: Expr) -> CallArg {
    let span = expr.span;
    CallArg {
        mode: CallArgMode::Inout,
        expr,
        span,
    }
}

fn ty_named(name: &str, span: Span) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Named {
            path: vec![id(name, span)],
            args: Vec::new(),
        },
        span,
    }
}

fn is_prim_name(name: &str) -> bool {
    matches!(
        name,
        "i8" | "i16"
            | "i32"
            | "i64"
            | "isize"
            | "u8"
            | "u16"
            | "u32"
            | "u64"
            | "usize"
            | "f32"
            | "f64"
            | "bool"
    )
}

fn is_unsigned_int_name(name: &str) -> bool {
    matches!(name, "u8" | "u16" | "u32" | "u64" | "usize")
}

fn is_signed_int_name(name: &str) -> bool {
    matches!(name, "i8" | "i16" | "i32" | "i64" | "isize")
}

fn is_slice_ty(ty: &TypeExpr) -> Option<&TypeExpr> {
    if let TypeExprKind::Named { path, args } = &ty.kind {
        if path.len() == 1 && (path[0].name == "Slice" || path[0].name == "MutSlice") {
            if let Some(GenericArg::Type(elem)) = args.first() {
                return Some(elem);
            }
        }
    }
    None
}

fn is_option_ty(ty: &TypeExpr) -> Option<&TypeExpr> {
    if let TypeExprKind::Named { path, args } = &ty.kind {
        if path.len() == 1 && path[0].name == "Option" {
            if let Some(GenericArg::Type(elem)) = args.first() {
                return Some(elem);
            }
        }
    }
    None
}

fn is_strbuf_ty(ty: &TypeExpr) -> bool {
    if let TypeExprKind::Named { path, args } = &ty.kind {
        if args.is_empty() && path.last().map(|p| p.name.as_str()) == Some("StrBuf") {
            return true;
        }
    }
    false
}

fn is_u8_ty(ty: &TypeExpr) -> bool {
    matches!(
        &ty.kind,
        TypeExprKind::Named { path, args } if path.len() == 1 && path[0].name == "u8" && args.is_empty()
    )
}

fn gen_clone(span: Span) -> Item {
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("clone", span),
            generics: Vec::new(),
            params: vec![Param {
                mode: ParamMode::Read,
                name: id("self", span),
                ty: None,
                span,
            }],
            is_variadic: false,
            ret: Some(ty_named("Self", span)),
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block {
                stmts: vec![Stmt {
                    kind: StmtKind::Return(Some(expr_ident("self", span))),
                    span,
                }],
                span,
            }),
        }),
        span,
    }
}

fn gen_eq_check_stmt(lhs: Expr, rhs: Expr, ty: &TypeExpr, span: Span) -> Stmt {
    // Emit a statement that returns `false` if `lhs` != `rhs`.
    let ret_false = Block {
        stmts: vec![Stmt {
            kind: StmtKind::Return(Some(Expr {
                kind: ExprKind::Bool(false),
                span,
            })),
            span,
        }],
        span,
    };

    if let Some(elem_ty) = is_slice_ty(ty) {
        let len_lhs = expr_call(expr_ident("slice_len", span), vec![arg_read(lhs.clone())], span);
        let len_rhs = expr_call(expr_ident("slice_len", span), vec![arg_read(rhs.clone())], span);
        let len_neq = Stmt {
            kind: StmtKind::If {
                cond: Expr {
                    kind: ExprKind::Binary {
                        op: BinaryOp::Ne,
                        lhs: Box::new(len_lhs),
                        rhs: Box::new(len_rhs),
                    },
                    span,
                },
                then_block: ret_false,
                else_branch: None,
            },
            span,
        };
        let rhs_elem = Expr {
            kind: ExprKind::Bracket {
                lhs: Box::new(rhs),
                args: vec![expr_ident("__eq_i", span)],
            },
            span,
        };
        let elem_check = gen_eq_check_stmt(expr_ident("__eq_v", span), rhs_elem, elem_ty, span);
        let loop_stmt = Stmt {
            kind: StmtKind::ForEach {
                index_var: Some(id("__eq_i", span)),
                var: id("__eq_v", span),
                iterable: lhs,
                body: Block {
                    stmts: vec![elem_check],
                    span,
                },
            },
            span,
        };
        return Stmt {
            kind: StmtKind::Block(Block {
                stmts: vec![len_neq, loop_stmt],
                span,
            }),
            span,
        };
    }

    if is_strbuf_ty(ty) {
        let rhs_slice = expr_call(expr_field(rhs, "as_slice", span), Vec::new(), span);
        let eq_call = expr_call(
            expr_field(lhs, "eq_slice", span),
            vec![arg_read(rhs_slice)],
            span,
        );
        return Stmt {
            kind: StmtKind::If {
                cond: Expr {
                    kind: ExprKind::Unary {
                        op: UnaryOp::Not,
                        expr: Box::new(eq_call),
                    },
                    span,
                },
                then_block: ret_false,
                else_branch: None,
            },
            span,
        };
    }

    match &ty.kind {
        TypeExprKind::Unit => Stmt {
            kind: StmtKind::Block(Block {
                stmts: Vec::new(),
                span,
            }),
            span,
        },
        TypeExprKind::Ptr { .. } | TypeExprKind::Tuple(_) => Stmt {
            kind: StmtKind::If {
                cond: Expr {
                    kind: ExprKind::Binary {
                        op: BinaryOp::Ne,
                        lhs: Box::new(lhs),
                        rhs: Box::new(rhs),
                    },
                    span,
                },
                then_block: ret_false,
                else_branch: None,
            },
            span,
        },
        TypeExprKind::Array { elem, len } => {
            let lhs_i = Expr {
                kind: ExprKind::Bracket {
                    lhs: Box::new(lhs),
                    args: vec![expr_ident("__eq_i", span)],
                },
                span,
            };
            let rhs_i = Expr {
                kind: ExprKind::Bracket {
                    lhs: Box::new(rhs),
                    args: vec![expr_ident("__eq_i", span)],
                },
                span,
            };
            let elem_check = gen_eq_check_stmt(lhs_i, rhs_i, elem, span);
            Stmt {
                kind: StmtKind::For {
                    var: id("__eq_i", span),
                    start: Expr {
                        kind: ExprKind::Int {
                            value: 0,
                            suffix: Some("usize".to_string()),
                        },
                        span,
                    },
                    end: (**len).clone(),
                    inclusive: false,
                    body: Block {
                        stmts: vec![elem_check],
                        span,
                    },
                },
                span,
            }
        }
        TypeExprKind::Named { path, args } if path.len() == 1 && args.is_empty() && is_prim_name(&path[0].name) => {
            Stmt {
                kind: StmtKind::If {
                    cond: Expr {
                        kind: ExprKind::Binary {
                            op: BinaryOp::Ne,
                            lhs: Box::new(lhs),
                            rhs: Box::new(rhs),
                        },
                        span,
                    },
                    then_block: ret_false,
                    else_branch: None,
                },
                span,
            }
        }
        _ => {
            let eq_call = expr_call(expr_field(lhs, "eq", span), vec![arg_read(rhs)], span);
            Stmt {
                kind: StmtKind::If {
                    cond: Expr {
                        kind: ExprKind::Unary {
                            op: UnaryOp::Not,
                            expr: Box::new(eq_call),
                        },
                        span,
                    },
                    then_block: ret_false,
                    else_branch: None,
                },
                span,
            }
        }
    }
}

fn gen_struct_eq(s: &StructItem, span: Span) -> Item {
    let mut stmts = Vec::with_capacity(s.fields.len() + 1);
    for f in &s.fields {
        let lhs = expr_field(expr_ident("self", span), &f.name.name, f.span);
        let rhs = expr_field(expr_ident("other", span), &f.name.name, f.span);
        stmts.push(gen_eq_check_stmt(lhs, rhs, &f.ty, f.span));
    }
    stmts.push(Stmt {
        kind: StmtKind::Return(Some(Expr {
            kind: ExprKind::Bool(true),
            span,
        })),
        span,
    });
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("eq", span),
            generics: Vec::new(),
            params: vec![
                Param {
                    mode: ParamMode::Read,
                    name: id("self", span),
                    ty: None,
                    span,
                },
                Param {
                    mode: ParamMode::Read,
                    name: id("other", span),
                    ty: Some(ty_named("Self", span)),
                    span,
                },
            ],
            is_variadic: false,
            ret: Some(ty_named("bool", span)),
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block { stmts, span }),
        }),
        span,
    }
}

fn gen_enum_eq(e: &EnumItem, span: Span) -> Item {
    let mut outer_arms = Vec::with_capacity(e.variants.len());
    for v in &e.variants {
        let vpath = vec![e.name.clone(), v.name.clone()];
        let mut lhs_pats = Vec::with_capacity(v.fields.len());
        let mut rhs_pats = Vec::with_capacity(v.fields.len());
        let mut check_stmts = Vec::with_capacity(v.fields.len() + 1);
        for (i, fty) in v.fields.iter().enumerate() {
            let lname = format!("__eq_a{i}");
            let rname = format!("__eq_b{i}");
            lhs_pats.push(Pattern {
                kind: PatternKind::Ident(id(&lname, v.span)),
                span: v.span,
            });
            rhs_pats.push(Pattern {
                kind: PatternKind::Ident(id(&rname, v.span)),
                span: v.span,
            });
            check_stmts.push(gen_eq_check_stmt(
                expr_ident(&lname, v.span),
                expr_ident(&rname, v.span),
                fty,
                v.span,
            ));
        }
        check_stmts.push(Stmt {
            kind: StmtKind::Return(Some(Expr {
                kind: ExprKind::Bool(true),
                span: v.span,
            })),
            span: v.span,
        });
        let inner_body = Expr {
            kind: ExprKind::Block(Block {
                stmts: check_stmts,
                span: v.span,
            }),
            span: v.span,
        };
        let mut inner_arms = vec![MatchArm {
            pattern: Pattern {
                kind: PatternKind::Variant {
                    path: vpath.clone(),
                    bindings: rhs_pats,
                },
                span: v.span,
            },
            guard: None,
            body: inner_body,
            span: v.span,
        }];
        if e.variants.len() > 1 {
            inner_arms.push(MatchArm {
                pattern: Pattern {
                    kind: PatternKind::Wildcard,
                    span: v.span,
                },
                guard: None,
                body: Expr {
                    kind: ExprKind::ReturnExpr(Some(Box::new(Expr {
                        kind: ExprKind::Bool(false),
                        span: v.span,
                    }))),
                    span: v.span,
                },
                span: v.span,
            });
        }
        let inner_match = Expr {
            kind: ExprKind::Match {
                scrutinee: Box::new(expr_ident("other", v.span)),
                arms: inner_arms,
            },
            span: v.span,
        };
        outer_arms.push(MatchArm {
            pattern: Pattern {
                kind: PatternKind::Variant {
                    path: vpath,
                    bindings: lhs_pats,
                },
                span: v.span,
            },
            guard: None,
            body: inner_match,
            span: v.span,
        });
    }
    let outer_match = Expr {
        kind: ExprKind::Match {
            scrutinee: Box::new(expr_ident("self", span)),
            arms: outer_arms,
        },
        span,
    };
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("eq", span),
            generics: Vec::new(),
            params: vec![
                Param {
                    mode: ParamMode::Read,
                    name: id("self", span),
                    ty: None,
                    span,
                },
                Param {
                    mode: ParamMode::Read,
                    name: id("other", span),
                    ty: Some(ty_named("Self", span)),
                    span,
                },
            ],
            is_variadic: false,
            ret: Some(ty_named("bool", span)),
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block {
                stmts: vec![Stmt {
                    kind: StmtKind::Return(Some(outer_match)),
                    span,
                }],
                span,
            }),
        }),
        span,
    }
}

fn gen_default_expr(ty: &TypeExpr, span: Span) -> Expr {
    if let Some(elem) = is_slice_ty(ty) {
        if is_u8_ty(elem) {
            return Expr {
                kind: ExprKind::Str(String::new()),
                span,
            };
        }
    }
    if is_strbuf_ty(ty) {
        if let TypeExprKind::Named { path, .. } = &ty.kind {
            let mut base = expr_ident(&path[0].name, span);
            for seg in &path[1..] {
                base = expr_field(base, &seg.name, span);
            }
            return expr_call(expr_field(base, "new", span), Vec::new(), span);
        }
    }
    if is_option_ty(ty).is_some() {
        return expr_ident("None", span);
    }
    match &ty.kind {
        TypeExprKind::Unit => Expr {
            kind: ExprKind::Unit,
            span,
        },
        TypeExprKind::Tuple(elems) => Expr {
            kind: ExprKind::TupleLit(elems.iter().map(|e| gen_default_expr(e, span)).collect()),
            span,
        },
        TypeExprKind::Array { elem, len } => Expr {
            kind: ExprKind::ArrayRepeat {
                value: Box::new(gen_default_expr(elem, span)),
                count: len.clone(),
            },
            span,
        },
        TypeExprKind::Ptr { is_mut, elem } => {
            let intr = if *is_mut { "null_mut" } else { "null_ptr" };
            let callee = Expr {
                kind: ExprKind::Specialize {
                    lhs: Box::new(expr_ident(intr, span)),
                    args: vec![type_expr_to_expr(elem, span)],
                },
                span,
            };
            expr_call(callee, Vec::new(), span)
        }
        TypeExprKind::Named { path, args } => {
            if path.len() == 1 && args.is_empty() {
                let n = path[0].name.as_str();
                if is_unsigned_int_name(n) || is_signed_int_name(n) {
                    return Expr {
                        kind: ExprKind::Int {
                            value: 0,
                            suffix: Some(n.to_string()),
                        },
                        span,
                    };
                }
                if n == "f32" || n == "f64" {
                    return Expr {
                        kind: ExprKind::Float {
                            value: 0.0,
                            suffix: Some(n.to_string()),
                        },
                        span,
                    };
                }
                if n == "bool" {
                    return Expr {
                        kind: ExprKind::Bool(false),
                        span,
                    };
                }
            }
            let mut base = expr_ident(&path[0].name, span);
            for seg in &path[1..] {
                base = expr_field(base, &seg.name, span);
            }
            expr_call(expr_field(base, "default", span), Vec::new(), span)
        }
        _ => Expr {
            kind: ExprKind::Unit,
            span,
        },
    }
}

fn type_expr_to_expr(ty: &TypeExpr, span: Span) -> Expr {
    match &ty.kind {
        TypeExprKind::Named { path, .. } => {
            let mut base = expr_ident(&path[0].name, span);
            for seg in &path[1..] {
                base = expr_field(base, &seg.name, span);
            }
            base
        }
        _ => expr_ident("u8", span),
    }
}

fn gen_struct_default(s: &StructItem, span: Span) -> Item {
    let fields = s
        .fields
        .iter()
        .map(|f| (f.name.clone(), gen_default_expr(&f.ty, f.span)))
        .collect();
    let lit = Expr {
        kind: ExprKind::StructLit {
            path: vec![s.name.clone()],
            generic_args: Vec::new(),
            fields,
        },
        span,
    };
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("default", span),
            generics: Vec::new(),
            params: Vec::new(),
            is_variadic: false,
            ret: Some(ty_named("Self", span)),
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block {
                stmts: vec![Stmt {
                    kind: StmtKind::Return(Some(lit)),
                    span,
                }],
                span,
            }),
        }),
        span,
    }
}

fn gen_enum_default(e: &EnumItem, span: Span, diags: &mut DiagBag) -> Option<Item> {
    let Some(first) = e.variants.first() else {
        diags.error(
            "DL2002",
            span,
            "`@derive(Default)` requires an enum with at least one variant",
        );
        return None;
    };
    let mut val = expr_field(expr_ident(&e.name.name, span), &first.name.name, span);
    if !first.fields.is_empty() {
        let args = first
            .fields
            .iter()
            .map(|fty| arg_read(gen_default_expr(fty, first.span)))
            .collect();
        val = expr_call(val, args, span);
    }
    Some(Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("default", span),
            generics: Vec::new(),
            params: Vec::new(),
            is_variadic: false,
            ret: Some(ty_named("Self", span)),
            caps: None,
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block {
                stmts: vec![Stmt {
                    kind: StmtKind::Return(Some(val)),
                    span,
                }],
                span,
            }),
        }),
        span,
    })
}

fn extract_json_rename(attrs: &[Attr]) -> Option<String> {
    for attr in attrs {
        if attr.name.name == "json" {
            for arg in &attr.args {
                if let AttrArg::KeyValue { key, value, .. } = arg {
                    if key.name == "rename" {
                        if let AttrArg::Str(s, _) = value.as_ref() {
                            return Some(s.clone());
                        }
                    }
                }
            }
        }
    }
    None
}

fn escape_json_key(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

fn try_stmt(expr: Expr, span: Span) -> Stmt {
    Stmt {
        kind: StmtKind::Expr(Expr {
            kind: ExprKind::Try {
                expr: Box::new(expr),
                else_handler: None,
            },
            span,
        }),
        span,
    }
}

fn out_push_byte(b: u8, span: Span) -> Stmt {
    let call = expr_call(
        expr_field(expr_ident("out", span), "push_byte", span),
        vec![arg_read(Expr {
            kind: ExprKind::Char(b),
            span,
        })],
        span,
    );
    try_stmt(call, span)
}

fn out_push_slice(s: &str, span: Span) -> Stmt {
    let call = expr_call(
        expr_field(expr_ident("out", span), "push_slice", span),
        vec![arg_read(Expr {
            kind: ExprKind::Str(s.to_string()),
            span,
        })],
        span,
    );
    try_stmt(call, span)
}

fn gen_json_escaped_string_stmts(slice_expr: Expr, span: Span) -> Vec<Stmt> {
    let b_id = expr_ident("__json_b", span);
    let eq_byte = |ch: u8| Expr {
        kind: ExprKind::Binary {
            op: BinaryOp::Eq,
            lhs: Box::new(b_id.clone()),
            rhs: Box::new(Expr {
                kind: ExprKind::Char(ch),
                span,
            }),
        },
        span,
    };
    let push_raw = try_stmt(
        expr_call(
            expr_field(expr_ident("out", span), "push_byte", span),
            vec![arg_read(b_id.clone())],
            span,
        ),
        span,
    );
    let if_tab = Stmt {
        kind: StmtKind::If {
            cond: eq_byte(b'\t'),
            then_block: Block {
                stmts: vec![out_push_slice("\\t", span)],
                span,
            },
            else_branch: Some(ElseBranch::Block(Block {
                stmts: vec![push_raw],
                span,
            })),
        },
        span,
    };
    let if_cr = Stmt {
        kind: StmtKind::If {
            cond: eq_byte(b'\r'),
            then_block: Block {
                stmts: vec![out_push_slice("\\r", span)],
                span,
            },
            else_branch: Some(ElseBranch::If(Box::new(if_tab))),
        },
        span,
    };
    let if_nl = Stmt {
        kind: StmtKind::If {
            cond: eq_byte(b'\n'),
            then_block: Block {
                stmts: vec![out_push_slice("\\n", span)],
                span,
            },
            else_branch: Some(ElseBranch::If(Box::new(if_cr))),
        },
        span,
    };
    let if_bs = Stmt {
        kind: StmtKind::If {
            cond: eq_byte(b'\\'),
            then_block: Block {
                stmts: vec![out_push_slice("\\\\", span)],
                span,
            },
            else_branch: Some(ElseBranch::If(Box::new(if_nl))),
        },
        span,
    };
    let if_quote = Stmt {
        kind: StmtKind::If {
            cond: eq_byte(b'"'),
            then_block: Block {
                stmts: vec![out_push_slice("\\\"", span)],
                span,
            },
            else_branch: Some(ElseBranch::If(Box::new(if_bs))),
        },
        span,
    };
    vec![
        out_push_byte(b'"', span),
        Stmt {
            kind: StmtKind::ForEach {
                index_var: None,
                var: id("__json_b", span),
                iterable: slice_expr,
                body: Block {
                    stmts: vec![if_quote],
                    span,
                },
            },
            span,
        },
        out_push_byte(b'"', span),
    ]
}

fn gen_json_value_stmts(val: Expr, ty: &TypeExpr, span: Span) -> Vec<Stmt> {
    if let Some(elem) = is_slice_ty(ty) {
        if is_u8_ty(elem) {
            return gen_json_escaped_string_stmts(val, span);
        }
    }
    if is_strbuf_ty(ty) {
        let slice_call = expr_call(expr_field(val, "as_slice", span), Vec::new(), span);
        return gen_json_escaped_string_stmts(slice_call, span);
    }
    if let Some(inner_ty) = is_option_ty(ty) {
        let some_stmts = gen_json_value_stmts(expr_ident("__json_v", span), inner_ty, span);
        let match_expr = Expr {
            kind: ExprKind::Match {
                scrutinee: Box::new(val),
                arms: vec![
                    MatchArm {
                        pattern: Pattern {
                            kind: PatternKind::Variant {
                                path: vec![id("Some", span)],
                                bindings: vec![Pattern {
                                    kind: PatternKind::Ident(id("__json_v", span)),
                                    span,
                                }],
                            },
                            span,
                        },
                        guard: None,
                        body: Expr {
                            kind: ExprKind::Block(Block {
                                stmts: some_stmts,
                                span,
                            }),
                            span,
                        },
                        span,
                    },
                    MatchArm {
                        pattern: Pattern {
                            kind: PatternKind::Variant {
                                path: vec![id("None", span)],
                                bindings: Vec::new(),
                            },
                            span,
                        },
                        guard: None,
                        body: Expr {
                            kind: ExprKind::Block(Block {
                                stmts: vec![out_push_slice("null", span)],
                                span,
                            }),
                            span,
                        },
                        span,
                    },
                ],
            },
            span,
        };
        return vec![Stmt {
            kind: StmtKind::Expr(match_expr),
            span,
        }];
    }
    match &ty.kind {
        TypeExprKind::Named { path, args } if path.len() == 1 && args.is_empty() => {
            let n = path[0].name.as_str();
            if is_unsigned_int_name(n) {
                let cast = Expr {
                    kind: ExprKind::Cast {
                        expr: Box::new(val),
                        ty: ty_named("u64", span),
                    },
                    span,
                };
                return vec![try_stmt(
                    expr_call(
                        expr_field(expr_ident("out", span), "push_u64", span),
                        vec![arg_read(cast)],
                        span,
                    ),
                    span,
                )];
            }
            if is_signed_int_name(n) {
                let cast = Expr {
                    kind: ExprKind::Cast {
                        expr: Box::new(val),
                        ty: ty_named("i64", span),
                    },
                    span,
                };
                return vec![try_stmt(
                    expr_call(
                        expr_field(expr_ident("out", span), "push_i64", span),
                        vec![arg_read(cast)],
                        span,
                    ),
                    span,
                )];
            }
            if n == "bool" {
                return vec![Stmt {
                    kind: StmtKind::If {
                        cond: val,
                        then_block: Block {
                            stmts: vec![out_push_slice("true", span)],
                            span,
                        },
                        else_branch: Some(ElseBranch::Block(Block {
                            stmts: vec![out_push_slice("false", span)],
                            span,
                        })),
                    },
                    span,
                }];
            }
        }
        TypeExprKind::Array { elem, len } => {
            let mut body_stmts = vec![Stmt {
                kind: StmtKind::If {
                    cond: Expr {
                        kind: ExprKind::Binary {
                            op: BinaryOp::Gt,
                            lhs: Box::new(expr_ident("__json_i", span)),
                            rhs: Box::new(Expr {
                                kind: ExprKind::Int {
                                    value: 0,
                                    suffix: Some("usize".to_string()),
                                },
                                span,
                            }),
                        },
                        span,
                    },
                    then_block: Block {
                        stmts: vec![out_push_byte(b',', span)],
                        span,
                    },
                    else_branch: None,
                },
                span,
            }];
            let elem_expr = Expr {
                kind: ExprKind::Bracket {
                    lhs: Box::new(val),
                    args: vec![expr_ident("__json_i", span)],
                },
                span,
            };
            body_stmts.extend(gen_json_value_stmts(elem_expr, elem, span));
            return vec![
                out_push_byte(b'[', span),
                Stmt {
                    kind: StmtKind::For {
                        var: id("__json_i", span),
                        start: Expr {
                            kind: ExprKind::Int {
                                value: 0,
                                suffix: Some("usize".to_string()),
                            },
                            span,
                        },
                        end: (**len).clone(),
                        inclusive: false,
                        body: Block {
                            stmts: body_stmts,
                            span,
                        },
                    },
                    span,
                },
                out_push_byte(b']', span),
            ];
        }
        _ => {}
    }
    // Nested `@derive(Json)` struct or enum.
    vec![try_stmt(
        expr_call(
            expr_field(val, "to_json", span),
            vec![arg_inout(expr_ident("out", span))],
            span,
        ),
        span,
    )]
}

fn json_ret_ty(span: Span) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Named {
            path: vec![id("Result", span)],
            args: vec![
                GenericArg::Type(TypeExpr {
                    kind: TypeExprKind::Unit,
                    span,
                }),
                GenericArg::Type(ty_named("MemErr", span)),
            ],
        },
        span,
    }
}

fn json_fn_item(stmts: Vec<Stmt>, span: Span) -> Item {
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Fn(FnItem {
            name: id("to_json", span),
            generics: Vec::new(),
            params: vec![
                Param {
                    mode: ParamMode::Read,
                    name: id("self", span),
                    ty: None,
                    span,
                },
                Param {
                    mode: ParamMode::Inout,
                    name: id("out", span),
                    ty: Some(ty_named("StrBuf", span)),
                    span,
                },
            ],
            is_variadic: false,
            ret: Some(json_ret_ty(span)),
            caps: Some(CapSpec {
                entries: vec![CapEntry::Name(id("Alloc", span))],
                span,
            }),
            requires: Vec::new(),
            ensures: Vec::new(),
            body: Some(Block { stmts, span }),
        }),
        span,
    }
}

fn gen_struct_json(s: &StructItem, span: Span) -> Item {
    let mut stmts = Vec::new();
    stmts.push(out_push_byte(b'{', span));
    for (idx, f) in s.fields.iter().enumerate() {
        let key = extract_json_rename(&f.attrs).unwrap_or_else(|| f.name.name.clone());
        let escaped_key = escape_json_key(&key);
        let prefix = if idx == 0 {
            format!("\"{escaped_key}\":")
        } else {
            format!(",\"{escaped_key}\":")
        };
        stmts.push(out_push_slice(&prefix, f.span));
        let val = expr_field(expr_ident("self", f.span), &f.name.name, f.span);
        stmts.extend(gen_json_value_stmts(val, &f.ty, f.span));
    }
    stmts.push(out_push_byte(b'}', span));
    stmts.push(Stmt {
        kind: StmtKind::Return(Some(expr_call(
            expr_ident("Ok", span),
            vec![arg_read(Expr {
                kind: ExprKind::Unit,
                span,
            })],
            span,
        ))),
        span,
    });
    json_fn_item(stmts, span)
}

fn gen_enum_json(e: &EnumItem, span: Span) -> Item {
    let mut arms = Vec::with_capacity(e.variants.len());
    for v in &e.variants {
        let vpath = vec![e.name.clone(), v.name.clone()];
        let escaped_v = escape_json_key(&v.name.name);
        let mut bindings = Vec::with_capacity(v.fields.len());
        let mut arm_stmts = Vec::new();
        if v.fields.is_empty() {
            arm_stmts.push(out_push_slice(&format!("\"{escaped_v}\""), v.span));
        } else if v.fields.len() == 1 {
            bindings.push(Pattern {
                kind: PatternKind::Ident(id("__json_v0", v.span)),
                span: v.span,
            });
            arm_stmts.push(out_push_slice(&format!("{{\"{escaped_v}\":"), v.span));
            arm_stmts.extend(gen_json_value_stmts(
                expr_ident("__json_v0", v.span),
                &v.fields[0],
                v.span,
            ));
            arm_stmts.push(out_push_byte(b'}', v.span));
        } else {
            arm_stmts.push(out_push_slice(&format!("{{\"{escaped_v}\":["), v.span));
            for (i, fty) in v.fields.iter().enumerate() {
                if i > 0 {
                    arm_stmts.push(out_push_byte(b',', v.span));
                }
                let bname = format!("__json_v{i}");
                bindings.push(Pattern {
                    kind: PatternKind::Ident(id(&bname, v.span)),
                    span: v.span,
                });
                arm_stmts.extend(gen_json_value_stmts(
                    expr_ident(&bname, v.span),
                    fty,
                    v.span,
                ));
            }
            arm_stmts.push(out_push_slice("]}", v.span));
        }
        arms.push(MatchArm {
            pattern: Pattern {
                kind: PatternKind::Variant {
                    path: vpath,
                    bindings,
                },
                span: v.span,
            },
            guard: None,
            body: Expr {
                kind: ExprKind::Block(Block {
                    stmts: arm_stmts,
                    span: v.span,
                }),
                span: v.span,
            },
            span: v.span,
        });
    }
    let stmts = vec![
        Stmt {
            kind: StmtKind::Expr(Expr {
                kind: ExprKind::Match {
                    scrutinee: Box::new(expr_ident("self", span)),
                    arms,
                },
                span,
            }),
            span,
        },
        Stmt {
            kind: StmtKind::Return(Some(expr_call(
                expr_ident("Ok", span),
                vec![arg_read(Expr {
                    kind: ExprKind::Unit,
                    span,
                })],
                span,
            ))),
            span,
        },
    ];
    json_fn_item(stmts, span)
}
