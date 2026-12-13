pub mod lexer;
pub mod parser;

use derp_ast::Module;
use derp_diag::{DiagBag, FileId};

pub fn parse_module(file: FileId, source: &str) -> (Module, DiagBag) {
    let mut diags = DiagBag::new();
    let tokens = lexer::lex(file, source, &mut diags);
    let mut p = parser::Parser::new(file, tokens, &mut diags);
    let module = p.parse_module(source.len());
    (module, diags)
}

#[cfg(test)]
mod tests {
    use super::*;
    use derp_ast::*;
    use derp_diag::SourceMap;

    fn parse_ok(src: &str) -> Module {
        let mut sm = SourceMap::new();
        let file = sm.add_file("test.derp", src);
        let (module, diags) = parse_module(file, src);
        if diags.has_errors() {
            let rendered: Vec<String> = diags
                .items
                .iter()
                .map(|d| d.format_human(&sm))
                .collect();
            panic!("unexpected parse errors:\n{}", rendered.join("\n"));
        }
        module
    }

    fn parse_err_codes(src: &str) -> Vec<&'static str> {
        let (_module, diags) = parse_module(FileId(0), src);
        diags.items.iter().map(|d| d.code).collect()
    }

    #[test]
    fn specialization_and_indexing_have_distinct_callees() {
        let module = parse_ok("fn run() { let x = f::[T](arg); let y = f[T](arg); }");
        let ItemKind::Fn(f) = &module.items[0].kind else { panic!() };
        let statements = &f.body.as_ref().unwrap().stmts;
        let callee = |index: usize| {
            let StmtKind::Let { value, .. } = &statements[index].kind else { panic!() };
            let ExprKind::Call { callee, .. } = &value.kind else { panic!() };
            &callee.kind
        };
        assert!(matches!(callee(0), ExprKind::Specialize { .. }));
        assert!(matches!(callee(1), ExprKind::Bracket { .. }));
    }

    #[test]
    fn parse_imports_and_consts() {
        let m = parse_ok(
            r#"
            import mem.paging;
            pub import mem.paging.{PageTable, Pte,};
            pub const PAGE_SIZE: u64 = 4096;
            "#,
        );
        assert_eq!(m.items.len(), 3);
        match &m.items[0].kind {
            ItemKind::Import(imp) => {
                assert_eq!(imp.path.len(), 2);
                assert_eq!(imp.path[0].name, "mem");
                assert_eq!(imp.path[1].name, "paging");
                assert!(imp.names.is_none());
            }
            other => panic!("expected import, got {other:?}"),
        }
        assert!(m.items[1].is_pub);
        match &m.items[1].kind {
            ItemKind::Import(imp) => {
                let names = imp.names.as_ref().unwrap();
                assert_eq!(names.len(), 2);
                assert_eq!(names[0].name.name, "PageTable");
                assert!(names[0].alias.is_none());
                assert_eq!(names[1].name.name, "Pte");
                assert!(names[1].alias.is_none());
            }
            other => panic!("expected import, got {other:?}"),
        }
        match &m.items[2].kind {
            ItemKind::Const(c) => {
                assert_eq!(c.name.name, "PAGE_SIZE");
            }
            other => panic!("expected const, got {other:?}"),
        }
    }

    #[test]
    fn parse_attrs_structs_enums_distinct_bitfield() {
        let m = parse_ok(
            r#"
            @repr(C)
            @align(4096)
            @extern("C")
            pub linear struct Ring[T, linear U, const N: usize, cap E] {
                pub buf: [T; N],
                extra: *mut U,
            }

            linear enum Res[linear T, E] {
                Ok(T),
                Err(E),
                Empty,
            }

            pub distinct type PhysAddr = u64;

            bitfield Pte(u64) {
                present: 0,
                paddr: 12..52,
                nx: 63,
            }
            "#,
        );
        assert_eq!(m.items.len(), 4);
        assert_eq!(m.items[0].attrs.len(), 3);
        assert_eq!(m.items[0].attrs[0].name.name, "repr");
        assert_eq!(m.items[0].attrs[1].args, vec![AttrArg::Int(4096, m.items[0].attrs[1].args[0].span())]);
        match &m.items[0].kind {
            ItemKind::Struct(s) => {
                assert!(s.is_linear);
                assert_eq!(s.generics.len(), 4);
                assert!(matches!(s.generics[0], GenericParam::Type { is_linear: false, .. }));
                assert!(matches!(s.generics[1], GenericParam::Type { is_linear: true, .. }));
                assert!(matches!(s.generics[2], GenericParam::Const { .. }));
                assert!(matches!(s.generics[3], GenericParam::Cap { .. }));
                assert_eq!(s.fields.len(), 2);
                assert!(s.fields[0].is_pub);
                assert!(!s.fields[1].is_pub);
            }
            other => panic!("expected struct, got {other:?}"),
        }
        match &m.items[1].kind {
            ItemKind::Enum(e) => {
                assert!(e.is_linear);
                assert_eq!(e.variants.len(), 3);
                assert_eq!(e.variants[0].fields.len(), 1);
                assert_eq!(e.variants[2].fields.len(), 0);
            }
            other => panic!("expected enum, got {other:?}"),
        }
        match &m.items[3].kind {
            ItemKind::Bitfield(b) => {
                assert_eq!(b.fields.len(), 3);
                assert_eq!((b.fields[0].lo, b.fields[0].hi, b.fields[0].is_bool), (0, 1, true));
                assert_eq!((b.fields[1].lo, b.fields[1].hi, b.fields[1].is_bool), (12, 52, false));
                assert_eq!((b.fields[2].lo, b.fields[2].hi, b.fields[2].is_bool), (63, 64, true));
            }
            other => panic!("expected bitfield, got {other:?}"),
        }
    }

    trait AttrArgSpanExt {
        fn span(&self) -> derp_diag::Span;
    }
    impl AttrArgSpanExt for AttrArg {
        fn span(&self) -> derp_diag::Span {
            match self {
                AttrArg::Ident(id) => id.span,
                AttrArg::Int(_, sp) => *sp,
                AttrArg::Str(_, sp) => *sp,
                AttrArg::KeyValue { span, .. } => *span,
            }
        }
    }

    #[test]
    fn parse_fn_extern_impl_and_cap_spread() {
        let m = parse_ok(
            r#"
            @extern("C")
            fn c_add(a: u32, b: u32) -> u32;

            fn apply[T, cap E](x: T, f: fn(inout T) -> T can(Mmio, ..E)) -> T can(Mmio, ..E) {
                return f(inout x);
            }

            impl[T] Box {
                pub fn get(self) -> T { return self.0; }
                fn set(inout self, v: T) { self.0 = v; }
                fn into_inner(own self) -> T { return self.0; }
            }
            "#,
        );
        assert_eq!(m.items.len(), 3);
        match &m.items[0].kind {
            ItemKind::Fn(f) => assert!(f.body.is_none()),
            other => panic!("expected fn, got {other:?}"),
        }
        match &m.items[1].kind {
            ItemKind::Fn(f) => {
                let caps = f.caps.as_ref().unwrap();
                assert_eq!(caps.entries.len(), 2);
                assert!(matches!(&caps.entries[0], CapEntry::Name(id) if id.name == "Mmio"));
                assert!(matches!(&caps.entries[1], CapEntry::Spread(id) if id.name == "E"));
            }
            other => panic!("expected fn, got {other:?}"),
        }
        match &m.items[2].kind {
            ItemKind::Impl(imp) => {
                assert_eq!(imp.target.name, "Box");
                assert_eq!(imp.generics.len(), 1);
                assert_eq!(imp.methods.len(), 3);
            }
            other => panic!("expected impl, got {other:?}"),
        }
    }

    #[test]
    fn parse_statements_and_expressions() {
        let m = parse_ok(
            r#"
            fn demo(inout x: u64, own y: u64) -> Result[u64, u32] can(RawPtr) {
                let a: u64 = 1 + 2 * 3 - 4 / 2;
                var b = a +% 1 -% 1 *% 2;
                b += 1;
                b <<= 2;
                let slot = inout x;
                defer release(move y);
                errdefer cleanup();

                let v = try fallible() else |e| return Err(e);

                if a == b && !(a != b) || ~a == 0 {
                    let c = if a < b { 10 } else { 20 };
                    b = c;
                } else if a > b {
                    while b > 0 {
                        b -= 1;
                        continue;
                    }
                } else {
                    loop {
                        break;
                    }
                }

                for i in 0..10 {
                    b = b + i;
                }
                for j in 0..=5 {
                    b = b + j;
                }

                let arr = [1, 2, 3];
                let rep = [0; 16];
                let t = trust(RawPtr, Asm) {
                    let p = 0x1000 as *const_ignored;
                    *p
                };
                return Ok(v + arr[0] + rep[0] + t);
            }
            "#,
        );
        assert_eq!(m.items.len(), 1);
    }

    #[test]
    fn parse_precedence_and_struct_lit_disambiguation() {
        let m = parse_ok(
            r#"
            fn prec(a: u64, b: u64, c: u64, flag: bool) -> u64 {
                if flag {
                    let s = Point { x: a + b * c, y: -a as i64 };
                    return s.x;
                }
                while flag {
                    break;
                }
                return 0;
            }
            "#,
        );
        if let ItemKind::Fn(f) = &m.items[0].kind {
            let body = f.body.as_ref().unwrap();
            if let StmtKind::If { then_block, .. } = &body.stmts[0].kind {
                if let StmtKind::Let { value, .. } = &then_block.stmts[0].kind {
                    match &value.kind {
                        ExprKind::StructLit { path, fields, .. } => {
                            assert_eq!(path[0].name, "Point");
                            // a + (b * c)
                            assert!(matches!(
                                fields[0].1.kind,
                                ExprKind::Binary { op: BinaryOp::Add, .. }
                            ));
                            // (-a) as i64
                            assert!(matches!(
                                fields[1].1.kind,
                                ExprKind::Cast { .. }
                            ));
                        }
                        other => panic!("expected struct lit, got {other:?}"),
                    }
                }
            }
        }
    }

    #[test]
    fn reject_inout_and_own_in_type_position_dl1004() {
        let codes1 = parse_err_codes("struct Bad { p: inout u64 }");
        assert!(codes1.contains(&"DL1004"), "expected DL1004, got {codes1:?}");

        let codes2 = parse_err_codes("struct Bad2 { p: own u64 }");
        assert!(codes2.contains(&"DL1004"), "expected DL1004, got {codes2:?}");

        let codes3 = parse_err_codes("fn bad() -> inout u64 { return 0; }");
        assert!(codes3.contains(&"DL1004"), "expected DL1004, got {codes3:?}");
    }

    #[test]
    fn report_dl1001_dl1002_dl1003_and_recover() {
        let codes1 = parse_err_codes("fn f() { let x = ; } fn g() {}");
        assert!(codes1.contains(&"DL1001"), "expected DL1001, got {codes1:?}");

        let codes2 = parse_err_codes("fn f() { let s = \"unterminated; }");
        assert!(codes2.contains(&"DL1002"), "expected DL1002, got {codes2:?}");

        let codes3 = parse_err_codes("@123 fn f() {}");
        assert!(codes3.contains(&"DL1003"), "expected DL1003, got {codes3:?}");

        let codes4 = parse_err_codes("@align(true) fn f() {}");
        assert!(codes4.contains(&"DL1003"), "expected DL1003, got {codes4:?}");
    }

    #[test]
    fn malformed_inputs_never_hang_or_panic() {
        let cases = [
            "fn f( { }",
            "struct S { a: , b: u64 }",
            "enum E { A( , B }",
            "fn f() { match x { => , } }",
            "fn f() { let x = foo(1, , ); }",
            "fn f() { let x = arr[1, ; }",
            "fn f() { let x = S { a: , }; }",
            "bitfield B(u64) { a: .. }",
            "impl Foo { bad_token fn ok() {} }",
            "@@@ fn f() { ; ; }",
        ];
        for src in cases {
            let (_m, diags) = parse_module(FileId(0), src);
            assert!(diags.has_errors(), "expected errors for `{src}`");
        }
    }

    #[test]
    fn parse_real_os_examples_and_tests_with_zero_errors() {
        let files = [
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/os_examples/page_table.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/os_examples/nvme_queue.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/pass/linear_defer_errdefer.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/aliasing_inout.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/branch_divergence_linear.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/double_move_linear.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/irq_handler_alloc.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/loop_errdefer_linear.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/missing_cap.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/missing_move_callsite.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/non_exhaustive_match.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/slice_in_struct.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/trust_architectural_cap.derp"),
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../tests/fail/unconsumed_linear.derp"),
        ];

        for path in files {
            let src = std::fs::read_to_string(path)
                .unwrap_or_else(|e| panic!("failed to read {path}: {e}"));
            let mut sm = SourceMap::new();
            let fid = sm.add_file(path, &src);
            let (module, diags) = parse_module(fid, &src);
            if diags.has_errors() {
                let rendered: Vec<String> = diags
                    .items
                    .iter()
                    .map(|d| d.format_human(&sm))
                    .collect();
                panic!("parse errors in {path}:\n{}", rendered.join("\n"));
            }
            assert!(
                !module.items.is_empty(),
                "expected non-empty module for {path}"
            );
        }
    }

    #[test]
    fn parse_static_items_and_section_attr() {
        let m = parse_ok(
            r#"
            static BOOT_MAGIC: u64 = 0x1BADB002;

            @section(".bss.stack")
            @align(4096)
            pub static KERNEL_STACK: [u8; 4096] = [0; 4096];

            @section(".text.boot")
            pub fn _start() {
                return;
            }
            "#,
        );
        assert_eq!(m.items.len(), 3);

        assert!(!m.items[0].is_pub);
        match &m.items[0].kind {
            ItemKind::Static(s) => {
                assert_eq!(s.name.name, "BOOT_MAGIC");
            }
            other => panic!("expected static, got {other:?}"),
        }

        assert!(m.items[1].is_pub);
        assert_eq!(m.items[1].attrs.len(), 2);
        assert_eq!(m.items[1].attrs[0].name.name, "section");
        assert!(matches!(
            &m.items[1].attrs[0].args[0],
            AttrArg::Str(s, _) if s == ".bss.stack"
        ));
        match &m.items[1].kind {
            ItemKind::Static(s) => {
                assert_eq!(s.name.name, "KERNEL_STACK");
                assert!(matches!(s.ty.kind, TypeExprKind::Array { .. }));
            }
            other => panic!("expected static, got {other:?}"),
        }

        assert!(m.items[2].is_pub);
        assert_eq!(m.items[2].attrs.len(), 1);
        assert_eq!(m.items[2].attrs[0].name.name, "section");
        assert!(matches!(
            &m.items[2].attrs[0].args[0],
            AttrArg::Str(s, _) if s == ".text.boot"
        ));
        assert!(matches!(m.items[2].kind, ItemKind::Fn(_)));
    }

    #[test]
    fn parse_inline_asm_statements() {
        let m = parse_ok(
            r#"
            fn cpu_ops(va: u64) can(Asm) {
                asm("nop");
                asm("invlpg (%0)", in(va), clobber("memory"));
                var lo: u32 = 0;
                var hi: u32 = 0;
                asm("rdtsc", out(lo), out(hi),);
                var asm = 1;
                asm = asm + 1;
            }
            "#,
        );
        assert_eq!(m.items.len(), 1);
        let ItemKind::Fn(f) = &m.items[0].kind else {
            panic!("expected fn");
        };
        let stmts = &f.body.as_ref().unwrap().stmts;
        assert_eq!(stmts.len(), 7);

        match &stmts[0].kind {
            StmtKind::Asm {
                template,
                operands,
                clobbers,
            } => {
                assert_eq!(template, "nop");
                assert!(operands.is_empty());
                assert!(clobbers.is_empty());
            }
            other => panic!("expected asm stmt, got {other:?}"),
        }

        match &stmts[1].kind {
            StmtKind::Asm {
                template,
                operands,
                clobbers,
            } => {
                assert_eq!(template, "invlpg (%0)");
                assert_eq!(operands.len(), 1);
                assert!(matches!(
                    &operands[0],
                    AsmOperand::In {
                        expr: Expr { kind: ExprKind::Ident(id), .. },
                        ..
                    } if id.name == "va"
                ));
                assert_eq!(clobbers, &vec!["memory".to_string()]);
            }
            other => panic!("expected asm stmt, got {other:?}"),
        }

        match &stmts[4].kind {
            StmtKind::Asm {
                template,
                operands,
                clobbers,
            } => {
                assert_eq!(template, "rdtsc");
                assert_eq!(operands.len(), 2);
                assert!(matches!(
                    &operands[0],
                    AsmOperand::Out {
                        place: Expr { kind: ExprKind::Ident(id), .. },
                        ..
                    } if id.name == "lo"
                ));
                assert!(matches!(
                    &operands[1],
                    AsmOperand::Out {
                        place: Expr { kind: ExprKind::Ident(id), .. },
                        ..
                    } if id.name == "hi"
                ));
                assert!(clobbers.is_empty());
            }
            other => panic!("expected asm stmt, got {other:?}"),
        }

        assert!(matches!(stmts[5].kind, StmtKind::Var { .. }));
        assert!(matches!(stmts[6].kind, StmtKind::Assign { .. }));

        let err_codes = parse_err_codes("fn bad() { asm(123); asm(\"nop\", bogus(x)); }");
        assert!(err_codes.contains(&"DL1001"), "expected DL1001, got {err_codes:?}");
    }

    #[test]
    fn parse_struct_unpack_move() {
        let m = parse_ok(
            r#"
            fn consume(own frame: PhysFrame) -> u64 {
                let PhysFrame { addr } = move frame;
                let mem.Region { base: b, len } = move other;
                return addr + b + len;
            }
            "#,
        );
        let ItemKind::Fn(f) = &m.items[0].kind else {
            panic!("expected fn");
        };
        let stmts = &f.body.as_ref().unwrap().stmts;
        match &stmts[0].kind {
            StmtKind::Unpack {
                path,
                fields,
                value,
            } => {
                assert_eq!(path.len(), 1);
                assert_eq!(path[0].name, "PhysFrame");
                assert_eq!(fields.len(), 1);
                assert_eq!(fields[0].0.name, "addr");
                assert_eq!(fields[0].1.name, "addr");
                assert!(matches!(value.kind, ExprKind::Move(_)));
            }
            other => panic!("expected unpack stmt, got {other:?}"),
        }
        match &stmts[1].kind {
            StmtKind::Unpack {
                path,
                fields,
                value,
            } => {
                assert_eq!(path.len(), 2);
                assert_eq!(path[0].name, "mem");
                assert_eq!(path[1].name, "Region");
                assert_eq!(fields.len(), 2);
                assert_eq!((fields[0].0.name.as_str(), fields[0].1.name.as_str()), ("base", "b"));
                assert_eq!((fields[1].0.name.as_str(), fields[1].1.name.as_str()), ("len", "len"));
                assert!(matches!(value.kind, ExprKind::Move(_)));
            }
            other => panic!("expected unpack stmt, got {other:?}"),
        }
    }

    #[test]
    fn parse_tuple_types_and_literals_and_indexing() {
        let m = parse_ok(
            r#"
            fn swap(p: (u64, bool), nested: ((u8, u16), i32,), unit: (), paren: (u32)) -> (bool, u64) {
                let u = ();
                let grouped = (1 + 2);
                let pair = (p.1, p.0);
                let triple = (1, 2, 3,);
                let first = (10, 20).0;
                return (pair.0, pair.1 + triple.2 + first + grouped + nested.1 as u64);
            }
            "#,
        );
        let ItemKind::Fn(f) = &m.items[0].kind else {
            panic!("expected fn");
        };

        // Param types: (u64, bool), ((u8, u16), i32,), (), (u32)
        match &f.params[0].ty.as_ref().unwrap().kind {
            TypeExprKind::Tuple(elems) => assert_eq!(elems.len(), 2),
            other => panic!("expected 2-tuple type, got {other:?}"),
        }
        match &f.params[1].ty.as_ref().unwrap().kind {
            TypeExprKind::Tuple(elems) => {
                assert_eq!(elems.len(), 2);
                assert!(matches!(&elems[0].kind, TypeExprKind::Tuple(inner) if inner.len() == 2));
                assert!(matches!(&elems[1].kind, TypeExprKind::Named { path, .. } if path[0].name == "i32"));
            }
            other => panic!("expected nested tuple type, got {other:?}"),
        }
        assert!(matches!(f.params[2].ty.as_ref().unwrap().kind, TypeExprKind::Unit));
        assert!(matches!(
            &f.params[3].ty.as_ref().unwrap().kind,
            TypeExprKind::Named { path, .. } if path[0].name == "u32"
        ));

        // Return type: (bool, u64)
        match &f.ret.as_ref().unwrap().kind {
            TypeExprKind::Tuple(elems) => assert_eq!(elems.len(), 2),
            other => panic!("expected tuple return type, got {other:?}"),
        }

        let stmts = &f.body.as_ref().unwrap().stmts;
        assert_eq!(stmts.len(), 6);

        // `let u = ();`
        assert!(matches!(
            &stmts[0].kind,
            StmtKind::Let { value: Expr { kind: ExprKind::Unit, .. }, .. }
        ));
        // `let grouped = (1 + 2);`
        assert!(matches!(
            &stmts[1].kind,
            StmtKind::Let { value: Expr { kind: ExprKind::Binary { op: BinaryOp::Add, .. }, .. }, .. }
        ));
        // `let pair = (p.1, p.0);`
        match &stmts[2].kind {
            StmtKind::Let { value, .. } => match &value.kind {
                ExprKind::TupleLit(elems) => {
                    assert_eq!(elems.len(), 2);
                    assert!(matches!(elems[0].kind, ExprKind::TupleIndex { index: 1, .. }));
                    assert!(matches!(elems[1].kind, ExprKind::TupleIndex { index: 0, .. }));
                }
                other => panic!("expected TupleLit, got {other:?}"),
            },
            other => panic!("expected Let, got {other:?}"),
        }
        // `let triple = (1, 2, 3,);`
        match &stmts[3].kind {
            StmtKind::Let { value, .. } => match &value.kind {
                ExprKind::TupleLit(elems) => assert_eq!(elems.len(), 3),
                other => panic!("expected 3-element TupleLit, got {other:?}"),
            },
            other => panic!("expected Let, got {other:?}"),
        }
        // `let first = (10, 20).0;`
        match &stmts[4].kind {
            StmtKind::Let { value, .. } => match &value.kind {
                ExprKind::TupleIndex { base, index: 0 } => {
                    assert!(matches!(&base.kind, ExprKind::TupleLit(elems) if elems.len() == 2));
                }
                other => panic!("expected TupleIndex on TupleLit, got {other:?}"),
            },
            other => panic!("expected Let, got {other:?}"),
        }

        // Reject 1-element tuple type and literal
        assert!(parse_err_codes("fn f(x: (u64,)) {}").contains(&"DL1001"));
        assert!(parse_err_codes("fn f() { let x = (1,); }").contains(&"DL1001"));
    }

    #[test]
    fn parse_let_tuple_destructuring() {
        let m = parse_ok(
            r#"
            fn destructure(p: (u64, u64), t: (u64, u64, u64)) -> u64 {
                let (a, b) = p;
                let (x, _, z,) = t;
                return a + b + x + z;
            }
            "#,
        );
        let ItemKind::Fn(f) = &m.items[0].kind else {
            panic!("expected fn");
        };
        let stmts = &f.body.as_ref().unwrap().stmts;
        assert_eq!(stmts.len(), 3);

        match &stmts[0].kind {
            StmtKind::LetTuple { names, value } => {
                let idents: Vec<&str> = names.iter().map(|n| n.name.as_str()).collect();
                assert_eq!(idents, vec!["a", "b"]);
                assert!(matches!(&value.kind, ExprKind::Ident(id) if id.name == "p"));
            }
            other => panic!("expected LetTuple, got {other:?}"),
        }
        match &stmts[1].kind {
            StmtKind::LetTuple { names, value } => {
                let idents: Vec<&str> = names.iter().map(|n| n.name.as_str()).collect();
                assert_eq!(idents, vec!["x", "_", "z"]);
                assert!(matches!(&value.kind, ExprKind::Ident(id) if id.name == "t"));
            }
            other => panic!("expected LetTuple, got {other:?}"),
        }

        // Reject fewer than 2 names
        assert!(parse_err_codes("fn f() { let (a) = x; }").contains(&"DL1001"));
        assert!(parse_err_codes("fn f() { let (a,) = x; }").contains(&"DL1001"));
        assert!(parse_err_codes("fn f() { let () = x; }").contains(&"DL1001"));
    }

    #[test]
    fn parse_match_tuple_patterns() {
        let m = parse_ok(
            r#"
            fn classify(p: (u64, bool), u: ()) -> u64 {
                match u {
                    () => 0,
                };
                return match p {
                    (0, false) => 1,
                    (x, true,) => x,
                    ((a, b), _) => a + b,
                    (y) => y,
                };
            }
            "#,
        );
        let ItemKind::Fn(f) = &m.items[0].kind else {
            panic!("expected fn");
        };
        let stmts = &f.body.as_ref().unwrap().stmts;

        // `match u { () => 0 }` keeps `()` as Wildcard
        match &stmts[0].kind {
            StmtKind::Expr(Expr {
                kind: ExprKind::Match { arms, .. },
                ..
            }) => {
                assert_eq!(arms.len(), 1);
                assert!(matches!(arms[0].pattern.kind, PatternKind::Wildcard));
            }
            other => panic!("expected match stmt, got {other:?}"),
        }

        // `return match p { ... }`
        match &stmts[1].kind {
            StmtKind::Return(Some(Expr {
                kind: ExprKind::Match { arms, .. },
                ..
            })) => {
                assert_eq!(arms.len(), 4);
                match &arms[0].pattern.kind {
                    PatternKind::Tuple(pats) => {
                        assert_eq!(pats.len(), 2);
                        assert!(matches!(pats[0].kind, PatternKind::Int(0)));
                        assert!(matches!(pats[1].kind, PatternKind::Bool(false)));
                    }
                    other => panic!("expected Tuple pattern, got {other:?}"),
                }
                match &arms[1].pattern.kind {
                    PatternKind::Tuple(pats) => {
                        assert_eq!(pats.len(), 2);
                        assert!(matches!(&pats[0].kind, PatternKind::Ident(id) if id.name == "x"));
                        assert!(matches!(pats[1].kind, PatternKind::Bool(true)));
                    }
                    other => panic!("expected Tuple pattern, got {other:?}"),
                }
                match &arms[2].pattern.kind {
                    PatternKind::Tuple(pats) => {
                        assert_eq!(pats.len(), 2);
                        assert!(matches!(&pats[0].kind, PatternKind::Tuple(inner) if inner.len() == 2));
                        assert!(matches!(pats[1].kind, PatternKind::Wildcard));
                    }
                    other => panic!("expected nested Tuple pattern, got {other:?}"),
                }
                assert!(matches!(&arms[3].pattern.kind, PatternKind::Ident(id) if id.name == "y"));
            }
            other => panic!("expected return match, got {other:?}"),
        }

        // Reject 1-element tuple pattern
        assert!(parse_err_codes("fn f(x: u64) { match x { (a,) => 1, } }").contains(&"DL1001"));
    }
}
