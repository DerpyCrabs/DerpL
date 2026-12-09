mod emit;
mod types;

use derp_diag::SourceMap;
use derp_hir::HirProgram;

#[derive(Clone, Debug, Default)]
pub struct EmitOptions {
    pub emit_line_directives: bool,
    pub emit_test_harness: bool,
    pub freestanding: bool,
}

#[derive(Clone, Debug)]
pub struct ModularOutput {
    pub shared_header: String,
    pub units: Vec<(String, String)>, // (module_sanitized_name, c_source)
}

pub fn emit_c23(program: &HirProgram, sources: &SourceMap, opts: &EmitOptions) -> String {
    emit::C23Emitter::new(program, sources, opts).emit()
}

pub fn emit_c23_modular(
    program: &HirProgram,
    sources: &SourceMap,
    opts: &EmitOptions,
) -> ModularOutput {
    emit::C23Emitter::new(program, sources, opts).emit_modular()
}

pub fn emit_c_header(program: &HirProgram) -> String {
    emit::emit_c_header(program)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    use derp_ast::{AssignOp, BinaryOp, ParamMode, UnaryOp};
    use derp_diag::{FileId, Span};
    use derp_hir::*;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn sp() -> Span {
        Span::new(FileId(0), 0, 0)
    }

    fn compile_and_run(c_src: &str, test_name: &str) -> (i32, String, String) {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "derp_c23_test_{}_{}_{}",
            std::process::id(),
            test_name,
            id
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let c_path = dir.join("out.c");
        let bin_path = dir.join("out_bin");
        std::fs::write(&c_path, c_src).expect("write C file");

        let compile = Command::new("clang")
            .args([
                "-std=c23",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-Wno-unused-parameter",
                "-Wno-unused-variable",
                "-Wno-unused-function",
                "-fno-strict-aliasing",
                "-fwrapv",
                "-fsanitize=address,undefined",
            ])
            .arg(&c_path)
            .arg("-o")
            .arg(&bin_path)
            .output()
            .expect("failed to invoke clang");

        if !compile.status.success() {
            let stderr = String::from_utf8_lossy(&compile.stderr);
            panic!(
                "clang failed for {test_name}:\n--- STDERR ---\n{stderr}\n--- C SOURCE ---\n{c_src}"
            );
        }

        let run = Command::new(&bin_path)
            .output()
            .expect("failed to execute compiled binary");
        let code = run.status.code().unwrap_or(-1);
        let stdout = String::from_utf8_lossy(&run.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&run.stderr).into_owned();

        let _ = std::fs::remove_dir_all(&dir);
        (code, stdout, stderr)
    }

    fn compile_freestanding_obj(c_src: &str, test_name: &str) {
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "derp_c23_fs_{}_{}_{}",
            std::process::id(),
            test_name,
            id
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let c_path = dir.join("out.c");
        let obj_path = dir.join("out.o");
        std::fs::write(&c_path, c_src).expect("write C file");

        let compile = Command::new("clang")
            .args([
                "-std=c23",
                "-ffreestanding",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-Wno-unused-parameter",
                "-Wno-unused-variable",
                "-Wno-unused-function",
                "-fno-strict-aliasing",
                "-fwrapv",
                "-c",
            ])
            .arg(&c_path)
            .arg("-o")
            .arg(&obj_path)
            .output()
            .expect("failed to invoke clang");

        let _ = std::fs::remove_dir_all(&dir);
        if !compile.status.success() {
            let stderr = String::from_utf8_lossy(&compile.stderr);
            panic!(
                "freestanding clang failed for {test_name}:\n--- STDERR ---\n{stderr}\n--- C SOURCE ---\n{c_src}"
            );
        }
    }

    fn expr(kind: HirExprKind, ty: Ty) -> HirExpr {
        HirExpr {
            kind,
            ty,
            span: sp(),
        }
    }

    fn assert_stmt(cond: HirExpr) -> HirStmt {
        HirStmt::Expr(expr(
            HirExprKind::Intrinsic {
                op: HirIntrinsic::Assert,
                args: vec![HirCallArg::Value(cond)],
            },
            Ty::UNIT,
        ))
    }

    fn eq_expr(lhs: HirExpr, rhs: HirExpr) -> HirExpr {
        expr(
            HirExprKind::Binary {
                op: BinaryOp::Eq,
                lhs: Box::new(lhs),
                rhs: Box::new(rhs),
            },
            Ty::BOOL,
        )
    }

    fn int_expr(v: u128, p: PrimType) -> HirExpr {
        expr(HirExprKind::Int(v), Ty::Prim(p))
    }

    fn local_expr(id: u32, ty: Ty) -> HirExpr {
        expr(HirExprKind::Local(LocalId(id)), ty)
    }

    fn make_local(id: u32, name: &str, ty: Ty, is_mut: bool, is_inout_ptr: bool) -> HirLocal {
        HirLocal {
            id: LocalId(id),
            name: name.to_string(),
            ty,
            is_mut,
            is_inout_ptr,
            span: sp(),
        }
    }

    #[test]
    fn test_topo_sort_structs_packed_align_zst_distinct() {
        // Type 0: Outer depends on Type 2 (Inner) and Type 1 (Addr) and array of Inner.
        // Type 3: ZstToken (empty struct)
        // Type 4: PackedRec (@packed)
        // Type 5: AlignedPage (@align(64))
        // Type 6: Node (self-referential via *mut Node)
        let inner_ty = Ty::Struct(TypeId(2));
        let addr_ty = Ty::Distinct(TypeId(1));
        let outer_ty = Ty::Struct(TypeId(0));
        let zst_ty = Ty::Struct(TypeId(3));
        let packed_ty = Ty::Struct(TypeId(4));
        let aligned_ty = Ty::Struct(TypeId(5));
        let node_ty = Ty::Struct(TypeId(6));

        let prog = HirProgram {
            types: vec![
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(0),
                    name: "Outer".into(),
                    c_name: "dl_Outer".into(),
                    is_linear: false,
                    repr_c: false,
                    packed: false,
                    align: None,
                    fields: vec![
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "inner".into(),
                            ty: inner_ty.clone(),
                            span: sp(),
                        },
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "arr".into(),
                            ty: Ty::Array {
                                elem: Box::new(inner_ty.clone()),
                                len: 2,
                            },
                            span: sp(),
                        },
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "tok".into(),
                            ty: zst_ty.clone(),
                            span: sp(),
                        },
                    ],
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Distinct(HirDistinctDef {
                    id: TypeId(1),
                    name: "PhysAddr".into(),
                    c_name: "dl_PhysAddr".into(),
                    underlying: Ty::Prim(PrimType::U64),
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(2),
                    name: "Inner".into(),
                    c_name: "dl_Inner".into(),
                    is_linear: false,
                    repr_c: false,
                    packed: false,
                    align: None,
                    fields: vec![
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "flag".into(),
                            ty: Ty::Prim(PrimType::U8),
                            span: sp(),
                        },
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "addr".into(),
                            ty: addr_ty.clone(),
                            span: sp(),
                        },
                    ],
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(3),
                    name: "ZstToken".into(),
                    c_name: "dl_ZstToken".into(),
                    is_linear: true,
                    repr_c: false,
                    packed: false,
                    align: None,
                    fields: vec![],
                    kind: Kind::Linear,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(4),
                    name: "PackedRec".into(),
                    c_name: "dl_PackedRec".into(),
                    is_linear: false,
                    repr_c: true,
                    packed: true,
                    align: None,
                    fields: vec![
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "a".into(),
                            ty: Ty::Prim(PrimType::U8),
                            span: sp(),
                        },
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "b".into(),
                            ty: Ty::Prim(PrimType::U64),
                            span: sp(),
                        },
                    ],
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(5),
                    name: "AlignedPage".into(),
                    c_name: "dl_AlignedPage".into(),
                    is_linear: false,
                    repr_c: true,
                    packed: false,
                    align: Some(64),
                    fields: vec![HirStructField {
                        is_pub: true,
                        offset: None,
                        name: "val".into(),
                        ty: Ty::Prim(PrimType::U64),
                        span: sp(),
                    }],
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(6),
                    name: "Node".into(),
                    c_name: "dl_Node".into(),
                    is_linear: false,
                    repr_c: false,
                    packed: false,
                    align: None,
                    fields: vec![
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "val".into(),
                            ty: Ty::Prim(PrimType::U32),
                            span: sp(),
                        },
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "next".into(),
                            ty: Ty::Ptr {
                                is_mut: true,
                                elem: Box::new(node_ty.clone()),
                            },
                            span: sp(),
                        },
                    ],
                    kind: Kind::Copy,
                    span: sp(),
                }),
            ],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "o1", outer_ty.clone(), false, false),
                    make_local(1, "o2", outer_ty.clone(), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        // sizeof(PackedRec) == 9
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::SizeOf(packed_ty),
                                    args: vec![],
                                },
                                Ty::Prim(PrimType::Usize),
                            ),
                            int_expr(9, PrimType::Usize),
                        )),
                        // alignof(AlignedPage) == 64
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::AlignOf(aligned_ty),
                                    args: vec![],
                                },
                                Ty::Prim(PrimType::Usize),
                            ),
                            int_expr(64, PrimType::Usize),
                        )),
                        // Construct two Outers and test structural equality (including padding in Inner)
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(
                                HirExprKind::StructLit {
                                    type_id: TypeId(0),
                                    fields: vec![
                                        (
                                            0,
                                            expr(
                                                HirExprKind::StructLit {
                                                    type_id: TypeId(2),
                                                    fields: vec![
                                                        (0, int_expr(1, PrimType::U8)),
                                                        (
                                                            1,
                                                            expr(
                                                                HirExprKind::DistinctWrap {
                                                                    type_id: TypeId(1),
                                                                    inner: Box::new(int_expr(
                                                                        0x1000,
                                                                        PrimType::U64,
                                                                    )),
                                                                },
                                                                addr_ty.clone(),
                                                            ),
                                                        ),
                                                    ],
                                                },
                                                inner_ty.clone(),
                                            ),
                                        ),
                                        (
                                            1,
                                            expr(
                                                HirExprKind::ArrayRepeat {
                                                    value: Box::new(expr(
                                                        HirExprKind::StructLit {
                                                            type_id: TypeId(2),
                                                            fields: vec![
                                                                (0, int_expr(2, PrimType::U8)),
                                                                (
                                                                    1,
                                                                    expr(
                                                                        HirExprKind::DistinctWrap {
                                                                            type_id: TypeId(1),
                                                                            inner: Box::new(
                                                                                int_expr(
                                                                                    0x2000,
                                                                                    PrimType::U64,
                                                                                ),
                                                                            ),
                                                                        },
                                                                        addr_ty.clone(),
                                                                    ),
                                                                ),
                                                            ],
                                                        },
                                                        inner_ty.clone(),
                                                    )),
                                                    count: 2,
                                                },
                                                Ty::Array {
                                                    elem: Box::new(inner_ty.clone()),
                                                    len: 2,
                                                },
                                            ),
                                        ),
                                        (
                                            2,
                                            expr(
                                                HirExprKind::StructLit {
                                                    type_id: TypeId(3),
                                                    fields: vec![],
                                                },
                                                zst_ty,
                                            ),
                                        ),
                                    ],
                                },
                                outer_ty.clone(),
                            ),
                            span: sp(),
                        },
                        HirStmt::Let {
                            local: LocalId(1),
                            init: local_expr(0, outer_ty.clone()),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            local_expr(0, outer_ty.clone()),
                            local_expr(1, outer_ty),
                        )),
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "topo_structs");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_bitfields_including_64bit_full_width() {
        let pte_ty = Ty::Bitfield(TypeId(0));
        let full_ty = Ty::Bitfield(TypeId(1));

        let prog = HirProgram {
            types: vec![
                HirTypeDef::Bitfield(HirBitfieldDef {
                    id: TypeId(0),
                    name: "Pte".into(),
                    c_name: "dl_Pte".into(),
                    repr: PrimType::U64,
                    fields: vec![
                        HirBitfieldField {
                            name: "present".into(),
                            lo: 0,
                            hi: 1,
                            is_bool: true,
                            span: sp(),
                        },
                        HirBitfieldField {
                            name: "paddr".into(),
                            lo: 12,
                            hi: 52,
                            is_bool: false,
                            span: sp(),
                        },
                        HirBitfieldField {
                            name: "nx".into(),
                            lo: 63,
                            hi: 64,
                            is_bool: true,
                            span: sp(),
                        },
                    ],
                    span: sp(),
                }),
                HirTypeDef::Bitfield(HirBitfieldDef {
                    id: TypeId(1),
                    name: "Full64".into(),
                    c_name: "dl_Full64".into(),
                    repr: PrimType::U64,
                    fields: vec![HirBitfieldField {
                        name: "all".into(),
                        lo: 0,
                        hi: 64,
                        is_bool: false,
                        span: sp(),
                    }],
                    span: sp(),
                }),
            ],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "p", pte_ty.clone(), true, false),
                    make_local(1, "f", full_ty.clone(), true, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        // var p = Pte.zero().with_present(true).with_paddr(0x12345).with_nx(true)
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::BitfieldWith {
                                        type_id: TypeId(0),
                                        field_idx: 2,
                                    },
                                    args: vec![
                                        HirCallArg::Value(expr(
                                            HirExprKind::Intrinsic {
                                                op: HirIntrinsic::BitfieldWith {
                                                    type_id: TypeId(0),
                                                    field_idx: 1,
                                                },
                                                args: vec![
                                                    HirCallArg::Value(expr(
                                                        HirExprKind::Intrinsic {
                                                            op: HirIntrinsic::BitfieldWith {
                                                                type_id: TypeId(0),
                                                                field_idx: 0,
                                                            },
                                                            args: vec![
                                                                HirCallArg::Value(expr(
                                                                    HirExprKind::Intrinsic {
                                                                        op: HirIntrinsic::BitfieldZero(TypeId(0)),
                                                                        args: vec![],
                                                                    },
                                                                    pte_ty.clone(),
                                                                )),
                                                                HirCallArg::Value(expr(
                                                                    HirExprKind::Bool(true),
                                                                    Ty::BOOL,
                                                                )),
                                                            ],
                                                        },
                                                        pte_ty.clone(),
                                                    )),
                                                    HirCallArg::Value(int_expr(
                                                        0x12345,
                                                        PrimType::U64,
                                                    )),
                                                ],
                                            },
                                            pte_ty.clone(),
                                        )),
                                        HirCallArg::Value(expr(HirExprKind::Bool(true), Ty::BOOL)),
                                    ],
                                },
                                pte_ty.clone(),
                            ),
                            span: sp(),
                        },
                        assert_stmt(expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::BitfieldGet {
                                    type_id: TypeId(0),
                                    field_idx: 0,
                                },
                                args: vec![HirCallArg::Value(local_expr(0, pte_ty.clone()))],
                            },
                            Ty::BOOL,
                        )),
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::BitfieldGet {
                                        type_id: TypeId(0),
                                        field_idx: 1,
                                    },
                                    args: vec![HirCallArg::Value(local_expr(0, pte_ty.clone()))],
                                },
                                Ty::Prim(PrimType::U64),
                            ),
                            int_expr(0x12345, PrimType::U64),
                        )),
                        assert_stmt(expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::BitfieldGet {
                                    type_id: TypeId(0),
                                    field_idx: 2,
                                },
                                args: vec![HirCallArg::Value(local_expr(0, pte_ty.clone()))],
                            },
                            Ty::BOOL,
                        )),
                        // p.set_nx(false)
                        HirStmt::Expr(expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::BitfieldSet {
                                    type_id: TypeId(0),
                                    field_idx: 2,
                                },
                                args: vec![
                                    HirCallArg::Inout(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: pte_ty.clone(),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(expr(HirExprKind::Bool(false), Ty::BOOL)),
                                ],
                            },
                            Ty::UNIT,
                        )),
                        assert_stmt(expr(
                            HirExprKind::Unary {
                                op: UnaryOp::Not,
                                expr: Box::new(expr(
                                    HirExprKind::Intrinsic {
                                        op: HirIntrinsic::BitfieldGet {
                                            type_id: TypeId(0),
                                            field_idx: 2,
                                        },
                                        args: vec![HirCallArg::Value(local_expr(
                                            0,
                                            pte_ty.clone(),
                                        ))],
                                    },
                                    Ty::BOOL,
                                )),
                            },
                            Ty::BOOL,
                        )),
                        // Full 64-bit field test (must not trigger UBSan 1ULL << 64)
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::BitfieldWith {
                                        type_id: TypeId(1),
                                        field_idx: 0,
                                    },
                                    args: vec![
                                        HirCallArg::Value(expr(
                                            HirExprKind::Intrinsic {
                                                op: HirIntrinsic::BitfieldZero(TypeId(1)),
                                                args: vec![],
                                            },
                                            full_ty.clone(),
                                        )),
                                        HirCallArg::Value(int_expr(
                                            0xDEAD_BEEF_CAFE_BABEu128,
                                            PrimType::U64,
                                        )),
                                    ],
                                },
                                full_ty.clone(),
                            ),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::BitfieldGet {
                                        type_id: TypeId(1),
                                        field_idx: 0,
                                    },
                                    args: vec![HirCallArg::Value(local_expr(1, full_ty))],
                                },
                                Ty::Prim(PrimType::U64),
                            ),
                            int_expr(0xDEAD_BEEF_CAFE_BABEu128, PrimType::U64),
                        )),
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "bitfields");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_wrapping_shifts_checked_arith_transmute() {
        let opt_i32_ty = Ty::Enum(TypeId(0));
        let prog = HirProgram {
            types: vec![HirTypeDef::Enum(HirEnumDef {
                id: TypeId(0),
                name: "Option_i32".into(),
                c_name: "dl_Option_i32".into(),
                is_linear: false,
                is_option: true,
                is_result: false,
                variants: vec![
                    HirEnumVariant {
                        name: "Some".into(),
                        fields: vec![Ty::Prim(PrimType::I32)],
                        span: sp(),
                    },
                    HirEnumVariant {
                        name: "None".into(),
                        fields: vec![],
                        span: sp(),
                    },
                ],
                is_fieldless: false,
                kind: Kind::Copy,
                span: sp(),
            })],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "c_ok", opt_i32_ty.clone(), false, false),
                    make_local(1, "c_ovf", opt_i32_ty.clone(), false, false),
                    make_local(2, "bits", Ty::Prim(PrimType::U32), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        // i32::MAX +% 1 == i32::MIN
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Binary {
                                    op: BinaryOp::WrapAdd,
                                    lhs: Box::new(int_expr(i32::MAX as u128, PrimType::I32)),
                                    rhs: Box::new(int_expr(1, PrimType::I32)),
                                },
                                Ty::Prim(PrimType::I32),
                            ),
                            int_expr((i32::MIN as u32) as u128, PrimType::I32),
                        )),
                        // Safe masked shift: 1u32 << 32 == 1u32 (32 & 31 == 0)
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Binary {
                                    op: BinaryOp::Shl,
                                    lhs: Box::new(int_expr(1, PrimType::U32)),
                                    rhs: Box::new(int_expr(32, PrimType::U32)),
                                },
                                Ty::Prim(PrimType::U32),
                            ),
                            int_expr(1, PrimType::U32),
                        )),
                        // Signed left shift of negative value (UB in C unless unsigned-cast)
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::Binary {
                                    op: BinaryOp::Shl,
                                    lhs: Box::new(expr(
                                        HirExprKind::Unary {
                                            op: UnaryOp::Neg,
                                            expr: Box::new(int_expr(1, PrimType::I32)),
                                        },
                                        Ty::Prim(PrimType::I32),
                                    )),
                                    rhs: Box::new(int_expr(1, PrimType::I32)),
                                },
                                Ty::Prim(PrimType::I32),
                            ),
                            expr(
                                HirExprKind::Unary {
                                    op: UnaryOp::Neg,
                                    expr: Box::new(int_expr(2, PrimType::I32)),
                                },
                                Ty::Prim(PrimType::I32),
                            ),
                        )),
                        // checked_add(10, 20) == Some(30)
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::CheckedAdd,
                                    args: vec![
                                        HirCallArg::Value(int_expr(10, PrimType::I32)),
                                        HirCallArg::Value(int_expr(20, PrimType::I32)),
                                    ],
                                },
                                opt_i32_ty.clone(),
                            ),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            local_expr(0, opt_i32_ty.clone()),
                            expr(
                                HirExprKind::EnumLit {
                                    type_id: TypeId(0),
                                    variant_idx: 0,
                                    fields: vec![int_expr(30, PrimType::I32)],
                                },
                                opt_i32_ty.clone(),
                            ),
                        )),
                        // checked_add(i32::MAX, 1) == None
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::CheckedAdd,
                                    args: vec![
                                        HirCallArg::Value(int_expr(
                                            i32::MAX as u128,
                                            PrimType::I32,
                                        )),
                                        HirCallArg::Value(int_expr(1, PrimType::I32)),
                                    ],
                                },
                                opt_i32_ty.clone(),
                            ),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            local_expr(1, opt_i32_ty.clone()),
                            expr(
                                HirExprKind::EnumLit {
                                    type_id: TypeId(0),
                                    variant_idx: 1,
                                    fields: vec![],
                                },
                                opt_i32_ty,
                            ),
                        )),
                        // Transmute 1.0f32 -> 0x3f800000u32
                        HirStmt::Let {
                            local: LocalId(2),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::Transmute(Ty::Prim(PrimType::U32)),
                                    args: vec![HirCallArg::Value(expr(
                                        HirExprKind::Float(1.0),
                                        Ty::Prim(PrimType::F32),
                                    ))],
                                },
                                Ty::Prim(PrimType::U32),
                            ),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            local_expr(2, Ty::Prim(PrimType::U32)),
                            int_expr(0x3f800000, PrimType::U32),
                        )),
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "arith_checked");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_return_cleanup_order_try_and_match() {
        // Result[u32, u32]
        let res_ty = Ty::Enum(TypeId(0));

        // fn helper(inout log: u32, fail: bool) -> Result[u32, u32]
        // Sets log = 1, then returns Ok(log) with cleanup setting log = 2!
        // Caller checks return value is Ok(1) AND log == 2 (proving return value was evaluated BEFORE cleanup).
        let helper_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "helper".into(),
            c_name: "dl_helper".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![
                HirParam {
                    local: LocalId(0),
                    name: "log".into(),
                    mode: ParamMode::Inout,
                    ty: Ty::Prim(PrimType::U32),
                    span: sp(),
                },
                HirParam {
                    local: LocalId(1),
                    name: "fail".into(),
                    mode: ParamMode::Read,
                    ty: Ty::BOOL,
                    span: sp(),
                },
            ],
            ret: res_ty.clone(),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "log", Ty::Prim(PrimType::U32), true, true),
                make_local(1, "fail", Ty::BOOL, false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Assign {
                        place: HirPlace {
                            base: LocalId(0),
                            projections: vec![],
                            ty: Ty::Prim(PrimType::U32),
                            span: sp(),
                        },
                        op: AssignOp::Assign,
                        value: int_expr(1, PrimType::U32),
                        span: sp(),
                    },
                    HirStmt::If {
                        cond: local_expr(1, Ty::BOOL),
                        then_block: HirBlock {
                            stmts: vec![HirStmt::Return {
                                value: Some(expr(
                                    HirExprKind::EnumLit {
                                        type_id: TypeId(0),
                                        variant_idx: 1,
                                        fields: vec![int_expr(99, PrimType::U32)],
                                    },
                                    res_ty.clone(),
                                )),
                                cleanup: vec![HirStmt::Assign {
                                    place: HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Prim(PrimType::U32),
                                        span: sp(),
                                    },
                                    op: AssignOp::Assign,
                                    value: int_expr(3, PrimType::U32),
                                    span: sp(),
                                }],
                                span: sp(),
                            }],
                            exit_cleanup: vec![],
                            span: sp(),
                        },
                        else_block: None,
                        span: sp(),
                    },
                    HirStmt::Return {
                        value: Some(expr(
                            HirExprKind::EnumLit {
                                type_id: TypeId(0),
                                variant_idx: 0,
                                fields: vec![local_expr(0, Ty::Prim(PrimType::U32))],
                            },
                            res_ty.clone(),
                        )),
                        cleanup: vec![HirStmt::Assign {
                            place: HirPlace {
                                base: LocalId(0),
                                projections: vec![],
                                ty: Ty::Prim(PrimType::U32),
                                span: sp(),
                            },
                            op: AssignOp::Assign,
                            value: int_expr(2, PrimType::U32),
                            span: sp(),
                        }],
                        span: sp(),
                    },
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        // fn caller(inout log: u32, fail: bool) -> Result[u32, u32]
        // let v = try helper(inout log, fail); (with err_cleanup: log += 10)
        // return Ok(v + 40);
        let caller_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "caller".into(),
            c_name: "dl_caller".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![
                HirParam {
                    local: LocalId(0),
                    name: "log".into(),
                    mode: ParamMode::Inout,
                    ty: Ty::Prim(PrimType::U32),
                    span: sp(),
                },
                HirParam {
                    local: LocalId(1),
                    name: "fail".into(),
                    mode: ParamMode::Read,
                    ty: Ty::BOOL,
                    span: sp(),
                },
            ],
            ret: res_ty.clone(),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "log", Ty::Prim(PrimType::U32), true, true),
                make_local(1, "fail", Ty::BOOL, false, false),
                make_local(2, "v", Ty::Prim(PrimType::U32), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::Try {
                                expr: Box::new(expr(
                                    HirExprKind::Call {
                                        callee: FnId(0),
                                        args: vec![
                                            HirCallArg::Inout(HirPlace {
                                                base: LocalId(0),
                                                projections: vec![],
                                                ty: Ty::Prim(PrimType::U32),
                                                span: sp(),
                                            }),
                                            HirCallArg::Value(local_expr(1, Ty::BOOL)),
                                        ],
                                    },
                                    res_ty.clone(),
                                )),
                                enum_id: TypeId(0),
                                ok_variant: 0,
                                err_variant: 1,
                                ret_enum_id: TypeId(0),
                                ret_err_variant: 1,
                                err_cleanup: vec![HirStmt::Assign {
                                    place: HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Prim(PrimType::U32),
                                        span: sp(),
                                    },
                                    op: AssignOp::AddAssign,
                                    value: int_expr(10, PrimType::U32),
                                    span: sp(),
                                }],
                                else_handler: None,
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        span: sp(),
                    },
                    HirStmt::Return {
                        value: Some(expr(
                            HirExprKind::EnumLit {
                                type_id: TypeId(0),
                                variant_idx: 0,
                                fields: vec![expr(
                                    HirExprKind::Binary {
                                        op: BinaryOp::Add,
                                        lhs: Box::new(local_expr(2, Ty::Prim(PrimType::U32))),
                                        rhs: Box::new(int_expr(40, PrimType::U32)),
                                    },
                                    Ty::Prim(PrimType::U32),
                                )],
                            },
                            res_ty.clone(),
                        )),
                        cleanup: vec![],
                        span: sp(),
                    },
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let main_fn = HirFnDef {
            id: FnId(2),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "log", Ty::Prim(PrimType::U32), true, false),
                make_local(1, "r1", res_ty.clone(), false, false),
                make_local(2, "r2", res_ty.clone(), false, false),
                make_local(3, "x", Ty::Prim(PrimType::U32), false, false),
                make_local(4, "e", Ty::Prim(PrimType::U32), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: int_expr(0, PrimType::U32),
                        span: sp(),
                    },
                    HirStmt::Let {
                        local: LocalId(1),
                        init: expr(
                            HirExprKind::Call {
                                callee: FnId(1),
                                args: vec![
                                    HirCallArg::Inout(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Prim(PrimType::U32),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(expr(HirExprKind::Bool(false), Ty::BOOL)),
                                ],
                            },
                            res_ty.clone(),
                        ),
                        span: sp(),
                    },
                    // log must be 2 (set by helper's cleanup), r1 must be Ok(41)
                    assert_stmt(eq_expr(
                        local_expr(0, Ty::Prim(PrimType::U32)),
                        int_expr(2, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(1, res_ty.clone())),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(0),
                                            variant_idx: 0,
                                            bindings: vec![HirPattern::Bind(LocalId(3))],
                                        },
                                        guard: None,
                                        body: local_expr(3, Ty::Prim(PrimType::U32)),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Wildcard,
                                        guard: None,
                                        body: int_expr(0, PrimType::U32),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(41, PrimType::U32),
                    )),
                    // Now test error path: helper sets log=3, caller's err_cleanup adds 10 -> log==13, r2==Err(99)
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::Call {
                                callee: FnId(1),
                                args: vec![
                                    HirCallArg::Inout(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Prim(PrimType::U32),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(expr(HirExprKind::Bool(true), Ty::BOOL)),
                                ],
                            },
                            res_ty.clone(),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        local_expr(0, Ty::Prim(PrimType::U32)),
                        int_expr(13, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(2, res_ty)),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(0),
                                            variant_idx: 1,
                                            bindings: vec![HirPattern::Bind(LocalId(4))],
                                        },
                                        guard: None,
                                        body: local_expr(4, Ty::Prim(PrimType::U32)),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Wildcard,
                                        guard: None,
                                        body: int_expr(0, PrimType::U32),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(99, PrimType::U32),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![HirTypeDef::Enum(HirEnumDef {
                id: TypeId(0),
                name: "Result_u32_u32".into(),
                c_name: "dl_Result_u32_u32".into(),
                is_linear: false,
                is_option: false,
                is_result: true,
                variants: vec![
                    HirEnumVariant {
                        name: "Ok".into(),
                        fields: vec![Ty::Prim(PrimType::U32)],
                        span: sp(),
                    },
                    HirEnumVariant {
                        name: "Err".into(),
                        fields: vec![Ty::Prim(PrimType::U32)],
                        span: sp(),
                    },
                ],
                is_fieldless: false,
                kind: Kind::Copy,
                span: sp(),
            })],
            consts: vec![],
            statics: vec![],
            functions: vec![helper_fn, caller_fn, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "try_cleanup_match");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_slices_bounds_check_and_inclusive_for_loop() {
        let arr_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U32)),
            len: 4,
        };
        let mut_slice_ty = Ty::MutSlice(Box::new(Ty::Prim(PrimType::U32)));

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "arr", arr_ty.clone(), true, false),
                    make_local(1, "ms", mut_slice_ty.clone(), false, false),
                    make_local(2, "sub", mut_slice_ty.clone(), false, false),
                    make_local(3, "sum", Ty::Prim(PrimType::U32), true, false),
                    make_local(4, "i", Ty::Prim(PrimType::U8), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(
                                HirExprKind::ArrayLit(vec![
                                    int_expr(10, PrimType::U32),
                                    int_expr(20, PrimType::U32),
                                    int_expr(30, PrimType::U32),
                                    int_expr(40, PrimType::U32),
                                ]),
                                arr_ty.clone(),
                            ),
                            span: sp(),
                        },
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::AsMutSlice,
                                    args: vec![HirCallArg::Inout(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: arr_ty,
                                        span: sp(),
                                    })],
                                },
                                mut_slice_ty.clone(),
                            ),
                            span: sp(),
                        },
                        HirStmt::Let {
                            local: LocalId(2),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::SubSlice,
                                    args: vec![
                                        HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                        HirCallArg::Value(int_expr(1, PrimType::Usize)),
                                        HirCallArg::Value(int_expr(3, PrimType::Usize)),
                                    ],
                                },
                                mut_slice_ty.clone(),
                            ),
                            span: sp(),
                        },
                        // sub[0] = 25; -> arr[1] == 25
                        HirStmt::Assign {
                            place: HirPlace {
                                base: LocalId(2),
                                projections: vec![HirProjection::Index {
                                    index: Box::new(int_expr(0, PrimType::Usize)),
                                    elem_ty: Ty::Prim(PrimType::U32),
                                }],
                                ty: Ty::Prim(PrimType::U32),
                                span: sp(),
                            },
                            op: AssignOp::Assign,
                            value: int_expr(25, PrimType::U32),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            expr(
                                HirExprKind::PlaceRead(HirPlace {
                                    base: LocalId(1),
                                    projections: vec![HirProjection::Index {
                                        index: Box::new(int_expr(1, PrimType::Usize)),
                                        elem_ty: Ty::Prim(PrimType::U32),
                                    }],
                                    ty: Ty::Prim(PrimType::U32),
                                    span: sp(),
                                }),
                                Ty::Prim(PrimType::U32),
                            ),
                            int_expr(25, PrimType::U32),
                        )),
                        // Inclusive for loop over full u8 range 0..=255 (must not overflow!)
                        HirStmt::Let {
                            local: LocalId(3),
                            init: int_expr(0, PrimType::U32),
                            span: sp(),
                        },
                        HirStmt::For {
                            var: LocalId(4),
                            start: int_expr(0, PrimType::U8),
                            end: int_expr(255, PrimType::U8),
                            inclusive: true,
                            body: HirBlock {
                                stmts: vec![HirStmt::Assign {
                                    place: HirPlace {
                                        base: LocalId(3),
                                        projections: vec![],
                                        ty: Ty::Prim(PrimType::U32),
                                        span: sp(),
                                    },
                                    op: AssignOp::AddAssign,
                                    value: expr(
                                        HirExprKind::Cast {
                                            expr: Box::new(local_expr(4, Ty::Prim(PrimType::U8))),
                                            target: Ty::Prim(PrimType::U32),
                                        },
                                        Ty::Prim(PrimType::U32),
                                    ),
                                    span: sp(),
                                }],
                                exit_cleanup: vec![],
                                span: sp(),
                            },
                            span: sp(),
                        },
                        // sum(0..=255) == 255 * 256 / 2 == 32640
                        assert_stmt(eq_expr(
                            local_expr(3, Ty::Prim(PrimType::U32)),
                            int_expr(32640, PrimType::U32),
                        )),
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "slices_for");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_harness_line_directives_and_freestanding() {
        let mut sources = SourceMap::new();
        let fid = sources.add_file("demo.derp", "fn t_ok() {}\nfn t_fail() {}\n");
        let res_ty = Ty::Enum(TypeId(0));

        let prog = HirProgram {
            types: vec![HirTypeDef::Enum(HirEnumDef {
                id: TypeId(0),
                name: "Result_unit_u32".into(),
                c_name: "dl_Result_unit_u32".into(),
                is_linear: false,
                is_option: false,
                is_result: true,
                variants: vec![
                    HirEnumVariant {
                        name: "Ok".into(),
                        fields: vec![Ty::UNIT],
                        span: Span::new(fid, 0, 1),
                    },
                    HirEnumVariant {
                        name: "Err".into(),
                        fields: vec![Ty::Prim(PrimType::U32)],
                        span: Span::new(fid, 0, 1),
                    },
                ],
                is_fieldless: false,
                kind: Kind::Copy,
                span: Span::new(fid, 0, 1),
            })],
            consts: vec![HirConstDef {
                id: ConstId(0),
                module_name: "main".into(),
                name: "MAGIC".into(),
                c_name: "dl_MAGIC".into(),
                ty: Ty::Prim(PrimType::U32),
                value: HirConstVal::Uint(42),
                span: Span::new(fid, 0, 1),
            }],
            statics: vec![],
            functions: vec![
                HirFnDef {
                    id: FnId(0),
                    module_name: "main".into(),
                    name: "t_ok".into(),
                    c_name: "dl_t_ok".into(),
                    is_extern: false,
                    is_export: false,
                    is_test: true,
                    is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                    section: None,
                    params: vec![],
                    ret: res_ty.clone(),
                    caps: CapSet::EMPTY,
                    trusted_caps: CapSet::EMPTY,
                    locals: vec![],
                    body: Some(HirBlock {
                        stmts: vec![HirStmt::Return {
                            value: Some(expr(
                                HirExprKind::EnumLit {
                                    type_id: TypeId(0),
                                    variant_idx: 0,
                                    fields: vec![expr(HirExprKind::Unit, Ty::UNIT)],
                                },
                                res_ty.clone(),
                            )),
                            cleanup: vec![],
                            span: Span::new(fid, 0, 1),
                        }],
                        exit_cleanup: vec![],
                        span: Span::new(fid, 0, 1),
                    }),
                    span: Span::new(fid, 0, 1),
                },
                HirFnDef {
                    id: FnId(1),
                    module_name: "main".into(),
                    name: "t_fail".into(),
                    c_name: "dl_t_fail".into(),
                    is_extern: false,
                    is_export: false,
                    is_test: true,
                    is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                    section: None,
                    params: vec![],
                    ret: res_ty.clone(),
                    caps: CapSet::EMPTY,
                    trusted_caps: CapSet::EMPTY,
                    locals: vec![],
                    body: Some(HirBlock {
                        stmts: vec![HirStmt::Return {
                            value: Some(expr(
                                HirExprKind::EnumLit {
                                    type_id: TypeId(0),
                                    variant_idx: 1,
                                    fields: vec![expr(
                                        HirExprKind::Const(ConstId(0)),
                                        Ty::Prim(PrimType::U32),
                                    )],
                                },
                                res_ty,
                            )),
                            cleanup: vec![],
                            span: Span::new(fid, 13, 14),
                        }],
                        exit_cleanup: vec![],
                        span: Span::new(fid, 13, 14),
                    }),
                    span: Span::new(fid, 13, 14),
                },
                HirFnDef {
                    id: FnId(2),
                    module_name: "main".into(),
                    name: "exported_add".into(),
                    c_name: "exported_add".into(),
                    is_extern: false,
                    is_export: true,
                    is_test: false,
                    is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                    section: None,
                    params: vec![HirParam {
                        local: LocalId(0),
                        name: "x".into(),
                        mode: ParamMode::Read,
                        ty: Ty::Prim(PrimType::U32),
                        span: Span::new(fid, 0, 1),
                    }],
                    ret: Ty::Prim(PrimType::U32),
                    caps: CapSet::EMPTY,
                    trusted_caps: CapSet::EMPTY,
                    locals: vec![make_local(0, "x", Ty::Prim(PrimType::U32), false, false)],
                    body: Some(HirBlock {
                        stmts: vec![HirStmt::Return {
                            value: Some(expr(
                                HirExprKind::Binary {
                                    op: BinaryOp::Add,
                                    lhs: Box::new(local_expr(0, Ty::Prim(PrimType::U32))),
                                    rhs: Box::new(expr(
                                        HirExprKind::Const(ConstId(0)),
                                        Ty::Prim(PrimType::U32),
                                    )),
                                },
                                Ty::Prim(PrimType::U32),
                            )),
                            cleanup: vec![],
                            span: Span::new(fid, 0, 1),
                        }],
                        exit_cleanup: vec![],
                        span: Span::new(fid, 0, 1),
                    }),
                    span: Span::new(fid, 0, 1),
                },
            ],
        };

        // 1. Test harness + #line directives
        let opts = EmitOptions {
            emit_line_directives: true,
            emit_test_harness: true,
            freestanding: false,
        };
        let c_src = emit_c23(&prog, &sources, &opts);
        assert!(c_src.contains("#line 1 \"demo.derp\""));
        assert!(c_src.contains("#line 2 \"demo.derp\""));
        let (code, stdout, stderr) = compile_and_run(&c_src, "test_harness");
        assert_eq!(code, 1, "expected failing test exit 1, stderr: {stderr}");
        assert!(stdout.contains("PASS t_ok"), "stdout: {stdout}");
        assert!(stdout.contains("FAIL t_fail"), "stdout: {stdout}");

        // 2. Freestanding compilation (no stdio.h / stdlib.h)
        let fs_opts = EmitOptions {
            emit_line_directives: false,
            emit_test_harness: false,
            freestanding: true,
        };
        let fs_src = emit_c23(&prog, &sources, &fs_opts);
        assert!(!fs_src.contains("<stdio.h>"));
        assert!(!fs_src.contains("<stdlib.h>"));
        compile_freestanding_obj(&fs_src, "freestanding");
    }

    #[test]
    fn test_short_circuit_and_fn_ptrs_and_if_block_expr() {
        let fn_ptr_ty = Ty::FnPtr {
            params: vec![(ParamMode::Read, Ty::Prim(PrimType::U32))],
            ret: Box::new(Ty::Prim(PrimType::U32)),
            caps: CapSet::EMPTY,
            lock_level: None,
        };

        let inc_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "inc".into(),
            c_name: "dl_inc".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "x".into(),
                mode: ParamMode::Read,
                ty: Ty::Prim(PrimType::U32),
                span: sp(),
            }],
            ret: Ty::Prim(PrimType::U32),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "x", Ty::Prim(PrimType::U32), false, false)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::Binary {
                            op: BinaryOp::Add,
                            lhs: Box::new(local_expr(0, Ty::Prim(PrimType::U32))),
                            rhs: Box::new(int_expr(1, PrimType::U32)),
                        },
                        Ty::Prim(PrimType::U32),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let main_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "f", fn_ptr_ty.clone(), false, false),
                make_local(1, "side", Ty::Prim(PrimType::U32), true, false),
                make_local(2, "b", Ty::BOOL, false, false),
                make_local(3, "v", Ty::Prim(PrimType::U32), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(HirExprKind::FnRef(FnId(0)), fn_ptr_ty.clone()),
                        span: sp(),
                    },
                    HirStmt::Let {
                        local: LocalId(1),
                        init: int_expr(0, PrimType::U32),
                        span: sp(),
                    },
                    // false && ({ side = 1; true }) -> must NOT set side = 1!
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::Binary {
                                op: BinaryOp::And,
                                lhs: Box::new(expr(HirExprKind::Bool(false), Ty::BOOL)),
                                rhs: Box::new(expr(
                                    HirExprKind::BlockExpr {
                                        block: HirBlock {
                                            stmts: vec![HirStmt::Assign {
                                                place: HirPlace {
                                                    base: LocalId(1),
                                                    projections: vec![],
                                                    ty: Ty::Prim(PrimType::U32),
                                                    span: sp(),
                                                },
                                                op: AssignOp::Assign,
                                                value: int_expr(1, PrimType::U32),
                                                span: sp(),
                                            }],
                                            exit_cleanup: vec![],
                                            span: sp(),
                                        },
                                        tail: Some(Box::new(expr(
                                            HirExprKind::Bool(true),
                                            Ty::BOOL,
                                        ))),
                                    },
                                    Ty::BOOL,
                                )),
                            },
                            Ty::BOOL,
                        ),
                        span: sp(),
                    },
                    assert_stmt(expr(
                        HirExprKind::Unary {
                            op: UnaryOp::Not,
                            expr: Box::new(local_expr(2, Ty::BOOL)),
                        },
                        Ty::BOOL,
                    )),
                    assert_stmt(eq_expr(
                        local_expr(1, Ty::Prim(PrimType::U32)),
                        int_expr(0, PrimType::U32),
                    )),
                    // IfExpr calling function pointer indirectly
                    HirStmt::Let {
                        local: LocalId(3),
                        init: expr(
                            HirExprKind::IfExpr {
                                cond: Box::new(expr(HirExprKind::Bool(true), Ty::BOOL)),
                                then_expr: Box::new(expr(
                                    HirExprKind::CallIndirect {
                                        callee: Box::new(local_expr(0, fn_ptr_ty)),
                                        args: vec![HirCallArg::Value(int_expr(41, PrimType::U32))],
                                    },
                                    Ty::Prim(PrimType::U32),
                                )),
                                else_expr: Box::new(int_expr(0, PrimType::U32)),
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        local_expr(3, Ty::Prim(PrimType::U32)),
                        int_expr(42, PrimType::U32),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![inc_fn, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "short_circuit_fnptr");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_bounds_check_traps_on_oob() {
        let arr_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U32)),
            len: 2,
        };
        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "arr", arr_ty.clone(), false, false),
                    make_local(1, "x", Ty::Prim(PrimType::U32), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(
                                HirExprKind::ArrayLit(vec![
                                    int_expr(1, PrimType::U32),
                                    int_expr(2, PrimType::U32),
                                ]),
                                arr_ty,
                            ),
                            span: sp(),
                        },
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::PlaceRead(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![HirProjection::Index {
                                        index: Box::new(int_expr(5, PrimType::Usize)),
                                        elem_ty: Ty::Prim(PrimType::U32),
                                    }],
                                    ty: Ty::Prim(PrimType::U32),
                                    span: sp(),
                                }),
                                Ty::Prim(PrimType::U32),
                            ),
                            span: sp(),
                        },
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "oob_trap");
        assert_ne!(code, 0, "expected non-zero trap exit");
        assert!(
            stderr.contains("index out of bounds"),
            "expected bounds trap message, got: {stderr}"
        );
    }

    #[test]
    fn test_extern_c_volatile_let_inout_try_else_and_fieldless_enum() {
        let color_ty = Ty::Enum(TypeId(0));
        let res_ty = Ty::Enum(TypeId(1));

        // @extern("C") fn abs(x: i32) -> i32;
        let extern_abs = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "abs".into(),
            c_name: "abs".into(),
            is_extern: true,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "x".into(),
                mode: ParamMode::Read,
                ty: Ty::Prim(PrimType::I32),
                span: sp(),
            }],
            ret: Ty::Prim(PrimType::I32),
            caps: CapSet::single(Cap::Ffi),
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "x", Ty::Prim(PrimType::I32), false, false)],
            body: None,
            span: sp(),
        };

        let main_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "reg", Ty::Prim(PrimType::U32), true, false),
                make_local(1, "slot", Ty::Prim(PrimType::U32), true, true),
                make_local(
                    2,
                    "p",
                    Ty::Ptr {
                        is_mut: true,
                        elem: Box::new(Ty::Prim(PrimType::U32)),
                    },
                    false,
                    false,
                ),
                make_local(3, "err_val", Ty::Prim(PrimType::U32), false, false),
                make_local(4, "recovered", Ty::Prim(PrimType::U32), false, false),
                make_local(5, "c", color_ty.clone(), false, false),
                make_local(6, "abs_v", Ty::Prim(PrimType::I32), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    // var reg = 10u32; let slot = inout reg; slot = 20u32;
                    HirStmt::Let {
                        local: LocalId(0),
                        init: int_expr(10, PrimType::U32),
                        span: sp(),
                    },
                    HirStmt::LetInout {
                        local: LocalId(1),
                        place: HirPlace {
                            base: LocalId(0),
                            projections: vec![],
                            ty: Ty::Prim(PrimType::U32),
                            span: sp(),
                        },
                        span: sp(),
                    },
                    HirStmt::Assign {
                        place: HirPlace {
                            base: LocalId(1),
                            projections: vec![],
                            ty: Ty::Prim(PrimType::U32),
                            span: sp(),
                        },
                        op: AssignOp::Assign,
                        value: int_expr(20, PrimType::U32),
                        span: sp(),
                    },
                    // p = raw_mut(inout reg); volatile_write(p, 77); assert(volatile_read(p) == 77)
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::RawMut,
                                args: vec![HirCallArg::Inout(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![],
                                    ty: Ty::Prim(PrimType::U32),
                                    span: sp(),
                                })],
                            },
                            Ty::Ptr {
                                is_mut: true,
                                elem: Box::new(Ty::Prim(PrimType::U32)),
                            },
                        ),
                        span: sp(),
                    },
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::VolatileWrite,
                            args: vec![
                                HirCallArg::Value(local_expr(
                                    2,
                                    Ty::Ptr {
                                        is_mut: true,
                                        elem: Box::new(Ty::Prim(PrimType::U32)),
                                    },
                                )),
                                HirCallArg::Value(int_expr(77, PrimType::U32)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::VolatileRead,
                                args: vec![HirCallArg::Value(local_expr(
                                    2,
                                    Ty::Ptr {
                                        is_mut: true,
                                        elem: Box::new(Ty::Prim(PrimType::U32)),
                                    },
                                ))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(77, PrimType::U32),
                    )),
                    // try Err(5) else |err_val| err_val + 100 -> 105
                    HirStmt::Let {
                        local: LocalId(4),
                        init: expr(
                            HirExprKind::Try {
                                expr: Box::new(expr(
                                    HirExprKind::EnumLit {
                                        type_id: TypeId(1),
                                        variant_idx: 1,
                                        fields: vec![int_expr(5, PrimType::U32)],
                                    },
                                    res_ty.clone(),
                                )),
                                enum_id: TypeId(1),
                                ok_variant: 0,
                                err_variant: 1,
                                ret_enum_id: TypeId(1),
                                ret_err_variant: 1,
                                err_cleanup: vec![],
                                else_handler: Some((
                                    LocalId(3),
                                    Box::new(expr(
                                        HirExprKind::Binary {
                                            op: BinaryOp::Add,
                                            lhs: Box::new(local_expr(3, Ty::Prim(PrimType::U32))),
                                            rhs: Box::new(int_expr(100, PrimType::U32)),
                                        },
                                        Ty::Prim(PrimType::U32),
                                    )),
                                )),
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        local_expr(4, Ty::Prim(PrimType::U32)),
                        int_expr(105, PrimType::U32),
                    )),
                    // Fieldless enum match
                    HirStmt::Let {
                        local: LocalId(5),
                        init: expr(
                            HirExprKind::EnumLit {
                                type_id: TypeId(0),
                                variant_idx: 1,
                                fields: vec![],
                            },
                            color_ty.clone(),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(5, color_ty)),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(0),
                                            variant_idx: 0,
                                            bindings: vec![],
                                        },
                                        guard: None,
                                        body: int_expr(10, PrimType::U32),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(0),
                                            variant_idx: 1,
                                            bindings: vec![],
                                        },
                                        guard: None,
                                        body: int_expr(20, PrimType::U32),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(20, PrimType::U32),
                    )),
                    // @extern("C") abs(-42) == 42
                    HirStmt::Let {
                        local: LocalId(6),
                        init: expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![HirCallArg::Value(expr(
                                    HirExprKind::Unary {
                                        op: UnaryOp::Neg,
                                        expr: Box::new(int_expr(42, PrimType::I32)),
                                    },
                                    Ty::Prim(PrimType::I32),
                                ))],
                            },
                            Ty::Prim(PrimType::I32),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        local_expr(6, Ty::Prim(PrimType::I32)),
                        int_expr(42, PrimType::I32),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![
                HirTypeDef::Enum(HirEnumDef {
                    id: TypeId(0),
                    name: "Color".into(),
                    c_name: "dl_Color".into(),
                    is_linear: false,
                    is_option: false,
                    is_result: false,
                    variants: vec![
                        HirEnumVariant {
                            name: "Red".into(),
                            fields: vec![],
                            span: sp(),
                        },
                        HirEnumVariant {
                            name: "Blue".into(),
                            fields: vec![],
                            span: sp(),
                        },
                    ],
                    is_fieldless: true,
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Enum(HirEnumDef {
                    id: TypeId(1),
                    name: "Result_u32_u32".into(),
                    c_name: "dl_Result_u32_u32".into(),
                    is_linear: false,
                    is_option: false,
                    is_result: true,
                    variants: vec![
                        HirEnumVariant {
                            name: "Ok".into(),
                            fields: vec![Ty::Prim(PrimType::U32)],
                            span: sp(),
                        },
                        HirEnumVariant {
                            name: "Err".into(),
                            fields: vec![Ty::Prim(PrimType::U32)],
                            span: sp(),
                        },
                    ],
                    is_fieldless: false,
                    kind: Kind::Copy,
                    span: sp(),
                }),
            ],
            consts: vec![],
            statics: vec![],
            functions: vec![extern_abs, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        assert!(c_src.contains("extern int32_t dl_ext_0_abs(int32_t l0_x) DL_ASM_SYM(\"abs\");"));
        let (code, _, stderr) = compile_and_run(&c_src, "extern_volatile_inout");
        assert_eq!(code, 0, "stderr: {stderr}");
    }

    #[test]
    fn test_atomics_static_and_read_ptr_param() {
        // Type 0: Result[u64, u64]
        let res_u64_ty = Ty::Enum(TypeId(0));
        // Type 1: Result[bool, bool]
        let res_bool_ty = Ty::Enum(TypeId(1));
        // Type 2: SpinLock { locked: AtomicBool }
        let spinlock_ty = Ty::Struct(TypeId(2));

        // fn try_lock(self: SpinLock) -> bool (ParamMode::Read -> const dl_SpinLock*)
        let try_lock_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "try_lock".into(),
            c_name: "dl_try_lock".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "self".into(),
                mode: ParamMode::Read,
                ty: spinlock_ty.clone(),
                span: sp(),
            }],
            ret: Ty::BOOL,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "self", spinlock_ty.clone(), false, false),
                make_local(1, "cas", res_bool_ty.clone(), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    // let cas = self.locked.compare_exchange(false, true, AcqRel, Acquire);
                    HirStmt::Let {
                        local: LocalId(1),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicCompareExchange {
                                    prim: AtomicPrim::Bool,
                                    result_enum_id: TypeId(1),
                                },
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![HirProjection::Field {
                                            index: 0,
                                            name: "locked".into(),
                                            ty: Ty::Atomic(AtomicPrim::Bool),
                                        }],
                                        ty: Ty::Atomic(AtomicPrim::Bool),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(expr(HirExprKind::Bool(false), Ty::BOOL)),
                                    HirCallArg::Value(expr(HirExprKind::Bool(true), Ty::BOOL)),
                                    HirCallArg::Value(int_expr(3, PrimType::U32)),
                                    HirCallArg::Value(int_expr(1, PrimType::U32)),
                                ],
                            },
                            res_bool_ty.clone(),
                        ),
                        span: sp(),
                    },
                    HirStmt::Return {
                        value: Some(expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(1, res_bool_ty.clone())),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(1),
                                            variant_idx: 0,
                                            bindings: vec![HirPattern::Wildcard],
                                        },
                                        guard: None,
                                        body: expr(HirExprKind::Bool(true), Ty::BOOL),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(1),
                                            variant_idx: 1,
                                            bindings: vec![HirPattern::Wildcard],
                                        },
                                        guard: None,
                                        body: expr(HirExprKind::Bool(false), Ty::BOOL),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::BOOL,
                        )),
                        cleanup: vec![],
                        span: sp(),
                    },
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let main_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "a", Ty::Atomic(AtomicPrim::U64), true, false),
                make_local(1, "prev", Ty::Prim(PrimType::U64), false, false),
                make_local(2, "cas1", res_u64_ty.clone(), false, false),
                make_local(3, "cas2", res_u64_ty.clone(), false, false),
                make_local(4, "lock", spinlock_ty.clone(), true, false),
                make_local(5, "u32_a", Ty::Atomic(AtomicPrim::U32), true, false),
                make_local(6, "usz_a", Ty::Atomic(AtomicPrim::Usize), true, false),
                make_local(7, "v1", Ty::Prim(PrimType::U64), false, false),
                make_local(8, "v2", Ty::Prim(PrimType::U64), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    // let a = AtomicU64::new(100)
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicNew(AtomicPrim::U64),
                                args: vec![HirCallArg::Value(int_expr(100, PrimType::U64))],
                            },
                            Ty::Atomic(AtomicPrim::U64),
                        ),
                        span: sp(),
                    },
                    // prev = a.fetch_add(23, SeqCst) -> 100, a becomes 123
                    HirStmt::Let {
                        local: LocalId(1),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicFetchAdd(AtomicPrim::U64),
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U64),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(23, PrimType::U64)),
                                    HirCallArg::Value(int_expr(4, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        local_expr(1, Ty::Prim(PrimType::U64)),
                        int_expr(100, PrimType::U64),
                    )),
                    // a.fetch_sub(3, Relaxed) -> 123, a becomes 120
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicFetchSub(AtomicPrim::U64),
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U64),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(3, PrimType::U64)),
                                    HirCallArg::Value(int_expr(0, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(123, PrimType::U64),
                    )),
                    // a.swap(200, AcqRel) -> 120
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicSwap(AtomicPrim::U64),
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U64),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(200, PrimType::U64)),
                                    HirCallArg::Value(int_expr(3, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(120, PrimType::U64),
                    )),
                    // a.store(42, Release)
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicStore(AtomicPrim::U64),
                            args: vec![
                                HirCallArg::ReadPlace(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![],
                                    ty: Ty::Atomic(AtomicPrim::U64),
                                    span: sp(),
                                }),
                                HirCallArg::Value(int_expr(42, PrimType::U64)),
                                HirCallArg::Value(int_expr(2, PrimType::U32)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    // fence(SeqCst)
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicFence,
                            args: vec![HirCallArg::Value(int_expr(4, PrimType::U32))],
                        },
                        Ty::UNIT,
                    )),
                    // a.load(Acquire) == 42
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicLoad(AtomicPrim::U64),
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U64),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(1, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(42, PrimType::U64),
                    )),
                    // CAS success: 42 -> 99 => Ok(42)
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicCompareExchange {
                                    prim: AtomicPrim::U64,
                                    result_enum_id: TypeId(0),
                                },
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U64),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(42, PrimType::U64)),
                                    HirCallArg::Value(int_expr(99, PrimType::U64)),
                                    HirCallArg::Value(int_expr(4, PrimType::U32)),
                                    HirCallArg::Value(int_expr(1, PrimType::U32)),
                                ],
                            },
                            res_u64_ty.clone(),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(2, res_u64_ty.clone())),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(0),
                                            variant_idx: 0,
                                            bindings: vec![HirPattern::Bind(LocalId(7))],
                                        },
                                        guard: None,
                                        body: local_expr(7, Ty::Prim(PrimType::U64)),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Wildcard,
                                        guard: None,
                                        body: int_expr(0, PrimType::U64),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(42, PrimType::U64),
                    )),
                    // CAS failure: expected 42 (actual is 99) -> Err(99)
                    HirStmt::Let {
                        local: LocalId(3),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicCompareExchange {
                                    prim: AtomicPrim::U64,
                                    result_enum_id: TypeId(0),
                                },
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U64),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(42, PrimType::U64)),
                                    HirCallArg::Value(int_expr(123, PrimType::U64)),
                                    HirCallArg::Value(int_expr(4, PrimType::U32)),
                                    HirCallArg::Value(int_expr(1, PrimType::U32)),
                                ],
                            },
                            res_u64_ty.clone(),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(3, res_u64_ty.clone())),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Variant {
                                            type_id: TypeId(0),
                                            variant_idx: 1,
                                            bindings: vec![HirPattern::Bind(LocalId(8))],
                                        },
                                        guard: None,
                                        body: local_expr(8, Ty::Prim(PrimType::U64)),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Wildcard,
                                        guard: None,
                                        body: int_expr(0, PrimType::U64),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(99, PrimType::U64),
                    )),
                    // Static AtomicU64 via StaticRef: initial 10, fetch_add(5) -> 10, load -> 15
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicFetchAdd(AtomicPrim::U64),
                                args: vec![
                                    HirCallArg::StaticRef(StaticId(0)),
                                    HirCallArg::Value(int_expr(5, PrimType::U64)),
                                    HirCallArg::Value(int_expr(4, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(10, PrimType::U64),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicLoad(AtomicPrim::U64),
                                args: vec![
                                    HirCallArg::StaticRef(StaticId(0)),
                                    HirCallArg::Value(int_expr(1, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(15, PrimType::U64),
                    )),
                    // SpinLock passed by ReadPlace -> const dl_SpinLock*
                    HirStmt::Let {
                        local: LocalId(4),
                        init: expr(
                            HirExprKind::StructLit {
                                type_id: TypeId(2),
                                fields: vec![(
                                    0,
                                    expr(
                                        HirExprKind::Intrinsic {
                                            op: HirIntrinsic::AtomicNew(AtomicPrim::Bool),
                                            args: vec![HirCallArg::Value(expr(
                                                HirExprKind::Bool(false),
                                                Ty::BOOL,
                                            ))],
                                        },
                                        Ty::Atomic(AtomicPrim::Bool),
                                    ),
                                )],
                            },
                            spinlock_ty.clone(),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![HirCallArg::ReadPlace(HirPlace {
                                    base: LocalId(4),
                                    projections: vec![],
                                    ty: spinlock_ty.clone(),
                                    span: sp(),
                                })],
                            },
                            Ty::BOOL,
                        ),
                        expr(HirExprKind::Bool(true), Ty::BOOL),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![HirCallArg::ReadPlace(HirPlace {
                                    base: LocalId(4),
                                    projections: vec![],
                                    ty: spinlock_ty.clone(),
                                    span: sp(),
                                })],
                            },
                            Ty::BOOL,
                        ),
                        expr(HirExprKind::Bool(false), Ty::BOOL),
                    )),
                    // AtomicU32 & AtomicUsize smoke check
                    HirStmt::Let {
                        local: LocalId(5),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicNew(AtomicPrim::U32),
                                args: vec![HirCallArg::Value(int_expr(7, PrimType::U32))],
                            },
                            Ty::Atomic(AtomicPrim::U32),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicLoad(AtomicPrim::U32),
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(5),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::U32),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(0, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(7, PrimType::U32),
                    )),
                    HirStmt::Let {
                        local: LocalId(6),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicNew(AtomicPrim::Usize),
                                args: vec![HirCallArg::Value(int_expr(11, PrimType::Usize))],
                            },
                            Ty::Atomic(AtomicPrim::Usize),
                        ),
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AtomicFetchAdd(AtomicPrim::Usize),
                                args: vec![
                                    HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(6),
                                        projections: vec![],
                                        ty: Ty::Atomic(AtomicPrim::Usize),
                                        span: sp(),
                                    }),
                                    HirCallArg::Value(int_expr(4, PrimType::Usize)),
                                    HirCallArg::Value(int_expr(4, PrimType::U32)),
                                ],
                            },
                            Ty::Prim(PrimType::Usize),
                        ),
                        int_expr(11, PrimType::Usize),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![
                HirTypeDef::Enum(HirEnumDef {
                    id: TypeId(0),
                    name: "Result".into(),
                    c_name: "dl_Result_u64_u64".into(),
                    is_linear: false,
                    is_option: false,
                    is_result: true,
                    variants: vec![
                        HirEnumVariant {
                            name: "Ok".into(),
                            fields: vec![Ty::Prim(PrimType::U64)],
                            span: sp(),
                        },
                        HirEnumVariant {
                            name: "Err".into(),
                            fields: vec![Ty::Prim(PrimType::U64)],
                            span: sp(),
                        },
                    ],
                    is_fieldless: false,
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Enum(HirEnumDef {
                    id: TypeId(1),
                    name: "Result".into(),
                    c_name: "dl_Result_bool_bool".into(),
                    is_linear: false,
                    is_option: false,
                    is_result: true,
                    variants: vec![
                        HirEnumVariant {
                            name: "Ok".into(),
                            fields: vec![Ty::BOOL],
                            span: sp(),
                        },
                        HirEnumVariant {
                            name: "Err".into(),
                            fields: vec![Ty::BOOL],
                            span: sp(),
                        },
                    ],
                    is_fieldless: false,
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(2),
                    name: "SpinLock".into(),
                    c_name: "dl_SpinLock".into(),
                    is_linear: false,
                    repr_c: false,
                    packed: false,
                    align: None,
                    fields: vec![HirStructField {
                        is_pub: true,
                        offset: None,
                        name: "locked".into(),
                        ty: Ty::Atomic(AtomicPrim::Bool),
                        span: sp(),
                    }],
                    kind: Kind::Affine,
                    span: sp(),
                }),
            ],
            consts: vec![],
            statics: vec![HirStaticDef {
                id: StaticId(0),
                module_name: "main".into(),
                name: "COUNTER".into(),
                c_name: "dl_COUNTER".into(),
                ty: Ty::Atomic(AtomicPrim::U64),
                init: Some(HirConstVal::Uint(10)),
                is_extern: false,
                section: None,
                span: sp(),
            }],
            functions: vec![try_lock_fn, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        assert!(c_src.contains("#include <stdatomic.h>"));
        assert!(c_src.contains("const dl_SpinLock* l0_self"));
        assert!(c_src.contains("l0_self->locked"));
        let (code, _, stderr) = compile_and_run(&c_src, "atomics_static_read_ptr");
        assert_eq!(code, 0, "stderr: {stderr}");

        let fs_src = emit_c23(
            &prog,
            &SourceMap::new(),
            &EmitOptions {
                freestanding: true,
                ..Default::default()
            },
        );
        compile_freestanding_obj(&fs_src, "atomics_freestanding");
    }

    #[test]
    fn test_bitops_and_endianness_intrinsics() {
        let buf_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U8)),
            len: 16,
        };
        let mut_slice_ty = Ty::MutSlice(Box::new(Ty::Prim(PrimType::U8)));

        let main_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "buf", buf_ty.clone(), true, false),
                make_local(1, "ms", mut_slice_ty.clone(), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    // TrailingZeros(0) -> bitwidth (zero UB!)
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::TrailingZeros,
                                args: vec![HirCallArg::Value(int_expr(0, PrimType::U8))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(8, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::TrailingZeros,
                                args: vec![HirCallArg::Value(int_expr(0, PrimType::U32))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(32, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::TrailingZeros,
                                args: vec![HirCallArg::Value(int_expr(0, PrimType::U64))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(64, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::TrailingZeros,
                                args: vec![HirCallArg::Value(int_expr(0x10, PrimType::U32))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(4, PrimType::U32),
                    )),
                    // LeadingZeros(0) -> bitwidth, LeadingZeros(1u8) -> 7, LeadingZeros(0x80u8) -> 0
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::LeadingZeros,
                                args: vec![HirCallArg::Value(int_expr(0, PrimType::U8))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(8, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::LeadingZeros,
                                args: vec![HirCallArg::Value(int_expr(0, PrimType::U64))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(64, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::LeadingZeros,
                                args: vec![HirCallArg::Value(int_expr(1, PrimType::U8))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(7, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::LeadingZeros,
                                args: vec![HirCallArg::Value(int_expr(0x80, PrimType::U8))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(0, PrimType::U32),
                    )),
                    // CountOnes (including signed -1i8 == 8 ones)
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::CountOnes,
                                args: vec![HirCallArg::Value(int_expr(0xF0F0, PrimType::U16))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(8, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::CountOnes,
                                args: vec![HirCallArg::Value(expr(
                                    HirExprKind::Unary {
                                        op: UnaryOp::Neg,
                                        expr: Box::new(int_expr(1, PrimType::I8)),
                                    },
                                    Ty::Prim(PrimType::I8),
                                ))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(8, PrimType::U32),
                    )),
                    // ByteSwap u16, u32, u64
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::ByteSwap,
                                args: vec![HirCallArg::Value(int_expr(0x1234, PrimType::U16))],
                            },
                            Ty::Prim(PrimType::U16),
                        ),
                        int_expr(0x3412, PrimType::U16),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::ByteSwap,
                                args: vec![HirCallArg::Value(int_expr(0x1234_5678, PrimType::U32))],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(0x7856_3412, PrimType::U32),
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::ByteSwap,
                                args: vec![HirCallArg::Value(int_expr(
                                    0x0102_0304_0506_0708,
                                    PrimType::U64,
                                ))],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(0x0807_0605_0403_0201, PrimType::U64),
                    )),
                    // Unaligned little-endian write & read via slice
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(
                            HirExprKind::ArrayRepeat {
                                value: Box::new(int_expr(0, PrimType::U8)),
                                count: 16,
                            },
                            buf_ty.clone(),
                        ),
                        span: sp(),
                    },
                    HirStmt::Let {
                        local: LocalId(1),
                        init: expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AsMutSlice,
                                args: vec![HirCallArg::Inout(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![],
                                    ty: buf_ty.clone(),
                                    span: sp(),
                                })],
                            },
                            mut_slice_ty.clone(),
                        ),
                        span: sp(),
                    },
                    // WriteU16Le at offset 1 (unaligned!)
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::WriteU16Le,
                            args: vec![
                                HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                HirCallArg::Value(int_expr(1, PrimType::Usize)),
                                HirCallArg::Value(int_expr(0xBEEF, PrimType::U16)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::ReadU16Le,
                                args: vec![
                                    HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                    HirCallArg::Value(int_expr(1, PrimType::Usize)),
                                ],
                            },
                            Ty::Prim(PrimType::U16),
                        ),
                        int_expr(0xBEEF, PrimType::U16),
                    )),
                    // WriteU32Le at offset 3 (unaligned!)
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::WriteU32Le,
                            args: vec![
                                HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                HirCallArg::Value(int_expr(3, PrimType::Usize)),
                                HirCallArg::Value(int_expr(0xDEAD_BEEF, PrimType::U32)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::ReadU32Le,
                                args: vec![
                                    HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                    HirCallArg::Value(int_expr(3, PrimType::Usize)),
                                ],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        int_expr(0xDEAD_BEEF, PrimType::U32),
                    )),
                    // WriteU64Le at offset 7 (unaligned!)
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::WriteU64Le,
                            args: vec![
                                HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                HirCallArg::Value(int_expr(7, PrimType::Usize)),
                                HirCallArg::Value(int_expr(0x0123_4567_89AB_CDEF, PrimType::U64)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::ReadU64Le,
                                args: vec![
                                    HirCallArg::Value(local_expr(1, mut_slice_ty.clone())),
                                    HirCallArg::Value(int_expr(7, PrimType::Usize)),
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(0x0123_4567_89AB_CDEF, PrimType::U64),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "bitops_endianness");
        assert_eq!(code, 0, "stderr: {stderr}");

        let fs_src = emit_c23(
            &prog,
            &SourceMap::new(),
            &EmitOptions {
                freestanding: true,
                ..Default::default()
            },
        );
        compile_freestanding_obj(&fs_src, "bitops_endianness_fs");
    }

    #[test]
    fn test_endian_read_oob_traps() {
        let buf_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U8)),
            len: 4,
        };
        let main_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "buf", buf_ty.clone(), false, false)],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(
                            HirExprKind::ArrayRepeat {
                                value: Box::new(int_expr(0, PrimType::U8)),
                                count: 4,
                            },
                            buf_ty.clone(),
                        ),
                        span: sp(),
                    },
                    // Offset usize::MAX must trap cleanly without overflow wrap-around!
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::ReadU16Le,
                            args: vec![
                                HirCallArg::Value(local_expr(0, buf_ty)),
                                HirCallArg::Value(int_expr(u64::MAX as u128, PrimType::Usize)),
                            ],
                        },
                        Ty::Prim(PrimType::U16),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_src, "endian_oob");
        assert_ne!(code, 0, "expected trap on OOB endian read");
        assert!(stderr.contains("out of bounds"), "stderr: {stderr}");
    }

    #[test]
    fn test_inline_asm_and_sections() {
        let boot_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "boot_helper".into(),
            c_name: "dl_boot_helper".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: Some(".text.boot".into()),
            params: vec![],
            ret: Ty::Prim(PrimType::U32),
            caps: CapSet::single(Cap::Asm),
            trusted_caps: CapSet::single(Cap::Asm),
            locals: vec![],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Asm {
                        template: "nop".into(),
                        inputs: vec![],
                        outputs: vec![],
                        clobbers: vec![],
                        span: sp(),
                    },
                    HirStmt::Return {
                        value: Some(expr(HirExprKind::Static(StaticId(0)), Ty::Prim(PrimType::U32))),
                        cleanup: vec![],
                        span: sp(),
                    },
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let main_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::single(Cap::Asm),
            trusted_caps: CapSet::single(Cap::Asm),
            locals: vec![make_local(0, "x", Ty::Prim(PrimType::U32), false, false)],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![],
                            },
                            Ty::Prim(PrimType::U32),
                        ),
                        span: sp(),
                    },
                    HirStmt::Asm {
                        template: "".into(),
                        inputs: vec![local_expr(0, Ty::Prim(PrimType::U32))],
                        outputs: vec![],
                        clobbers: vec!["memory".into()],
                        span: sp(),
                    },
                    assert_stmt(eq_expr(
                        local_expr(0, Ty::Prim(PrimType::U32)),
                        int_expr(77, PrimType::U32),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![HirStaticDef {
                id: StaticId(0),
                module_name: "main".into(),
                name: "BOOT_MAGIC".into(),
                c_name: "dl_BOOT_MAGIC".into(),
                ty: Ty::Prim(PrimType::U32),
                init: Some(HirConstVal::Uint(77)),
                is_extern: false,
                section: Some(".data.boot".into()),
                span: sp(),
            }],
            functions: vec![boot_fn, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        assert!(c_src.contains("__attribute__((section(\".text.boot\")))"));
        assert!(c_src.contains("__attribute__((section(\".data.boot\")))"));
        assert!(c_src.contains("__asm__ volatile(\"nop\");"));
        let (code, _, stderr) = compile_and_run(&c_src, "inline_asm_sections");
        assert_eq!(code, 0, "stderr: {stderr}");

        let fs_src = emit_c23(
            &prog,
            &SourceMap::new(),
            &EmitOptions {
                freestanding: true,
                ..Default::default()
            },
        );
        compile_freestanding_obj(&fs_src, "inline_asm_sections_fs");
    }

    #[test]
    fn test_emit_c_header_and_compile_consumer() {
        // Type 0: Packet (depends on Type 1 Header and Type 2 Status)
        // Type 1: Header
        // Type 2: Status (fieldless enum)
        // Type 3: InternalOnly (not referenced by any @export("C") fn!)
        let packet_ty = Ty::Struct(TypeId(0));
        let header_ty = Ty::Struct(TypeId(1));
        let status_ty = Ty::Enum(TypeId(2));

        let export_make = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "make_packet".into(),
            c_name: "make_packet".into(),
            is_extern: false,
            is_export: true,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "id".into(),
                mode: ParamMode::Read,
                ty: Ty::Prim(PrimType::U32),
                span: sp(),
            }],
            ret: packet_ty.clone(),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "id", Ty::Prim(PrimType::U32), false, false)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::StructLit {
                            type_id: TypeId(0),
                            fields: vec![
                                (
                                    0,
                                    expr(
                                        HirExprKind::StructLit {
                                            type_id: TypeId(1),
                                            fields: vec![(
                                                0,
                                                local_expr(0, Ty::Prim(PrimType::U32)),
                                            )],
                                        },
                                        header_ty.clone(),
                                    ),
                                ),
                                (
                                    1,
                                    expr(
                                        HirExprKind::EnumLit {
                                            type_id: TypeId(2),
                                            variant_idx: 1,
                                            fields: vec![],
                                        },
                                        status_ty.clone(),
                                    ),
                                ),
                            ],
                        },
                        packet_ty.clone(),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let export_bump = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "bump_packet".into(),
            c_name: "bump_packet".into(),
            is_extern: false,
            is_export: true,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "pkt".into(),
                mode: ParamMode::Inout,
                ty: packet_ty.clone(),
                span: sp(),
            }],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "pkt", packet_ty.clone(), true, true)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Assign {
                    place: HirPlace {
                        base: LocalId(0),
                        projections: vec![
                            HirProjection::Field {
                                index: 0,
                                name: "hdr".into(),
                                ty: header_ty.clone(),
                            },
                            HirProjection::Field {
                                index: 0,
                                name: "id".into(),
                                ty: Ty::Prim(PrimType::U32),
                            },
                        ],
                        ty: Ty::Prim(PrimType::U32),
                        span: sp(),
                    },
                    op: AssignOp::AddAssign,
                    value: int_expr(10, PrimType::U32),
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(0),
                    name: "Packet".into(),
                    c_name: "Packet".into(),
                    is_linear: false,
                    repr_c: true,
                    packed: false,
                    align: None,
                    fields: vec![
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "hdr".into(),
                            ty: header_ty,
                            span: sp(),
                        },
                        HirStructField {
                            is_pub: true,
                            offset: None,
                            name: "status".into(),
                            ty: status_ty,
                            span: sp(),
                        },
                    ],
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(1),
                    name: "Header".into(),
                    c_name: "Header".into(),
                    is_linear: false,
                    repr_c: true,
                    packed: false,
                    align: None,
                    fields: vec![HirStructField {
                        is_pub: true,
                        offset: None,
                        name: "id".into(),
                        ty: Ty::Prim(PrimType::U32),
                        span: sp(),
                    }],
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Enum(HirEnumDef {
                    id: TypeId(2),
                    name: "Status".into(),
                    c_name: "Status".into(),
                    is_linear: false,
                    is_option: false,
                    is_result: false,
                    variants: vec![
                        HirEnumVariant {
                            name: "Idle".into(),
                            fields: vec![],
                            span: sp(),
                        },
                        HirEnumVariant {
                            name: "Ready".into(),
                            fields: vec![],
                            span: sp(),
                        },
                    ],
                    is_fieldless: true,
                    kind: Kind::Copy,
                    span: sp(),
                }),
                HirTypeDef::Struct(HirStructDef {
                    module_name: "main".into(),
                    is_scoped_guard: false,
                    is_dyn_interface: false,
                    is_opaque: false,
                    id: TypeId(3),
                    name: "InternalOnly".into(),
                    c_name: "dl_InternalOnly".into(),
                    is_linear: false,
                    repr_c: false,
                    packed: false,
                    align: None,
                    fields: vec![HirStructField {
                        is_pub: true,
                        offset: None,
                        name: "secret".into(),
                        ty: Ty::Prim(PrimType::U64),
                        span: sp(),
                    }],
                    kind: Kind::Copy,
                    span: sp(),
                }),
            ],
            consts: vec![],
            statics: vec![],
            functions: vec![export_make, export_bump],
        };

        let header = emit_c_header(&prog);
        assert!(header.contains("#pragma once"));
        assert!(header.contains("#include <stdint.h>"));
        assert!(header.contains("#include <stddef.h>"));
        assert!(header.contains("#include <stdbool.h>"));
        assert!(header.contains("extern Packet make_packet(uint32_t id);"));
        assert!(header.contains("extern void bump_packet(Packet* pkt);"));
        assert!(!header.contains("InternalOnly"));
        // Topological order: Header definition must precede Packet definition.
        let hdr_pos = header.find("struct Header {").expect("Header def");
        let pkt_pos = header.find("struct Packet {").expect("Packet def");
        assert!(hdr_pos < pkt_pos, "Header must be defined before Packet:\n{header}");

        // Compile & link a C23 consumer that #includes the generated header!
        let lib_c = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let consumer_c = r#"
