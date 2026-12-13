use derp_ast::*;
use derp_diag::{DiagBag, FileId, Span};
use derp_hir::*;

use crate::check_modules;

fn sp() -> Span {
    Span::new(FileId(0), 0, 1)
}

fn id(name: &str) -> Ident {
    Ident::new(name, sp())
}

fn ty_named(name: &str) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Named {
            path: vec![id(name)],
            args: Vec::new(),
        },
        span: sp(),
    }
}

fn ty_generic(name: &str, args: Vec<GenericArg>) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Named {
            path: vec![id(name)],
            args,
        },
        span: sp(),
    }
}

fn ty_ptr(is_mut: bool, elem: TypeExpr) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Ptr {
            is_mut,
            elem: Box::new(elem),
        },
        span: sp(),
    }
}

fn expr_int(v: u128, suffix: Option<&str>) -> Expr {
    Expr {
        kind: ExprKind::Int {
            value: v,
            suffix: suffix.map(String::from),
        },
        span: sp(),
    }
}

fn expr_bool(b: bool) -> Expr {
    Expr {
        kind: ExprKind::Bool(b),
        span: sp(),
    }
}

fn expr_str(s: &str) -> Expr {
    Expr {
        kind: ExprKind::Str(s.to_string()),
        span: sp(),
    }
}

fn expr_ident(name: &str) -> Expr {
    Expr {
        kind: ExprKind::Ident(id(name)),
        span: sp(),
    }
}

fn expr_field(base: Expr, field: &str) -> Expr {
    Expr {
        kind: ExprKind::Field {
            base: Box::new(base),
            field: id(field),
        },
        span: sp(),
    }
}

fn expr_call(callee: Expr, args: Vec<CallArg>) -> Expr {
    Expr {
        kind: ExprKind::Call {
            callee: Box::new(callee),
            args,
        },
        span: sp(),
    }
}

fn arg_read(e: Expr) -> CallArg {
    CallArg {
        mode: CallArgMode::Read,
        expr: e,
        span: sp(),
    }
}

fn arg_inout(e: Expr) -> CallArg {
    CallArg {
        mode: CallArgMode::Inout,
        expr: e,
        span: sp(),
    }
}

fn arg_move(e: Expr) -> CallArg {
    CallArg {
        mode: CallArgMode::Move,
        expr: e,
        span: sp(),
    }
}

fn stmt_let(name: &str, ty: Option<TypeExpr>, value: Expr) -> Stmt {
    Stmt {
        kind: StmtKind::Let {
            name: id(name),
            ty,
            value,
        },
        span: sp(),
    }
}

fn stmt_var(name: &str, ty: Option<TypeExpr>, value: Expr) -> Stmt {
    Stmt {
        kind: StmtKind::Var {
            name: id(name),
            ty,
            value,
        },
        span: sp(),
    }
}

fn stmt_ret(v: Option<Expr>) -> Stmt {
    Stmt {
        kind: StmtKind::Return(v),
        span: sp(),
    }
}

fn stmt_expr(e: Expr) -> Stmt {
    Stmt {
        kind: StmtKind::Expr(e),
        span: sp(),
    }
}

fn block(stmts: Vec<Stmt>) -> Block {
    Block { stmts, span: sp() }
}

fn param(mode: ParamMode, name: &str, ty: Option<TypeExpr>) -> Param {
    Param {
        mode,
        name: id(name),
        ty,
        span: sp(),
    }
}

fn cap_spec(names: &[&str]) -> Option<CapSpec> {
    if names.is_empty() {
        return None;
    }
    Some(CapSpec {
        entries: names
            .iter()
            .map(|n| {
                if let Some(rest) = n.strip_prefix("..") {
                    CapEntry::Spread(id(rest))
                } else {
                    CapEntry::Name(id(n))
                }
            })
            .collect(),
        span: sp(),
    })
}

fn attr(name: &str, args: Vec<AttrArg>) -> Attr {
    Attr {
        name: id(name),
        args,
        span: sp(),
    }
}

fn item_fn(
    attrs: Vec<Attr>,
    is_pub: bool,
    name: &str,
    generics: Vec<GenericParam>,
    params: Vec<Param>,
    ret: Option<TypeExpr>,
    caps: Option<CapSpec>,
    body: Option<Block>,
) -> Item {
    Item {
        attrs,
        is_pub,
        kind: ItemKind::Fn(FnItem {
            name: id(name),
            generics,
            params,
            is_variadic: false,
            ret,
            caps,
            requires: Vec::new(),
            ensures: Vec::new(),
            body,
        }),
        span: sp(),
    }
}

fn linear_frame_struct() -> Item {
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Struct(StructItem {
            is_linear: true,
            name: id("PhysFrame"),
            generics: Vec::new(),
            fields: vec![StructField {
                attrs: vec![],
                is_pub: true,
                name: id("addr"),
                ty: ty_named("u64"),
                span: sp(),
            }],
        }),
        span: sp(),
    }
}

fn make_frame_expr(addr: u128) -> Expr {
    Expr {
        kind: ExprKind::StructLit {
            path: vec![id("PhysFrame")],
            generic_args: Vec::new(),
            fields: vec![(id("addr"), expr_int(addr, Some("u64")))],
        },
        span: sp(),
    }
}

fn extern_free_frame_fn() -> Item {
    item_fn(
        vec![attr("extern", vec![AttrArg::Str("C".into(), sp())])],
        true,
        "free_frame",
        Vec::new(),
        vec![param(ParamMode::Own, "f", Some(ty_named("PhysFrame")))],
        None,
        None,
        None,
    )
}

fn has_code(diags: &DiagBag, code: &str) -> bool {
    diags.items.iter().any(|d| d.code == code)
}

fn assert_no_errors(diags: &DiagBag) {
    assert!(
        !diags.has_errors(),
        "expected no errors, got: {:#?}",
        diags.items
    );
}

// =========================================================================
// POSITIVE TESTS
// =========================================================================

#[test]
fn test_positive_distinct_bitfield_impl_and_mangling() {
    let m = Module {
        items: vec![
            // distinct type PhysAddr = u64;
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::DistinctType(DistinctTypeItem {
                    name: id("PhysAddr"),
                    underlying: ty_named("u64"),
                }),
                span: sp(),
            },
            // impl PhysAddr { fn new(raw: u64) -> PhysAddr; fn raw(self) -> u64; }
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Impl(ImplItem {
                    interface_name: None,
                    target: id("PhysAddr"),
                    generics: Vec::new(),
                    methods: vec![
                        item_fn(
                            Vec::new(),
                            true,
                            "new",
                            Vec::new(),
                            vec![param(ParamMode::Read, "raw", Some(ty_named("u64")))],
                            Some(ty_named("PhysAddr")),
                            None,
                            Some(block(vec![stmt_ret(Some(expr_call(
                                expr_ident("PhysAddr"),
                                vec![arg_read(expr_ident("raw"))],
                            )))])),
                        ),
                        item_fn(
                            Vec::new(),
                            true,
                            "raw",
                            Vec::new(),
                            vec![param(ParamMode::Read, "self", None)],
                            Some(ty_named("u64")),
                            None,
                            Some(block(vec![stmt_ret(Some(Expr {
                                kind: ExprKind::TupleIndex {
                                    base: Box::new(expr_ident("self")),
                                    index: 0,
                                },
                                span: sp(),
                            }))])),
                        ),
                    ],
                }),
                span: sp(),
            },
            // bitfield Pte(u64) { present: 0, paddr: 12..52 }
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Bitfield(BitfieldItem {
                    name: id("Pte"),
                    repr: ty_named("u64"),
                    fields: vec![
                        BitfieldField {
                            name: id("present"),
                            lo: 0,
                            hi: 1,
                            is_bool: true,
                            span: sp(),
                        },
                        BitfieldField {
                            name: id("paddr"),
                            lo: 12,
                            hi: 52,
                            is_bool: false,
                            span: sp(),
                        },
                    ],
                }),
                span: sp(),
            },
            // @export("C") fn entry() -> u64
            item_fn(
                vec![attr("export", vec![AttrArg::Str("C".into(), sp())])],
                true,
                "entry",
                Vec::new(),
                Vec::new(),
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    stmt_let(
                        "pa",
                        None,
                        expr_call(
                            expr_field(expr_ident("PhysAddr"), "new"),
                            vec![arg_read(expr_int(0x1000, Some("u64")))],
                        ),
                    ),
                    stmt_var(
                        "pte",
                        None,
                        expr_call(expr_field(expr_ident("Pte"), "zero"), Vec::new()),
                    ),
                    stmt_expr(expr_call(
                        expr_field(expr_ident("pte"), "set_present"),
                        vec![arg_read(expr_bool(true))],
                    )),
                    stmt_let(
                        "pte2",
                        None,
                        expr_call(
                            expr_field(expr_ident("pte"), "with_paddr"),
                            vec![arg_read(expr_call(
                                expr_field(expr_ident("pa"), "raw"),
                                Vec::new(),
                            ))],
                        ),
                    ),
                    stmt_let(
                        "ok",
                        Some(ty_named("bool")),
                        expr_call(expr_field(expr_ident("pte2"), "present"), Vec::new()),
                    ),
                    stmt_expr(expr_ident("ok")),
                    stmt_ret(Some(expr_call(
                        expr_field(expr_ident("pte2"), "raw"),
                        Vec::new(),
                    ))),
                ])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    let entry_fn = hir.functions.iter().find(|f| f.name == "entry").unwrap();
    assert_eq!(entry_fn.c_name, "entry"); // @export("C") unmangled
    assert!(entry_fn.is_export);

    let new_fn = hir.functions.iter().find(|f| f.name == "PhysAddr.new").unwrap();
    assert!(new_fn.c_name.starts_with("dl_fn_"));
}

#[test]
fn test_positive_generics_monomorphization_and_cap_polymorphism() {
    // fn apply[T, cap E](x: T, f: fn(T) -> T can(E)) -> T can(E) { return f(x); }
    // fn alloc_inc(x: u64) -> u64 can(Alloc) { return x + 1; }
    // fn caller() -> u64 can(Alloc) { return apply(41u64, alloc_inc); }
    let m = Module {
        items: vec![
            item_fn(
                Vec::new(),
                true,
                "apply",
                vec![
                    GenericParam::Type {
                        name: id("T"),
                        is_linear: false,
                        bounds: Vec::new(),
                        span: sp(),
                    },
                    GenericParam::Cap {
                        name: id("E"),
                        span: sp(),
                    },
                ],
                vec![
                    param(ParamMode::Read, "x", Some(ty_named("T"))),
                    param(
                        ParamMode::Read,
                        "f",
                        Some(TypeExpr {
                            kind: TypeExprKind::FnPtr {
                                params: vec![(ParamMode::Read, ty_named("T"))],
                                ret: Some(Box::new(ty_named("T"))),
                                caps: cap_spec(&["E"]),
                            },
                            span: sp(),
                        }),
                    ),
                ],
                Some(ty_named("T")),
                cap_spec(&["E"]),
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_ident("f"),
                    vec![arg_read(expr_ident("x"))],
                )))])),
            ),
            item_fn(
                Vec::new(),
                true,
                "alloc_inc",
                Vec::new(),
                vec![param(ParamMode::Read, "x", Some(ty_named("u64")))],
                Some(ty_named("u64")),
                cap_spec(&["Alloc"]),
                Some(block(vec![stmt_ret(Some(Expr {
                    kind: ExprKind::Binary {
                        op: BinaryOp::Add,
                        lhs: Box::new(expr_ident("x")),
                        rhs: Box::new(expr_int(1, None)),
                    },
                    span: sp(),
                }))])),
            ),
            item_fn(
                Vec::new(),
                true,
                "caller",
                Vec::new(),
                Vec::new(),
                Some(ty_named("u64")),
                cap_spec(&["Alloc"]),
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_ident("apply"),
                    vec![
                        arg_read(expr_int(41, Some("u64"))),
                        arg_read(expr_ident("alloc_inc")),
                    ],
                )))])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);
    let mono_apply = hir.functions.iter().find(|f| f.name == "apply").unwrap();
    assert!(mono_apply.caps.contains(Cap::Alloc));
}

#[test]
fn test_positive_typestate_disarmed_errdefer_materialization() {
    // fn step() -> Result[u64, u32] { return Ok(1); }
    // fn work() -> Result[(), u32] can(Ffi) {
    //     let f = PhysFrame { addr: 0x1000u64 };
    //     errdefer free_frame(move f);
    //     let a = try step();        // <-- f is LiveWithErrDefer -> err_cleanup has [free_frame(f)]!
    //     free_frame(move f);        // <-- f is Moved -> errdefer is DISARMED!
    //     let b = try step();        // <-- err_cleanup is EMPTY!
    //     return Ok(());
    // }
    let res_u64 = ty_generic(
        "Result",
        vec![GenericArg::Type(ty_named("u64")), GenericArg::Type(ty_named("u32"))],
    );
    let res_unit = ty_generic(
        "Result",
        vec![
            GenericArg::Type(TypeExpr {
                kind: TypeExprKind::Unit,
                span: sp(),
            }),
            GenericArg::Type(ty_named("u32")),
        ],
    );

    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "step",
                Vec::new(),
                Vec::new(),
                Some(res_u64),
                None,
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_ident("Ok"),
                    vec![arg_read(expr_int(1, None))],
                )))])),
            ),
            item_fn(
                Vec::new(),
                true,
                "work",
                Vec::new(),
                Vec::new(),
                Some(res_unit),
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_let("f", None, make_frame_expr(0x1000)),
                    Stmt {
                        kind: StmtKind::ErrDefer(Box::new(stmt_expr(expr_call(
                            expr_ident("free_frame"),
                            vec![arg_move(expr_ident("f"))],
                        )))),
                        span: sp(),
                    },
                    stmt_let(
                        "a",
                        None,
                        Expr {
                            kind: ExprKind::Try {
                                expr: Box::new(expr_call(expr_ident("step"), Vec::new())),
                                else_handler: None,
                            },
                            span: sp(),
                        },
                    ),
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_move(expr_ident("f"))],
                    )),
                    stmt_let(
                        "b",
                        None,
                        Expr {
                            kind: ExprKind::Try {
                                expr: Box::new(expr_call(expr_ident("step"), Vec::new())),
                                else_handler: None,
                            },
                            span: sp(),
                        },
                    ),
                    stmt_ret(Some(expr_call(
                        expr_ident("Ok"),
                        vec![arg_read(Expr {
                            kind: ExprKind::Unit,
                            span: sp(),
                        })],
                    ))),
                ])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    let work_fn = hir.functions.iter().find(|f| f.name == "work").unwrap();
    let body = work_fn.body.as_ref().unwrap();
    // Stmts: 0=let f, 1=let a = try step(), 2=free_frame(f), 3=let b = try step(), 4=return Ok(())
    match &body.stmts[1] {
        HirStmt::Let {
            init: HirExpr {
                kind: HirExprKind::Try { err_cleanup, .. },
                ..
            },
            ..
        } => {
            assert_eq!(err_cleanup.len(), 1, "first try must have armed errdefer cleanup");
        }
        other => panic!("expected Try in stmt 1, got {:?}", other),
    }
    match &body.stmts[3] {
        HirStmt::Let {
            init: HirExpr {
                kind: HirExprKind::Try { err_cleanup, .. },
                ..
            },
            ..
        } => {
            assert!(
                err_cleanup.is_empty(),
                "second try must have DISARMED (empty) errdefer cleanup"
            );
        }
        other => panic!("expected Try in stmt 3, got {:?}", other),
    }
}

#[test]
fn test_positive_defer_cleanup_and_disjoint_inout_fields() {
    // struct Pair { a: u64, b: u64 }
    // fn swap(inout x: u64, inout y: u64) { let t = x; x = y; y = t; }
    // fn test_fn() can(Ffi) {
    //     var p = Pair { a: 1u64, b: 2u64 };
    //     swap(inout p.a, inout p.b); // provably disjoint fields!
    //     let f = PhysFrame { addr: 0u64 };
    //     defer free_frame(move f);
    // }
    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("Pair"),
                    generics: Vec::new(),
                    fields: vec![
                        StructField {
                            attrs: vec![],
                            is_pub: true,
                            name: id("a"),
                            ty: ty_named("u64"),
                            span: sp(),
                        },
                        StructField {
                            attrs: vec![],
                            is_pub: true,
                            name: id("b"),
                            ty: ty_named("u64"),
                            span: sp(),
                        },
                    ],
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "swap",
                Vec::new(),
                vec![
                    param(ParamMode::Inout, "x", Some(ty_named("u64"))),
                    param(ParamMode::Inout, "y", Some(ty_named("u64"))),
                ],
                None,
                None,
                Some(block(vec![
                    stmt_let("t", None, expr_ident("x")),
                    Stmt {
                        kind: StmtKind::Assign {
                            target: expr_ident("x"),
                            op: AssignOp::Assign,
                            value: expr_ident("y"),
                        },
                        span: sp(),
                    },
                    Stmt {
                        kind: StmtKind::Assign {
                            target: expr_ident("y"),
                            op: AssignOp::Assign,
                            value: expr_ident("t"),
                        },
                        span: sp(),
                    },
                ])),
            ),
            item_fn(
                Vec::new(),
                true,
                "test_fn",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_var(
                        "p",
                        None,
                        Expr {
                            kind: ExprKind::StructLit {
                                path: vec![id("Pair")],
                                generic_args: Vec::new(),
                                fields: vec![
                                    (id("a"), expr_int(1, Some("u64"))),
                                    (id("b"), expr_int(2, Some("u64"))),
                                ],
                            },
                            span: sp(),
                        },
                    ),
                    stmt_expr(expr_call(
                        expr_ident("swap"),
                        vec![
                            arg_inout(expr_field(expr_ident("p"), "a")),
                            arg_inout(expr_field(expr_ident("p"), "b")),
                        ],
                    )),
                    stmt_let("f", None, make_frame_expr(0)),
                    Stmt {
                        kind: StmtKind::Defer(Box::new(stmt_expr(expr_call(
                            expr_ident("free_frame"),
                            vec![arg_move(expr_ident("f"))],
                        )))),
                        span: sp(),
                    },
                ])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);
    let tf = hir.functions.iter().find(|f| f.name == "test_fn").unwrap();
    assert_eq!(tf.body.as_ref().unwrap().exit_cleanup.len(), 1);
}

#[test]
fn test_positive_intrinsics_trust_and_test_assert() {
    // @test fn test_intrinsics() -> () {
    //     assert(true); // allowed in @test without can(Panic)
    //     let opt = checked_add(1u64, 2u64);
    //     let sz = size_of::[u64]();
    //     let al = align_of::[u64]();
    //     trust(RawPtr, Transmute) {
    //         let p = 0x1000usize as *mut u32;
    //         volatile_write(p, 42u32);
    //         let _v = volatile_read(p);
    //         let _bits = transmute::[u32](1.0f32);
    //     }
    // }
    let m = Module {
        items: vec![item_fn(
            vec![attr("test", Vec::new())],
            true,
            "test_intrinsics",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![
                stmt_expr(expr_call(expr_ident("assert"), vec![arg_read(expr_bool(true))])),
                stmt_let(
                    "opt",
                    None,
                    expr_call(
                        expr_ident("checked_add"),
                        vec![
                            arg_read(expr_int(1, Some("u64"))),
                            arg_read(expr_int(2, Some("u64"))),
                        ],
                    ),
                ),
                stmt_let(
                    "sz",
                    None,
                    expr_call(
                        Expr {
                            kind: ExprKind::Specialize {
                                lhs: Box::new(expr_ident("size_of")),
                                args: vec![expr_ident("u64")],
                            },
                            span: sp(),
                        },
                        Vec::new(),
                    ),
                ),
                stmt_let(
                    "al",
                    None,
                    expr_call(
                        Expr {
                            kind: ExprKind::Specialize {
                                lhs: Box::new(expr_ident("align_of")),
                                args: vec![expr_ident("u64")],
                            },
                            span: sp(),
                        },
                        Vec::new(),
                    ),
                ),
                Stmt {
                    kind: StmtKind::Trust {
                        caps: vec![id("RawPtr"), id("Transmute")],
                        body: block(vec![
                            stmt_let(
                                "p",
                                None,
                                Expr {
                                    kind: ExprKind::Cast {
                                        expr: Box::new(expr_int(0x1000, Some("usize"))),
                                        ty: ty_ptr(true, ty_named("u32")),
                                    },
                                    span: sp(),
                                },
                            ),
                            stmt_expr(expr_call(
                                expr_ident("volatile_write"),
                                vec![arg_read(expr_ident("p")), arg_read(expr_int(42, Some("u32")))],
                            )),
                            stmt_let(
                                "v",
                                None,
                                expr_call(expr_ident("volatile_read"), vec![arg_read(expr_ident("p"))]),
                            ),
                            stmt_let(
                                "bits",
                                None,
                                expr_call(
                                    Expr {
                                        kind: ExprKind::Specialize {
                                            lhs: Box::new(expr_ident("transmute")),
                                            args: vec![expr_ident("u32")],
                                        },
                                        span: sp(),
                                    },
                                    vec![arg_read(Expr {
                                        kind: ExprKind::Float {
                                            value: 1.0,
                                            suffix: Some("f32".into()),
                                        },
                                        span: sp(),
                                    })],
                                ),
                            ),
                        ]),
                    },
                    span: sp(),
                },
            ])),
        )],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);
    let tf = &hir.functions[0];
    assert!(tf.trusted_caps.contains(Cap::RawPtr));
    assert!(tf.trusted_caps.contains(Cap::Transmute));
}

#[test]
fn test_positive_cross_module_imports() {
    let mod_a = Module {
        items: vec![
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Const(ConstItem {
                    name: id("PAGE_SIZE"),
                    ty: ty_named("usize"),
                    value: expr_int(4096, Some("usize")),
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "helper",
                Vec::new(),
                Vec::new(),
                Some(ty_named("usize")),
                None,
                Some(block(vec![stmt_ret(Some(expr_ident("PAGE_SIZE")))])),
            ),
        ],
        span: sp(),
    };
    let mod_b = Module {
        items: vec![
            Item {
                attrs: Vec::new(),
                is_pub: false,
                kind: ItemKind::Import(ImportItem {
                    path: vec![id("mem"), id("paging")],
                    names: Some(vec![
                        ImportSymbol { name: id("PAGE_SIZE"), alias: None },
                        ImportSymbol { name: id("helper"), alias: None },
                    ]),
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "main",
                Vec::new(),
                Vec::new(),
                Some(ty_named("usize")),
                None,
                Some(block(vec![stmt_ret(Some(Expr {
                    kind: ExprKind::Binary {
                        op: BinaryOp::Add,
                        lhs: Box::new(expr_ident("PAGE_SIZE")),
                        rhs: Box::new(expr_call(expr_ident("helper"), Vec::new())),
                    },
                    span: sp(),
                }))])),
            ),
        ],
        span: sp(),
    };

    let (_hir, diags) = check_modules(&[("mem.paging", &mod_a), ("main", &mod_b)]);
    assert_no_errors(&diags);
}

// =========================================================================
// DIAGNOSTIC TESTS: DL2001 - DL2007
// =========================================================================

#[test]
fn test_dl2001_undefined_symbol() {
    let m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "f",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![stmt_expr(expr_ident("does_not_exist"))])),
        )],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2001"), "got: {:?}", diags.items);
}

#[test]
fn test_dl2002_type_mismatch() {
    let m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "f",
            Vec::new(),
            Vec::new(),
            Some(ty_named("u64")),
            None,
            Some(block(vec![stmt_ret(Some(expr_bool(true)))])),
        )],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2002"), "got: {:?}", diags.items);
}

#[test]
fn test_dl2003_missing_explicit_return() {
    let m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "f",
            Vec::new(),
            vec![param(ParamMode::Read, "c", Some(ty_named("bool")))],
            Some(ty_named("u64")),
            None,
            Some(block(vec![Stmt {
                kind: StmtKind::If {
                    cond: expr_ident("c"),
                    then_block: block(vec![stmt_ret(Some(expr_int(1, Some("u64"))))]),
                    else_branch: None,
                },
                span: sp(),
            }])),
        )],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2003"), "got: {:?}", diags.items);
}

#[test]
fn test_dl2004_non_exhaustive_match() {
    let m = Module {
        items: vec![
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Enum(EnumItem {
                    is_linear: false,
                    name: id("Color"),
                    generics: Vec::new(),
                    variants: vec![
                        EnumVariant {
                            name: id("Red"),
                            fields: Vec::new(),
                            span: sp(),
                        },
                        EnumVariant {
                            name: id("Blue"),
                            fields: Vec::new(),
                            span: sp(),
                        },
                    ],
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "f",
                Vec::new(),
                vec![param(ParamMode::Read, "c", Some(ty_named("Color")))],
                Some(ty_named("u64")),
                None,
                Some(block(vec![stmt_ret(Some(Expr {
                    kind: ExprKind::Match {
                        scrutinee: Box::new(expr_ident("c")),
                        arms: vec![MatchArm {
                            pattern: Pattern {
                                kind: PatternKind::Variant {
                                    path: vec![id("Color"), id("Red")],
                                    bindings: Vec::new(),
                                },
                                span: sp(),
                            },
                            guard: None,
                            body: expr_int(1, Some("u64")),
                            span: sp(),
                        }],
                    },
                    span: sp(),
                }))])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2004"), "got: {:?}", diags.items);
}

#[test]
fn test_dl2005_second_class_view_in_struct() {
    let m = Module {
        items: vec![Item {
            attrs: Vec::new(),
            is_pub: true,
            kind: ItemKind::Struct(StructItem {
                is_linear: false,
                name: id("Bad"),
                generics: Vec::new(),
                fields: vec![StructField {
                    attrs: vec![],
                    is_pub: true,
                    name: id("s"),
                    ty: ty_generic("Slice", vec![GenericArg::Type(ty_named("u64"))]),
                    span: sp(),
                }],
            }),
            span: sp(),
        }],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2005"), "got: {:?}", diags.items);
}

#[test]
fn test_dl2006_invalid_const_generic() {
    let m = Module {
        items: vec![Item {
            attrs: Vec::new(),
            is_pub: true,
            kind: ItemKind::Const(ConstItem {
                name: id("BAD"),
                ty: ty_named("usize"),
                value: Expr {
                    kind: ExprKind::Unary {
                        op: UnaryOp::Neg,
                        expr: Box::new(expr_int(1, None)),
                    },
                    span: sp(),
                },
            }),
            span: sp(),
        }],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2006"), "got: {:?}", diags.items);
}

#[test]
fn test_dl2007_invalid_bitfield_range() {
    let m = Module {
        items: vec![Item {
            attrs: Vec::new(),
            is_pub: true,
            kind: ItemKind::Bitfield(BitfieldItem {
                name: id("BadBf"),
                repr: ty_named("u32"),
                fields: vec![BitfieldField {
                    name: id("too_high"),
                    lo: 20,
                    hi: 40, // > 32!
                    is_bool: false,
                    span: sp(),
                }],
            }),
            span: sp(),
        }],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL2007"), "got: {:?}", diags.items);
}

// =========================================================================
// DIAGNOSTIC TESTS: DL3001 - DL3004
// =========================================================================

#[test]
fn test_dl3001_use_after_move() {
    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "f",
                Vec::new(),
                Vec::new(),
                Some(ty_named("u64")),
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_let("frame", None, make_frame_expr(42)),
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_move(expr_ident("frame"))],
                    )),
                    // Reading frame.addr after move!
                    stmt_ret(Some(expr_field(expr_ident("frame"), "addr"))),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL3001"), "got: {:?}", diags.items);
}

#[test]
fn test_dl3002_aliasing_inout_overlap_and_locked_root() {
    // Test 1: swap(inout x, inout x) -> DL3002
    let m1 = Module {
        items: vec![
            item_fn(
                Vec::new(),
                true,
                "swap",
                Vec::new(),
                vec![
                    param(ParamMode::Inout, "a", Some(ty_named("u64"))),
                    param(ParamMode::Inout, "b", Some(ty_named("u64"))),
                ],
                None,
                None,
                Some(block(Vec::new())),
            ),
            item_fn(
                Vec::new(),
                true,
                "bad",
                Vec::new(),
                Vec::new(),
                None,
                None,
                Some(block(vec![
                    stmt_var("x", None, expr_int(1, Some("u64"))),
                    stmt_expr(expr_call(
                        expr_ident("swap"),
                        vec![arg_inout(expr_ident("x")), arg_inout(expr_ident("x"))],
                    )),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags1) = check_modules(&[("main", &m1)]);
    assert!(has_code(&diags1, "DL3002"), "got: {:?}", diags1.items);

    // Test 2: let slot = inout x; let y = x; -> DL3002 (locked root)
    let m2 = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "bad_lock",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![
                stmt_var("x", None, expr_int(1, Some("u64"))),
                Stmt {
                    kind: StmtKind::LetInout {
                        name: id("slot"),
                        place: expr_ident("x"),
                    },
                    span: sp(),
                },
                stmt_let("y", None, expr_ident("x")),
            ])),
        )],
        span: sp(),
    };
    let (_hir, diags2) = check_modules(&[("main", &m2)]);
    assert!(has_code(&diags2, "DL3002"), "got: {:?}", diags2.items);
}

#[test]
fn test_dl3003_mutating_immutable_binding() {
    let m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "f",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![
                stmt_let("x", None, expr_int(1, Some("u64"))),
                Stmt {
                    kind: StmtKind::Assign {
                        target: expr_ident("x"),
                        op: AssignOp::Assign,
                        value: expr_int(2, Some("u64")),
                    },
                    span: sp(),
                },
            ])),
        )],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL3003"), "got: {:?}", diags.items);
}

#[test]
fn test_dl3004_missing_call_site_inout_and_move() {
    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "inc",
                Vec::new(),
                vec![param(ParamMode::Inout, "x", Some(ty_named("u64")))],
                None,
                None,
                Some(block(Vec::new())),
            ),
            item_fn(
                Vec::new(),
                true,
                "f",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_var("n", None, expr_int(0, Some("u64"))),
                    // Missing `inout`
                    stmt_expr(expr_call(expr_ident("inc"), vec![arg_read(expr_ident("n"))])),
                    stmt_let("frame", None, make_frame_expr(0)),
                    // Missing `move`
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_read(expr_ident("frame"))],
                    )),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    let count = diags.items.iter().filter(|d| d.code == "DL3004").count();
    assert_eq!(count, 2, "expected 2 DL3004 errors, got: {:?}", diags.items);
}

// =========================================================================
// DIAGNOSTIC TESTS: DL3101 - DL3105
// =========================================================================