#include "derp_lib.h"
#include <assert.h>

int main(void) {
    Packet p = make_packet(32U);
    assert(p.hdr.id == 32U);
    assert(p.status == 1U);
    bump_packet(&p);
    assert(p.hdr.id == 42U);
    return 0;
}
"#;
        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "derp_c23_hdr_{}_{}",
            std::process::id(),
            id
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let h_path = dir.join("derp_lib.h");
        let lib_path = dir.join("derp_lib.c");
        let main_path = dir.join("consumer.c");
        let bin_path = dir.join("consumer_bin");
        std::fs::write(&h_path, &header).expect("write header");
        std::fs::write(&lib_path, &lib_c).expect("write lib.c");
        std::fs::write(&main_path, consumer_c).expect("write consumer.c");

        let compile = Command::new("clang")
            .args([
                "-std=c23",
                "-Wall",
                "-Wextra",
                "-Werror",
                "-Wno-unused-parameter",
                "-Wno-unused-variable",
                "-Wno-unused-function",
                "-fno-strict-aliasing",
                "-fwrapv",
                "-fsanitize=address,undefined",
            ])
            .arg("-I")
            .arg(&dir)
            .arg(&lib_path)
            .arg(&main_path)
            .arg("-o")
            .arg(&bin_path)
            .output()
            .expect("invoke clang");

        if !compile.status.success() {
            let stderr = String::from_utf8_lossy(&compile.stderr);
            let _ = std::fs::remove_dir_all(&dir);
            panic!(
                "clang header consumer failed:\n--- STDERR ---\n{stderr}\n--- HEADER ---\n{header}\n--- LIB ---\n{lib_c}"
            );
        }

        let run = Command::new(&bin_path).output().expect("run consumer");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            run.status.success(),
            "consumer failed: {}",
            String::from_utf8_lossy(&run.stderr)
        );
    }

    #[test]
    fn test_zero_length_array_index_compiles_and_traps() {
        let zla_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U64)),
            len: 0,
        };

        // Program 1: [u64; 0] ArrayRepeat, equality, and guarded index (branch not taken -> exits 0).
        let prog_guarded = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "a", zla_ty.clone(), false, false),
                    make_local(1, "b", zla_ty.clone(), false, false),
                    make_local(2, "x", Ty::Prim(PrimType::U64), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(HirExprKind::ArrayLit(vec![]), zla_ty.clone()),
                            span: sp(),
                        },
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::ArrayRepeat {
                                    value: Box::new(int_expr(99, PrimType::U64)),
                                    count: 0,
                                },
                                zla_ty.clone(),
                            ),
                            span: sp(),
                        },
                        assert_stmt(eq_expr(
                            local_expr(0, zla_ty.clone()),
                            local_expr(1, zla_ty.clone()),
                        )),
                        HirStmt::If {
                            cond: expr(HirExprKind::Bool(false), Ty::BOOL),
                            then_block: HirBlock {
                                stmts: vec![HirStmt::Let {
                                    local: LocalId(2),
                                    init: expr(
                                        HirExprKind::PlaceRead(HirPlace {
                                            base: LocalId(0),
                                            projections: vec![HirProjection::Index {
                                                index: Box::new(int_expr(0, PrimType::Usize)),
                                                elem_ty: Ty::Prim(PrimType::U64),
                                            }],
                                            ty: Ty::Prim(PrimType::U64),
                                            span: sp(),
                                        }),
                                        Ty::Prim(PrimType::U64),
                                    ),
                                    span: sp(),
                                }],
                                exit_cleanup: vec![],
                                span: sp(),
                            },
                            else_block: None,
                            span: sp(),
                        },
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_guarded = emit_c23(&prog_guarded, &SourceMap::new(), &EmitOptions::default());
        assert!(
            !c_guarded.contains(".data["),
            "zero-length array indexing must not reference .data:\n{c_guarded}"
        );
        let (code, _, stderr) = compile_and_run(&c_guarded, "zla_guarded");
        assert_eq!(code, 0, "guarded zla test failed: {stderr}");

        // Program 2: actually indexing [u64; 0] at runtime traps with index out of bounds.
        let prog_trap = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "a", zla_ty.clone(), false, false),
                    make_local(1, "x", Ty::Prim(PrimType::U64), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(HirExprKind::ArrayLit(vec![]), zla_ty),
                            span: sp(),
                        },
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::PlaceRead(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![HirProjection::Index {
                                        index: Box::new(int_expr(0, PrimType::Usize)),
                                        elem_ty: Ty::Prim(PrimType::U64),
                                    }],
                                    ty: Ty::Prim(PrimType::U64),
                                    span: sp(),
                                }),
                                Ty::Prim(PrimType::U64),
                            ),
                            span: sp(),
                        },
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_trap = emit_c23(&prog_trap, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_trap, "zla_trap");
        assert_ne!(code, 0, "expected non-zero trap exit on [u64; 0] index");
        assert!(
            stderr.contains("index out of bounds"),
            "expected bounds trap message, got: {stderr}"
        );
    }

    #[test]
    fn test_large_struct_read_param_const_ptr_and_export_abi() {
        let buf_arr_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U64)),
            len: 256,
        };
        let big_ty = Ty::Struct(TypeId(0));
        let wrap_ty = Ty::Struct(TypeId(1));
        let fn_ptr_ty = Ty::FnPtr {
            params: vec![(ParamMode::Read, big_ty.clone())],
            ret: Box::new(Ty::Prim(PrimType::U64)),
            caps: CapSet::EMPTY,
            lock_level: None,
        };

        let big_def = HirTypeDef::Struct(HirStructDef {
            module_name: "main".into(),
            is_scoped_guard: false,
            is_dyn_interface: false,
                    is_opaque: false,
            id: TypeId(0),
            name: "BigBuf".into(),
            c_name: "dl_BigBuf".into(),
            is_linear: false,
            repr_c: true,
            packed: false,
            align: None,
            fields: vec![
                HirStructField {
                    is_pub: true,
                    offset: None,
                    name: "data".into(),
                    ty: buf_arr_ty.clone(),
                    span: sp(),
                },
                HirStructField {
                    is_pub: true,
                    offset: None,
                    name: "tag".into(),
                    ty: Ty::Prim(PrimType::U64),
                    span: sp(),
                },
            ],
            kind: Kind::Copy,
            span: sp(),
        });
        let wrap_def = HirTypeDef::Struct(HirStructDef {
            module_name: "main".into(),
            is_scoped_guard: false,
            is_dyn_interface: false,
                    is_opaque: false,
            id: TypeId(1),
            name: "Wrap".into(),
            c_name: "dl_Wrap".into(),
            is_linear: false,
            repr_c: false,
            packed: false,
            align: None,
            fields: vec![HirStructField {
                is_pub: true,
                offset: None,
                name: "inner".into(),
                ty: big_ty.clone(),
                span: sp(),
            }],
            kind: Kind::Copy,
            span: sp(),
        });

        // FnId(0): internal fn sum_tag(b: BigBuf) -> u64  [ParamMode::Read -> const dl_BigBuf*]
        let sum_tag_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "sum_tag".into(),
            c_name: "dl_sum_tag".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "b".into(),
                mode: ParamMode::Read,
                ty: big_ty.clone(),
                span: sp(),
            }],
            ret: Ty::Prim(PrimType::U64),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "b", big_ty.clone(), false, false)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::Binary {
                            op: BinaryOp::Add,
                            lhs: Box::new(expr(
                                HirExprKind::PlaceRead(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![HirProjection::Field {
                                        name: "tag".into(),
                                        index: 1,
                                        ty: Ty::Prim(PrimType::U64),
                                    }],
                                    ty: Ty::Prim(PrimType::U64),
                                    span: sp(),
                                }),
                                Ty::Prim(PrimType::U64),
                            )),
                            rhs: Box::new(expr(
                                HirExprKind::PlaceRead(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![
                                        HirProjection::Field {
                                            name: "data".into(),
                                            index: 0,
                                            ty: buf_arr_ty.clone(),
                                        },
                                        HirProjection::Index {
                                            index: Box::new(int_expr(7, PrimType::Usize)),
                                            elem_ty: Ty::Prim(PrimType::U64),
                                        },
                                    ],
                                    ty: Ty::Prim(PrimType::U64),
                                    span: sp(),
                                }),
                                Ty::Prim(PrimType::U64),
                            )),
                        },
                        Ty::Prim(PrimType::U64),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        // FnId(1): internal fn forward_big(b: BigBuf) -> u64 (forwards ptr param directly -> zero copy!)
        let forward_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "forward_big".into(),
            c_name: "dl_forward_big".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "b".into(),
                mode: ParamMode::Read,
                ty: big_ty.clone(),
                span: sp(),
            }],
            ret: Ty::Prim(PrimType::U64),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "b", big_ty.clone(), false, false)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::Call {
                            callee: FnId(0),
                            args: vec![HirCallArg::Value(local_expr(0, big_ty.clone()))],
                        },
                        Ty::Prim(PrimType::U64),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        // FnId(2): @export("C") fn c_abi_tag(b: BigBuf) -> u64 (must remain by-value C ABI!)
        let export_fn = HirFnDef {
            id: FnId(2),
            module_name: "main".into(),
            name: "c_abi_tag".into(),
            c_name: "c_abi_tag".into(),
            is_extern: false,
            is_export: true,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "b".into(),
                mode: ParamMode::Read,
                ty: big_ty.clone(),
                span: sp(),
            }],
            ret: Ty::Prim(PrimType::U64),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "b", big_ty.clone(), false, false)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::PlaceRead(HirPlace {
                            base: LocalId(0),
                            projections: vec![HirProjection::Field {
                                name: "tag".into(),
                                index: 1,
                                ty: Ty::Prim(PrimType::U64),
                            }],
                            ty: Ty::Prim(PrimType::U64),
                            span: sp(),
                        }),
                        Ty::Prim(PrimType::U64),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let make_big_lit = |elem_val: u128, tag_val: u128| {
            expr(
                HirExprKind::StructLit {
                    type_id: TypeId(0),
                    fields: vec![
                        (
                            0,
                            expr(
                                HirExprKind::ArrayRepeat {
                                    value: Box::new(int_expr(elem_val, PrimType::U64)),
                                    count: 256,
                                },
                                buf_arr_ty.clone(),
                            ),
                        ),
                        (1, int_expr(tag_val, PrimType::U64)),
                    ],
                },
                big_ty.clone(),
            )
        };

        // FnId(3): main tests direct local call, forwarded call, PlaceRead call, rvalue call,
        // indirect FnPtr call, and @export("C") by-value call.
        let main_fn = HirFnDef {
            id: FnId(3),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "buf", big_ty.clone(), false, false),
                make_local(1, "wrap", wrap_ty.clone(), false, false),
                make_local(2, "fp", fn_ptr_ty.clone(), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: make_big_lit(10, 32),
                        span: sp(),
                    },
                    HirStmt::Let {
                        local: LocalId(1),
                        init: expr(
                            HirExprKind::StructLit {
                                type_id: TypeId(1),
                                fields: vec![(0, make_big_lit(5, 100))],
                            },
                            wrap_ty.clone(),
                        ),
                        span: sp(),
                    },
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(HirExprKind::FnRef(FnId(0)), fn_ptr_ty.clone()),
                        span: sp(),
                    },
                    // Direct call with local: 32 + 10 = 42
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Call {
                                callee: FnId(1),
                                args: vec![HirCallArg::Value(local_expr(0, big_ty.clone()))],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(42, PrimType::U64),
                    )),
                    // Call with PlaceRead (wrap.inner): 100 + 5 = 105
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![HirCallArg::Value(expr(
                                    HirExprKind::PlaceRead(HirPlace {
                                        base: LocalId(1),
                                        projections: vec![HirProjection::Field {
                                            name: "inner".into(),
                                            index: 0,
                                            ty: big_ty.clone(),
                                        }],
                                        ty: big_ty.clone(),
                                        span: sp(),
                                    }),
                                    big_ty.clone(),
                                ))],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(105, PrimType::U64),
                    )),
                    // Call with rvalue StructLit: 7 + 3 = 10
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![HirCallArg::Value(make_big_lit(3, 7))],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(10, PrimType::U64),
                    )),
                    // Indirect FnPtr call with local: 32 + 10 = 42
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::CallIndirect {
                                callee: Box::new(local_expr(2, fn_ptr_ty.clone())),
                                args: vec![HirCallArg::Value(local_expr(0, big_ty.clone()))],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(42, PrimType::U64),
                    )),
                    // @export("C") by-value call: tag == 32
                    assert_stmt(eq_expr(
                        expr(
                            HirExprKind::Call {
                                callee: FnId(2),
                                args: vec![HirCallArg::Value(local_expr(0, big_ty.clone()))],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        int_expr(32, PrimType::U64),
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![big_def, wrap_def],
            consts: vec![],
            statics: vec![],
            functions: vec![sum_tag_fn, forward_fn, export_fn, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        assert!(
            c_src.contains("static uint64_t dl_sum_tag(const dl_BigBuf* restrict l0_b)"),
            "expected internal fn to take const dl_BigBuf* restrict:\n{c_src}"
        );
        assert!(
            c_src.contains("dl_sum_tag(l0_b)"),
            "expected zero-copy pointer forwarding in dl_forward_big:\n{c_src}"
        );
        assert!(
            c_src.contains("uint64_t c_abi_tag(dl_BigBuf l0_b)"),
            "expected @export(\"C\") fn to preserve by-value C ABI:\n{c_src}"
        );
        assert!(
            c_src.contains("typedef uint64_t (*dl_fn_0)(const dl_BigBuf*);"),
            "expected FnPtr typedef to use const dl_BigBuf*:\n{c_src}"
        );

        let (code, _, stderr) = compile_and_run(&c_src, "large_struct_read_ptr");
        assert_eq!(code, 0, "large struct read-ptr test failed: {stderr}");
    }

    #[test]
    fn test_tuples_return_proj_match_eq_and_assert_eq() {
        let pair_ty = Ty::Tuple(vec![Ty::Prim(PrimType::I32), Ty::Prim(PrimType::U64)]);
        let nested_ty = Ty::Tuple(vec![Ty::Prim(PrimType::Bool), pair_ty.clone()]);

        // fn make_pair(a: i32, b: u64) -> (i32, u64) { return (a, b); }
        let make_pair_fn = HirFnDef {
            id: FnId(0),
            module_name: "main".into(),
            name: "make_pair".into(),
            c_name: "dl_make_pair".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![
                HirParam {
                    local: LocalId(0),
                    name: "a".into(),
                    mode: ParamMode::Read,
                    ty: Ty::Prim(PrimType::I32),
                    span: sp(),
                },
                HirParam {
                    local: LocalId(1),
                    name: "b".into(),
                    mode: ParamMode::Read,
                    ty: Ty::Prim(PrimType::U64),
                    span: sp(),
                },
            ],
            ret: pair_ty.clone(),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "a", Ty::Prim(PrimType::I32), false, false),
                make_local(1, "b", Ty::Prim(PrimType::U64), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::TupleLit(vec![
                            local_expr(0, Ty::Prim(PrimType::I32)),
                            local_expr(1, Ty::Prim(PrimType::U64)),
                        ]),
                        pair_ty.clone(),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        // fn sum_pair(p: (i32, u64)) -> u64 { return (p.0 as u64) + p.1; }
        // Read-only tuple param must be passed by const pointer (`const dl_tup_...*`) and use `->f0`/`->f1`.
        let sum_pair_fn = HirFnDef {
            id: FnId(1),
            module_name: "main".into(),
            name: "sum_pair".into(),
            c_name: "dl_sum_pair".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![HirParam {
                local: LocalId(0),
                name: "p".into(),
                mode: ParamMode::Read,
                ty: pair_ty.clone(),
                span: sp(),
            }],
            ret: Ty::Prim(PrimType::U64),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "p", pair_ty.clone(), false, false)],
            body: Some(HirBlock {
                stmts: vec![HirStmt::Return {
                    value: Some(expr(
                        HirExprKind::Binary {
                            op: BinaryOp::Add,
                            lhs: Box::new(expr(
                                HirExprKind::Cast {
                                    expr: Box::new(expr(
                                        HirExprKind::PlaceRead(HirPlace {
                                            base: LocalId(0),
                                            projections: vec![HirProjection::TupleField {
                                                index: 0,
                                                ty: Ty::Prim(PrimType::I32),
                                            }],
                                            ty: Ty::Prim(PrimType::I32),
                                            span: sp(),
                                        }),
                                        Ty::Prim(PrimType::I32),
                                    )),
                                    target: Ty::Prim(PrimType::U64),
                                },
                                Ty::Prim(PrimType::U64),
                            )),
                            rhs: Box::new(expr(
                                HirExprKind::PlaceRead(HirPlace {
                                    base: LocalId(0),
                                    projections: vec![HirProjection::TupleField {
                                        index: 1,
                                        ty: Ty::Prim(PrimType::U64),
                                    }],
                                    ty: Ty::Prim(PrimType::U64),
                                    span: sp(),
                                }),
                                Ty::Prim(PrimType::U64),
                            )),
                        },
                        Ty::Prim(PrimType::U64),
                    )),
                    cleanup: vec![],
                    span: sp(),
                }],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let main_fn = HirFnDef {
            id: FnId(2),
            module_name: "main".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "p1", pair_ty.clone(), false, false),
                make_local(1, "p2", pair_ty.clone(), false, false),
                make_local(2, "nested", nested_ty.clone(), false, false),
                make_local(3, "matched", Ty::Prim(PrimType::U64), false, false),
                make_local(4, "x", Ty::Prim(PrimType::U64), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![
                                    HirCallArg::Value(int_expr(10, PrimType::I32)),
                                    HirCallArg::Value(int_expr(32, PrimType::U64)),
                                ],
                            },
                            pair_ty.clone(),
                        ),
                        span: sp(),
                    },
                    HirStmt::Let {
                        local: LocalId(1),
                        init: expr(
                            HirExprKind::TupleLit(vec![
                                int_expr(10, PrimType::I32),
                                int_expr(32, PrimType::U64),
                            ]),
                            pair_ty.clone(),
                        ),
                        span: sp(),
                    },
                    // Structural == and AssertEq on tuples
                    assert_stmt(eq_expr(
                        local_expr(0, pair_ty.clone()),
                        local_expr(1, pair_ty.clone()),
                    )),
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(local_expr(0, pair_ty.clone())),
                                HirCallArg::Value(local_expr(1, pair_ty.clone())),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    // Direct .0 and .1 projections
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(expr(
                                    HirExprKind::PlaceRead(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![HirProjection::TupleField {
                                            index: 0,
                                            ty: Ty::Prim(PrimType::I32),
                                        }],
                                        ty: Ty::Prim(PrimType::I32),
                                        span: sp(),
                                    }),
                                    Ty::Prim(PrimType::I32),
                                )),
                                HirCallArg::Value(int_expr(10, PrimType::I32)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(expr(
                                    HirExprKind::PlaceRead(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![HirProjection::TupleField {
                                            index: 1,
                                            ty: Ty::Prim(PrimType::U64),
                                        }],
                                        ty: Ty::Prim(PrimType::U64),
                                        span: sp(),
                                    }),
                                    Ty::Prim(PrimType::U64),
                                )),
                                HirCallArg::Value(int_expr(32, PrimType::U64)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    // Call sum_pair(p1) -> 42
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(expr(
                                    HirExprKind::Call {
                                        callee: FnId(1),
                                        args: vec![HirCallArg::Value(local_expr(
                                            0,
                                            pair_ty.clone(),
                                        ))],
                                    },
                                    Ty::Prim(PrimType::U64),
                                )),
                                HirCallArg::Value(int_expr(42, PrimType::U64)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    // Nested tuple topological ordering and equality
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::TupleLit(vec![
                                expr(HirExprKind::Bool(true), Ty::BOOL),
                                local_expr(0, pair_ty.clone()),
                            ]),
                            nested_ty.clone(),
                        ),
                        span: sp(),
                    },
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(local_expr(2, nested_ty.clone())),
                                HirCallArg::Value(expr(
                                    HirExprKind::TupleLit(vec![
                                        expr(HirExprKind::Bool(true), Ty::BOOL),
                                        local_expr(1, pair_ty.clone()),
                                    ]),
                                    nested_ty,
                                )),
                            ],
                        },
                        Ty::UNIT,
                    )),
                    // match p1 { (10, x) => x, _ => 0 }
                    HirStmt::Let {
                        local: LocalId(3),
                        init: expr(
                            HirExprKind::Match {
                                scrutinee: Box::new(local_expr(0, pair_ty)),
                                arms: vec![
                                    HirMatchArm {
                                        pattern: HirPattern::Tuple(vec![
                                            HirPattern::Int(10),
                                            HirPattern::Bind(LocalId(4)),
                                        ]),
                                        guard: None,
                                        body: local_expr(4, Ty::Prim(PrimType::U64)),
                                        span: sp(),
                                    },
                                    HirMatchArm {
                                        pattern: HirPattern::Wildcard,
                                        guard: None,
                                        body: int_expr(0, PrimType::U64),
                                        span: sp(),
                                    },
                                ],
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        span: sp(),
                    },
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(local_expr(3, Ty::Prim(PrimType::U64))),
                                HirCallArg::Value(int_expr(32, PrimType::U64)),
                            ],
                        },
                        Ty::UNIT,
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![make_pair_fn, sum_pair_fn, main_fn],
        };

        let c_src = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        assert!(
            c_src.contains("const dl_tup_2_i32_u64* restrict l0_p"),
            "expected read-only tuple param passed by const ptr restrict:\n{c_src}"
        );
        assert!(
            c_src.contains("l0_p->f0") && c_src.contains("l0_p->f1"),
            "expected ->f0 / ->f1 projection on read-ptr tuple:\n{c_src}"
        );
        let (code, _, stderr) = compile_and_run(&c_src, "tuples");
        assert_eq!(code, 0, "tuples test failed: {stderr}");

        // Verify AssertEq failure aborts with diagnostic on stderr.
        let fail_prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![],
                body: Some(HirBlock {
                    stmts: vec![HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(int_expr(1, PrimType::I32)),
                                HirCallArg::Value(int_expr(2, PrimType::I32)),
                            ],
                        },
                        Ty::UNIT,
                    ))],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };
        let fail_c = emit_c23(&fail_prog, &SourceMap::new(), &EmitOptions::default());
        let (fail_code, _, fail_stderr) = compile_and_run(&fail_c, "assert_eq_fail");
        assert_ne!(fail_code, 0, "expected non-zero exit on AssertEq failure");
        assert!(
            fail_stderr.contains("assert_eq failed"),
            "expected assert_eq diagnostic in stderr: {fail_stderr}"
        );
    }

    #[test]
    fn test_ptr_intrinsics_add_null_is_null() {
        let arr_ty = Ty::Array {
            elem: Box::new(Ty::Prim(PrimType::U32)),
            len: 4,
        };
        let ptr_ty = Ty::Ptr {
            is_mut: false,
            elem: Box::new(Ty::Prim(PrimType::U32)),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![],
            statics: vec![],
            functions: vec![HirFnDef {
                id: FnId(0),
                module_name: "main".into(),
                name: "main".into(),
                c_name: "main".into(),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: vec![],
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: vec![
                    make_local(0, "arr", arr_ty.clone(), false, false),
                    make_local(1, "null_p", ptr_ty.clone(), false, false),
                    make_local(2, "base_p", ptr_ty.clone(), false, false),
                    make_local(3, "elem_p", ptr_ty.clone(), false, false),
                ],
                body: Some(HirBlock {
                    stmts: vec![
                        // let null_p = ptr_null();
                        HirStmt::Let {
                            local: LocalId(1),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::PtrNull,
                                    args: vec![],
                                },
                                ptr_ty.clone(),
                            ),
                            span: sp(),
                        },
                        // assert(ptr_is_null(null_p));
                        assert_stmt(expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::PtrIsNull,
                                args: vec![HirCallArg::Value(local_expr(1, ptr_ty.clone()))],
                            },
                            Ty::BOOL,
                        )),
                        // let arr = [10u32, 20u32, 30u32, 40u32];
                        HirStmt::Let {
                            local: LocalId(0),
                            init: expr(
                                HirExprKind::ArrayLit(vec![
                                    int_expr(10, PrimType::U32),
                                    int_expr(20, PrimType::U32),
                                    int_expr(30, PrimType::U32),
                                    int_expr(40, PrimType::U32),
                                ]),
                                arr_ty,
                            ),
                            span: sp(),
                        },
                        // let base_p = raw_ptr(arr[0]);
                        HirStmt::Let {
                            local: LocalId(2),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::RawPtr,
                                    args: vec![HirCallArg::ReadPlace(HirPlace {
                                        base: LocalId(0),
                                        projections: vec![HirProjection::Index {
                                            index: Box::new(int_expr(0, PrimType::Usize)),
                                            elem_ty: Ty::Prim(PrimType::U32),
                                        }],
                                        ty: Ty::Prim(PrimType::U32),
                                        span: sp(),
                                    })],
                                },
                                ptr_ty.clone(),
                            ),
                            span: sp(),
                        },
                        // assert(!ptr_is_null(base_p));
                        assert_stmt(expr(
                            HirExprKind::Unary {
                                op: UnaryOp::Not,
                                expr: Box::new(expr(
                                    HirExprKind::Intrinsic {
                                        op: HirIntrinsic::PtrIsNull,
                                        args: vec![HirCallArg::Value(local_expr(
                                            2,
                                            ptr_ty.clone(),
                                        ))],
                                    },
                                    Ty::BOOL,
                                )),
                            },
                            Ty::BOOL,
                        )),
                        // let elem_p = ptr_add(base_p, 2);
                        HirStmt::Let {
                            local: LocalId(3),
                            init: expr(
                                HirExprKind::Intrinsic {
                                    op: HirIntrinsic::PtrAdd,
                                    args: vec![
                                        HirCallArg::Value(local_expr(2, ptr_ty.clone())),
                                        HirCallArg::Value(int_expr(2, PrimType::Isize)),
                                    ],
                                },
                                ptr_ty,
                            ),
                            span: sp(),
                        },
                        // assert_eq(*elem_p, 30u32);
                        HirStmt::Expr(expr(
                            HirExprKind::Intrinsic {
                                op: HirIntrinsic::AssertEq,
                                args: vec![
                                    HirCallArg::Value(expr(
                                        HirExprKind::PlaceRead(HirPlace {
                                            base: LocalId(3),
                                            projections: vec![HirProjection::Deref {
                                                elem_ty: Ty::Prim(PrimType::U32),
                                            }],
                                            ty: Ty::Prim(PrimType::U32),
                                            span: sp(),
                                        }),
                                        Ty::Prim(PrimType::U32),
                                    )),
                                    HirCallArg::Value(int_expr(30, PrimType::U32)),
                                ],
                            },
                            Ty::UNIT,
                        )),
                    ],
                    exit_cleanup: vec![],
                    span: sp(),
                }),
                span: sp(),
            }],
        };

        let c_hosted = emit_c23(&prog, &SourceMap::new(), &EmitOptions::default());
        let (code, _, stderr) = compile_and_run(&c_hosted, "ptr_intrinsics");
        assert_eq!(code, 0, "ptr intrinsics test failed: {stderr}");

        let c_fs = emit_c23(
            &prog,
            &SourceMap::new(),
            &EmitOptions {
                freestanding: true,
                ..Default::default()
            },
        );
        compile_freestanding_obj(&c_fs, "ptr_intrinsics_fs");
    }

    #[test]
    fn test_emit_c23_modular_separate_compile_and_link() {
        let pair_ty = Ty::Tuple(vec![Ty::Prim(PrimType::U64), Ty::Prim(PrimType::U64)]);

        // Module "math": static COUNTER = 10, fn add_and_bump(a, b) -> (u64, u64)
        let counter_static = HirStaticDef {
            id: StaticId(0),
            module_name: "math".into(),
            name: "COUNTER".into(),
            c_name: "dl_math_COUNTER".into(),
            ty: Ty::Prim(PrimType::U64),
            init: Some(HirConstVal::Uint(10)),
            is_extern: false,
            section: None,
            span: sp(),
        };

        let magic_const = HirConstDef {
            id: ConstId(0),
            module_name: "math".into(),
            name: "MAGIC".into(),
            c_name: "dl_math_MAGIC".into(),
            ty: Ty::Prim(PrimType::U64),
            value: HirConstVal::Uint(42),
            span: sp(),
        };

        let add_and_bump_fn = HirFnDef {
            id: FnId(0),
            module_name: "math".into(),
            name: "add_and_bump".into(),
            c_name: "dl_math_add_and_bump".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![
                HirParam {
                    local: LocalId(0),
                    name: "a".into(),
                    mode: ParamMode::Read,
                    ty: Ty::Prim(PrimType::U64),
                    span: sp(),
                },
                HirParam {
                    local: LocalId(1),
                    name: "b".into(),
                    mode: ParamMode::Read,
                    ty: Ty::Prim(PrimType::U64),
                    span: sp(),
                },
            ],
            ret: pair_ty.clone(),
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![
                make_local(0, "a", Ty::Prim(PrimType::U64), false, false),
                make_local(1, "b", Ty::Prim(PrimType::U64), false, false),
                make_local(2, "sum", Ty::Prim(PrimType::U64), false, false),
            ],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(2),
                        init: expr(
                            HirExprKind::Binary {
                                op: BinaryOp::Add,
                                lhs: Box::new(local_expr(0, Ty::Prim(PrimType::U64))),
                                rhs: Box::new(local_expr(1, Ty::Prim(PrimType::U64))),
                            },
                            Ty::Prim(PrimType::U64),
                        ),
                        span: sp(),
                    },
                    HirStmt::Return {
                        value: Some(expr(
                            HirExprKind::TupleLit(vec![
                                local_expr(2, Ty::Prim(PrimType::U64)),
                                expr(HirExprKind::Static(StaticId(0)), Ty::Prim(PrimType::U64)),
                            ]),
                            pair_ty.clone(),
                        )),
                        cleanup: vec![],
                        span: sp(),
                    },
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        // Module "app": fn main() calls dl_math_add_and_bump(20, 22), compares with (MAGIC, COUNTER)
        let main_fn = HirFnDef {
            id: FnId(1),
            module_name: "app".into(),
            name: "main".into(),
            c_name: "main".into(),
            is_extern: false,
            is_export: false,
            is_test: false,
            is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
            section: None,
            params: vec![],
            ret: Ty::UNIT,
            caps: CapSet::EMPTY,
            trusted_caps: CapSet::EMPTY,
            locals: vec![make_local(0, "res", pair_ty.clone(), false, false)],
            body: Some(HirBlock {
                stmts: vec![
                    HirStmt::Let {
                        local: LocalId(0),
                        init: expr(
                            HirExprKind::Call {
                                callee: FnId(0),
                                args: vec![
                                    HirCallArg::Value(int_expr(20, PrimType::U64)),
                                    HirCallArg::Value(int_expr(22, PrimType::U64)),
                                ],
                            },
                            pair_ty.clone(),
                        ),
                        span: sp(),
                    },
                    HirStmt::Expr(expr(
                        HirExprKind::Intrinsic {
                            op: HirIntrinsic::AssertEq,
                            args: vec![
                                HirCallArg::Value(local_expr(0, pair_ty.clone())),
                                HirCallArg::Value(expr(
                                    HirExprKind::TupleLit(vec![
                                        expr(
                                            HirExprKind::Const(ConstId(0)),
                                            Ty::Prim(PrimType::U64),
                                        ),
                                        expr(
                                            HirExprKind::Static(StaticId(0)),
                                            Ty::Prim(PrimType::U64),
                                        ),
                                    ]),
                                    pair_ty,
                                )),
                            ],
                        },
                        Ty::UNIT,
                    )),
                ],
                exit_cleanup: vec![],
                span: sp(),
            }),
            span: sp(),
        };

        let prog = HirProgram {
            types: vec![],
            consts: vec![magic_const],
            statics: vec![counter_static],
            functions: vec![add_and_bump_fn, main_fn],
        };

        let modular = emit_c23_modular(&prog, &SourceMap::new(), &EmitOptions::default());
        assert!(modular.shared_header.contains("#pragma once"));
        assert!(modular.shared_header.contains("extern uint64_t dl_math_COUNTER;"));
        assert!(modular.shared_header.contains("extern dl_tup_2_u64_u64 dl_math_add_and_bump("));
        assert!(modular.shared_header.contains("extern void dl_user_main(void);"));

        let unit_names: Vec<&str> = modular.units.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(unit_names, vec!["app", "math", "__entry"]);

        let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "derp_c23_modular_{}_{}",
            std::process::id(),
            id
        ));
        std::fs::create_dir_all(&dir).expect("create modular temp dir");
        std::fs::write(dir.join("dl_shared.h"), &modular.shared_header).expect("write header");

        let mut objs = Vec::new();
        for (mod_name, c_src) in &modular.units {
            let c_path = dir.join(format!("{mod_name}.c"));
            let o_path = dir.join(format!("{mod_name}.o"));
            std::fs::write(&c_path, c_src).expect("write unit C file");

            let compile = Command::new("clang")
                .args([
                    "-std=c23",
                    "-Wall",
                    "-Wextra",
                    "-Werror",
                    "-fno-strict-aliasing",
                    "-fwrapv",
                    "-fsanitize=address,undefined",
                    "-c",
                ])
                .arg(&c_path)
                .arg("-o")
                .arg(&o_path)
                .output()
                .expect("invoke clang -c");

            if !compile.status.success() {
                let stderr = String::from_utf8_lossy(&compile.stderr);
                let _ = std::fs::remove_dir_all(&dir);
                panic!(
                    "modular clang -c failed for {mod_name}:\n--- STDERR ---\n{stderr}\n--- HEADER ---\n{}\n--- UNIT ---\n{c_src}",
                    modular.shared_header
                );
            }
            objs.push(o_path);
        }

        let bin_path = dir.join("modular_bin");
        let mut link_cmd = Command::new("clang");
        link_cmd.args(["-fsanitize=address,undefined"]);
        for o in &objs {
            link_cmd.arg(o);
        }
        link_cmd.arg("-o").arg(&bin_path);
        let link = link_cmd.output().expect("invoke clang link");
        if !link.status.success() {
            let stderr = String::from_utf8_lossy(&link.stderr);
            let _ = std::fs::remove_dir_all(&dir);
            panic!("modular clang link failed:\n{stderr}");
        }

        let run = Command::new(&bin_path)
            .output()
            .expect("execute modular binary");
        let code = run.status.code().unwrap_or(-1);
        let stderr = String::from_utf8_lossy(&run.stderr).into_owned();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(code, 0, "modular binary failed: {stderr}");
    }

    fn emit_from_derp(src: &str) -> String {
        let mut sm = SourceMap::new();
        let fid = sm.add_file("test.derp", src);
        let (module, pdiags) = derp_parse::parse_module(fid, src);
        assert!(!pdiags.has_errors(), "parse errors: {:?}", pdiags.items);
        let (hir, cdiags) = derp_check::check_modules(&[("main", &module)]);
        assert!(!cdiags.has_errors(), "check errors: {:?}", cdiags.items);
        emit_c23(&hir, &sm, &EmitOptions::default())
    }

    #[test]
    fn test_p0_dyn_interface_e2e_pure_and_mut() {
        let src = r#"
            interface Counter {
                fn read(self) -> u64;
                fn add(inout self, n: u64) -> u64;
            }
            struct BoxCounter {
                val: u64,
            }
            impl Counter for BoxCounter {
                pub fn read(self) -> u64 {
                    return self.val;
                }
                pub fn add(inout self, n: u64) -> u64 {
                    self.val = self.val + n;
                    return self.val;
                }
            }
            fn inspect_pure(c: dyn Counter) -> u64 {
                return c.read();
            }
            fn main() can(Panic) {
                var c = BoxCounter { val: 10 };
                // Implicit coercion to `dyn Counter` parameter, pure method needs ZERO `can(RawPtr)`
                let r1 = inspect_pure(c);
                assert_eq(r1, 10u64);
                // Explicit `as dyn Counter` with mutable `inout self` method
                var d: dyn Counter = c as dyn Counter;
                let r2 = d.add(32);
                assert_eq(r2, 42u64);
                assert_eq(d.read(), 42u64);
            }
        "#;
        let c_src = emit_from_derp(src);
        let (code, _stdout, stderr) = compile_and_run(&c_src, "p0_dyn_interface");
        assert_eq!(code, 0, "dyn interface binary failed:\n{stderr}\n--- C ---\n{c_src}");
    }

    #[test]
    fn test_p0_offset_attr_and_virtaddr_as_ptr_and_restrict_and_atomic_match() {
        let src = r#"
            @repr(C)
            struct HwRegs {
                @offset(0) status: u32,
                @offset(16) control: u64,
                @offset(32) data: u32,
            }

            distinct type VirtAddr = u64;
            impl VirtAddr {
                pub fn as_ptr[T](self) -> *T can(RawPtr) { return (self.0 as usize) as *T; }
                pub fn as_mut_ptr[T](self) -> *mut T can(RawPtr) { return (self.0 as usize) as *mut T; }
            }

            struct AtomicWrap {
                cnt: AtomicU64,
            }

            fn bump_atomic(inout w: AtomicWrap) -> u64 {
                return w.cnt.fetch_add(1u64, Ordering.AcqRel);
            }

            @export("C")
            pub fn exported_inc(inout x: u64) {
                x = x + 1;
            }

            enum AtomicOrVal {
                Val(u64),
                Atom(AtomicU64),
            }

            fn read_enum(e: AtomicOrVal) -> u64 {
                return match e {
                    AtomicOrVal.Val(v) => v,
                    AtomicOrVal.Atom(_) => 99u64,
                };
            }

            fn main() can(Panic) {
                assert_eq(offset_of[HwRegs, status](), 0usize);
                assert_eq(offset_of[HwRegs, control](), 16usize);
                assert_eq(offset_of[HwRegs, data](), 32usize);

                var slot: u64 = 1234;
                let addr = trust(RawPtr) { raw_mut(inout slot) as usize as u64 };
                let va = VirtAddr(addr);
                let p_explicit = trust(RawPtr) { va.as_ptr[u64]() };
                let p_inferred: *u64 = trust(RawPtr) { va.as_ptr() };
                let v1 = trust(RawPtr) { *p_explicit };
                let v2 = trust(RawPtr) { *p_inferred };
                assert_eq(v1, 1234u64);
                assert_eq(v2, 1234u64);

                var aw = AtomicWrap { cnt: AtomicU64.new(5u64) };
                assert_eq(bump_atomic(inout aw), 5u64);
                assert_eq(aw.cnt.load(Ordering.Acquire), 6u64);

                exported_inc(inout slot);
                assert_eq(slot, 1235u64);

                let e1 = AtomicOrVal.Val(77u64);
                let e2 = AtomicOrVal.Atom(AtomicU64.new(1u64));
                assert_eq(read_enum(e1), 77u64);
                assert_eq(read_enum(e2), 99u64);
            }
        "#;
        let c_src = emit_from_derp(src);
        assert!(c_src.contains("_dl_pad_1[12]"), "expected explicit padding array in C:\n{c_src}");
        assert!(c_src.contains("_Static_assert(offsetof("), "expected _Static_assert(offsetof(...)) in C:\n{c_src}");
        // Verify `restrict` is suppressed on both `bump_atomic` (atomic struct) and `exported_inc` (@export)
        assert!(
            !c_src.contains("exported_inc(uint64_t* restrict"),
            "restrict must be suppressed on @export inout param:\n{c_src}"
        );
        let (code, _stdout, stderr) = compile_and_run(&c_src, "p0_offset_atomic_virtaddr");
        assert_eq!(code, 0, "binary failed:\n{stderr}\n--- C ---\n{c_src}");
    }

    #[test]
    fn test_p0_ensures_on_void_return_expr_and_try() {
        let src = r#"
            fn set_positive(inout x: u64, early: bool) ensures(x > 0) {
                x = 10;
                if early {
                    return;
                }
                x = 20;
            }

            fn maybe_fail(ok: bool) -> Result[u64, i32] {
                if ok {
                    return Ok(42u64);
                }
                return Err(-1i32);
            }

            fn checked_try(ok: bool) -> Result[u64, i32] ensures(true) {
                let v = try maybe_fail(ok);
                let out = match v {
                    0 => return Err(-2i32),
                    x => x,
                };
                return Ok(out);
            }

            fn main() can(Panic) {
                var a: u64 = 0;
                set_positive(inout a, true);
                assert_eq(a, 10u64);
                set_positive(inout a, false);
                assert_eq(a, 20u64);

                match checked_try(true) {
                    Ok(v) => assert_eq(v, 42u64),
                    Err(_) => assert(false),
                }
                match checked_try(false) {
                    Ok(_) => assert(false),
                    Err(e) => assert_eq(e, -1i32),
                }
            }
        "#;
        let c_src = emit_from_derp(src);
        let (code, _stdout, stderr) = compile_and_run(&c_src, "p0_ensures_void_try");
        assert_eq!(code, 0, "ensures binary failed:\n{stderr}\n--- C ---\n{c_src}");
    }

    #[test]
    fn test_e2e_subslice_for_each_try_map_ensure() {
        let src = r#"
            enum LowErr { Neg, Zero }
            enum AppErr { Mapped(LowErr), GuardFailed }

            fn map_err(e: LowErr) -> AppErr {
                return AppErr.Mapped(e);
            }

            fn check_pos(x: i32) -> Result[i32, LowErr] {
                if x < 0i32 { return Err(LowErr.Neg); }
                if x == 0i32 { return Err(LowErr.Zero); }
                return Ok(x * 2i32);
            }

            fn run_flow(x: i32, allow: bool, inout cleaned: u32) -> Result[i32, AppErr] {
                errdefer { cleaned += 1u32; }
                ensure(allow, AppErr.GuardFailed);
                let v = try check_pos(x) map map_err;
                return Ok(v + 1i32);
            }

            fn sum_slice(s: Slice[u32]) -> u32 {
                var acc: u32 = 0u32;
                for x in s {
                    acc += x;
                }
                return acc;
            }

            fn main() can(Panic) {
                var arr: [u32; 5] = [10u32, 20u32, 30u32, 40u32, 50u32];
                let mid: Slice[u32] = arr[1usize..4usize];
                assert_eq(sum_slice(mid), 90u32);
                let tail: Slice[u32] = mid[1usize..];
                assert_eq(sum_slice(tail), 70u32);

                let msub: MutSlice[u32] = arr[0usize..2usize];
                msub[0usize] = 100u32;
                assert_eq(arr[0usize], 100u32);

                var weighted: u32 = 0u32;
                for i, v in arr {
                    weighted += (i as u32) * v;
                }
                // 0*100 + 1*20 + 2*30 + 3*40 + 4*50 = 400
                assert_eq(weighted, 400u32);

                var cleaned: u32 = 0u32;
                match run_flow(5i32, true, inout cleaned) {
                    Ok(v) => assert_eq(v, 11i32),
                    Err(_) => assert(false),
                }
                assert_eq(cleaned, 0u32);

                match run_flow(5i32, false, inout cleaned) {
                    Ok(_) => assert(false),
                    Err(AppErr.GuardFailed) => {}
                    Err(_) => assert(false),
                }
                assert_eq(cleaned, 1u32);

                match run_flow(-3i32, true, inout cleaned) {
                    Ok(_) => assert(false),
                    Err(AppErr.Mapped(LowErr.Neg)) => {}
                    Err(_) => assert(false),
                }
                assert_eq(cleaned, 2u32);
            }
        "#;
        let c_src = emit_from_derp(src);
        assert!(c_src.contains("slice range out of bounds"));
        let (code, _stdout, stderr) = compile_and_run(&c_src, "e2e_subslice_foreach_trymap_ensure");
        assert_eq!(code, 0, "binary failed:\n{stderr}\n--- C ---\n{c_src}");

        // Verify out-of-bounds sub-slice traps at runtime.
        let oob_src = r#"
            fn main() {
                let arr: [u8; 3] = [1u8, 2u8, 3u8];
                let bad = arr[2usize..1usize];
                let _ = slice_len(bad);
            }
        "#;
        let oob_c = emit_from_derp(oob_src);
        let (oob_code, _out, oob_err) = compile_and_run(&oob_c, "e2e_subslice_oob_trap");
        assert_ne!(oob_code, 0, "expected OOB sub-slice to trap");
        assert!(
            oob_err.contains("slice range out of bounds"),
            "expected trap message, got: {oob_err}"
        );
    }

    #[test]
    fn test_e2e_ffi_opaque_extern_static_variadic_and_abi() {
        let src = r#"
            @extern("C") opaque type WlDisplay;
            @extern("C") static ext_magic: i32;
            @extern("C") fn snprintf(buf: *mut u8, n: usize, fmt: *u8, ...) -> i32;

            @no_red_zone
            fn take_opaque(d: *WlDisplay) -> bool can(RawPtr) {
                return ptr_is_null(d);
            }

            fn main() can(Panic, Ffi, RawPtr) {
                let d: *WlDisplay = null_ptr[WlDisplay]();
                assert(take_opaque(d));
                var buf: [u8; 32] = [0u8; 32];
                let fmt = "n=%d";
                let n = snprintf(raw_mut(inout buf[0usize]), 32usize, raw_ptr(fmt[0usize]), 42i32);
                assert_eq(n, 4i32);
                assert_eq(buf[0usize], 'n');
                assert_eq(buf[1usize], '=');
                assert_eq(buf[2usize], '4');
                assert_eq(buf[3usize], '2');
            }
        "#;
        let c_src = emit_from_derp(src);
        assert!(
            c_src.contains("typedef struct WlDisplay WlDisplay;"),
            "missing opaque forward typedef:\n{c_src}"
        );
        assert!(
            !c_src.contains("struct WlDisplay {"),
            "opaque type must not emit a struct body:\n{c_src}"
        );
        assert!(
            c_src.contains("extern int32_t ext_magic;"),
            "missing extern static declaration:\n{c_src}"
        );
        assert!(
            c_src.contains("DL_NO_RED_ZONE") && c_src.contains("__attribute__((no_red_zone))"),
            "missing no_red_zone attribute:\n{c_src}"
        );
        assert!(
            c_src.contains("snprintf(") && c_src.contains(", ...)"),
            "missing variadic ... in snprintf prototype:\n{c_src}"
        );
        let (code, _stdout, stderr) = compile_and_run(&c_src, "e2e_ffi_variadic_opaque");
        assert_eq!(code, 0, "binary failed:\n{stderr}\n--- C ---\n{c_src}");
    }

    #[test]
    fn test_e2e_derive_eq_default_clone_json_and_cross_file_impl() {
        let src = r#"
            enum MemErr { OutOfMemory }

            struct StrBuf {
                data: [u8; 256],
                len: usize,
            }

            impl StrBuf {
                pub fn new() -> StrBuf {
                    return StrBuf { data: [0u8; 256], len: 0usize };
                }
                pub fn push_byte(inout self, b: u8) -> Result[(), MemErr] can(Alloc) {
                    if self.len >= 256usize { return Err(MemErr.OutOfMemory); }
                    self.data[self.len] = b;
                    self.len += 1usize;
                    return Ok(());
                }
                pub fn push_slice(inout self, s: Slice[u8]) -> Result[(), MemErr] can(Alloc) {
                    for b in s {
                        try self.push_byte(b);
                    }
                    return Ok(());
                }
                pub fn push_u64(inout self, val: u64) -> Result[(), MemErr] can(Alloc) {
                    if val == 0u64 { return self.push_byte('0'); }
                    var digits: [u8; 20] = [0u8; 20];
                    var count: usize = 0usize;
                    var v = val;
                    while v > 0u64 {
                        digits[count] = '0' + ((v % 10u64) as u8);
                        count += 1usize;
                        v = v / 10u64;
                    }
                    var i = count;
                    while i > 0usize {
                        i -= 1usize;
                        try self.push_byte(digits[i]);
                    }
                    return Ok(());
                }
                pub fn push_i64(inout self, val: i64) -> Result[(), MemErr] can(Alloc) {
                    if val < 0i64 {
                        try self.push_byte('-');
                        return self.push_u64((0i64 - val) as u64);
                    }
                    return self.push_u64(val as u64);
                }
                pub fn as_slice(self) -> Slice[u8] {
                    return self.data[0usize..self.len];
                }
                pub fn eq_slice(self, s: Slice[u8]) -> bool {
                    if self.len != slice_len(s) { return false; }
                    for i, b in s {
                        if self.data[i] != b { return false; }
                    }
                    return true;
                }
            }

            @derive(Eq, Default, Clone, Json)
            struct Inner {
                x: i32,
            }

            @derive(Eq, Default, Clone, Json)
            struct User {
                @json(rename = "userName")
                name: StrBuf,
                age: u32,
                active: bool,
                inner: Inner,
            }

            fn main() can(Panic, Alloc) {
                var u = User.default();
                let u_clone = u.clone();
                assert(u.eq(u_clone));

                match u.name.push_slice("a\"b\nc") {
                    Ok(_) => {}
                    Err(_) => assert(false),
                }
                u.age = 42u32;
                u.active = true;
                u.inner = Inner { x: 7i32 };
                assert(!u.eq(u_clone));

                var out = StrBuf.new();
                match u.to_json(inout out) {
                    Ok(_) => {}
                    Err(_) => assert(false),
                }
                assert(out.eq_slice("{\"userName\":\"a\\\"b\\nc\",\"age\":42,\"active\":true,\"inner\":{\"x\":7}}"));
            }
        "#;
        let c_src = emit_from_derp(src);
        let (code, _stdout, stderr) = compile_and_run(&c_src, "e2e_derive_json");
        assert_eq!(code, 0, "derive/json binary failed:\n{stderr}\n--- C ---\n{c_src}");
    }
}