#[test]
fn test_dl3101_unconsumed_linear_value() {
    let m = Module {
        items: vec![
            linear_frame_struct(),
            item_fn(
                Vec::new(),
                true,
                "leak",
                Vec::new(),
                Vec::new(),
                None,
                None,
                Some(block(vec![stmt_let("f", None, make_frame_expr(0))])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL3101"), "got: {:?}", diags.items);
}

#[test]
fn test_dl3102_double_move_and_overwrite_live_linear() {
    // Double move
    let m1 = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "double_move",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_let("f", None, make_frame_expr(0)),
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_move(expr_ident("f"))],
                    )),
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_move(expr_ident("f"))],
                    )),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags1) = check_modules(&[("main", &m1)]);
    assert!(has_code(&diags1, "DL3102"), "got: {:?}", diags1.items);

    // Overwrite live linear var
    let m2 = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "overwrite",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_var("f", None, make_frame_expr(1)),
                    Stmt {
                        kind: StmtKind::Assign {
                            target: expr_ident("f"),
                            op: AssignOp::Assign,
                            value: make_frame_expr(2),
                        },
                        span: sp(),
                    },
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_move(expr_ident("f"))],
                    )),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags2) = check_modules(&[("main", &m2)]);
    assert!(has_code(&diags2, "DL3102"), "got: {:?}", diags2.items);
}

#[test]
fn test_dl3103_inconsistent_branch_linearity() {
    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "branch_bad",
                Vec::new(),
                vec![param(ParamMode::Read, "cond", Some(ty_named("bool")))],
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_let("f", None, make_frame_expr(1)),
                    Stmt {
                        kind: StmtKind::If {
                            cond: expr_ident("cond"),
                            then_block: block(vec![stmt_expr(expr_call(
                                expr_ident("free_frame"),
                                vec![arg_move(expr_ident("f"))],
                            ))]),
                            else_branch: None,
                        },
                        span: sp(),
                    },
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL3103"), "got: {:?}", diags.items);
}

#[test]
fn test_dl3104_loop_crossing_errdefer() {
    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "loop_errdefer",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![
                    stmt_let("f", None, make_frame_expr(1)),
                    Stmt {
                        kind: StmtKind::While {
                            cond: expr_bool(false),
                            body: block(vec![Stmt {
                                kind: StmtKind::ErrDefer(Box::new(stmt_expr(expr_call(
                                    expr_ident("free_frame"),
                                    vec![arg_move(expr_ident("f"))],
                                )))),
                                span: sp(),
                            }]),
                        },
                        span: sp(),
                    },
                    stmt_expr(expr_call(
                        expr_ident("free_frame"),
                        vec![arg_move(expr_ident("f"))],
                    )),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL3104"), "got: {:?}", diags.items);
}

#[test]
fn test_dl3105_linear_in_non_linear_generic() {
    let m = Module {
        items: vec![
            linear_frame_struct(),
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("Boxed"),
                    generics: vec![GenericParam::Type {
                        name: id("T"),
                        is_linear: false,
                        bounds: Vec::new(),
                        span: sp(),
                    }],
                    fields: vec![StructField {
                        attrs: vec![],
                        is_pub: true,
                        name: id("v"),
                        ty: ty_named("T"),
                        span: sp(),
                    }],
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "bad",
                Vec::new(),
                vec![param(
                    ParamMode::Read,
                    "b",
                    Some(ty_generic("Boxed", vec![GenericArg::Type(ty_named("PhysFrame"))])),
                )],
                None,
                None,
                Some(block(Vec::new())),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL3105"), "got: {:?}", diags.items);
}

// =========================================================================
// DIAGNOSTIC TESTS: DL4001 - DL4003
// =========================================================================

#[test]
fn test_dl4001_missing_capability() {
    let m = Module {
        items: vec![
            item_fn(
                vec![attr("extern", vec![AttrArg::Str("C".into(), sp())])],
                true,
                "c_puts",
                Vec::new(),
                Vec::new(),
                None,
                None,
                None,
            ),
            item_fn(
                Vec::new(),
                true,
                "pure_caller",
                Vec::new(),
                Vec::new(),
                None,
                None,
                Some(block(vec![
                    // Calling @extern("C") without can(Ffi) -> DL4001
                    stmt_expr(expr_call(expr_ident("c_puts"), Vec::new())),
                    // Int-to-ptr cast without RawPtr -> DL4001
                    stmt_let(
                        "p",
                        None,
                        Expr {
                            kind: ExprKind::Cast {
                                expr: Box::new(expr_int(0x1000, Some("usize"))),
                                ty: ty_ptr(true, ty_named("u32")),
                            },
                            span: sp(),
                        },
                    ),
                    // Deref without RawPtr -> DL4001
                    stmt_let(
                        "v",
                        None,
                        Expr {
                            kind: ExprKind::Deref(Box::new(expr_ident("p"))),
                            span: sp(),
                        },
                    ),
                    // panic without Panic -> DL4001
                    stmt_expr(expr_call(expr_ident("panic"), vec![arg_read(expr_str("boom"))])),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    let count = diags.items.iter().filter(|d| d.code == "DL4001").count();
    assert!(count >= 4, "expected >= 4 DL4001 errors, got: {:?}", diags.items);
}

#[test]
fn test_dl4002_trust_architectural_capability() {
    let m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "bad_trust",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![Stmt {
                kind: StmtKind::Trust {
                    caps: vec![id("Alloc")],
                    body: block(Vec::new()),
                },
                span: sp(),
            }])),
        )],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL4002"), "got: {:?}", diags.items);
}

#[test]
fn test_dl4003_irq_handler_forbidden_capability() {
    let m = Module {
        items: vec![item_fn(
            vec![attr("irq_handler", Vec::new())],
            true,
            "timer_irq",
            Vec::new(),
            Vec::new(),
            None,
            cap_spec(&["Alloc"]),
            Some(block(Vec::new())),
        )],
        span: sp(),
    };
    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert!(has_code(&diags, "DL4003"), "got: {:?}", diags.items);
}

#[test]
fn test_positive_slice_u8_return_and_fn_ptr_subtyping() {
    let m = Module {
        items: vec![
            // Returning Slice[u8] is explicitly permitted
            item_fn(
                Vec::new(),
                true,
                "greeting",
                Vec::new(),
                Vec::new(),
                Some(ty_generic("Slice", vec![GenericArg::Type(ty_named("u8"))])),
                None,
                Some(block(vec![stmt_ret(Some(expr_str("hello")))])),
            ),
            // Pure function coerced to fn(u64) -> u64 can(Alloc)
            item_fn(
                Vec::new(),
                true,
                "pure_double",
                Vec::new(),
                vec![param(ParamMode::Read, "x", Some(ty_named("u64")))],
                Some(ty_named("u64")),
                None,
                Some(block(vec![stmt_ret(Some(Expr {
                    kind: ExprKind::Binary {
                        op: BinaryOp::Add,
                        lhs: Box::new(expr_ident("x")),
                        rhs: Box::new(expr_ident("x")),
                    },
                    span: sp(),
                }))])),
            ),
            item_fn(
                Vec::new(),
                true,
                "take_effectful",
                Vec::new(),
                vec![param(
                    ParamMode::Read,
                    "cb",
                    Some(TypeExpr {
                        kind: TypeExprKind::FnPtr {
                            params: vec![(ParamMode::Read, ty_named("u64"))],
                            ret: Some(Box::new(ty_named("u64"))),
                            caps: cap_spec(&["Alloc"]),
                        },
                        span: sp(),
                    }),
                )],
                Some(ty_named("u64")),
                cap_spec(&["Alloc"]),
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_ident("cb"),
                    vec![arg_read(expr_int(21, Some("u64")))],
                )))])),
            ),
            item_fn(
                Vec::new(),
                true,
                "run_subtyping",
                Vec::new(),
                Vec::new(),
                Some(ty_named("u64")),
                cap_spec(&["Alloc"]),
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_ident("take_effectful"),
                    vec![arg_read(expr_ident("pure_double"))],
                )))])),
            ),
        ],
        span: sp(),
    };

    let (_hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);
}

#[test]
fn test_positive_linear_option_match_and_break_defer_cleanup() {
    let opt_frame = ty_generic("Option", vec![GenericArg::Type(ty_named("PhysFrame"))]);
    let m = Module {
        items: vec![
            linear_frame_struct(),
            extern_free_frame_fn(),
            item_fn(
                Vec::new(),
                true,
                "consume_opt",
                Vec::new(),
                vec![param(ParamMode::Own, "opt", Some(opt_frame))],
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![stmt_expr(Expr {
                    kind: ExprKind::Match {
                        scrutinee: Box::new(expr_ident("opt")),
                        arms: vec![
                            MatchArm {
                                pattern: Pattern {
                                    kind: PatternKind::Variant {
                                        path: vec![id("Some")],
                                        bindings: vec![Pattern {
                                            kind: PatternKind::Ident(id("f")),
                                            span: sp(),
                                        }],
                                    },
                                    span: sp(),
                                },
                                guard: None,
                                body: expr_call(
                                    expr_ident("free_frame"),
                                    vec![arg_move(expr_ident("f"))],
                                ),
                                span: sp(),
                            },
                            MatchArm {
                                pattern: Pattern {
                                    kind: PatternKind::Ident(id("None")),
                                    span: sp(),
                                },
                                guard: None,
                                body: Expr {
                                    kind: ExprKind::Unit,
                                    span: sp(),
                                },
                                span: sp(),
                            },
                        ],
                    },
                    span: sp(),
                })])),
            ),
            item_fn(
                Vec::new(),
                true,
                "loop_break_defer",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Ffi"]),
                Some(block(vec![Stmt {
                    kind: StmtKind::Loop {
                        body: block(vec![
                            stmt_let("f", None, make_frame_expr(7)),
                            Stmt {
                                kind: StmtKind::Defer(Box::new(stmt_expr(expr_call(
                                    expr_ident("free_frame"),
                                    vec![arg_move(expr_ident("f"))],
                                )))),
                                span: sp(),
                            },
                            Stmt {
                                kind: StmtKind::Break,
                                span: sp(),
                            },
                        ]),
                    },
                    span: sp(),
                }])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    let lbf = hir
        .functions
        .iter()
        .find(|f| f.name == "loop_break_defer")
        .unwrap();
    let body = lbf.body.as_ref().unwrap();
    match &body.stmts[0] {
        HirStmt::Loop { body: lbody, .. } => match &lbody.stmts[1] {
            HirStmt::Break { cleanup, .. } => {
                assert_eq!(cleanup.len(), 1, "break must materialize loop defer cleanup");
            }
            other => panic!("expected Break, got {:?}", other),
        },
        other => panic!("expected Loop, got {:?}", other),
    }
}

#[test]
fn test_atomics_ordering_and_non_copy() {
    // Struct containing an AtomicU32 (Affine / non-Copy)
    let lock_struct = Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Struct(StructItem {
            is_linear: false,
            name: id("SpinLock"),
            generics: Vec::new(),
            fields: vec![StructField {
                attrs: vec![],
                is_pub: true,
                name: id("state"),
                ty: ty_named("AtomicU32"),
                span: sp(),
            }],
        }),
        span: sp(),
    };

    let m = Module {
        items: vec![
            lock_struct,
            // fn read_lock(l: SpinLock) -> u32 { return l.state.load(Ordering.Acquire); }
            item_fn(
                Vec::new(),
                true,
                "read_lock",
                Vec::new(),
                vec![param(ParamMode::Read, "l", Some(ty_named("SpinLock")))],
                Some(ty_named("u32")),
                None,
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_field(expr_field(expr_ident("l"), "state"), "load"),
                    vec![arg_read(expr_field(expr_ident("Ordering"), "Acquire"))],
                )))])),
            ),
            // fn test_ops() -> u64 { ... }
            item_fn(
                Vec::new(),
                true,
                "test_ops",
                Vec::new(),
                Vec::new(),
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    stmt_let(
                        "a",
                        Some(ty_named("AtomicU64")),
                        expr_call(
                            expr_field(expr_ident("AtomicU64"), "new"),
                            vec![arg_read(expr_int(10, Some("u64")))],
                        ),
                    ),
                    stmt_expr(expr_call(
                        expr_field(expr_ident("a"), "store"),
                        vec![
                            arg_read(expr_int(20, Some("u64"))),
                            arg_read(expr_field(expr_ident("Ordering"), "Release")),
                        ],
                    )),
                    stmt_let(
                        "prev",
                        Some(ty_named("u64")),
                        expr_call(
                            expr_field(expr_ident("a"), "fetch_add"),
                            vec![
                                arg_read(expr_int(1, Some("u64"))),
                                arg_read(expr_field(expr_ident("Ordering"), "AcqRel")),
                            ],
                        ),
                    ),
                    stmt_let(
                        "prev2",
                        Some(ty_named("u64")),
                        expr_call(
                            expr_field(expr_ident("a"), "fetch_sub"),
                            vec![
                                arg_read(expr_int(1, Some("u64"))),
                                arg_read(expr_field(expr_ident("Ordering"), "Relaxed")),
                            ],
                        ),
                    ),
                    stmt_let(
                        "swapped",
                        Some(ty_named("u64")),
                        expr_call(
                            expr_field(expr_ident("a"), "swap"),
                            vec![
                                arg_read(expr_int(30, Some("u64"))),
                                arg_read(expr_field(expr_ident("Ordering"), "SeqCst")),
                            ],
                        ),
                    ),
                    stmt_let(
                        "cas",
                        Some(ty_generic(
                            "Result",
                            vec![
                                GenericArg::Type(ty_named("u64")),
                                GenericArg::Type(ty_named("u64")),
                            ],
                        )),
                        expr_call(
                            expr_field(expr_ident("a"), "compare_exchange"),
                            vec![
                                arg_read(expr_int(30, Some("u64"))),
                                arg_read(expr_int(40, Some("u64"))),
                                arg_read(expr_field(expr_ident("Ordering"), "SeqCst")),
                                arg_read(expr_field(expr_ident("Ordering"), "Acquire")),
                            ],
                        ),
                    ),
                    stmt_expr(expr_call(
                        expr_ident("atomic_fence"),
                        vec![arg_read(expr_field(expr_ident("Ordering"), "SeqCst"))],
                    )),
                    stmt_let(
                        "flag",
                        Some(ty_named("AtomicBool")),
                        expr_call(
                            expr_field(expr_ident("AtomicBool"), "new"),
                            vec![arg_read(expr_bool(false))],
                        ),
                    ),
                    stmt_let(
                        "was",
                        Some(ty_named("bool")),
                        expr_call(
                            expr_field(expr_ident("flag"), "swap"),
                            vec![
                                arg_read(expr_bool(true)),
                                arg_read(expr_field(expr_ident("Ordering"), "AcqRel")),
                            ],
                        ),
                    ),
                    stmt_let(
                        "lock",
                        Some(ty_named("SpinLock")),
                        Expr {
                            kind: ExprKind::StructLit {
                                path: vec![id("SpinLock")],
                                generic_args: Vec::new(),
                                fields: vec![(
                                    id("state"),
                                    expr_call(
                                        expr_field(expr_ident("AtomicU32"), "new"),
                                        vec![arg_read(expr_int(0, Some("u32")))],
                                    ),
                                )],
                            },
                            span: sp(),
                        },
                    ),
                    stmt_let(
                        "st",
                        Some(ty_named("u32")),
                        expr_call(expr_ident("read_lock"), vec![arg_read(expr_ident("lock"))]),
                    ),
                    stmt_ret(Some(expr_call(
                        expr_field(expr_ident("a"), "load"),
                        vec![arg_read(expr_field(expr_ident("Ordering"), "SeqCst"))],
                    ))),
                ])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    // Verify Ordering prelude enum exists with 5 variants
    let ord_def = hir
        .types
        .iter()
        .find_map(|t| match t {
            HirTypeDef::Enum(e) if e.name == "Ordering" => Some(e),
            _ => None,
        })
        .expect("prelude Ordering enum must exist");
    assert!(ord_def.is_fieldless);
    assert_eq!(ord_def.kind, Kind::Copy);
    let vnames: Vec<&str> = ord_def.variants.iter().map(|v| v.name.as_str()).collect();
    assert_eq!(vnames, vec!["Relaxed", "Acquire", "Release", "AcqRel", "SeqCst"]);

    // Verify SpinLock is Affine (non-Copy)
    let lock_def = hir
        .types
        .iter()
        .find_map(|t| match t {
            HirTypeDef::Struct(s) if s.name == "SpinLock" => Some(s),
            _ => None,
        })
        .expect("SpinLock struct must exist");
    assert_eq!(lock_def.kind, Kind::Affine);

    // Verify `read_lock(lock)` passes HirCallArg::ReadPlace, and `a.store(...)` passes ReadPlace
    let test_fn = hir.functions.iter().find(|f| f.name == "test_ops").unwrap();
    let body = test_fn.body.as_ref().unwrap();
    match &body.stmts[1] {
        HirStmt::Expr(HirExpr {
            kind: HirExprKind::Intrinsic { op: HirIntrinsic::AtomicStore(AtomicPrim::U64), args },
            ..
        }) => {
            assert!(
                matches!(args[0], HirCallArg::ReadPlace(_)),
                "atomic receiver must be ReadPlace, got {:?}",
                args[0]
            );
        }
        other => panic!("expected AtomicStore, got {:?}", other),
    }
    match &body.stmts[10] {
        HirStmt::Let {
            init:
                HirExpr {
                    kind: HirExprKind::Call { args, .. },
                    ..
                },
            ..
        } => {
            assert!(
                matches!(args[0], HirCallArg::ReadPlace(_)),
                "non-Copy Read param must be passed via ReadPlace, got {:?}",
                args[0]
            );
        }
        other => panic!("expected Call to read_lock, got {:?}", other),
    }

    // Negative test: AtomicU64 cannot be copied by value (use after move -> DL3001)
    // and AtomicBool.fetch_add -> DL2002
    let bad_m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "bad_atomic",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![
                stmt_let(
                    "a",
                    None,
                    expr_call(
                        expr_field(expr_ident("AtomicU64"), "new"),
                        vec![arg_read(expr_int(0, Some("u64")))],
                    ),
                ),
                stmt_let("b", None, expr_ident("a")),
                stmt_expr(expr_call(
                    expr_field(expr_ident("a"), "load"),
                    vec![arg_read(expr_field(expr_ident("Ordering"), "Relaxed"))],
                )),
                stmt_let(
                    "flag",
                    None,
                    expr_call(
                        expr_field(expr_ident("AtomicBool"), "new"),
                        vec![arg_read(expr_bool(false))],
                    ),
                ),
                stmt_expr(expr_call(
                    expr_field(expr_ident("flag"), "fetch_add"),
                    vec![
                        arg_read(expr_bool(true)),
                        arg_read(expr_field(expr_ident("Ordering"), "Relaxed")),
                    ],
                )),
            ])),
        )],
        span: sp(),
    };
    let (_, bad_diags) = check_modules(&[("main", &bad_m)]);
    assert!(has_code(&bad_diags, "DL3001"), "expected DL3001, got: {:#?}", bad_diags.items);
    assert!(has_code(&bad_diags, "DL2002"), "expected DL2002, got: {:#?}", bad_diags.items);
}

#[test]
fn test_static_atomics_and_section_attr() {
    let section_attr = |sec: &str| Attr {
        name: id("section"),
        args: vec![AttrArg::Str(sec.to_string(), sp())],
        span: sp(),
    };

    let m = Module {
        items: vec![
            Item {
                attrs: vec![section_attr(".bss.counters")],
                is_pub: true,
                kind: ItemKind::Static(StaticItem {
                    name: id("COUNTER"),
                    ty: ty_named("AtomicU64"),
                    value: Some(expr_call(
                        expr_field(expr_ident("AtomicU64"), "new"),
                        vec![arg_read(expr_int(0, Some("u64")))],
                    )),
                }),
                span: sp(),
            },
            Item {
                attrs: vec![section_attr(".rodata.magic")],
                is_pub: false,
                kind: ItemKind::Static(StaticItem {
                    name: id("MAGIC"),
                    ty: ty_named("u32"),
                    value: Some(expr_int(0xDEADBEEF, None)),
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "bump",
                Vec::new(),
                vec![param(ParamMode::Read, "c", Some(ty_named("AtomicU64")))],
                Some(ty_named("u64")),
                None,
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_field(expr_ident("c"), "fetch_add"),
                    vec![
                        arg_read(expr_int(1, Some("u64"))),
                        arg_read(expr_field(expr_ident("Ordering"), "Relaxed")),
                    ],
                )))])),
            ),
            item_fn(
                vec![section_attr(".text.boot")],
                true,
                "boot_entry",
                Vec::new(),
                Vec::new(),
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    stmt_let(
                        "a",
                        Some(ty_named("u64")),
                        expr_call(
                            expr_field(expr_ident("COUNTER"), "fetch_add"),
                            vec![
                                arg_read(expr_int(1, Some("u64"))),
                                arg_read(expr_field(expr_ident("Ordering"), "SeqCst")),
                            ],
                        ),
                    ),
                    stmt_let(
                        "b",
                        Some(ty_named("u64")),
                        expr_call(expr_ident("bump"), vec![arg_read(expr_ident("COUNTER"))]),
                    ),
                    stmt_let("m", Some(ty_named("u32")), expr_ident("MAGIC")),
                    stmt_ret(Some(expr_ident("b"))),
                ])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    assert_eq!(hir.statics.len(), 2);
    assert_eq!(hir.statics[0].name, "COUNTER");
    assert_eq!(hir.statics[0].ty, Ty::Atomic(AtomicPrim::U64));
    assert_eq!(hir.statics[0].section.as_deref(), Some(".bss.counters"));
    assert_eq!(hir.statics[1].name, "MAGIC");
    assert_eq!(hir.statics[1].ty, Ty::Prim(PrimType::U32));
    assert_eq!(hir.statics[1].section.as_deref(), Some(".rodata.magic"));

    let boot_fn = hir.functions.iter().find(|f| f.name == "boot_entry").unwrap();
    assert_eq!(boot_fn.section.as_deref(), Some(".text.boot"));

    let body = boot_fn.body.as_ref().unwrap();
    match &body.stmts[0] {
        HirStmt::Let {
            init:
                HirExpr {
                    kind:
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicFetchAdd(AtomicPrim::U64),
                            args,
                        },
                    ..
                },
            ..
        } => {
            assert!(
                matches!(args[0], HirCallArg::StaticRef(StaticId(0))),
                "static atomic receiver must lower to StaticRef, got {:?}",
                args[0]
            );
        }
        other => panic!("expected AtomicFetchAdd on static, got {:?}", other),
    }
    match &body.stmts[1] {
        HirStmt::Let {
            init:
                HirExpr {
                    kind: HirExprKind::Call { args, .. },
                    ..
                },
            ..
        } => {
            assert!(
                matches!(args[0], HirCallArg::StaticRef(StaticId(0))),
                "static atomic arg to Read param must lower to StaticRef, got {:?}",
                args[0]
            );
        }
        other => panic!("expected Call to bump, got {:?}", other),
    }
}

#[test]
fn test_bitops_and_endian_intrinsics() {
    let slice_u8 = ty_generic("Slice", vec![GenericArg::Type(ty_named("u8"))]);
    let mut_slice_u8 = ty_generic("MutSlice", vec![GenericArg::Type(ty_named("u8"))]);

    let m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "bitops_and_endian",
            Vec::new(),
            vec![
                param(ParamMode::Read, "x", Some(ty_named("u64"))),
                param(ParamMode::Read, "r", Some(slice_u8)),
                param(ParamMode::Inout, "w", Some(mut_slice_u8.clone())),
                param(ParamMode::Read, "w_val", Some(mut_slice_u8)),
            ],
            Some(ty_named("u32")),
            None, // pure: no capabilities required!
            Some(block(vec![
                stmt_let(
                    "tz",
                    Some(ty_named("u32")),
                    expr_call(expr_ident("trailing_zeros"), vec![arg_read(expr_ident("x"))]),
                ),
                stmt_let(
                    "lz",
                    Some(ty_named("u32")),
                    expr_call(expr_ident("leading_zeros"), vec![arg_read(expr_ident("x"))]),
                ),
                stmt_let(
                    "co",
                    Some(ty_named("u32")),
                    expr_call(expr_ident("count_ones"), vec![arg_read(expr_ident("x"))]),
                ),
                stmt_let(
                    "sw64",
                    Some(ty_named("u64")),
                    expr_call(expr_ident("bswap"), vec![arg_read(expr_ident("x"))]),
                ),
                stmt_let(
                    "a16",
                    Some(ty_named("u16")),
                    expr_call(
                        expr_ident("read_u16_le"),
                        vec![arg_read(expr_ident("r")), arg_read(expr_int(0, Some("usize")))],
                    ),
                ),
                stmt_let(
                    "a32",
                    Some(ty_named("u32")),
                    expr_call(
                        expr_ident("read_u32_le"),
                        vec![arg_read(expr_ident("w")), arg_read(expr_int(0, Some("usize")))],
                    ),
                ),
                stmt_let(
                    "a64",
                    Some(ty_named("u64")),
                    expr_call(
                        expr_ident("read_u64_le"),
                        vec![arg_read(expr_ident("r")), arg_read(expr_int(0, Some("usize")))],
                    ),
                ),
                stmt_expr(expr_call(
                    expr_ident("write_u16_le"),
                    vec![
                        arg_inout(expr_ident("w")),
                        arg_read(expr_int(0, Some("usize"))),
                        arg_read(expr_ident("a16")),
                    ],
                )),
                stmt_expr(expr_call(
                    expr_ident("write_u32_le"),
                    vec![
                        arg_read(expr_ident("w_val")),
                        arg_read(expr_int(0, Some("usize"))),
                        arg_read(expr_ident("a32")),
                    ],
                )),
                stmt_expr(expr_call(
                    expr_ident("write_u64_le"),
                    vec![
                        arg_inout(expr_ident("w")),
                        arg_read(expr_int(0, Some("usize"))),
                        arg_read(expr_ident("a64")),
                    ],
                )),
                stmt_ret(Some(expr_ident("tz"))),
            ])),
        )],
        span: sp(),
    };

    let (_, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    // Negative test: signed int to trailing_zeros & u8 to bswap -> DL2002
    let bad_m = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "bad_bits",
            Vec::new(),
            vec![
                param(ParamMode::Read, "s", Some(ty_named("i32"))),
                param(ParamMode::Read, "b", Some(ty_named("u8"))),
            ],
            None,
            None,
            Some(block(vec![
                stmt_expr(expr_call(
                    expr_ident("trailing_zeros"),
                    vec![arg_read(expr_ident("s"))],
                )),
                stmt_expr(expr_call(
                    expr_ident("bswap"),
                    vec![arg_read(expr_ident("b"))],
                )),
            ])),
        )],
        span: sp(),
    };
    let (_, bad_diags) = check_modules(&[("main", &bad_m)]);
    assert!(has_code(&bad_diags, "DL2002"), "expected DL2002, got: {:#?}", bad_diags.items);
}

#[test]
fn test_inline_asm_caps_and_operands() {
    let asm_stmt = || Stmt {
        kind: StmtKind::Asm {
            template: "mov %1, %0".to_string(),
            operands: vec![
                AsmOperand::Out {
                    place: expr_ident("res"),
                    span: sp(),
                },
                AsmOperand::In {
                    expr: expr_ident("val"),
                    span: sp(),
                },
            ],
            clobbers: vec!["memory".to_string()],
        },
        span: sp(),
    };

    // 1. Missing can(Asm) -> DL4001
    let m_no_cap = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "no_asm_cap",
            Vec::new(),
            vec![param(ParamMode::Read, "val", Some(ty_named("u64")))],
            Some(ty_named("u64")),
            None,
            Some(block(vec![
                stmt_var("res", Some(ty_named("u64")), expr_int(0, Some("u64"))),
                asm_stmt(),
                stmt_ret(Some(expr_ident("res"))),
            ])),
        )],
        span: sp(),
    };
    let (_, diags_no_cap) = check_modules(&[("main", &m_no_cap)]);
    assert!(has_code(&diags_no_cap, "DL4001"), "expected DL4001, got: {:#?}", diags_no_cap.items);

    // 2. With can(Asm) -> succeeds and lowers to HirStmt::Asm
    let m_with_cap = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "with_asm_cap",
            Vec::new(),
            vec![param(ParamMode::Read, "val", Some(ty_named("u64")))],
            Some(ty_named("u64")),
            cap_spec(&["Asm"]),
            Some(block(vec![
                stmt_var("res", Some(ty_named("u64")), expr_int(0, Some("u64"))),
                asm_stmt(),
                stmt_ret(Some(expr_ident("res"))),
            ])),
        )],
        span: sp(),
    };
    let (hir_cap, diags_cap) = check_modules(&[("main", &m_with_cap)]);
    assert_no_errors(&diags_cap);
    let f = hir_cap.functions.iter().find(|f| f.name == "with_asm_cap").unwrap();
    match &f.body.as_ref().unwrap().stmts[1] {
        HirStmt::Asm {
            template,
            inputs,
            outputs,
            clobbers,
            ..
        } => {
            assert_eq!(template, "mov %1, %0");
            assert_eq!(inputs.len(), 1);
            assert_eq!(outputs.len(), 1);
            assert_eq!(clobbers, &vec!["memory".to_string()]);
        }
        other => panic!("expected HirStmt::Asm, got {:?}", other),
    }

    // 3. With trust(Asm) -> succeeds and records trusted_caps
    let m_trust = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "with_trust_asm",
            Vec::new(),
            vec![param(ParamMode::Read, "val", Some(ty_named("u64")))],
            Some(ty_named("u64")),
            None,
            Some(block(vec![
                stmt_var("res", Some(ty_named("u64")), expr_int(0, Some("u64"))),
                Stmt {
                    kind: StmtKind::Trust {
                        caps: vec![id("Asm")],
                        body: block(vec![asm_stmt()]),
                    },
                    span: sp(),
                },
                stmt_ret(Some(expr_ident("res"))),
            ])),
        )],
        span: sp(),
    };
    let (hir_trust, diags_trust) = check_modules(&[("main", &m_trust)]);
    assert_no_errors(&diags_trust);
    let ft = hir_trust
        .functions
        .iter()
        .find(|f| f.name == "with_trust_asm")
        .unwrap();
    assert!(ft.trusted_caps.contains(Cap::Asm));

    // 4. Immutable out(res) -> DL3003
    let m_immut = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "immut_asm_out",
            Vec::new(),
            vec![param(ParamMode::Read, "val", Some(ty_named("u64")))],
            None,
            cap_spec(&["Asm"]),
            Some(block(vec![
                stmt_let("res", Some(ty_named("u64")), expr_int(0, Some("u64"))),
                asm_stmt(),
            ])),
        )],
        span: sp(),
    };
    let (_, diags_immut) = check_modules(&[("main", &m_immut)]);
    assert!(has_code(&diags_immut, "DL3003"), "expected DL3003, got: {:#?}", diags_immut.items);
}

fn ty_tuple(elems: Vec<TypeExpr>) -> TypeExpr {
    TypeExpr {
        kind: TypeExprKind::Tuple(elems),
        span: sp(),
    }
}

fn expr_tuple(elems: Vec<Expr>) -> Expr {
    Expr {
        kind: ExprKind::TupleLit(elems),
        span: sp(),
    }
}

fn expr_tuple_index(base: Expr, index: u32) -> Expr {
    Expr {
        kind: ExprKind::TupleIndex {
            base: Box::new(base),
            index,
        },
        span: sp(),
    }
}

fn expr_move(inner: Expr) -> Expr {
    Expr {
        kind: ExprKind::Move(Box::new(inner)),
        span: sp(),
    }
}

fn specialize(lhs: Expr, args: Vec<Expr>) -> Expr {
    Expr { kind: ExprKind::Specialize { lhs: Box::new(lhs), args }, span: sp() }
}

fn expr_bracket(lhs: Expr, args: Vec<Expr>) -> Expr {
    Expr {
        kind: ExprKind::Bracket {
            lhs: Box::new(lhs),
            args,
        },
        span: sp(),
    }
}

fn expr_bin(op: BinaryOp, lhs: Expr, rhs: Expr) -> Expr {
    Expr {
        kind: ExprKind::Binary {
            op,
            lhs: Box::new(lhs),
            rhs: Box::new(rhs),
        },
        span: sp(),
    }
}

fn make_linear_handle_struct() -> Item {
    Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Struct(StructItem {
            is_linear: true,
            name: id("Handle"),
            generics: Vec::new(),
            fields: vec![StructField {
                attrs: vec![],
                is_pub: true,
                name: id("fd"),
                ty: ty_named("u64"),
                span: sp(),
            }],
        }),
        span: sp(),
    }
}

fn make_consume_handle_fn() -> Item {
    item_fn(
        Vec::new(),
        true,
        "consume",
        Vec::new(),
        vec![param(ParamMode::Own, "h", Some(ty_named("Handle")))],
        None,
        None,
        Some(block(vec![Stmt {
            kind: StmtKind::Unpack {
                path: vec![id("Handle")],
                fields: vec![(id("fd"), id("_"))],
                value: expr_move(expr_ident("h")),
            },
            span: sp(),
        }])),
    )
}

#[test]
fn test_tuples_literals_indexing_mutation_equality_and_views() {
    let take_two_inout = item_fn(
        Vec::new(),
        true,
        "swap_like",
        Vec::new(),
        vec![
            param(ParamMode::Inout, "a", Some(ty_named("u32"))),
            param(ParamMode::Inout, "b", Some(ty_named("u64"))),
        ],
        None,
        None,
        Some(block(vec![])),
    );

    let main_fn = item_fn(
        Vec::new(),
        true,
        "tuple_ops",
        Vec::new(),
        Vec::new(),
        Some(ty_named("bool")),
        None,
        Some(block(vec![
            // Bidirectional typing: untyped int literals adopt (u32, u64)
            stmt_var(
                "pair",
                Some(ty_tuple(vec![ty_named("u32"), ty_named("u64")])),
                expr_tuple(vec![expr_int(1, None), expr_int(2, None)]),
            ),
            // Mutable place assignment via `.0`
            Stmt {
                kind: StmtKind::Assign {
                    target: expr_tuple_index(expr_ident("pair"), 0),
                    op: AssignOp::Assign,
                    value: expr_int(42, None),
                },
                span: sp(),
            },
            // Disjoint `inout pair.0` and `inout pair.1`
            stmt_expr(expr_call(
                expr_ident("swap_like"),
                vec![
                    arg_inout(expr_tuple_index(expr_ident("pair"), 0)),
                    arg_inout(expr_tuple_index(expr_ident("pair"), 1)),
                ],
            )),
            // Structural `==` and `!=` on tuples
            stmt_let(
                "eq",
                Some(ty_named("bool")),
                expr_bin(
                    BinaryOp::Eq,
                    expr_ident("pair"),
                    expr_tuple(vec![expr_int(42, None), expr_int(2, None)]),
                ),
            ),
            stmt_let(
                "ne",
                Some(ty_named("bool")),
                expr_bin(
                    BinaryOp::Ne,
                    expr_ident("pair"),
                    expr_tuple(vec![expr_int(0, None), expr_int(0, None)]),
                ),
            ),
            stmt_ret(Some(expr_bin(
                BinaryOp::And,
                expr_ident("eq"),
                expr_ident("ne"),
            ))),
        ])),
    );

    let m = Module {
        items: vec![take_two_inout, main_fn],
        span: sp(),
    };
    let (hir, diags) = check_modules(&[("main", &m)]);
    assert_no_errors(&diags);

    // Verify HirProjection::TupleField and HirExprKind::TupleLit were emitted
    let f = hir.functions.iter().find(|f| f.name == "tuple_ops").unwrap();
    let body = f.body.as_ref().unwrap();
    assert!(matches!(
        &body.stmts[0],
        HirStmt::Let {
            init: HirExpr {
                kind: HirExprKind::TupleLit(elems),
                ..
            },
            ..
        } if elems.len() == 2
    ));
    assert!(matches!(
        &body.stmts[1],
        HirStmt::Assign {
            place: HirPlace { projections, .. },
            ..
        } if matches!(projections.as_slice(), [HirProjection::TupleField { index: 0, .. }])
    ));

    // Reject second-class Slice view inside a tuple stored in a struct -> DL2005
    let bad_view = Module {
        items: vec![Item {
            attrs: Vec::new(),
            is_pub: true,
            kind: ItemKind::Struct(StructItem {
                is_linear: false,
                name: id("BadHolder"),
                generics: Vec::new(),
                fields: vec![StructField {
                    attrs: vec![],
                    is_pub: true,
                    name: id("pair"),
                    ty: ty_tuple(vec![
                        ty_generic("Slice", vec![GenericArg::Type(ty_named("u8"))]),
                        ty_named("usize"),
                    ]),
                    span: sp(),
                }],
            }),
            span: sp(),
        }],
        span: sp(),
    };
    let (_, view_diags) = check_modules(&[("main", &bad_view)]);
    assert!(
        has_code(&view_diags, "DL2005"),
        "expected DL2005, got: {:#?}",
        view_diags.items
    );

    // Reject structural `==` on tuple containing AtomicU64 -> DL2002
    let bad_eq = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "bad_eq",
            Vec::new(),
            vec![
                param(
                    ParamMode::Read,
                    "a",
                    Some(ty_tuple(vec![ty_named("u32"), ty_named("AtomicU64")])),
                ),
                param(
                    ParamMode::Read,
                    "b",
                    Some(ty_tuple(vec![ty_named("u32"), ty_named("AtomicU64")])),
                ),
            ],
            Some(ty_named("bool")),
            None,
            Some(block(vec![stmt_ret(Some(expr_bin(
                BinaryOp::Eq,
                expr_ident("a"),
                expr_ident("b"),
            )))])),
        )],
        span: sp(),
    };
    let (_, eq_diags) = check_modules(&[("main", &bad_eq)]);
    assert!(
        has_code(&eq_diags, "DL2002"),
        "expected DL2002, got: {:#?}",
        eq_diags.items
    );
}

#[test]
fn test_linear_tuple_destructuring_and_discard_dl3101() {
    // 1. Valid linear tuple destructuring: `let (h, n) = move pair; consume(move h);`
    let m_ok = Module {
        items: vec![
            make_linear_handle_struct(),
            make_consume_handle_fn(),
            item_fn(
                Vec::new(),
                true,
                "ok_destructure",
                Vec::new(),
                vec![param(
                    ParamMode::Own,
                    "pair",
                    Some(ty_tuple(vec![ty_named("Handle"), ty_named("u64")])),
                )],
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    Stmt {
                        kind: StmtKind::LetTuple {
                            names: vec![id("h"), id("n")],
                            value: expr_move(expr_ident("pair")),
                        },
                        span: sp(),
                    },
                    stmt_expr(expr_call(
                        expr_ident("consume"),
                        vec![arg_move(expr_ident("h"))],
                    )),
                    stmt_ret(Some(expr_ident("n"))),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_, diags_ok) = check_modules(&[("main", &m_ok)]);
    assert_no_errors(&diags_ok);

    // 2. Discarding a linear tuple element with `_` -> DL3101
    let m_discard = Module {
        items: vec![
            make_linear_handle_struct(),
            item_fn(
                Vec::new(),
                true,
                "bad_discard",
                Vec::new(),
                vec![param(
                    ParamMode::Own,
                    "pair",
                    Some(ty_tuple(vec![ty_named("Handle"), ty_named("u64")])),
                )],
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    Stmt {
                        kind: StmtKind::LetTuple {
                            names: vec![id("_"), id("n")],
                            value: expr_move(expr_ident("pair")),
                        },
                        span: sp(),
                    },
                    stmt_ret(Some(expr_ident("n"))),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_, diags_discard) = check_modules(&[("main", &m_discard)]);
    assert!(
        has_code(&diags_discard, "DL3101"),
        "expected DL3101, got: {:#?}",
        diags_discard.items
    );

    // 3. Unconsumed linear element after destructuring -> DL3101
    let m_leak = Module {
        items: vec![
            make_linear_handle_struct(),
            item_fn(
                Vec::new(),
                true,
                "bad_leak",
                Vec::new(),
                vec![param(
                    ParamMode::Own,
                    "pair",
                    Some(ty_tuple(vec![ty_named("Handle"), ty_named("u64")])),
                )],
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    Stmt {
                        kind: StmtKind::LetTuple {
                            names: vec![id("h"), id("n")],
                            value: expr_move(expr_ident("pair")),
                        },
                        span: sp(),
                    },
                    stmt_ret(Some(expr_ident("n"))),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_, diags_leak) = check_modules(&[("main", &m_leak)]);
    assert!(
        has_code(&diags_leak, "DL3101"),
        "expected DL3101, got: {:#?}",
        diags_leak.items
    );

    // 4. Missing `move` when destructuring linear tuple -> DL3004
    let m_no_move = Module {
        items: vec![
            make_linear_handle_struct(),
            make_consume_handle_fn(),
            item_fn(
                Vec::new(),
                true,
                "bad_no_move",
                Vec::new(),
                vec![param(
                    ParamMode::Own,
                    "pair",
                    Some(ty_tuple(vec![ty_named("Handle"), ty_named("u64")])),
                )],
                Some(ty_named("u64")),
                None,
                Some(block(vec![
                    Stmt {
                        kind: StmtKind::LetTuple {
                            names: vec![id("h"), id("n")],
                            value: expr_ident("pair"),
                        },
                        span: sp(),
                    },
                    stmt_expr(expr_call(
                        expr_ident("consume"),
                        vec![arg_move(expr_ident("h"))],
                    )),
                    stmt_ret(Some(expr_ident("n"))),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_, diags_no_move) = check_modules(&[("main", &m_no_move)]);
    assert!(
        has_code(&diags_no_move, "DL3004"),
        "expected DL3004, got: {:#?}",
        diags_no_move.items
    );
}

#[test]
fn test_tuple_match_patterns_exhaustiveness_and_linear_bindings() {
    let pat_tuple = |pats: Vec<Pattern>| Pattern {
        kind: PatternKind::Tuple(pats),
        span: sp(),
    };
    let pat_bool = |b: bool| Pattern {
        kind: PatternKind::Bool(b),
        span: sp(),
    };
    let pat_ident = |name: &str| Pattern {
        kind: PatternKind::Ident(id(name)),
        span: sp(),
    };

    // 1. Exhaustive match on (bool, bool) + linear tuple pattern match
    let m_ok = Module {
        items: vec![
            make_linear_handle_struct(),
            make_consume_handle_fn(),
            item_fn(
                Vec::new(),
                true,
                "match_bool_pair",
                Vec::new(),
                vec![param(
                    ParamMode::Read,
                    "p",
                    Some(ty_tuple(vec![ty_named("bool"), ty_named("bool")])),
                )],
                Some(ty_named("u32")),
                None,
                Some(block(vec![stmt_ret(Some(Expr {
                    kind: ExprKind::Match {
                        scrutinee: Box::new(expr_ident("p")),
                        arms: vec![
                            MatchArm {
                                pattern: pat_tuple(vec![pat_bool(true), pat_bool(true)]),
                                guard: None,
                                body: expr_int(1, Some("u32")),
                                span: sp(),
                            },
                            MatchArm {
                                pattern: pat_tuple(vec![pat_bool(true), pat_bool(false)]),
                                guard: None,
                                body: expr_int(2, Some("u32")),
                                span: sp(),
                            },
                            MatchArm {
                                pattern: pat_tuple(vec![pat_bool(false), pat_bool(true)]),
                                guard: None,
                                body: expr_int(3, Some("u32")),
                                span: sp(),
                            },
                            MatchArm {
                                pattern: pat_tuple(vec![pat_bool(false), pat_bool(false)]),
                                guard: None,
                                body: expr_int(4, Some("u32")),
                                span: sp(),
                            },
                        ],
                    },
                    span: sp(),
                }))])),
            ),
            item_fn(
                Vec::new(),
                true,
                "match_linear_pair",
                Vec::new(),
                vec![param(
                    ParamMode::Own,
                    "p",
                    Some(ty_tuple(vec![ty_named("Handle"), ty_named("u64")])),
                )],
                Some(ty_named("u64")),
                None,
                Some(block(vec![stmt_ret(Some(Expr {
                    kind: ExprKind::Match {
                        scrutinee: Box::new(expr_move(expr_ident("p"))),
                        arms: vec![MatchArm {
                            pattern: pat_tuple(vec![pat_ident("h"), pat_ident("n")]),
                            guard: None,
                            body: Expr {
                                kind: ExprKind::Block(block(vec![
                                    stmt_expr(expr_call(
                                        expr_ident("consume"),
                                        vec![arg_move(expr_ident("h"))],
                                    )),
                                    stmt_expr(expr_ident("n")),
                                ])),
                                span: sp(),
                            },
                            span: sp(),
                        }],
                    },
                    span: sp(),
                }))])),
            ),
        ],
        span: sp(),
    };
    let (_, diags_ok) = check_modules(&[("main", &m_ok)]);
    assert_no_errors(&diags_ok);

    // 2. Non-exhaustive match on (bool, bool) -> DL2004
    let m_non_exh = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "missing_arm",
            Vec::new(),
            vec![param(
                ParamMode::Read,
                "p",
                Some(ty_tuple(vec![ty_named("bool"), ty_named("bool")])),
            )],
            Some(ty_named("u32")),
            None,
            Some(block(vec![stmt_ret(Some(Expr {
                kind: ExprKind::Match {
                    scrutinee: Box::new(expr_ident("p")),
                    arms: vec![
                        MatchArm {
                            pattern: pat_tuple(vec![pat_bool(true), pat_bool(true)]),
                            guard: None,
                            body: expr_int(1, Some("u32")),
                            span: sp(),
                        },
                        MatchArm {
                            pattern: pat_tuple(vec![pat_bool(false), pat_bool(false)]),
                            guard: None,
                            body: expr_int(2, Some("u32")),
                            span: sp(),
                        },
                    ],
                },
                span: sp(),
            }))])),
        )],
        span: sp(),
    };
    let (_, diags_non_exh) = check_modules(&[("main", &m_non_exh)]);
    assert!(
        has_code(&diags_non_exh, "DL2004"),
        "expected DL2004, got: {:#?}",
        diags_non_exh.items
    );
}

#[test]
fn test_assert_eq_intrinsic() {
    let test_attr = vec![Attr {
        name: id("test"),
        args: Vec::new(),
        span: sp(),
    }];

    // 1. Allowed in @test without can(Panic) and in normal fn with can(Panic)
    let m_ok = Module {
        items: vec![
            item_fn(
                test_attr,
                true,
                "t_assert_eq",
                Vec::new(),
                Vec::new(),
                None,
                None,
                Some(block(vec![
                    stmt_expr(expr_call(
                        expr_ident("assert_eq"),
                        vec![
                            arg_read(expr_int(10, Some("u64"))),
                            arg_read(expr_int(10, None)),
                        ],
                    )),
                    stmt_expr(expr_call(
                        expr_ident("assert_eq"),
                        vec![
                            arg_read(expr_tuple(vec![
                                expr_int(1, Some("u32")),
                                expr_bool(true),
                            ])),
                            arg_read(expr_tuple(vec![expr_int(1, None), expr_bool(true)])),
                        ],
                    )),
                ])),
            ),
            item_fn(
                Vec::new(),
                true,
                "with_panic_cap",
                Vec::new(),
                Vec::new(),
                None,
                cap_spec(&["Panic"]),
                Some(block(vec![stmt_expr(expr_call(
                    expr_ident("assert_eq"),
                    vec![arg_read(expr_bool(true)), arg_read(expr_bool(true))],
                ))])),
            ),
        ],
        span: sp(),
    };
    let (hir_ok, diags_ok) = check_modules(&[("main", &m_ok)]);
    assert_no_errors(&diags_ok);
    let tf = hir_ok
        .functions
        .iter()
        .find(|f| f.name == "t_assert_eq")
        .unwrap();
    assert!(matches!(
        &tf.body.as_ref().unwrap().stmts[0],
        HirStmt::Expr(HirExpr {
            kind: HirExprKind::Intrinsic {
                op: HirIntrinsic::AssertEq,
                args,
            },
            ..
        }) if args.len() == 2
    ));

    // 2. Missing can(Panic) in normal fn -> DL4001
    let m_no_cap = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "no_panic_cap",
            Vec::new(),
            Vec::new(),
            None,
            None,
            Some(block(vec![stmt_expr(expr_call(
                expr_ident("assert_eq"),
                vec![
                    arg_read(expr_int(1, Some("i32"))),
                    arg_read(expr_int(1, Some("i32"))),
                ],
            ))])),
        )],
        span: sp(),
    };
    let (_, diags_no_cap) = check_modules(&[("main", &m_no_cap)]);
    assert!(
        has_code(&diags_no_cap, "DL4001"),
        "expected DL4001, got: {:#?}",
        diags_no_cap.items
    );

    // 3. Mismatched types -> DL2002
    let m_mismatch = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "mismatch",
            Vec::new(),
            Vec::new(),
            None,
            cap_spec(&["Panic"]),
            Some(block(vec![stmt_expr(expr_call(
                expr_ident("assert_eq"),
                vec![
                    arg_read(expr_int(1, Some("u32"))),
                    arg_read(expr_bool(true)),
                ],
            ))])),
        )],
        span: sp(),
    };
    let (_, diags_mismatch) = check_modules(&[("main", &m_mismatch)]);
    assert!(
        has_code(&diags_mismatch, "DL2002"),
        "expected DL2002, got: {:#?}",
        diags_mismatch.items
    );
}

#[test]
fn test_raw_ptr_intrinsics() {
    // 1. Pure: null_ptr::[T](), null_mut::[T](), ptr_is_null(p) require NO capabilities
    let m_pure = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "pure_nulls",
            Vec::new(),
            Vec::new(),
            Some(ty_named("bool")),
            None,
            Some(block(vec![
                stmt_let(
                    "p",
                    Some(ty_ptr(false, ty_named("u32"))),
                    expr_call(specialize(expr_ident("null_ptr"), vec![expr_ident("u32")]), vec![]),
                ),
                stmt_let(
                    "pm",
                    Some(ty_ptr(true, ty_named("u64"))),
                    expr_call(specialize(expr_ident("null_mut"), vec![expr_ident("u64")]), vec![]),
                ),
                stmt_let(
                    "a",
                    Some(ty_named("bool")),
                    expr_call(expr_ident("ptr_is_null"), vec![arg_read(expr_ident("p"))]),
                ),
                stmt_let(
                    "b",
                    Some(ty_named("bool")),
                    expr_call(expr_ident("ptr_is_null"), vec![arg_read(expr_ident("pm"))]),
                ),
                stmt_ret(Some(expr_bin(BinaryOp::And, expr_ident("a"), expr_ident("b")))),
            ])),
        )],
        span: sp(),
    };
    let (_, diags_pure) = check_modules(&[("main", &m_pure)]);
    assert_no_errors(&diags_pure);

    // 2. ptr_add + raw_ptr/raw_mut on array elements and struct fields with can(RawPtr)
    let box_struct = Item {
        attrs: Vec::new(),
        is_pub: true,
        kind: ItemKind::Struct(StructItem {
            is_linear: false,
            name: id("Boxed"),
            generics: Vec::new(),
            fields: vec![StructField {
                attrs: vec![],
                is_pub: true,
                name: id("val"),
                ty: ty_named("u32"),
                span: sp(),
            }],
        }),
        span: sp(),
    };
    let arr_ty = TypeExpr {
        kind: TypeExprKind::Array {
            elem: Box::new(ty_named("u32")),
            len: Box::new(expr_int(4, Some("usize"))),
        },
        span: sp(),
    };
    let m_raw = Module {
        items: vec![
            box_struct,
            item_fn(
                Vec::new(),
                true,
                "raw_ops",
                Vec::new(),
                vec![
                    param(ParamMode::Inout, "arr", Some(arr_ty)),
                    param(ParamMode::Inout, "b", Some(ty_named("Boxed"))),
                ],
                Some(ty_ptr(true, ty_named("u32"))),
                cap_spec(&["RawPtr"]),
                Some(block(vec![
                    stmt_let(
                        "p0",
                        Some(ty_ptr(false, ty_named("u32"))),
                        expr_call(
                            expr_ident("raw_ptr"),
                            vec![arg_read(expr_bracket(
                                expr_ident("arr"),
                                vec![expr_int(0, Some("usize"))],
                            ))],
                        ),
                    ),
                    stmt_let(
                        "p1",
                        Some(ty_ptr(false, ty_named("u32"))),
                        expr_call(
                            expr_ident("ptr_add"),
                            vec![
                                arg_read(expr_ident("p0")),
                                arg_read(expr_int(1, Some("usize"))),
                            ],
                        ),
                    ),
                    stmt_let(
                        "pm0",
                        Some(ty_ptr(true, ty_named("u32"))),
                        expr_call(
                            expr_ident("raw_mut"),
                            vec![arg_inout(expr_bracket(
                                expr_ident("arr"),
                                vec![expr_int(0, Some("usize"))],
                            ))],
                        ),
                    ),
                    stmt_let(
                        "pf",
                        Some(ty_ptr(true, ty_named("u32"))),
                        expr_call(
                            expr_ident("raw_mut"),
                            vec![arg_inout(expr_field(expr_ident("b"), "val"))],
                        ),
                    ),
                    stmt_let(
                        "pm1",
                        Some(ty_ptr(true, ty_named("u32"))),
                        expr_call(
                            expr_ident("ptr_add"),
                            vec![
                                arg_read(expr_ident("pm0")),
                                arg_read(expr_int(1, Some("isize"))),
                            ],
                        ),
                    ),
                    stmt_expr(expr_call(expr_ident("ptr_is_null"), vec![arg_read(expr_ident("p1"))])),
                    stmt_expr(expr_call(expr_ident("ptr_is_null"), vec![arg_read(expr_ident("pf"))])),
                    stmt_ret(Some(expr_ident("pm1"))),
                ])),
            ),
        ],
        span: sp(),
    };
    let (_, diags_raw) = check_modules(&[("main", &m_raw)]);
    assert_no_errors(&diags_raw);

    // 3. ptr_add without can(RawPtr) -> DL4001
    let m_no_cap = Module {
        items: vec![item_fn(
            Vec::new(),
            true,
            "no_raw_cap",
            Vec::new(),
            vec![param(
                ParamMode::Read,
                "p",
                Some(ty_ptr(false, ty_named("u32"))),
            )],
            Some(ty_ptr(false, ty_named("u32"))),
            None,
            Some(block(vec![stmt_ret(Some(expr_call(
                expr_ident("ptr_add"),
                vec![
                    arg_read(expr_ident("p")),
                    arg_read(expr_int(1, Some("usize"))),
                ],
            )))])),
        )],
        span: sp(),
    };
    let (_, diags_no_cap) = check_modules(&[("main", &m_no_cap)]);
    assert!(
        has_code(&diags_no_cap, "DL4001"),
        "expected DL4001, got: {:#?}",
        diags_no_cap.items
    );
}

#[test]
fn test_module_name_and_unmangled_repr_c_c_name() {
    let repr_c_attr = || {
        vec![Attr {
            name: id("repr"),
            args: vec![AttrArg::Ident(id("C"))],
            span: sp(),
        }]
    };

    let mod_a = Module {
        items: vec![
            // pub @repr(C) non-generic struct -> c_name == "CPageDesc"
            Item {
                attrs: repr_c_attr(),
                is_pub: true,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("CPageDesc"),
                    generics: Vec::new(),
                    fields: vec![StructField {
                        attrs: vec![],
                        is_pub: true,
                        name: id("addr"),
                        ty: ty_named("u64"),
                        span: sp(),
                    }],
                }),
                span: sp(),
            },
            // private @repr(C) struct -> mangled
            Item {
                attrs: repr_c_attr(),
                is_pub: false,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("PrivC"),
                    generics: Vec::new(),
                    fields: vec![StructField {
                        attrs: vec![],
                        is_pub: true,
                        name: id("x"),
                        ty: ty_named("u32"),
                        span: sp(),
                    }],
                }),
                span: sp(),
            },
            // pub non-@repr(C) struct -> mangled
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("NormalStruct"),
                    generics: Vec::new(),
                    fields: vec![StructField {
                        attrs: vec![],
                        is_pub: true,
                        name: id("x"),
                        ty: ty_named("u32"),
                        span: sp(),
                    }],
                }),
                span: sp(),
            },
            // pub @repr(C) generic struct -> mangled when instantiated
            Item {
                attrs: repr_c_attr(),
                is_pub: true,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("GenC"),
                    generics: vec![GenericParam::Type {
                        name: id("T"),
                        is_linear: false,
                        bounds: Vec::new(),
                        span: sp(),
                    }],
                    fields: vec![StructField {
                        attrs: vec![],
                        is_pub: true,
                        name: id("v"),
                        ty: ty_named("T"),
                        span: sp(),
                    }],
                }),
                span: sp(),
            },
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Const(ConstItem {
                    name: id("PAGE_SIZE"),
                    ty: ty_named("usize"),
                    value: expr_int(4096, Some("usize")),
                }),
                span: sp(),
            },
            Item {
                attrs: Vec::new(),
                is_pub: true,
                kind: ItemKind::Static(StaticItem {
                    name: id("TICKS"),
                    ty: ty_named("u64"),
                    value: Some(expr_int(0, Some("u64"))),
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "id_fn",
                vec![GenericParam::Type {
                    name: id("T"),
                    is_linear: false,
                    bounds: Vec::new(),
                    span: sp(),
                }],
                vec![param(ParamMode::Read, "x", Some(ty_named("T")))],
                Some(ty_named("T")),
                None,
                Some(block(vec![stmt_ret(Some(expr_ident("x")))])),
            ),
        ],
        span: sp(),
    };

    let mod_b = Module {
        items: vec![
            Item {
                attrs: Vec::new(),
                is_pub: false,
                kind: ItemKind::Import(ImportItem {
                    path: vec![id("kernel"), id("mm")],
                    names: Some(vec![
                        ImportSymbol { name: id("GenC"), alias: None },
                        ImportSymbol { name: id("id_fn"), alias: None },
                    ]),
                }),
                span: sp(),
            },
            // Collision: another pub @repr(C) struct named CPageDesc -> falls back to mangled
            Item {
                attrs: repr_c_attr(),
                is_pub: true,
                kind: ItemKind::Struct(StructItem {
                    is_linear: false,
                    name: id("CPageDesc"),
                    generics: Vec::new(),
                    fields: vec![StructField {
                        attrs: vec![],
                        is_pub: true,
                        name: id("flags"),
                        ty: ty_named("u32"),
                        span: sp(),
                    }],
                }),
                span: sp(),
            },
            item_fn(
                Vec::new(),
                true,
                "use_items",
                Vec::new(),
                vec![param(
                    ParamMode::Read,
                    "g",
                    Some(ty_generic("GenC", vec![GenericArg::Type(ty_named("u32"))])),
                )],
                Some(ty_named("u32")),
                None,
                Some(block(vec![stmt_ret(Some(expr_call(
                    expr_ident("id_fn"),
                    vec![arg_read(expr_field(expr_ident("g"), "v"))],
                )))])),
            ),
        ],
        span: sp(),
    };

    let (hir, diags) = check_modules(&[("kernel.mm", &mod_a), ("app.main", &mod_b)]);
    assert_no_errors(&diags);

    // Check module_name on const, static, and functions (including monomorphized id_fn)
    let c = hir.consts.iter().find(|c| c.name == "PAGE_SIZE").unwrap();
    assert_eq!(c.module_name, "kernel.mm");
    let s = hir.statics.iter().find(|s| s.name == "TICKS").unwrap();
    assert_eq!(s.module_name, "kernel.mm");
    let f_use = hir.functions.iter().find(|f| f.name == "use_items").unwrap();
    assert_eq!(f_use.module_name, "app.main");
    let f_id = hir.functions.iter().find(|f| f.name == "id_fn").unwrap();
    assert_eq!(f_id.module_name, "kernel.mm");

    // Check c_name rules for structs
    let cpage_descs: Vec<&HirStructDef> = hir
        .types
        .iter()
        .filter_map(|t| match t {
            HirTypeDef::Struct(s) if s.name == "CPageDesc" => Some(s),
            _ => None,
        })
        .collect();
    assert_eq!(cpage_descs.len(), 2);
    assert_eq!(cpage_descs[0].c_name, "CPageDesc");
    assert!(
        cpage_descs[1].c_name.starts_with("dl_ty_"),
        "collision should fall back to mangled, got {}",
        cpage_descs[1].c_name
    );

    let priv_c = hir
        .types
        .iter()
        .find(|t| t.name() == "PrivC")
        .unwrap();
    assert!(priv_c.c_name().starts_with("dl_ty_"));

    let normal = hir
        .types
        .iter()
        .find(|t| t.name() == "NormalStruct")
        .unwrap();
    assert!(normal.c_name().starts_with("dl_ty_"));

    let gen_c = hir
        .types
        .iter()
        .find(|t| t.name() == "GenC")
        .unwrap();
    assert!(gen_c.c_name().starts_with("dl_ty_"));
}

fn assert_has_error(diags: &DiagBag, code: &str) {
    assert!(
        diags.items.iter().any(|d| d.code == code),
        "expected error `{}` in diagnostics, got: {:?}",
        code,
        diags.items
    );
}

fn check_src_modules(mods: &[(&str, &str)]) -> (HirProgram, DiagBag) {
    let mut parsed = Vec::with_capacity(mods.len());
    for (idx, (name, src)) in mods.iter().enumerate() {
        let (m, pdiags) = derp_parse::parse_module(FileId(idx as u32), src);
        assert!(
            !pdiags.has_errors(),
            "parse errors in {}: {:?}",
            name,
            pdiags.items
        );
        parsed.push((*name, m));
    }
    let refs: Vec<(&str, &Module)> = parsed.iter().map(|(n, m)| (*n, m)).collect();
    check_modules(&refs)
}

fn check_src(src: &str) -> (HirProgram, DiagBag) {
    check_src_modules(&[("main", src)])
}

#[test]
fn test_p0_c1_slice_borrow_locks_and_propagation() {
    // 1. Move while shared slice is live -> DL3002
    let (_, d1) = check_src(
        r#"
        linear struct Buf { data: [u8; 4] }
        impl Buf {
            fn as_slice(self) -> Slice[u8] { return self.data.as_slice(); }
            fn free(own self) { let Buf { data: _ } = move self; }
        }
        fn bad() -> u8 {
            let b = Buf { data: [1, 2, 3, 4] };
            let s = b.as_slice();
            (move b).free();
            return s[0];
        }
        "#,
    );
    assert_has_error(&d1, "DL3002");

    // 2. Mutate while shared slice is live -> DL3002
    let (_, d2) = check_src(
        r#"
        struct Packet { data: [u32; 4] }
        impl Packet {
            fn payload(self) -> Slice[u32] { return self.data.as_slice(); }
        }
        fn bad() {
            var pkt = Packet { data: [1, 2, 3, 4] };
            let s = pkt.payload();
            pkt.data[0] = 999;
        }
        "#,
    );
    assert_has_error(&d2, "DL3002");

    // 3. Read while MutSlice is live -> DL3002
    let (_, d3) = check_src(
        r#"
        fn bad() -> u32 {
            var arr: [u32; 4] = [1, 2, 3, 4];
            let ms = arr.as_mut_slice();
            let x = arr[0];
            ms[0] = 9;
            return x;
        }
        "#,
    );
    assert_has_error(&d3, "DL3002");

    // 4. Propagated lock through copy / sub_slice -> DL3002
    let (_, d4) = check_src(
        r#"
        struct Packet { data: [u32; 4] }
        impl Packet {
            fn payload(self) -> Slice[u32] { return self.data.as_slice(); }
        }
        fn bad() -> u32 {
            var pkt = Packet { data: [1, 2, 3, 4] };
            let s = pkt.payload();
            let s2 = sub_slice(s, 0, 2);
            pkt.data[0] = 999;
            return s2[0];
        }
        "#,
    );
    assert_has_error(&d4, "DL3002");

    // 5. Shared slice allows read-only access to root
    let (_, d5) = check_src(
        r#"
        struct Packet { data: [u32; 4] }
        impl Packet {
            fn payload(self) -> Slice[u32] { return self.data.as_slice(); }
        }
        fn ok() -> u32 {
            let pkt = Packet { data: [1, 2, 3, 4] };
            let s = pkt.payload();
            let x = pkt.data[0];
            return s[0] + x;
        }
        "#,
    );
    assert_no_errors(&d5);
}

#[test]
fn test_p0_c2_scoped_return_projection_own_and_call_indirect() {
    // 1. Returning slice derived from `own` param -> DL2005
    let (_, d1) = check_src(
        r#"
        struct Packet { data: [u32; 4] }
        fn bad(own pkt: Packet) -> Slice[u32] {
            return pkt.data.as_slice();
        }
        "#,
    );
    assert_has_error(&d1, "DL2005");

    // 2. Returning Slice[u8] derived from `own` param -> DL2005
    let (_, d2) = check_src(
        r#"
        struct Buf { data: [u8; 4] }
        fn bad(own b: Buf) -> Slice[u8] {
            return b.data.as_slice();
        }
        "#,
    );
    assert_has_error(&d2, "DL2005");

    // 3. CallIndirect returning slice from local arg -> DL2005 with actual type in message
    let (_, d3) = check_src(
        r#"
        fn bad(f: fn(Slice[u8]) -> Slice[u8]) -> Slice[u8] {
            let local_arr: [u8; 4] = [1, 2, 3, 4];
            return f(local_arr.as_slice());
        }
        "#,
    );
    assert_has_error(&d3, "DL2005");

    // 4. Non-u8 slice escape message mentions actual type (Slice[u32]), not Slice[u8]
    let (_, d4) = check_src(
        r#"
        struct Packet { data: [u32; 4] }
        fn bad(other: Packet) -> Slice[u32] {
            let local_pkt = Packet { data: [1, 2, 3, 4] };
            let _ = other;
            return local_pkt.data.as_slice();
        }
        "#,
    );
    assert_has_error(&d4, "DL2005");
    assert!(
        d4.items.iter().any(|d| d.code == "DL2005" && d.message.contains("Slice[u32]")),
        "expected Slice[u32] in diagnostic message, got {:?}",
        d4.items
    );
}

#[test]
fn test_p0_c3_scoped_guard_rules() {
    // 1. Cannot store @scoped_guard in struct or array -> DL2005
    let (_, d1) = check_src(
        r#"
        @scoped_guard
        linear struct MyGuard { v: u64 }
        linear struct Holder { g: MyGuard }
        "#,
    );
    assert_has_error(&d1, "DL2005");

    // 2. Cannot return @scoped_guard from function without borrowed input -> DL2005
    let (_, d2) = check_src(
        r#"
        @scoped_guard
        linear struct MyGuard { v: u64 }
        impl MyGuard {
            fn unlock(own self) { let MyGuard { v: _ } = move self; }
        }
        struct MyMutex { v: u64 }
        impl MyMutex {
            fn lock(self) -> MyGuard { return MyGuard { v: self.v }; }
        }
        fn leak() -> MyGuard {
            let m = MyMutex { v: 42 };
            return m.lock();
        }
        "#,
    );
    assert_has_error(&d2, "DL2005");

    // 3. Cannot move mutex while guard is live -> DL3002; CAN move after guard is unlocked!
    let (_, d3_bad) = check_src(
        r#"
        @scoped_guard
        linear struct MyGuard { v: u64 }
        impl MyGuard {
            fn unlock(own self) { let MyGuard { v: _ } = move self; }
        }
        linear struct MyMutex { v: u64 }
        impl MyMutex {
            fn lock(self) -> MyGuard { return MyGuard { v: self.v }; }
            fn drop(own self) { let MyMutex { v: _ } = move self; }
        }
        fn bad() {
            let m = MyMutex { v: 42 };
            let g = m.lock();
            (move m).drop();
            (move g).unlock();
        }
        "#,
    );
    assert_has_error(&d3_bad, "DL3002");

    let (_, d3_ok) = check_src(
        r#"
        @scoped_guard
        linear struct MyGuard { v: u64 }
        impl MyGuard {
            fn unlock(own self) { let MyGuard { v: _ } = move self; }
        }
        linear struct MyMutex { v: u64 }
        impl MyMutex {
            fn lock(self) -> MyGuard { return MyGuard { v: self.v }; }
            fn drop(own self) { let MyMutex { v: _ } = move self; }
        }
        fn ok() {
            let m = MyMutex { v: 42 };
            let g = m.lock();
            (move g).unlock();
            (move m).drop();
        }
        "#,
    );
    assert_no_errors(&d3_ok);
}

#[test]
fn test_p0_c4_privacy_proof_cap_revocation_and_across_yield() {
    // 1. Cross-module private field access (read, write, literal, unpack) -> DL2001
    let mod_a = r#"
        pub struct Secret {
            pub visible: u32,
            hidden: u32,
        }
        impl Secret {
            pub fn new(v: u32) -> Secret { return Secret { visible: v, hidden: v + 1 }; }
        }
    "#;
    let (_, d_read) = check_src_modules(&[
        ("a", mod_a),
        ("b", "import a.{Secret}; fn bad() -> u32 { let s = Secret.new(1); return s.hidden; }"),
    ]);
    assert_has_error(&d_read, "DL2001");
    assert!(d_read.items.iter().any(|d| d.message.contains("is private")));

    let (_, d_lit) = check_src_modules(&[
        ("a", mod_a),
        ("b", "import a.{Secret}; fn bad() -> Secret { return Secret { visible: 1, hidden: 2 }; }"),
    ]);
    assert_has_error(&d_lit, "DL2001");

    let (_, d_unpack) = check_src_modules(&[
        ("a", mod_a),
        ("b", "import a.{Secret}; fn bad() -> u32 { let s = Secret.new(1); let Secret { visible: _, hidden } = s; return hidden; }"),
    ]);
    assert_has_error(&d_unpack, "DL2001");

    // 2. @proof_cap(Alloc|RawPtr|Asm|...) rejected with DL4002
    let (_, d_cap) = check_src(
        r#"
        @proof_cap(RawPtr)
        linear struct FakeRaw {}
        "#,
    );
    assert_has_error(&d_cap, "DL4002");

    // 3. Constructing @proof_cap(IrqMasked) struct literal requires can(Asm) -> DL4001
    let (_, d_forge) = check_src(
        r#"
        @proof_cap(IrqMasked)
        linear struct IrqTok {}
        impl IrqTok { fn release(own self) { let IrqTok {} = move self; } }
        fn forge() {
            let g = IrqTok {};
            (move g).release();
        }
        "#,
    );
    assert_has_error(&d_forge, "DL4001");

    // 4. @proof_cap revocation on move + defer does NOT revoke early
    let (_, d_revoked) = check_src(
        r#"
        @proof_cap(IrqMasked)
        linear struct IrqTok {}
        impl IrqTok {
            fn acquire() -> IrqTok can(Asm) { return IrqTok {}; }
            fn release(own self) { let IrqTok {} = move self; }
        }
        fn needs_irq() can(IrqMasked) {}
        fn consume(own t: IrqTok) { (move t).release(); }
        fn bad() can(Asm) {
            let g = IrqTok.acquire();
            consume(move g);
            needs_irq();
        }
        "#,
    );
    assert_has_error(&d_revoked, "DL4001");

    let (_, d_defer_ok) = check_src(
        r#"
        @proof_cap(IrqMasked)
        linear struct IrqTok {}
        impl IrqTok {
            fn acquire() -> IrqTok can(Asm) { return IrqTok {}; }
            fn release(own self) { let IrqTok {} = move self; }
        }
        fn needs_irq() can(IrqMasked) {}
        fn ok() can(Asm) {
            let g = IrqTok.acquire();
            defer (move g).release();
            needs_irq();
        }
        "#,
    );
    assert_no_errors(&d_defer_ok);

    // 5. !AcrossYield: calling can(Block) while holding IrqMasked / PinnedCpu -> DL4003
    let (_, d_yield) = check_src(
        r#"
        @proof_cap(IrqMasked)
        linear struct IrqTok {}
        impl IrqTok {
            fn acquire() -> IrqTok can(Asm) { return IrqTok {}; }
            fn release(own self) { let IrqTok {} = move self; }
        }
        fn sleep_now() can(Block) {}
        fn bad() can(Asm, Block) {
            let g = IrqTok.acquire();
            sleep_now();
            (move g).release();
        }
        "#,
    );
    assert_has_error(&d_yield, "DL4003");
}

#[test]
fn test_p0_c5_c6_fn_ptr_lock_level_and_trusted_sync_shared() {
    // C5: fn() can(LockLevel <= 2) cannot coerce to fn() -> DL4005
    let (_, d_coerce) = check_src(
        r#"
        fn high_lock() can(LockLevel <= 2) {}
        fn bad() {
            let fp: fn() = high_lock;
            fp();
        }
        "#,
    );
    assert_has_error(&d_coerce, "DL4005");

    // C5: CallIndirect checks fp.lock_level against the caller budget -> DL4005
    let (_, d_call) = check_src(
        r#"
        fn high_lock() can(LockLevel <= 2) {}
        fn bad() can(LockLevel <= 1) {
            let fp: fn() can(LockLevel <= 2) = high_lock;
            fp();
        }
        "#,
    );
    assert_has_error(&d_call, "DL4005");

    // C6: @trusted_sync_shared requires inner T: Send + Sync, while @trusted_sync only needs T: Send
    let (_, d_rw_bad) = check_src(
        r#"
        @not_sync
        struct MyCell[T] { inner: UnsafeCell[T] }
        @trusted_send
        @trusted_sync_shared
        struct MyRwLock[T] { data: UnsafeCell[T] }
        fn require_sync[T: Sync](x: T) {}
        fn bad(r: MyRwLock[MyCell[u64]]) {
            require_sync(r);
        }
        "#,
    );
    assert_has_error(&d_rw_bad, "DL4004");

    let (_, d_mu_ok) = check_src(
        r#"
        @not_sync
        struct MyCell[T] { inner: UnsafeCell[T] }
        @trusted_send
        @trusted_sync
        struct MyMutex[T] { data: UnsafeCell[T] }
        fn require_sync[T: Sync](x: T) {}
        fn ok(m: MyMutex[MyCell[u64]]) {
            require_sync(m);
        }
        "#,
    );
    assert_no_errors(&d_mu_ok);
}

#[test]
fn test_p0_c7_interface_signature_and_dyn_soundness() {
    // 1. impl Interface for Type checks param type, return type, caps, LockLevel
    let (_, d_sig) = check_src(
        r#"
        interface Compute {
            fn run(self, x: u32) -> u64 can(LockLevel <= 1);
        }
        struct BadImpl { v: u32 }
        impl Compute for BadImpl {
            fn run(self, x: u64) -> u32 can(Mmio, LockLevel <= 3) {
                return self.v + (x as u32);
            }
        }
        "#,
    );
    assert_has_error(&d_sig, "DL2009");
    assert_has_error(&d_sig, "DL4001");
    assert_has_error(&d_sig, "DL4005");

    // 2. dyn Interface cannot be stored in struct or returned from fn -> DL2005
    let (_, d_store) = check_src(
        r#"
        interface Pure { fn get(self) -> u32; }
        struct BadBox { d: dyn Pure }
        "#,
    );
    assert_has_error(&d_store, "DL2005");

    let (_, d_ret) = check_src(
        r#"
        interface Pure { fn get(self) -> u32; }
        struct Impl { v: u32 }
        impl Pure for Impl { fn get(self) -> u32 { return self.v; } }
        fn bad(x: Impl) -> dyn Pure { return x as dyn Pure; }
        "#,
    );
    assert_has_error(&d_ret, "DL2005");

    // 3. own self interface is not object-safe -> DL2009
    let (_, d_own) = check_src(
        r#"
        interface Consumer { fn consume(own self); }
        fn bad(c: dyn Consumer) { let _ = c; }
        "#,
    );
    assert_has_error(&d_own, "DL2009");

    // 4. Calling inout self method on immutable `in dyn Iface` -> DL3003, wrong arg count -> DL2002
    let (_, d_mut) = check_src(
        r#"
        interface Mutator {
            fn inc(inout self, delta: u32);
        }
        fn bad(m: dyn Mutator) {
            m.inc(1);
            m.inc(1, 2);
        }
        "#,
    );
    assert_has_error(&d_mut, "DL3003");
    assert_has_error(&d_mut, "DL2002");
}

#[test]
fn test_p0_c8_offset_generic_method_and_ensures_purity() {
    // 1. @offset requires @repr(C) and monotonic aligned offsets
    let (_, d_off_bad) = check_src(
        r#"
        @repr(C)
        struct BadRegs {
            @offset(0) a: u64,
            @offset(4) b: u32,
        }
        "#,
    );
    assert_has_error(&d_off_bad, "DL2007");

    let (_, d_off_align) = check_src(
        r#"
        @repr(C)
        struct BadAlign {
            @offset(0) a: u8,
            @offset(2) b: u32,
        }
        "#,
    );
    assert_has_error(&d_off_align, "DL2007");

    // 2. Side-effecting requires/ensures rejected -> DL4002
    let (_, d_impure) = check_src(
        r#"
        fn mmio_check() -> bool can(Mmio) { return true; }
        fn bad() can(Mmio) requires(mmio_check()) {}
        "#,
    );
    assert_has_error(&d_impure, "DL4002");

    // 3. Explicit generic method call `va.as_ptr::[u64]()` AND return-type inference `let p: *u64 = va.as_ptr();`
    let (_, d_va) = check_src(
        r#"
        distinct type VirtAddr = u64;
        impl VirtAddr {
            fn as_ptr[T](self) -> *T can(RawPtr) { return (self.0 as usize) as *T; }
        }
        fn ok(va: VirtAddr) -> (*u64, *u32) can(RawPtr) {
            let p1 = va.as_ptr::[u64]();
            let p2: *u32 = va.as_ptr();
            return (p1, p2);
        }
        "#,
    );
    assert_no_errors(&d_va);
}

#[test]
fn test_subslice_safety_mut_and_borrow_locks() {
    // 1. Safe sub-slicing on Slice[T], MutSlice[T], and [T; N] requires ZERO RawPtr.
    let (_, d_ok) = check_src(
        r#"
        fn use_slices(s: Slice[u8], ms: MutSlice[u8]) -> u8 {
            let a: Slice[u8] = s[1usize..3usize];
            let b: Slice[u8] = s[1usize..];
            let c: MutSlice[u8] = ms[0usize..2usize];
            let c0 = c[0usize];
            let d: Slice[u8] = ms[0usize..1usize];
            var arr: [u8; 4] = [1u8, 2u8, 3u8, 4u8];
            let e: Slice[u8] = arr[1usize..3usize];
            let sum = a[0usize] + b[0usize] + c0 + d[0usize] + e[0usize];
            let f: MutSlice[u8] = arr[0usize..2usize];
            f[0usize] = 9u8;
            return sum + f[0usize];
        }
        "#,
    );
    assert_no_errors(&d_ok);

    // 2. Mutable sub-slice of immutable array rejected -> DL3003.
    let (_, d_imm) = check_src(
        r#"
        fn bad() {
            let arr: [u8; 4] = [1u8, 2u8, 3u8, 4u8];
            let ms: MutSlice[u8] = arr[0usize..2usize];
            ms[0usize] = 5u8;
        }
        "#,
    );
    assert_has_error(&d_imm, "DL3003");

    // 3. Mutating source array while open-ended sub-slice `arr[1..]` is live -> DL3002.
    let (_, d_lock_arr) = check_src(
        r#"
        fn bad() -> u8 {
            var arr: [u8; 4] = [1u8, 2u8, 3u8, 4u8];
            let sub = arr[1usize..];
            arr[0usize] = 99u8;
            return sub[0usize];
        }
        "#,
    );
    assert_has_error(&d_lock_arr, "DL3002");

    // 4. Mutating source MutSlice parameter while sub-slice is live -> DL3002.
    let (_, d_lock_ms) = check_src(
        r#"
        fn bad(ms: MutSlice[u8]) -> u8 {
            let sub = ms[1usize..3usize];
            ms[0usize] = 7u8;
            return sub[0usize];
        }
        "#,
    );
    assert_has_error(&d_lock_ms, "DL3002");
}

#[test]
fn test_for_each_iteration_and_borrow_lock() {
    let (_, d_ok) = check_src(
        r#"
        fn sum_all(s: Slice[u64], ms: MutSlice[u64]) -> u64 {
            var total: u64 = 0u64;
            for x in s {
                total += x;
            }
            for i, x in ms {
                total += (i as u64) + x;
            }
            let arr: [u64; 3] = [10u64, 20u64, 30u64];
            for i, v in arr {
                total += (i as u64) + v;
            }
            return total;
        }
        "#,
    );
    assert_no_errors(&d_ok);

    // Mutating iterated array inside `for x in arr` -> DL3002.
    let (_, d_mut_arr) = check_src(
        r#"
        fn bad() {
            var arr: [u64; 3] = [1u64, 2u64, 3u64];
            for x in arr {
                arr[0usize] = x;
            }
        }
        "#,
    );
    assert_has_error(&d_mut_arr, "DL3002");

    // Mutating iterated MutSlice inside `for x in ms` -> DL3002.
    let (_, d_mut_ms) = check_src(
        r#"
        fn bad(ms: MutSlice[u64]) {
            for x in ms {
                ms[0usize] = x;
            }
        }
        "#,
    );
    assert_has_error(&d_mut_ms, "DL3002");

    // Iterating over a non-slice/non-array -> DL2002.
    let (_, d_non_iter) = check_src(
        r#"
        fn bad() {
            for x in 42i32 {
                let _ = x;
            }
        }
        "#,
    );
    assert_has_error(&d_non_iter, "DL2002");
}

#[test]
fn test_try_map_and_ensure_ergonomics() {
    let (_, d_ok) = check_src(
        r#"
        enum LowErr { Io, Timeout }
        enum HighErr { Wrapped(LowErr), Invalid }

        fn low(ok: bool) -> Result[u64, LowErr] {
            if ok { return Ok(10u64); }
            return Err(LowErr.Io);
        }

        fn wrap_err(e: LowErr) -> HighErr {
            return HighErr.Wrapped(e);
        }

        fn high(ok: bool, x: u64) -> Result[u64, HighErr] {
            var cleaned: bool = false;
            errdefer { cleaned = true; }
            ensure(x > 0u64, HighErr.Invalid);
            let v = try low(ok) map wrap_err;
            return Ok(v + x);
        }
        "#,
    );
    assert_no_errors(&d_ok);

    // `ensure` outside a Result-returning function -> DL2002.
    let (_, d_bad) = check_src(
        r#"
        fn not_result(x: i32) -> i32 {
            ensure(x > 0i32, 1i32);
            return x;
        }
        "#,
    );
    assert_has_error(&d_bad, "DL2002");
}

#[test]
fn test_c23_ffi_opaque_extern_static_variadics_and_abi() {
    // 1. Opaque types are nominally distinct and cannot be instantiated / sized / dereferenced.
    let (_, d_ok) = check_src(
        r#"
        @extern("C") opaque type WlDisplay;
        @extern("C") opaque type WlSurface;
        @extern("C") static wl_display_interface: WlDisplay;
        @extern("C") fn c_printf(fmt: *u8, ...) -> i32;

        @abi("sysv64")
        @no_red_zone
        fn sysv_helper(d: *WlDisplay, s: *mut WlSurface) -> *WlDisplay can(Ffi, RawPtr) {
            let _ = s;
            let _ = c_printf(null_ptr::[u8](), 42i32, d);
            return raw_ptr(wl_display_interface);
        }

        @abi("win64")
        fn win_helper() -> i32 { return 1i32; }

        @abi("naked")
        fn naked_helper() {}

        @abi("interrupt")
        fn irq_helper() {}
        "#,
    );
    assert_no_errors(&d_ok);

    // Nominal pointer distinctness: *WlDisplay != *WlSurface
    let (_, d_nom) = check_src(
        r#"
        @extern("C") opaque type WlDisplay;
        @extern("C") opaque type WlSurface;
        fn take_surface(s: *WlSurface) { let _ = s; }
        fn bad(d: *WlDisplay) { take_surface(d); }
        "#,
    );
    assert_has_error(&d_nom, "DL2002");

    // size_of::[Opaque]() -> DL2002
    let (_, d_sz) = check_src(
        r#"
        @extern("C") opaque type WlDisplay;
        fn bad() -> usize { return size_of::[WlDisplay](); }
        "#,
    );
    assert_has_error(&d_sz, "DL2002");

    // Struct literal instantiation of opaque type -> DL2002
    let (_, d_lit) = check_src(
        r#"
        @extern("C") opaque type WlDisplay;
        fn bad() { let _ = WlDisplay {}; }
        "#,
    );
    assert_has_error(&d_lit, "DL2002");

    // Dereferencing pointer to opaque type -> DL2002
    let (_, d_deref) = check_src(
        r#"
        @extern("C") opaque type WlDisplay;
        fn bad(d: *WlDisplay) can(RawPtr) { let _ = *d; }
        "#,
    );
    assert_has_error(&d_deref, "DL2002");

    // Accessing @extern("C") static without can(Ffi) -> DL4001
    let (_, d_ffi) = check_src(
        r#"
        @extern("C") static ext_counter: i32;
        fn bad() -> i32 { return ext_counter; }
        "#,
    );
    assert_has_error(&d_ffi, "DL4001");

    // Non-C-compatible variadic arg (Slice) -> DL2002
    let (_, d_var) = check_src(
        r#"
        @extern("C") fn c_printf(fmt: *u8, ...) -> i32;
        fn bad(s: Slice[u8]) -> i32 can(Ffi, RawPtr) {
            return c_printf(null_ptr::[u8](), s);
        }
        "#,
    );
    assert_has_error(&d_var, "DL2002");

    // Unsupported @abi -> DL2002
    let (_, d_abi) = check_src(
        r#"
        @abi("bogus_abi")
        fn bad() {}
        "#,
    );
    assert_has_error(&d_abi, "DL2002");
}

#[test]
fn test_builtin_ast_derive_eq_default_clone_json() {
    let (_, d_ok) = check_src(
        r#"
        enum MemErr { OutOfMemory }
        struct StrBuf { dummy: u64 }
        impl StrBuf {
            pub fn new() -> StrBuf { return StrBuf { dummy: 0u64 }; }
            pub fn push_byte(inout self, b: u8) -> Result[(), MemErr] can(Alloc) { let _ = b; return Ok(()); }
            pub fn push_slice(inout self, s: Slice[u8]) -> Result[(), MemErr] can(Alloc) { let _ = s; return Ok(()); }
            pub fn push_u64(inout self, v: u64) -> Result[(), MemErr] can(Alloc) { let _ = v; return Ok(()); }
            pub fn push_i64(inout self, v: i64) -> Result[(), MemErr] can(Alloc) { let _ = v; return Ok(()); }
            pub fn as_slice(self) -> Slice[u8] { return ""; }
            pub fn eq_slice(self, s: Slice[u8]) -> bool { let _ = s; return true; }
        }

        @derive(Eq, Default, Clone, Json)
        struct Inner {
            x: i32,
        }

        @derive(Eq, Default, Clone, Json)
        struct Config {
            @json(rename = "maxItems")
            max_items: u32,
            enabled: bool,
            inner: Inner,
        }

        @derive(Eq, Default, Clone, Json)
        enum Mode {
            Fast,
            Custom(u32),
        }

        fn test_all() -> Result[bool, MemErr] can(Alloc) {
            let a = Config.default();
            let b = a.clone();
            let eq = a.eq(b);
            var out = StrBuf.new();
            try a.to_json(inout out);
            let m = Mode.default();
            try m.to_json(inout out);
            return Ok(eq && m.eq(Mode.Fast));
        }
        "#,
    );
    assert_no_errors(&d_ok);

    // Unknown derive -> DL2002
    let (_, d_bad) = check_src(
        r#"
        @derive(BogusTrait)
        struct S { x: i32 }
        "#,
    );
    assert_has_error(&d_bad, "DL2002");
}

#[test]
fn test_policy_forbid_caps_allow_imports_and_large_copy_warning() {
    use crate::{check_modules_with_policy, CheckPolicy};
    use derp_diag::{Severity, SourceMap};

    let mut sm = SourceMap::new();
    let f_main = sm.add_file(
        "main.derp",
        r#"
        import std.ok;
        import forbidden.mod;
        struct Big { data: [u64; 32] }
        fn use_trust() {
            trust(RawPtr) {}
        }
        fn copy_big(b: Big) -> u64 {
            let c = b;
            return c.data[0usize];
        }
        "#,
    );
    let f_std = sm.add_file("std/ok.derp", "pub fn ok() can(Ffi) {}");
    let f_forb = sm.add_file("forbidden/mod.derp", "pub fn x() {}");
    let (m_main, d1) = derp_parse::parse_module(f_main, &sm.get(f_main).unwrap().source);
    let (m_std, d2) = derp_parse::parse_module(f_std, &sm.get(f_std).unwrap().source);
    let (m_forb, d3) = derp_parse::parse_module(f_forb, &sm.get(f_forb).unwrap().source);
    assert!(!d1.has_errors() && !d2.has_errors() && !d3.has_errors());

    let policy = CheckPolicy {
        forbid_caps: vec!["RawPtr".to_string(), "Ffi".to_string()],
        allow_caps: Vec::new(),
        allow_imports: vec!["std.*".to_string()],
        warn_large_copy_bytes: Some(128),
    };
    let (_, diags) = check_modules_with_policy(
        &[
            ("main", &m_main),
            ("std.ok", &m_std),
            ("forbidden.mod", &m_forb),
        ],
        &policy,
    );

    // 1. `trust(RawPtr)` in user module caught with DL4006, while `std.ok` using `can(Ffi)` is exempt.
    assert_has_error(&diags, "DL4006");
    // 2. `import forbidden.mod;` caught with DL2010, while `import std.ok;` is allowed.
    assert_has_error(&diags, "DL2010");
    // 3. Copying 256-byte `Big` struct emits DL5001 warning.
    assert!(
        diags
            .items
            .iter()
            .any(|d| d.code == "DL5001" && d.severity == Severity::Warning),
        "expected DL5001 large copy warning, got: {:?}",
        diags.items
    );
}

#[test]
fn test_cross_file_impl_same_package_and_private_fields() {
    use derp_diag::SourceMap;
    let mut sm = SourceMap::new();
    let f_types = sm.add_file(
        "pkg/types.derp",
        r#"
        pub struct Compositor {
            secret: i32,
            pub width: u32,
        }
        impl Compositor {
            pub fn new(w: u32) -> Compositor {
                return Compositor { secret: 10i32, width: w };
            }
        }
        "#,
    );
    let f_sub = sm.add_file(
        "pkg/sub.derp",
        r#"
        import pkg.types.{Compositor};
        impl Compositor {
            pub fn bump_secret(inout self) -> i32 {
                self.secret += 1i32;
                return self.secret;
            }
        }
        "#,
    );
    let f_main = sm.add_file(
        "pkg/main.derp",
        r#"
        import pkg.types.{Compositor};
        import pkg.sub;
        fn run() -> i32 {
            var c = Compositor.new(1920u32);
            return c.bump_secret();
        }
        "#,
    );
    let (m_types, _) = derp_parse::parse_module(f_types, &sm.get(f_types).unwrap().source);
    let (m_sub, _) = derp_parse::parse_module(f_sub, &sm.get(f_sub).unwrap().source);
    let (m_main, _) = derp_parse::parse_module(f_main, &sm.get(f_main).unwrap().source);

    let (_, diags) = check_modules(&[
        ("pkg.types", &m_types),
        ("pkg.sub", &m_sub),
        ("pkg.main", &m_main),
    ]);
    assert_no_errors(&diags);

    // Cross-package inherent impl (user trying to impl a std type) -> DL2001.
    let f_std = sm.add_file("std/box.derp", "pub struct StdType { pub x: i32 }");
    let f_bad = sm.add_file(
        "app/ext.derp",
        r#"
        import std.box.{StdType};
        impl StdType {
            pub fn evil(self) -> i32 { return self.x; }
        }
        "#,
    );
    let (m_std, _) = derp_parse::parse_module(f_std, &sm.get(f_std).unwrap().source);
    let (m_bad, _) = derp_parse::parse_module(f_bad, &sm.get(f_bad).unwrap().source);
    let (_, d_orphan) = check_modules(&[("std.box", &m_std), ("app.ext", &m_bad)]);
    assert_has_error(&d_orphan, "DL2001");
}
