use std::collections::{HashMap, HashSet};

use derp_ast::*;
use derp_diag::{Diagnostic, Span};
use derp_hir::*;

use crate::resolve::{Checker, FnTemplateId, GenericEnv, ModId, MonoArg, TypeTemplateId};
use crate::typed::*;

impl<'a> Checker<'a> {
    pub fn check_all_bodies(&mut self) {
        while let Some((fn_id, tmpl_id, mono_args)) = self.pending_fn_bodies.pop_front() {
            let tmpl = self.fn_templates[tmpl_id.0].clone();
            let Some(body_ast) = tmpl.item.body.as_ref() else {
                continue;
            };
            let env = self.build_fn_generic_env(&tmpl, &mono_args);
            let ret_ty = self.program.get_fn(fn_id).ret.clone();
            let fn_span = self.program.get_fn(fn_id).span;

            let mut root_scope = HashMap::new();
            for p in &self.program.get_fn(fn_id).params {
                root_scope.insert(p.name.clone(), p.local);
            }

            let typed_block = {
                let mut fck = FnChecker {
                    checker: self,
                    fn_id,
                    mod_id: tmpl.mod_id,
                    env,
                    ret_ty: ret_ty.clone(),
                    ensures_exprs: tmpl.item.ensures.clone(),
                    scopes: vec![root_scope],
                    loop_depth: 0,
                };
                let mut req_stmts = Vec::new();
                for req in &tmpl.item.requires {
                    let cond = fck.check_expr(req, Some(&Ty::BOOL));
                    fck.expect_type(&Ty::BOOL, &cond.ty, req.span, "requires contract");
                    fck.check_contract_pure(&cond, "requires");
                    req_stmts.push(TypedStmt::Expr(TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::Assume,
                            args: vec![TypedCallArg {
                                mode: CallArgMode::Read,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: cond,
                                place: None,
                                span: req.span,
                            }],
                        },
                        ty: Ty::UNIT,
                        span: req.span,
                    }));
                }
                let mut blk = fck.check_block(body_ast);
                // Emit `ensures` checks on implicit fallthrough for `-> ()` functions
                if ret_ty == Ty::UNIT && !fck.ensures_exprs.is_empty() && !block_always_diverges(&blk) {
                    let ens_stmts = fck.build_unit_ensures_stmts(fn_span);
                    blk.stmts.extend(ens_stmts);
                }
                if !req_stmts.is_empty() {
                    req_stmts.extend(blk.stmts);
                    blk.stmts = req_stmts;
                }
                blk
            };

            // Explicit return reachability check (DL2003)
            if ret_ty != Ty::UNIT && ret_ty != Ty::Never && !block_always_diverges(&typed_block) {
                self.diags.push(
                    Diagnostic::error(
                        "DL2003",
                        fn_span,
                        format!(
                            "function `{}` does not return a value on all control-flow paths",
                            self.program.get_fn(fn_id).name
                        ),
                    )
                    .with_help("add an explicit `return expr;` on every reachable path"),
                );
            }

            self.typed_bodies.insert(fn_id, typed_block);
        }

        // Check top-level `static_assert(...)` items and emit a dummy static function for C23 `_Static_assert`.
        if !self.static_asserts.is_empty() {
            let asserts = self.static_asserts.clone();
            let fn_id = FnId(self.program.functions.len() as u32);
            self.program.functions.push(HirFnDef {
                id: fn_id,
                module_name: "main".to_string(),
                name: "__dl_static_asserts".to_string(),
                c_name: format!("dl_static_asserts_{}", fn_id.0),
                is_extern: false,
                is_export: false,
                is_test: false,
                is_irq_handler: false,
                is_variadic: false,
                abi: None,
                no_red_zone: false,
                section: None,
                params: Vec::new(),
                ret: Ty::UNIT,
                caps: CapSet::EMPTY,
                trusted_caps: CapSet::EMPTY,
                locals: Vec::new(),
                body: None,
                span: asserts[0].2,
            });
            let mut stmts = Vec::new();
            for (mod_id, sa, span) in asserts {
                let mut fck = FnChecker {
                    checker: self,
                    fn_id,
                    mod_id,
                    env: GenericEnv::default(),
                    ret_ty: Ty::UNIT,
                    ensures_exprs: Vec::new(),
                    scopes: vec![HashMap::new()],
                    loop_depth: 0,
                };
                stmts.push(fck.check_static_assert(&sa.cond, sa.msg.as_deref(), span));
            }
            self.typed_bodies.insert(
                fn_id,
                TypedBlock {
                    stmts,
                    span: self.program.get_fn(fn_id).span,
                },
            );
        }
    }
}

struct FnChecker<'a, 'b> {
    checker: &'b mut Checker<'a>,
    fn_id: FnId,
    mod_id: ModId,
    env: GenericEnv,
    ret_ty: Ty,
    ensures_exprs: Vec<Expr>,
    scopes: Vec<HashMap<String, LocalId>>,
    loop_depth: usize,
}

impl<'a, 'b> FnChecker<'a, 'b> {
    fn alloc_local(
        &mut self,
        name: String,
        ty: Ty,
        is_mut: bool,
        is_inout_ptr: bool,
        span: Span,
    ) -> LocalId {
        let locals = &mut self.checker.program.functions[self.fn_id.0 as usize].locals;
        let id = LocalId(locals.len() as u32);
        locals.push(HirLocal {
            id,
            name: name.clone(),
            ty,
            is_mut,
            is_inout_ptr,
            span,
        });
        if let Some(scope) = self.scopes.last_mut() {
            scope.insert(name, id);
        }
        id
    }

    fn alloc_temp_local(&mut self, ty: Ty, span: Span) -> LocalId {
        let locals = &mut self.checker.program.functions[self.fn_id.0 as usize].locals;
        let id = LocalId(locals.len() as u32);
        locals.push(HirLocal {
            id,
            name: format!("_tmp_{}", id.0),
            ty,
            is_mut: false,
            is_inout_ptr: false,
            span,
        });
        id
    }

    fn lookup_local(&self, name: &str) -> Option<LocalId> {
        for scope in self.scopes.iter().rev() {
            if let Some(&id) = scope.get(name) {
                return Some(id);
            }
        }
        None
    }

    fn local_ty(&self, id: LocalId) -> Ty {
        self.checker.program.functions[self.fn_id.0 as usize].locals[id.0 as usize]
            .ty
            .clone()
    }

    fn push_scope(&mut self) {
        self.scopes.push(HashMap::new());
    }

    fn pop_scope(&mut self) {
        self.scopes.pop();
    }

    fn types_compatible(&self, expected: &Ty, actual: &Ty) -> bool {
        if *actual == Ty::Never {
            return true;
        }
        if expected == actual {
            return true;
        }
        // Top-level function pointer capability & LockLevel subtyping:
        // pure / lower-lock coerces to effectful / higher-lock.
        if let (
            Ty::FnPtr {
                params: ep,
                ret: er,
                caps: ec,
                lock_level: el,
            },
            Ty::FnPtr {
                params: ap,
                ret: ar,
                caps: ac,
                lock_level: al,
            },
        ) = (expected, actual)
        {
            return ep == ap
                && er == ar
                && ac.is_subset_of(*ec)
                && crate::resolve::lock_level_le(*al, *el);
        }
        false
    }

    fn expect_type(&mut self, expected: &Ty, actual: &Ty, span: Span, context: &str) {
        if !self.types_compatible(expected, actual) {
            // If only LockLevel violates fn ptr subtyping, report DL4005 specifically.
            if let (
                Ty::FnPtr {
                    params: ep,
                    ret: er,
                    caps: ec,
                    lock_level: el,
                },
                Ty::FnPtr {
                    params: ap,
                    ret: ar,
                    caps: ac,
                    lock_level: al,
                },
            ) = (expected, actual)
            {
                if ep == ap
                    && er == ar
                    && ac.is_subset_of(*ec)
                    && !crate::resolve::lock_level_le(*al, *el)
                {
                    self.checker.diags.error(
                        "DL4005",
                        span,
                        format!(
                            "lock-level mismatch in {}: cannot coerce `{}` to `{}`",
                            context,
                            self.format_ty(actual),
                            self.format_ty(expected)
                        ),
                    );
                    return;
                }
            }
            self.checker.diags.error(
                "DL2002",
                span,
                format!(
                    "type mismatch in {}: expected `{}`, found `{}`",
                    context,
                    self.format_ty(expected),
                    self.format_ty(actual)
                ),
            );
        }
    }

    fn check_struct_field_access(
        &mut self,
        struct_mod: &str,
        struct_name: &str,
        is_dyn_interface: bool,
        field_name: &str,
        field_is_pub: bool,
        span: Span,
    ) {
        if field_is_pub || is_dyn_interface {
            return;
        }
        let cur_mod = &self.checker.modules[self.mod_id.0].path;
        if struct_mod != cur_mod {
            // Allow inherent `impl` methods on `Self` defined in another module of the same package
            // to access private fields of `Self`.
            let is_same_pkg_self_impl = if let Some(Ty::Struct(self_id)) = self.env.self_ty {
                if let HirTypeDef::Struct(sdef) = self.checker.program.get_type(self_id) {
                    sdef.module_name == struct_mod
                        && sdef.name == struct_name
                        && crate::resolve::same_package(struct_mod, cur_mod)
                } else {
                    false
                }
            } else {
                false
            };
            if !is_same_pkg_self_impl {
                self.checker.diags.error(
                    "DL2001",
                    span,
                    format!(
                        "field `{}` of struct `{}` is private",
                        field_name, struct_name
                    ),
                );
            }
        }
    }

    fn check_contract_pure(&mut self, expr: &TypedExpr, contract_kind: &str) {
        const FORBIDDEN_CONTRACT_CAPS: CapSet = CapSet(
            (Cap::Alloc as u16)
                | (Cap::Block as u16)
                | (Cap::Mmio as u16)
                | (Cap::Ffi as u16)
                | (Cap::RawPtr as u16)
                | (Cap::Asm as u16),
        );
        match &expr.kind {
            TypedExprKind::Int(_)
            | TypedExprKind::Float(_)
            | TypedExprKind::Bool(_)
            | TypedExprKind::Char(_)
            | TypedExprKind::Str(_)
            | TypedExprKind::Unit
            | TypedExprKind::Local(_)
            | TypedExprKind::Const(_)
            | TypedExprKind::Static(_)
            | TypedExprKind::FnRef(_)
            | TypedExprKind::BreakExpr
            | TypedExprKind::ContinueExpr => {}
            TypedExprKind::PlaceRead(p) => {
                for proj in &p.projections {
                    match proj {
                        TypedProjection::Deref { .. } => {
                            self.checker.diags.error(
                                "DL4002",
                                p.span,
                                format!(
                                    "`{}` contract cannot dereference raw pointers",
                                    contract_kind
                                ),
                            );
                        }
                        TypedProjection::Index { index, .. } => {
                            self.check_contract_pure(index, contract_kind);
                        }
                        _ => {}
                    }
                }
            }
            TypedExprKind::Move(inner)
            | TypedExprKind::Unary { expr: inner, .. }
            | TypedExprKind::DistinctWrap { inner, .. }
            | TypedExprKind::ArrayRepeat { value: inner, .. }
            | TypedExprKind::Cast { expr: inner, .. } => {
                self.check_contract_pure(inner, contract_kind);
            }
            TypedExprKind::Binary { lhs, rhs, .. } => {
                self.check_contract_pure(lhs, contract_kind);
                self.check_contract_pure(rhs, contract_kind);
            }
            TypedExprKind::Call { callee, args } => {
                let fdef = self.checker.program.get_fn(*callee);
                let bad_caps = fdef.caps.intersect(FORBIDDEN_CONTRACT_CAPS);
                if fdef.is_extern || !bad_caps.is_empty() {
                    self.checker.diags.error(
                        "DL4002",
                        expr.span,
                        format!(
                            "`{}` contract cannot call side-effecting function `{}`",
                            contract_kind, fdef.name
                        ),
                    );
                }
                for a in args {
                    if a.param_mode == ParamMode::Inout || a.mode == CallArgMode::Inout {
                        self.checker.diags.error(
                            "DL4002",
                            a.span,
                            format!(
                                "`{}` contract cannot mutate arguments via `inout`",
                                contract_kind
                            ),
                        );
                    }
                    self.check_contract_pure(&a.expr, contract_kind);
                }
            }
            TypedExprKind::CallIndirect { callee, args } => {
                self.check_contract_pure(callee, contract_kind);
                if let Ty::FnPtr { caps, .. } = callee.ty {
                    if !caps.intersect(FORBIDDEN_CONTRACT_CAPS).is_empty() {
                        self.checker.diags.error(
                            "DL4002",
                            expr.span,
                            format!(
                                "`{}` contract cannot call side-effecting function pointer",
                                contract_kind
                            ),
                        );
                    }
                }
                for a in args {
                    if a.param_mode == ParamMode::Inout || a.mode == CallArgMode::Inout {
                        self.checker.diags.error(
                            "DL4002",
                            a.span,
                            format!(
                                "`{}` contract cannot mutate arguments via `inout`",
                                contract_kind
                            ),
                        );
                    }
                    self.check_contract_pure(&a.expr, contract_kind);
                }
            }
            TypedExprKind::Intrinsic { op, args } => {
                let impure = matches!(
                    op,
                    HirIntrinsic::VolatileRead
                        | HirIntrinsic::VolatileWrite
                        | HirIntrinsic::RawPtr
                        | HirIntrinsic::RawMut
                        | HirIntrinsic::PtrAdd
                        | HirIntrinsic::AtomicStore(_)
                        | HirIntrinsic::AtomicFetchAdd(_)
                        | HirIntrinsic::AtomicFetchSub(_)
                        | HirIntrinsic::AtomicSwap(_)
                        | HirIntrinsic::AtomicCompareExchange { .. }
                        | HirIntrinsic::AtomicFence
                        | HirIntrinsic::BitfieldSet { .. }
                        | HirIntrinsic::WriteU16Le
                        | HirIntrinsic::WriteU32Le
                        | HirIntrinsic::WriteU64Le
                        | HirIntrinsic::WriteU16Be
                        | HirIntrinsic::WriteU32Be
                        | HirIntrinsic::WriteU64Be
                );
                if impure {
                    self.checker.diags.error(
                        "DL4002",
                        expr.span,
                        format!(
                            "`{}` contract cannot use side-effecting or raw-pointer intrinsic",
                            contract_kind
                        ),
                    );
                }
                for a in args {
                    if a.param_mode == ParamMode::Inout || a.mode == CallArgMode::Inout {
                        self.checker.diags.error(
                            "DL4002",
                            a.span,
                            format!(
                                "`{}` contract cannot mutate arguments via `inout`",
                                contract_kind
                            ),
                        );
                    }
                    self.check_contract_pure(&a.expr, contract_kind);
                }
            }
            TypedExprKind::StructLit { fields, .. } => {
                for (_, f) in fields {
                    self.check_contract_pure(f, contract_kind);
                }
            }
            TypedExprKind::EnumLit { fields, .. } => {
                for f in fields {
                    self.check_contract_pure(f, contract_kind);
                }
            }
            TypedExprKind::ArrayLit(es) | TypedExprKind::TupleLit(es) => {
                for e in es {
                    self.check_contract_pure(e, contract_kind);
                }
            }
            TypedExprKind::IfExpr {
                cond,
                then_expr,
                else_expr,
            } => {
                self.check_contract_pure(cond, contract_kind);
                self.check_contract_pure(then_expr, contract_kind);
                self.check_contract_pure(else_expr, contract_kind);
            }
            TypedExprKind::Match { scrutinee, arms } => {
                self.check_contract_pure(scrutinee, contract_kind);
                for arm in arms {
                    if let Some(g) = &arm.guard {
                        self.check_contract_pure(g, contract_kind);
                    }
                    self.check_contract_pure(&arm.body, contract_kind);
                }
            }
            TypedExprKind::TrustBlock { .. } => {
                self.checker.diags.error(
                    "DL4002",
                    expr.span,
                    format!("`{}` contract cannot contain a `trust` block", contract_kind),
                );
            }
            TypedExprKind::BlockExpr { tail, .. } => {
                if let Some(t) = tail {
                    self.check_contract_pure(t, contract_kind);
                }
            }
            TypedExprKind::Try { expr: inner, .. } => {
                self.check_contract_pure(inner, contract_kind);
            }
            TypedExprKind::ReturnExpr { value, .. } => {
                if let Some(v) = value {
                    self.check_contract_pure(v, contract_kind);
                }
            }
        }
    }

    fn build_unit_ensures_stmts(&mut self, span: Span) -> Vec<TypedStmt> {
        let ensures = self.ensures_exprs.clone();
        self.push_scope();
        let _res_local = self.alloc_local("result".to_string(), Ty::UNIT, false, false, span);
        let mut stmts = vec![TypedStmt::Let {
            local: _res_local,
            init: TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span,
            },
            span,
        }];
        for ens in &ensures {
            let cond = self.check_expr(ens, Some(&Ty::BOOL));
            self.expect_type(&Ty::BOOL, &cond.ty, ens.span, "ensures contract");
            self.check_contract_pure(&cond, "ensures");
            stmts.push(TypedStmt::Expr(TypedExpr {
                kind: TypedExprKind::Intrinsic {
                    op: HirIntrinsic::Assume,
                    args: vec![TypedCallArg {
                        mode: CallArgMode::Read,
                        param_mode: ParamMode::Read,
                        is_receiver: false,
                        expr: cond,
                        place: None,
                        span: ens.span,
                    }],
                },
                ty: Ty::UNIT,
                span: ens.span,
            }));
        }
        self.pop_scope();
        stmts
    }

    fn format_ty(&self, ty: &Ty) -> String {
        match ty {
            Ty::Prim(p) => p.name().to_string(),
            Ty::Atomic(p) => p.name().to_string(),
            Ty::UnsafeCell(elem) => format!("UnsafeCell[{}]", self.format_ty(elem)),
            Ty::Tuple(elems) => {
                let rendered: Vec<String> = elems.iter().map(|e| self.format_ty(e)).collect();
                if rendered.len() == 1 {
                    format!("({},)", rendered[0])
                } else {
                    format!("({})", rendered.join(", "))
                }
            }
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                let base = self.checker.program.get_type(*id).name().to_string();
                if let Some((_, args)) = self.checker.type_mono_args.get(id) {
                    if !args.is_empty() {
                        let rendered: Vec<String> = args
                            .iter()
                            .map(|a| match a {
                                MonoArg::Type(t) => self.format_ty(t),
                                MonoArg::Const(c) => c.to_string(),
                                MonoArg::Cap(cs) => cs.names().join(", "),
                            })
                            .collect();
                        return format!("{}[{}]", base, rendered.join(", "));
                    }
                }
                base
            }
            Ty::Array { elem, len } => format!("[{}; {}]", self.format_ty(elem), len),
            Ty::Slice(e) => format!("Slice[{}]", self.format_ty(e)),
            Ty::MutSlice(e) => format!("MutSlice[{}]", self.format_ty(e)),
            Ty::Ptr { is_mut, elem } => {
                if *is_mut {
                    format!("*mut {}", self.format_ty(elem))
                } else {
                    format!("*{}", self.format_ty(elem))
                }
            }
            Ty::FnPtr {
                params,
                ret,
                caps,
                lock_level,
            } => {
                let ps: Vec<String> = params.iter().map(|(_, t)| self.format_ty(t)).collect();
                let mut cap_parts: Vec<String> =
                    caps.names().into_iter().map(|s| s.to_string()).collect();
                if let Some(lvl) = lock_level {
                    cap_parts.push(format!("LockLevel <= {}", lvl));
                }
                if cap_parts.is_empty() {
                    format!("fn({}) -> {}", ps.join(", "), self.format_ty(ret))
                } else {
                    format!(
                        "fn({}) -> {} can({})",
                        ps.join(", "),
                        self.format_ty(ret),
                        cap_parts.join(", ")
                    )
                }
            }
            Ty::Never => "!".to_string(),
        }
    }

    fn supports_structural_eq(&self, ty: &Ty) -> bool {
        let mut visited = HashSet::new();
        self.supports_structural_eq_inner(ty, &mut visited)
    }

    fn supports_structural_eq_inner(&self, ty: &Ty, visited: &mut HashSet<TypeId>) -> bool {
        match ty {
            Ty::Atomic(_) | Ty::UnsafeCell(_) => false,
            Ty::Prim(_) | Ty::Ptr { .. } | Ty::FnPtr { .. } | Ty::Bitfield(_) | Ty::Never => true,
            Ty::Tuple(elems) => elems
                .iter()
                .all(|e| self.supports_structural_eq_inner(e, visited)),
            Ty::Array { elem, .. } | Ty::Slice(elem) | Ty::MutSlice(elem) => {
                self.supports_structural_eq_inner(elem, visited)
            }
            Ty::Distinct(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                match self.checker.program.get_type(*id) {
                    HirTypeDef::Distinct(d) => {
                        self.supports_structural_eq_inner(&d.underlying, visited)
                    }
                    _ => false,
                }
            }
            Ty::Struct(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                match self.checker.program.get_type(*id) {
                    HirTypeDef::Struct(s) => s
                        .fields
                        .iter()
                        .all(|f| self.supports_structural_eq_inner(&f.ty, visited)),
                    _ => false,
                }
            }
            Ty::Enum(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                match self.checker.program.get_type(*id) {
                    HirTypeDef::Enum(e) => e.variants.iter().all(|v| {
                        v.fields
                            .iter()
                            .all(|f| self.supports_structural_eq_inner(f, visited))
                    }),
                    _ => false,
                }
            }
        }
    }

    fn check_block(&mut self, block: &Block) -> TypedBlock {
        self.push_scope();
        let mut stmts = Vec::with_capacity(block.stmts.len());
        for stmt in &block.stmts {
            stmts.push(self.check_stmt(stmt));
        }
        self.pop_scope();
        TypedBlock {
            stmts,
            span: block.span,
        }
    }

    fn check_stmt(&mut self, stmt: &Stmt) -> TypedStmt {
        match &stmt.kind {
            StmtKind::Let { name, ty, value } => {
                let expected = ty
                    .as_ref()
                    .map(|t| self.checker.resolve_type_expr(self.mod_id, t, &self.env));
                let init = self.check_expr(value, expected.as_ref());
                let final_ty = if let Some(exp) = expected {
                    self.expect_type(&exp, &init.ty, value.span, "let binding");
                    exp
                } else {
                    init.ty.clone()
                };
                let local = self.alloc_local(name.name.clone(), final_ty, false, false, stmt.span);
                TypedStmt::Let {
                    local,
                    init,
                    span: stmt.span,
                }
            }
            StmtKind::Var { name, ty, value } => {
                let expected = ty
                    .as_ref()
                    .map(|t| self.checker.resolve_type_expr(self.mod_id, t, &self.env));
                let init = self.check_expr(value, expected.as_ref());
                let final_ty = if let Some(exp) = expected {
                    self.expect_type(&exp, &init.ty, value.span, "var binding");
                    exp
                } else {
                    init.ty.clone()
                };
                let local = self.alloc_local(name.name.clone(), final_ty, true, false, stmt.span);
                TypedStmt::Let {
                    local,
                    init,
                    span: stmt.span,
                }
            }
            StmtKind::LetInout { name, place } => {
                let typed_place = self.check_place(place);
                let local = self.alloc_local(
                    name.name.clone(),
                    typed_place.ty.clone(),
                    true,
                    true,
                    stmt.span,
                );
                TypedStmt::LetInout {
                    local,
                    place: typed_place,
                    span: stmt.span,
                }
            }
            StmtKind::Unpack {
                path,
                fields,
                value,
            } => {
                let is_explicit_move = matches!(&value.kind, ExprKind::Move(_));
                let val_expr = self.check_expr(value, None);
                let val_ty = val_expr.ty.clone();
                if self.checker.program.type_kind(&val_ty).is_linear()
                    && !is_explicit_move
                    && matches!(&val_expr.kind, TypedExprKind::Local(_) | TypedExprKind::PlaceRead(_))
                {
                    self.checker.diags.push(
                        Diagnostic::error(
                            "DL3004",
                            value.span,
                            "missing `move` when unpacking linear value",
                        )
                        .with_help("write `let Type { ... } = move expr;`"),
                    );
                }

                let temp_local =
                    self.alloc_local("__unpack".to_string(), val_ty.clone(), false, false, stmt.span);
                let mut bindings = Vec::new();

                if let Ty::Struct(type_id) = val_ty {
                    let (struct_mod, struct_name, is_dyn, struct_fields) = match self.checker.program.get_type(type_id) {
                        HirTypeDef::Struct(s) => (
                            s.module_name.clone(),
                            s.name.clone(),
                            s.is_dyn_interface,
                            s.fields
                                .iter()
                                .map(|f| (f.name.clone(), f.ty.clone(), f.is_pub))
                                .collect::<Vec<_>>(),
                        ),
                        _ => (String::new(), String::new(), false, Vec::new()),
                    };
                    let expected_name = path.last().map(|id| id.name.as_str()).unwrap_or("");
                    let base_struct_name = struct_name.split('[').next().unwrap_or(&struct_name);
                    if !expected_name.is_empty() && base_struct_name != expected_name {
                        self.checker.diags.error(
                            "DL2002",
                            stmt.span,
                            format!(
                                "cannot unpack `{}` as `{}`",
                                struct_name, expected_name
                            ),
                        );
                    }

                    let mut seen = vec![false; struct_fields.len()];
                    for (field_ident, bind_ident) in fields {
                        if let Some((idx, (_, fty, fis_pub))) = struct_fields
                            .iter()
                            .enumerate()
                            .find(|(_, (n, _, _))| n == &field_ident.name)
                        {
                            self.check_struct_field_access(
                                &struct_mod,
                                &struct_name,
                                is_dyn,
                                &field_ident.name,
                                *fis_pub,
                                field_ident.span,
                            );
                            if seen[idx] {
                                self.checker.diags.error(
                                    "DL2002",
                                    field_ident.span,
                                    format!("duplicate field `{}` in struct unpack", field_ident.name),
                                );
                                continue;
                            }
                            seen[idx] = true;
                            if bind_ident.name == "_" {
                                if self.checker.program.type_kind(fty).is_linear() {
                                    self.checker.diags.push(
                                        Diagnostic::error(
                                            "DL3101",
                                            bind_ident.span,
                                            format!(
                                                "cannot discard linear field `{}` with `_`",
                                                field_ident.name
                                            ),
                                        )
                                        .with_help("bind the linear field to a variable and consume it"),
                                    );
                                }
                                bindings.push((
                                    idx,
                                    field_ident.name.clone(),
                                    None,
                                    fty.clone(),
                                    bind_ident.span,
                                ));
                            } else {
                                let local = self.alloc_local(
                                    bind_ident.name.clone(),
                                    fty.clone(),
                                    false,
                                    false,
                                    bind_ident.span,
                                );
                                bindings.push((
                                    idx,
                                    field_ident.name.clone(),
                                    Some(local),
                                    fty.clone(),
                                    bind_ident.span,
                                ));
                            }
                        } else {
                            self.checker.diags.error(
                                "DL2001",
                                field_ident.span,
                                format!(
                                    "struct `{}` has no field `{}`",
                                    struct_name, field_ident.name
                                ),
                            );
                        }
                    }

                    for (idx, (fname, _, _)) in struct_fields.iter().enumerate() {
                        if !seen[idx] {
                            self.checker.diags.error(
                                "DL2002",
                                stmt.span,
                                format!(
                                    "missing field `{}` when unpacking struct `{}`",
                                    fname, struct_name
                                ),
                            );
                        }
                    }
                } else if val_ty != Ty::Never {
                    self.checker.diags.error(
                        "DL2002",
                        value.span,
                        "can only unpack a struct value",
                    );
                }

                TypedStmt::Unpack {
                    temp_local,
                    bindings,
                    value: val_expr,
                    span: stmt.span,
                }
            }
            StmtKind::LetTuple { names, value } => {
                let is_explicit_move = matches!(&value.kind, ExprKind::Move(_));
                let val_expr = self.check_expr(value, None);
                let val_ty = val_expr.ty.clone();
                if self.checker.program.type_kind(&val_ty).is_linear()
                    && !is_explicit_move
                    && matches!(
                        &val_expr.kind,
                        TypedExprKind::Local(_) | TypedExprKind::PlaceRead(_)
                    )
                {
                    self.checker.diags.push(
                        Diagnostic::error(
                            "DL3004",
                            value.span,
                            "missing `move` when destructuring linear tuple",
                        )
                        .with_help("write `let (a, b) = move expr;`"),
                    );
                }

                let temp_local = self.alloc_local(
                    "__tuple".to_string(),
                    val_ty.clone(),
                    false,
                    false,
                    stmt.span,
                );
                let mut bindings = Vec::new();

                if let Ty::Tuple(ref elem_tys) = val_ty {
                    if names.len() != elem_tys.len() {
                        self.checker.diags.error(
                            "DL2002",
                            stmt.span,
                            format!(
                                "tuple destructuring expects {} element(s), found {}",
                                elem_tys.len(),
                                names.len()
                            ),
                        );
                    }
                    for (idx, (ident, ety)) in names.iter().zip(elem_tys.iter()).enumerate() {
                        if ident.name == "_" {
                            if self.checker.program.type_kind(ety).is_linear() {
                                self.checker.diags.push(
                                    Diagnostic::error(
                                        "DL3101",
                                        ident.span,
                                        format!(
                                            "cannot discard linear tuple element `.{}` with `_`",
                                            idx
                                        ),
                                    )
                                    .with_help(
                                        "bind the linear element to a variable and consume it",
                                    ),
                                );
                            }
                            bindings.push((idx, None, ety.clone(), ident.span));
                        } else {
                            let local = self.alloc_local(
                                ident.name.clone(),
                                ety.clone(),
                                false,
                                false,
                                ident.span,
                            );
                            bindings.push((idx, Some(local), ety.clone(), ident.span));
                        }
                    }
                } else if val_ty != Ty::Never {
                    self.checker.diags.error(
                        "DL2002",
                        value.span,
                        format!(
                            "cannot destructure non-tuple type `{}`",
                            self.format_ty(&val_ty)
                        ),
                    );
                }

                TypedStmt::LetTuple {
                    temp_local,
                    bindings,
                    value: val_expr,
                    span: stmt.span,
                }
            }
            StmtKind::Assign { target, op, value } => {
                let mut pre_stmt: Option<TypedStmt> = None;
                let place = if let Some(p) = self.try_check_place(target) {
                    p
                } else if let ExprKind::Deref(inner) = &target.kind {
                    let ptr_expr = self.check_expr(inner, None);
                    let (elem_ty, is_mut_ptr) = match &ptr_expr.ty {
                        Ty::Ptr { is_mut, elem } => ((**elem).clone(), *is_mut),
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                target.span,
                                format!(
                                    "cannot dereference non-pointer type `{}`",
                                    self.format_ty(&ptr_expr.ty)
                                ),
                            );
                            (Ty::UNIT, false)
                        }
                    };
                    let tmp = self.alloc_temp_local(ptr_expr.ty.clone(), inner.span);
                    pre_stmt = Some(TypedStmt::Let {
                        local: tmp,
                        init: ptr_expr,
                        span: inner.span,
                    });
                    TypedPlace {
                        base: tmp,
                        projections: vec![TypedProjection::Deref {
                            elem_ty: elem_ty.clone(),
                            is_mut_ptr,
                        }],
                        ty: elem_ty,
                        span: target.span,
                    }
                } else {
                    self.check_place(target)
                };
                let val = self.check_expr(value, Some(&place.ty));
                match op {
                    AssignOp::Assign => {
                        self.expect_type(&place.ty, &val.ty, value.span, "assignment");
                    }
                    AssignOp::AddAssign
                    | AssignOp::SubAssign
                    | AssignOp::MulAssign
                    | AssignOp::DivAssign
                    | AssignOp::RemAssign => {
                        if !matches!(place.ty, Ty::Prim(p) if p.is_int() || p.is_float()) {
                            self.checker.diags.error(
                                "DL2002",
                                stmt.span,
                                "compound arithmetic assignment requires numeric type",
                            );
                        }
                        self.expect_type(&place.ty, &val.ty, value.span, "compound assignment");
                    }
                    AssignOp::BitAndAssign
                    | AssignOp::BitOrAssign
                    | AssignOp::BitXorAssign
                    | AssignOp::ShlAssign
                    | AssignOp::ShrAssign => {
                        if !matches!(place.ty, Ty::Prim(p) if p.is_int()) {
                            self.checker.diags.error(
                                "DL2002",
                                stmt.span,
                                "compound bitwise assignment requires integer type",
                            );
                        }
                        if matches!(op, AssignOp::BitAndAssign | AssignOp::BitOrAssign | AssignOp::BitXorAssign) {
                            self.expect_type(&place.ty, &val.ty, value.span, "compound assignment");
                        } else if !matches!(val.ty, Ty::Prim(p) if p.is_int()) {
                            self.checker.diags.error(
                                "DL2002",
                                value.span,
                                "shift amount must be an integer",
                            );
                        }
                    }
                }
                let assign_stmt = TypedStmt::Assign {
                    place,
                    op: *op,
                    value: val,
                    span: stmt.span,
                };
                if let Some(let_tmp) = pre_stmt {
                    TypedStmt::Block(TypedBlock {
                        stmts: vec![let_tmp, assign_stmt],
                        span: stmt.span,
                    })
                } else {
                    assign_stmt
                }
            }
            StmtKind::Expr(e) => {
                if let ExprKind::Call { callee, args } = &e.kind {
                    if let ExprKind::Ident(id) = &callee.kind {
                        if id.name == "ensure"
                            && self.lookup_local(&id.name).is_none()
                            && self.checker.lookup_fn_template_single(self.mod_id, &id.name).is_none()
                        {
                            return self.check_ensure_stmt(args, stmt.span);
                        }
                    }
                }
                TypedStmt::Expr(self.check_expr(e, None))
            }
            StmtKind::Return(opt_expr) => {
                let ret_ty = self.ret_ty.clone();
                let (val, is_err_return) = match opt_expr {
                    Some(e) => {
                        let te = self.check_expr(e, Some(&ret_ty));
                        self.expect_type(&ret_ty, &te.ty, e.span, "return statement");
                        let is_err = self.is_err_return_expr(&te);
                        (Some(te), is_err)
                    }
                    None => {
                        self.expect_type(&ret_ty, &Ty::UNIT, stmt.span, "return statement");
                        (None, false)
                    }
                };
                if !self.ensures_exprs.is_empty() {
                    if let Some(te) = val {
                        self.push_scope();
                        let res_local = self.alloc_local(
                            "result".to_string(),
                            ret_ty.clone(),
                            false,
                            false,
                            stmt.span,
                        );
                        let ensures = self.ensures_exprs.clone();
                        let mut stmts = vec![TypedStmt::Let {
                            local: res_local,
                            init: te,
                            span: stmt.span,
                        }];
                        for ens in &ensures {
                            let cond = self.check_expr(ens, Some(&Ty::BOOL));
                            self.expect_type(&Ty::BOOL, &cond.ty, ens.span, "ensures contract");
                            self.check_contract_pure(&cond, "ensures");
                            stmts.push(TypedStmt::Expr(TypedExpr {
                                kind: TypedExprKind::Intrinsic {
                                    op: HirIntrinsic::Assume,
                                    args: vec![TypedCallArg {
                                        mode: CallArgMode::Read,
                                        param_mode: ParamMode::Read,
                                        is_receiver: false,
                                        expr: cond,
                                        place: None,
                                        span: ens.span,
                                    }],
                                },
                                ty: Ty::UNIT,
                                span: ens.span,
                            }));
                        }
                        self.pop_scope();
                        let ret_val = TypedExpr {
                            kind: TypedExprKind::Local(res_local),
                            ty: ret_ty,
                            span: stmt.span,
                        };
                        stmts.push(TypedStmt::Return {
                            value: Some(ret_val),
                            is_err_return,
                            span: stmt.span,
                        });
                        return TypedStmt::Block(TypedBlock {
                            stmts,
                            span: stmt.span,
                        });
                    } else {
                        let mut stmts = self.build_unit_ensures_stmts(stmt.span);
                        stmts.push(TypedStmt::Return {
                            value: None,
                            is_err_return: false,
                            span: stmt.span,
                        });
                        return TypedStmt::Block(TypedBlock {
                            stmts,
                            span: stmt.span,
                        });
                    }
                }
                TypedStmt::Return {
                    value: val,
                    is_err_return,
                    span: stmt.span,
                }
            }
            StmtKind::Defer(inner) => {
                let s = self.check_stmt(inner);
                TypedStmt::Defer(Box::new(s), stmt.span)
            }
            StmtKind::ErrDefer(inner) => {
                let s = self.check_stmt(inner);
                TypedStmt::ErrDefer(Box::new(s), stmt.span)
            }
            StmtKind::If {
                cond,
                then_block,
                else_branch,
            } => {
                let cond_expr = self.check_expr(cond, Some(&Ty::BOOL));
                self.expect_type(&Ty::BOOL, &cond_expr.ty, cond.span, "if condition");
                let then_b = self.check_block(then_block);
                let else_b = else_branch.as_ref().map(|eb| match eb {
                    ElseBranch::Block(b) => self.check_block(b),
                    ElseBranch::If(if_stmt) => {
                        let s = self.check_stmt(if_stmt);
                        TypedBlock {
                            stmts: vec![s],
                            span: if_stmt.span,
                        }
                    }
                });
                TypedStmt::If {
                    cond: cond_expr,
                    then_block: then_b,
                    else_block: else_b,
                    span: stmt.span,
                }
            }
            StmtKind::While { cond, body } => {
                let cond_expr = self.check_expr(cond, Some(&Ty::BOOL));
                self.expect_type(&Ty::BOOL, &cond_expr.ty, cond.span, "while condition");
                self.loop_depth += 1;
                let b = self.check_block(body);
                self.loop_depth -= 1;
                TypedStmt::While {
                    cond: cond_expr,
                    body: b,
                    span: stmt.span,
                }
            }
            StmtKind::Loop { body } => {
                self.loop_depth += 1;
                let b = self.check_block(body);
                self.loop_depth -= 1;
                TypedStmt::Loop {
                    body: b,
                    span: stmt.span,
                }
            }
            StmtKind::For {
                var,
                start,
                end,
                inclusive,
                body,
            } => {
                let usize_ty = Ty::Prim(PrimType::Usize);
                let (start_e, end_e, iter_ty) = if matches!(
                    &start.kind,
                    ExprKind::Int { suffix: None, .. }
                ) && !matches!(&end.kind, ExprKind::Int { suffix: None, .. })
                {
                    let end_e = self.check_expr(end, None);
                    let iter_ty = if matches!(end_e.ty, Ty::Prim(p) if p.is_int()) {
                        end_e.ty.clone()
                    } else {
                        self.checker.diags.error(
                            "DL2002",
                            end.span,
                            "for loop range end must be an integer",
                        );
                        usize_ty
                    };
                    let start_e = self.check_expr(start, Some(&iter_ty));
                    (start_e, end_e, iter_ty)
                } else {
                    let start_hint = match &end.kind {
                        ExprKind::Int { suffix: None, .. } => Some(&usize_ty),
                        _ => None,
                    };
                    let start_e = self.check_expr(start, start_hint);
                    let iter_ty = if matches!(start_e.ty, Ty::Prim(p) if p.is_int()) {
                        start_e.ty.clone()
                    } else {
                        self.checker.diags.error(
                            "DL2002",
                            start.span,
                            "for loop range start must be an integer",
                        );
                        usize_ty
                    };
                    let end_e = self.check_expr(end, Some(&iter_ty));
                    (start_e, end_e, iter_ty)
                };
                self.expect_type(&iter_ty, &end_e.ty, end.span, "for loop range");

                self.push_scope();
                let var_local = self.alloc_local(var.name.clone(), iter_ty, false, false, var.span);
                self.loop_depth += 1;
                let b = self.check_block(body);
                self.loop_depth -= 1;
                self.pop_scope();
                TypedStmt::For {
                    var: var_local,
                    start: start_e,
                    end: end_e,
                    inclusive: *inclusive,
                    body: b,
                    span: stmt.span,
                }
            }
            StmtKind::ForEach {
                index_var,
                var,
                iterable,
                body,
            } => {
                let iter_place = self.try_check_place(iterable);
                let iter_e = self.check_expr(iterable, None);
                let elem_ty = match &iter_e.ty {
                    Ty::Slice(elem) | Ty::MutSlice(elem) | Ty::Array { elem, .. } => (**elem).clone(),
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            iterable.span,
                            format!(
                                "`for .. in` requires a `Slice[T]`, `MutSlice[T]`, or array `[T; N]`, found `{}`",
                                self.format_ty(&iter_e.ty)
                            ),
                        );
                        Ty::UNIT
                    }
                };
                if self.checker.program.type_kind(&elem_ty) != Kind::Copy {
                    self.checker.diags.error(
                        "DL3001",
                        iterable.span,
                        format!(
                            "cannot iterate by value over non-Copy element type `{}`",
                            self.format_ty(&elem_ty)
                        ),
                    );
                }

                self.push_scope();
                let idx_local = index_var.as_ref().map(|iv| {
                    self.alloc_local(
                        iv.name.clone(),
                        Ty::Prim(PrimType::Usize),
                        false,
                        false,
                        iv.span,
                    )
                });
                let var_local = self.alloc_local(var.name.clone(), elem_ty, false, false, var.span);
                self.loop_depth += 1;
                let b = self.check_block(body);
                self.loop_depth -= 1;
                self.pop_scope();
                TypedStmt::ForEach {
                    index_var: idx_local,
                    var: var_local,
                    iterable: iter_e,
                    iterable_place: iter_place,
                    body: b,
                    span: stmt.span,
                }
            }
            StmtKind::Break => {
                if self.loop_depth == 0 {
                    self.checker
                        .diags
                        .error("DL2002", stmt.span, "`break` outside of a loop");
                }
                TypedStmt::Break(stmt.span)
            }
            StmtKind::Continue => {
                if self.loop_depth == 0 {
                    self.checker
                        .diags
                        .error("DL2002", stmt.span, "`continue` outside of a loop");
                }
                TypedStmt::Continue(stmt.span)
            }
            StmtKind::Block(b) => TypedStmt::Block(self.check_block(b)),
            StmtKind::Trust { caps, body } => {
                let cap_names: Vec<(String, Span)> =
                    caps.iter().map(|c| (c.name.clone(), c.span)).collect();
                let b = self.check_block(body);
                TypedStmt::Trust {
                    caps: cap_names,
                    body: b,
                }
            }
            StmtKind::Asm {
                template,
                operands,
                clobbers,
            } => {
                let mut inputs = Vec::new();
                let mut outputs = Vec::new();
                for op in operands {
                    match op {
                        AsmOperand::In { expr, span } => {
                            let te = self.check_expr(expr, None);
                            if !is_asm_scalar_ty(&te.ty) {
                                self.checker.diags.error(
                                    "DL2002",
                                    *span,
                                    format!(
                                        "inline asm `in` operand must be an integer, pointer, or bool, found `{}`",
                                        self.format_ty(&te.ty)
                                    ),
                                );
                            }
                            inputs.push(te);
                        }
                        AsmOperand::Out { place, span } => {
                            let tp = self.check_place(place);
                            if !is_asm_scalar_ty(&tp.ty) {
                                self.checker.diags.error(
                                    "DL2002",
                                    *span,
                                    format!(
                                        "inline asm `out` operand must be an integer, pointer, or bool, found `{}`",
                                        self.format_ty(&tp.ty)
                                    ),
                                );
                            }
                            outputs.push(tp);
                        }
                    }
                }
                TypedStmt::Asm {
                    template: template.clone(),
                    inputs,
                    outputs,
                    clobbers: clobbers.clone(),
                    span: stmt.span,
                }
            }
            StmtKind::StaticAssert { cond, msg } => {
                self.check_static_assert(cond, msg.as_deref(), stmt.span)
            }
            StmtKind::LockScope { level, body } => {
                let b = self.check_block(body);
                TypedStmt::LockScope {
                    level: *level,
                    body: b,
                    span: stmt.span,
                }
            }
        }
    }

    fn check_static_assert(&mut self, cond: &Expr, msg: Option<&str>, span: Span) -> TypedStmt {
        let te = self.check_expr(cond, Some(&Ty::BOOL));
        self.expect_type(&Ty::BOOL, &te.ty, cond.span, "static_assert condition");
        if let Some(crate::resolve::ConstEvalVal::Bool(false)) =
            self.checker.eval_const_expr(self.mod_id, cond, &self.env)
        {
            let m = msg.unwrap_or("static assertion failed");
            self.checker
                .diags
                .error("DL2008", span, format!("static_assert failed: {}", m));
        }
        TypedStmt::StaticAssert {
            cond: te,
            msg: msg.unwrap_or("static assertion failed").to_string(),
            span,
        }
    }

    fn is_err_return_expr(&self, expr: &TypedExpr) -> bool {
        if let Ty::Enum(ret_enum_id) = self.ret_ty {
            if let HirTypeDef::Enum(edef) = self.checker.program.get_type(ret_enum_id) {
                if edef.is_result || edef.is_option {
                    if let TypedExprKind::EnumLit {
                        type_id,
                        variant_idx,
                        ..
                    } = &expr.kind
                    {
                        return *type_id == ret_enum_id && *variant_idx == 1;
                    }
                }
            }
        }
        false
    }

    fn check_place(&mut self, expr: &Expr) -> TypedPlace {
        match self.try_check_place(expr) {
            Some(p) => p,
            None => {
                let e = self.check_expr(expr, None);
                self.checker
                    .diags
                    .error("DL2002", expr.span, "expected an assignable/borrowable place");
                let tmp = self.alloc_temp_local(e.ty.clone(), expr.span);
                TypedPlace {
                    base: tmp,
                    projections: Vec::new(),
                    ty: e.ty,
                    span: expr.span,
                }
            }
        }
    }

    fn try_check_place(&mut self, expr: &Expr) -> Option<TypedPlace> {
        match &expr.kind {
            ExprKind::Ident(id) => {
                let local = self.lookup_local(&id.name)?;
                let ty = self.local_ty(local);
                Some(TypedPlace {
                    base: local,
                    projections: Vec::new(),
                    ty,
                    span: expr.span,
                })
            }
            ExprKind::Field { base, field } => {
                let mut place = self.try_check_place(base)?;
                if let Ty::Struct(type_id) = place.ty {
                    let found = match self.checker.program.get_type(type_id) {
                        HirTypeDef::Struct(sdef) => sdef
                            .fields
                            .iter()
                            .enumerate()
                            .find(|(_, f)| f.name == field.name)
                            .map(|(idx, f)| {
                                (
                                    idx,
                                    f.ty.clone(),
                                    f.is_pub,
                                    sdef.module_name.clone(),
                                    sdef.name.clone(),
                                    sdef.is_dyn_interface,
                                )
                            }),
                        _ => None,
                    };
                    if let Some((idx, fty, fis_pub, smod, sname, is_dyn)) = found {
                        self.check_struct_field_access(
                            &smod,
                            &sname,
                            is_dyn,
                            &field.name,
                            fis_pub,
                            field.span,
                        );
                        place.projections.push(TypedProjection::Field {
                            index: idx,
                            name: field.name.clone(),
                            ty: fty.clone(),
                        });
                        place.ty = fty;
                        place.span = expr.span;
                        return Some(place);
                    }
                }
                self.checker.diags.error(
                    "DL2001",
                    field.span,
                    format!(
                        "no field `{}` on type `{}`",
                        field.name,
                        self.format_ty(&place.ty)
                    ),
                );
                Some(place)
            }
            ExprKind::TupleIndex { base, index } => {
                let mut place = self.try_check_place(base)?;
                if let Ty::Tuple(ref elems) = place.ty {
                    let idx = *index as usize;
                    if idx < elems.len() {
                        let elem_ty = elems[idx].clone();
                        place.projections.push(TypedProjection::TupleField {
                            index: idx,
                            ty: elem_ty.clone(),
                        });
                        place.ty = elem_ty;
                        place.span = expr.span;
                        return Some(place);
                    } else {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!(
                                "tuple index `.{}` out of bounds for `{}`",
                                index,
                                self.format_ty(&place.ty)
                            ),
                        );
                        return Some(place);
                    }
                }
                if *index == 0 {
                    if let Ty::Distinct(type_id) = place.ty {
                        if let HirTypeDef::Distinct(ddef) = self.checker.program.get_type(type_id) {
                            let inner = ddef.underlying.clone();
                            place
                                .projections
                                .push(TypedProjection::DistinctInner { ty: inner.clone() });
                            place.ty = inner;
                            place.span = expr.span;
                            return Some(place);
                        }
                    }
                }
                self.checker.diags.error(
                    "DL2002",
                    expr.span,
                    format!(
                        "cannot access `.{}` on type `{}`",
                        index,
                        self.format_ty(&place.ty)
                    ),
                );
                Some(place)
            }
            ExprKind::Bracket { lhs, args } if args.len() == 1 => {
                let mut place = self.try_check_place(lhs)?;
                let idx_expr = self.check_expr(&args[0], Some(&Ty::Prim(PrimType::Usize)));
                if !matches!(idx_expr.ty, Ty::Prim(p) if p.is_int()) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        "array/slice index must be an integer",
                    );
                }
                let elem_ty = match &place.ty {
                    Ty::Array { elem, .. } | Ty::Slice(elem) | Ty::MutSlice(elem) => {
                        (**elem).clone()
                    }
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!("cannot index type `{}`", self.format_ty(&place.ty)),
                        );
                        Ty::UNIT
                    }
                };
                place.projections.push(TypedProjection::Index {
                    index: Box::new(idx_expr),
                    elem_ty: elem_ty.clone(),
                });
                place.ty = elem_ty;
                place.span = expr.span;
                Some(place)
            }
            ExprKind::Deref(inner) => {
                // Only treat `*place` as a direct place; `*rvalue_ptr` is materialized by the caller
                // (e.g., `ExprKind::Deref` block-expr or `StmtKind::Assign` temp binding).
                let mut place = self.try_check_place(inner)?;
                match &place.ty {
                    Ty::Ptr { is_mut, elem } => {
                        let elem_ty = (**elem).clone();
                        let is_mut_ptr = *is_mut;
                        place.projections.push(TypedProjection::Deref {
                            elem_ty: elem_ty.clone(),
                            is_mut_ptr,
                        });
                        place.ty = elem_ty;
                        place.span = expr.span;
                        Some(place)
                    }
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!("cannot dereference non-pointer type `{}`", self.format_ty(&place.ty)),
                        );
                        Some(place)
                    }
                }
            }
            _ => None,
        }
    }

    fn check_expr(&mut self, expr: &Expr, expected: Option<&Ty>) -> TypedExpr {
        match &expr.kind {
            ExprKind::Int { value, suffix } => {
                let ty = if let Some(suf) = suffix {
                    match PrimType::from_name(suf) {
                        Some(p) if p.is_int() => Ty::Prim(p),
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                expr.span,
                                format!("invalid integer literal suffix `{}`", suf),
                            );
                            Ty::Prim(PrimType::I64)
                        }
                    }
                } else if let Some(Ty::Prim(p)) = expected {
                    if p.is_int() {
                        Ty::Prim(*p)
                    } else if *value > i64::MAX as u128 {
                        Ty::Prim(PrimType::U64)
                    } else {
                        Ty::Prim(PrimType::I64)
                    }
                } else if *value > i64::MAX as u128 {
                    Ty::Prim(PrimType::U64)
                } else {
                    Ty::Prim(PrimType::I64)
                };
                TypedExpr {
                    kind: TypedExprKind::Int(*value),
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::Float { value, suffix } => {
                let ty = if let Some(suf) = suffix {
                    match PrimType::from_name(suf) {
                        Some(p) if p.is_float() => Ty::Prim(p),
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                expr.span,
                                format!("invalid float literal suffix `{}`", suf),
                            );
                            Ty::Prim(PrimType::F64)
                        }
                    }
                } else if let Some(Ty::Prim(p)) = expected {
                    if p.is_float() {
                        Ty::Prim(*p)
                    } else {
                        Ty::Prim(PrimType::F64)
                    }
                } else {
                    Ty::Prim(PrimType::F64)
                };
                TypedExpr {
                    kind: TypedExprKind::Float(*value),
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::Bool(b) => TypedExpr {
                kind: TypedExprKind::Bool(*b),
                ty: Ty::BOOL,
                span: expr.span,
            },
            ExprKind::Char(c) => TypedExpr {
                kind: TypedExprKind::Char(*c),
                ty: Ty::Prim(PrimType::U8),
                span: expr.span,
            },
            ExprKind::Str(s) => TypedExpr {
                kind: TypedExprKind::Str(s.clone()),
                ty: Ty::Slice(Box::new(Ty::Prim(PrimType::U8))),
                span: expr.span,
            },
            ExprKind::Unit => TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span: expr.span,
            },
            ExprKind::TupleLit(elems) => {
                let exp_elems = match expected {
                    Some(Ty::Tuple(ts)) => Some(ts.as_slice()),
                    _ => None,
                };
                let mut typed_elems = Vec::with_capacity(elems.len());
                let mut elem_tys = Vec::with_capacity(elems.len());
                for (i, e) in elems.iter().enumerate() {
                    let exp = exp_elems.and_then(|ts| ts.get(i));
                    let te = self.check_expr(e, exp);
                    elem_tys.push(te.ty.clone());
                    typed_elems.push(te);
                }
                TypedExpr {
                    kind: TypedExprKind::TupleLit(typed_elems),
                    ty: Ty::Tuple(elem_tys),
                    span: expr.span,
                }
            }
            ExprKind::Ident(id) => self.check_ident(id, expected),
            ExprKind::Move(inner) => {
                let te = self.check_expr(inner, expected);
                let ty = te.ty.clone();
                TypedExpr {
                    kind: TypedExprKind::Move(Box::new(te)),
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::Deref(inner) => {
                if let Some(p) = self.try_check_place(expr) {
                    let ty = p.ty.clone();
                    if self.checker.program.is_opaque_ty(&ty) {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!(
                                "cannot dereference pointer to opaque type `{}` by value",
                                self.format_ty(&ty)
                            ),
                        );
                    }
                    TypedExpr {
                        kind: TypedExprKind::PlaceRead(p),
                        ty,
                        span: expr.span,
                    }
                } else {
                    let ptr_expr = self.check_expr(inner, None);
                    let (elem_ty, is_mut_ptr) = match &ptr_expr.ty {
                        Ty::Ptr { is_mut, elem } => ((**elem).clone(), *is_mut),
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                expr.span,
                                format!(
                                    "cannot dereference non-pointer type `{}`",
                                    self.format_ty(&ptr_expr.ty)
                                ),
                            );
                            (Ty::UNIT, false)
                        }
                    };
                    if self.checker.program.is_opaque_ty(&elem_ty) {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!(
                                "cannot dereference pointer to opaque type `{}` by value",
                                self.format_ty(&elem_ty)
                            ),
                        );
                    }
                    let tmp = self.alloc_temp_local(ptr_expr.ty.clone(), inner.span);
                    let place = TypedPlace {
                        base: tmp,
                        projections: vec![TypedProjection::Deref {
                            elem_ty: elem_ty.clone(),
                            is_mut_ptr,
                        }],
                        ty: elem_ty.clone(),
                        span: expr.span,
                    };
                    TypedExpr {
                        kind: TypedExprKind::BlockExpr {
                            block: TypedBlock {
                                stmts: vec![TypedStmt::Let {
                                    local: tmp,
                                    init: ptr_expr,
                                    span: inner.span,
                                }],
                                span: expr.span,
                            },
                            tail: Some(Box::new(TypedExpr {
                                kind: TypedExprKind::PlaceRead(place),
                                ty: elem_ty.clone(),
                                span: expr.span,
                            })),
                        },
                        ty: elem_ty,
                        span: expr.span,
                    }
                }
            }
            ExprKind::Unary { op, expr: inner } => {
                let e = self.check_expr(inner, expected);
                let ty = match op {
                    UnaryOp::Neg => {
                        if !matches!(e.ty, Ty::Prim(p) if p.is_signed() || p.is_float()) {
                            self.checker.diags.error(
                                "DL2002",
                                expr.span,
                                format!("cannot negate type `{}`", self.format_ty(&e.ty)),
                            );
                        }
                        e.ty.clone()
                    }
                    UnaryOp::Not => {
                        self.expect_type(&Ty::BOOL, &e.ty, inner.span, "logical not");
                        Ty::BOOL
                    }
                    UnaryOp::BitNot => {
                        if !matches!(e.ty, Ty::Prim(p) if p.is_int()) {
                            self.checker.diags.error(
                                "DL2002",
                                expr.span,
                                format!("bitwise not requires integer, found `{}`", self.format_ty(&e.ty)),
                            );
                        }
                        e.ty.clone()
                    }
                };
                TypedExpr {
                    kind: TypedExprKind::Unary {
                        op: *op,
                        expr: Box::new(e),
                    },
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::Binary { op, lhs, rhs } => self.check_binary(*op, lhs, rhs, expected, expr.span),
            ExprKind::Field { base, field } => self.check_field_expr(base, field, expected, expr.span),
            ExprKind::TupleIndex { base, index } => {
                if let Some(p) = self.try_check_place(expr) {
                    let ty = p.ty.clone();
                    return TypedExpr {
                        kind: TypedExprKind::PlaceRead(p),
                        ty,
                        span: expr.span,
                    };
                }
                let b = self.check_expr(base, None);
                if let Ty::Tuple(ref elems) = b.ty {
                    let idx = *index as usize;
                    if idx < elems.len() {
                        let elem_ty = elems[idx].clone();
                        let tmp = self.alloc_temp_local(b.ty.clone(), base.span);
                        let place = TypedPlace {
                            base: tmp,
                            projections: vec![TypedProjection::TupleField {
                                index: idx,
                                ty: elem_ty.clone(),
                            }],
                            ty: elem_ty.clone(),
                            span: expr.span,
                        };
                        return TypedExpr {
                            kind: TypedExprKind::BlockExpr {
                                block: TypedBlock {
                                    stmts: vec![TypedStmt::Let {
                                        local: tmp,
                                        init: b,
                                        span: base.span,
                                    }],
                                    span: expr.span,
                                },
                                tail: Some(Box::new(TypedExpr {
                                    kind: TypedExprKind::PlaceRead(place),
                                    ty: elem_ty.clone(),
                                    span: expr.span,
                                })),
                            },
                            ty: elem_ty,
                            span: expr.span,
                        };
                    } else {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!(
                                "tuple index `.{}` out of bounds for `{}`",
                                index,
                                self.format_ty(&b.ty)
                            ),
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::UNIT,
                            span: expr.span,
                        };
                    }
                }
                if *index == 0 {
                    if let Ty::Distinct(type_id) = b.ty {
                        if let HirTypeDef::Distinct(ddef) = self.checker.program.get_type(type_id) {
                            let inner_ty = ddef.underlying.clone();
                            let tmp = self.alloc_temp_local(b.ty.clone(), base.span);
                            let place = TypedPlace {
                                base: tmp,
                                projections: vec![TypedProjection::DistinctInner {
                                    ty: inner_ty.clone(),
                                }],
                                ty: inner_ty.clone(),
                                span: expr.span,
                            };
                            return TypedExpr {
                                kind: TypedExprKind::BlockExpr {
                                    block: TypedBlock {
                                        stmts: vec![TypedStmt::Let {
                                            local: tmp,
                                            init: b,
                                            span: base.span,
                                        }],
                                        span: expr.span,
                                    },
                                    tail: Some(Box::new(TypedExpr {
                                        kind: TypedExprKind::PlaceRead(place),
                                        ty: inner_ty.clone(),
                                        span: expr.span,
                                    })),
                                },
                                ty: inner_ty,
                                span: expr.span,
                            };
                        }
                    }
                }
                self.checker.diags.error(
                    "DL2002",
                    expr.span,
                    format!("cannot access `.{}` on type `{}`", index, self.format_ty(&b.ty)),
                );
                TypedExpr {
                    kind: TypedExprKind::Unit,
                    ty: Ty::UNIT,
                    span: expr.span,
                }
            }
            ExprKind::Bracket { lhs, args } => {
                if args.len() == 1 {
                    if let Some(p) = self.try_check_place(expr) {
                        let ty = p.ty.clone();
                        return TypedExpr {
                            kind: TypedExprKind::PlaceRead(p),
                            ty,
                            span: expr.span,
                        };
                    }
                    // Indexing a non-place rvalue array/slice: materialize temp local
                    let base_e = self.check_expr(lhs, None);
                    let idx_e = self.check_expr(&args[0], Some(&Ty::Prim(PrimType::Usize)));
                    let elem_ty = match &base_e.ty {
                        Ty::Array { elem, .. } | Ty::Slice(elem) | Ty::MutSlice(elem) => {
                            (**elem).clone()
                        }
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                expr.span,
                                format!("cannot index type `{}`", self.format_ty(&base_e.ty)),
                            );
                            Ty::UNIT
                        }
                    };
                    let tmp = self.alloc_temp_local(base_e.ty.clone(), lhs.span);
                    let place = TypedPlace {
                        base: tmp,
                        projections: vec![TypedProjection::Index {
                            index: Box::new(idx_e),
                            elem_ty: elem_ty.clone(),
                        }],
                        ty: elem_ty.clone(),
                        span: expr.span,
                    };
                    return TypedExpr {
                        kind: TypedExprKind::BlockExpr {
                            block: TypedBlock {
                                stmts: vec![TypedStmt::Let {
                                    local: tmp,
                                    init: base_e,
                                    span: lhs.span,
                                }],
                                span: expr.span,
                            },
                            tail: Some(Box::new(TypedExpr {
                                kind: TypedExprKind::PlaceRead(place),
                                ty: elem_ty.clone(),
                                span: expr.span,
                            })),
                        },
                        ty: elem_ty,
                        span: expr.span,
                    };
                }
                self.checker
                    .diags
                    .error("DL2002", expr.span, "unexpected bracket expression");
                TypedExpr {
                    kind: TypedExprKind::Unit,
                    ty: Ty::UNIT,
                    span: expr.span,
                }
            }
            ExprKind::SliceRange { base, start, end } => {
                let place_opt = self.try_check_place(base);
                let base_e = self.check_expr(base, None);
                let slice_expr = match &base_e.ty {
                    Ty::Slice(_) => base_e,
                    Ty::MutSlice(elem) => {
                        if matches!(expected, Some(Ty::Slice(_))) {
                            let elem_ty = (**elem).clone();
                            TypedExpr {
                                kind: TypedExprKind::Intrinsic {
                                    op: HirIntrinsic::AsSlice,
                                    args: vec![TypedCallArg {
                                        mode: CallArgMode::Read,
                                        param_mode: ParamMode::Read,
                                        is_receiver: false,
                                        expr: base_e,
                                        place: place_opt,
                                        span: base.span,
                                    }],
                                },
                                ty: Ty::Slice(Box::new(elem_ty)),
                                span: base.span,
                            }
                        } else {
                            base_e
                        }
                    }
                    Ty::Array { elem, .. } => {
                        let elem_ty = (**elem).clone();
                        let want_mut = matches!(expected, Some(Ty::MutSlice(_)));
                        if want_mut {
                            TypedExpr {
                                kind: TypedExprKind::Intrinsic {
                                    op: HirIntrinsic::AsMutSlice,
                                    args: vec![TypedCallArg {
                                        mode: CallArgMode::Inout,
                                        param_mode: ParamMode::Inout,
                                        is_receiver: false,
                                        expr: base_e,
                                        place: place_opt,
                                        span: base.span,
                                    }],
                                },
                                ty: Ty::MutSlice(Box::new(elem_ty)),
                                span: base.span,
                            }
                        } else {
                            TypedExpr {
                                kind: TypedExprKind::Intrinsic {
                                    op: HirIntrinsic::AsSlice,
                                    args: vec![TypedCallArg {
                                        mode: CallArgMode::Read,
                                        param_mode: ParamMode::Read,
                                        is_receiver: false,
                                        expr: base_e,
                                        place: place_opt,
                                        span: base.span,
                                    }],
                                },
                                ty: Ty::Slice(Box::new(elem_ty)),
                                span: base.span,
                            }
                        }
                    }
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            expr.span,
                            format!("cannot slice type `{}`", self.format_ty(&base_e.ty)),
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::UNIT,
                            span: expr.span,
                        };
                    }
                };
                let slice_ty = slice_expr.ty.clone();
                let lo_e = match start {
                    Some(s) => {
                        let e = self.check_expr(s, Some(&Ty::Prim(PrimType::Usize)));
                        self.expect_type(&Ty::Prim(PrimType::Usize), &e.ty, s.span, "slice start");
                        e
                    }
                    None => TypedExpr {
                        kind: TypedExprKind::Int(0),
                        ty: Ty::Prim(PrimType::Usize),
                        span: expr.span,
                    },
                };
                if let Some(e_ast) = end {
                    let hi_e = self.check_expr(e_ast, Some(&Ty::Prim(PrimType::Usize)));
                    self.expect_type(&Ty::Prim(PrimType::Usize), &hi_e.ty, e_ast.span, "slice end");
                    TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::SubSlice,
                            args: vec![
                                TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: slice_expr,
                                    place: None,
                                    span: base.span,
                                },
                                TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: lo_e,
                                    place: None,
                                    span: expr.span,
                                },
                                TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: hi_e,
                                    place: None,
                                    span: e_ast.span,
                                },
                            ],
                        },
                        ty: slice_ty,
                        span: expr.span,
                    }
                } else {
                    let tmp = self.alloc_temp_local(slice_ty.clone(), base.span);
                    let tmp_ref1 = TypedExpr {
                        kind: TypedExprKind::Local(tmp),
                        ty: slice_ty.clone(),
                        span: base.span,
                    };
                    let tmp_ref2 = TypedExpr {
                        kind: TypedExprKind::Local(tmp),
                        ty: slice_ty.clone(),
                        span: base.span,
                    };
                    let hi_e = TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::SliceLen,
                            args: vec![TypedCallArg {
                                mode: CallArgMode::Read,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: tmp_ref2,
                                place: None,
                                span: base.span,
                            }],
                        },
                        ty: Ty::Prim(PrimType::Usize),
                        span: expr.span,
                    };
                    let sub = TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::SubSlice,
                            args: vec![
                                TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: tmp_ref1,
                                    place: None,
                                    span: base.span,
                                },
                                TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: lo_e,
                                    place: None,
                                    span: expr.span,
                                },
                                TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: hi_e,
                                    place: None,
                                    span: expr.span,
                                },
                            ],
                        },
                        ty: slice_ty.clone(),
                        span: expr.span,
                    };
                    TypedExpr {
                        kind: TypedExprKind::BlockExpr {
                            block: TypedBlock {
                                stmts: vec![TypedStmt::Let {
                                    local: tmp,
                                    init: slice_expr,
                                    span: base.span,
                                }],
                                span: expr.span,
                            },
                            tail: Some(Box::new(sub)),
                        },
                        ty: slice_ty,
                        span: expr.span,
                    }
                }
            }
            ExprKind::Call { callee, args } => self.check_call(callee, args, expected, expr.span),
            ExprKind::StructLit {
                path,
                generic_args,
                fields,
            } => self.check_struct_lit(path, generic_args, fields, expected, expr.span),
            ExprKind::ArrayLit(elems) => {
                let elem_hint = match expected {
                    Some(Ty::Array { elem, .. }) => Some(elem.as_ref()),
                    _ => None,
                };
                let mut typed_elems = Vec::with_capacity(elems.len());
                let mut elem_ty = elem_hint.cloned();
                // Bidirectional literal inference: if element 0 is an unsuffixed int literal and no hint is given,
                // infer the integer type from the first non-unsuffixed element.
                if elem_ty.is_none() && elems.len() > 1 && is_unsuffixed_int_expr(&elems[0]) {
                    for e in &elems[1..] {
                        if !is_unsuffixed_int_expr(e) {
                            let probe = self.check_expr(e, None);
                            if matches!(probe.ty, Ty::Prim(p) if p.is_int()) {
                                elem_ty = Some(probe.ty);
                                break;
                            }
                        }
                    }
                }
                for e in elems {
                    let te = self.check_expr(e, elem_ty.as_ref());
                    if let Some(ref et) = elem_ty {
                        self.expect_type(et, &te.ty, e.span, "array literal");
                    } else {
                        elem_ty = Some(te.ty.clone());
                    }
                    typed_elems.push(te);
                }
                let final_elem = elem_ty.unwrap_or(Ty::UNIT);
                if final_elem.is_second_class_view() {
                    self.checker.diags.error(
                        "DL2005",
                        expr.span,
                        "second-class slice view cannot be stored in an array",
                    );
                }
                let len = typed_elems.len();
                TypedExpr {
                    kind: TypedExprKind::ArrayLit(typed_elems),
                    ty: Ty::Array {
                        elem: Box::new(final_elem),
                        len,
                    },
                    span: expr.span,
                }
            }
            ExprKind::ArrayRepeat { value, count } => {
                let elem_hint = match expected {
                    Some(Ty::Array { elem, .. }) => Some(elem.as_ref()),
                    _ => None,
                };
                let val = self.check_expr(value, elem_hint);
                if val.ty.is_second_class_view() {
                    self.checker.diags.error(
                        "DL2005",
                        value.span,
                        "second-class slice view cannot be stored in an array",
                    );
                }
                let n = self
                    .checker
                    .eval_const_usize(self.mod_id, count, &self.env)
                    .unwrap_or(0);
                let elem_ty = val.ty.clone();
                TypedExpr {
                    kind: TypedExprKind::ArrayRepeat {
                        value: Box::new(val),
                        count: n,
                    },
                    ty: Ty::Array {
                        elem: Box::new(elem_ty),
                        len: n,
                    },
                    span: expr.span,
                }
            }
            ExprKind::Cast { expr: inner, ty } => {
                let target = self
                    .checker
                    .resolve_type_expr(self.mod_id, ty, &self.env);
                let e = self.check_expr(inner, None);
                // `x as dyn Interface` fat-pointer coercion
                if let Ty::Struct(fat_id) = target {
                    if let Some(iface_key) = self.checker.dyn_type_to_iface.get(&fat_id).cloned() {
                        if e.ty != target {
                            return self.coerce_to_dyn_interface(
                                inner,
                                e,
                                fat_id,
                                iface_key,
                                expr.span,
                            );
                        }
                    }
                }
                let (valid, requires_raw_ptr) = match (&e.ty, &target) {
                    (Ty::Prim(a), Ty::Prim(b))
                        if (a.is_int() || a.is_float() || *a == PrimType::Bool)
                            && (b.is_int() || b.is_float()) =>
                    {
                        (true, false)
                    }
                    (Ty::Ptr { .. }, Ty::Ptr { .. }) => (true, false),
                    (Ty::Ptr { .. }, Ty::Prim(b)) if b.is_int() => (true, false),
                    (Ty::Prim(a), Ty::Ptr { .. }) if a.is_int() => (true, true),
                    (Ty::Enum(eid), Ty::Prim(b)) if b.is_int() => {
                        let unit_only = matches!(
                            self.checker.program.get_type(*eid),
                            HirTypeDef::Enum(edef) if edef.variants.iter().all(|v| v.fields.is_empty())
                        );
                        (unit_only, false)
                    }
                    (a, b) if a == b => (true, false),
                    _ => (false, false),
                };
                if !valid {
                    self.checker.diags.error(
                        "DL2002",
                        expr.span,
                        format!(
                            "cannot cast `{}` to `{}`",
                            self.format_ty(&e.ty),
                            self.format_ty(&target)
                        ),
                    );
                }
                TypedExpr {
                    kind: TypedExprKind::Cast {
                        expr: Box::new(e),
                        target: target.clone(),
                        requires_raw_ptr,
                    },
                    ty: target,
                    span: expr.span,
                }
            }
            ExprKind::Try {
                expr: inner,
                else_handler,
            } => self.check_try(inner, else_handler.as_ref(), expr.span),
            ExprKind::Match { scrutinee, arms } => self.check_match(scrutinee, arms, expected, expr.span),
            ExprKind::IfExpr {
                cond,
                then_expr,
                else_expr,
            } => {
                let c = self.check_expr(cond, Some(&Ty::BOOL));
                self.expect_type(&Ty::BOOL, &c.ty, cond.span, "if expression condition");
                let (t, e) = if expected.is_none()
                    && is_unsuffixed_int_expr(then_expr)
                    && !is_unsuffixed_int_expr(else_expr)
                {
                    let e = self.check_expr(else_expr, None);
                    let t_hint = if e.ty == Ty::Never { None } else { Some(&e.ty) };
                    let t = self.check_expr(then_expr, t_hint);
                    (t, e)
                } else {
                    let t = self.check_expr(then_expr, expected);
                    let e_hint = if t.ty == Ty::Never { expected } else { Some(&t.ty) };
                    let e = self.check_expr(else_expr, e_hint);
                    (t, e)
                };
                let ty = if t.ty == Ty::Never {
                    e.ty.clone()
                } else if e.ty == Ty::Never {
                    t.ty.clone()
                } else {
                    self.expect_type(&t.ty, &e.ty, else_expr.span, "if expression branches");
                    t.ty.clone()
                };
                TypedExpr {
                    kind: TypedExprKind::IfExpr {
                        cond: Box::new(c),
                        then_expr: Box::new(t),
                        else_expr: Box::new(e),
                    },
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::TrustBlock { caps, body } => {
                let cap_names: Vec<(String, Span)> =
                    caps.iter().map(|c| (c.name.clone(), c.span)).collect();
                self.push_scope();
                let mut stmts = Vec::new();
                let mut tail = None;
                let last_idx = body.stmts.len().saturating_sub(1);
                for (i, s) in body.stmts.iter().enumerate() {
                    if i == last_idx {
                        if let Some(e) = stmt_as_tail_expr(s) {
                            let te = self.check_expr(&e, expected);
                            tail = Some(Box::new(te));
                            continue;
                        }
                    }
                    stmts.push(self.check_stmt(s));
                }
                self.pop_scope();
                let tb = TypedBlock {
                    stmts,
                    span: body.span,
                };
                let ty = match &tail {
                    Some(t) => t.ty.clone(),
                    None => {
                        if block_always_diverges(&tb) {
                            Ty::Never
                        } else {
                            Ty::UNIT
                        }
                    }
                };
                TypedExpr {
                    kind: TypedExprKind::TrustBlock {
                        caps: cap_names,
                        body: tb,
                        tail,
                    },
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::Block(b) => {
                self.push_scope();
                let mut stmts = Vec::new();
                let mut tail = None;
                let last_idx = b.stmts.len().saturating_sub(1);
                for (i, s) in b.stmts.iter().enumerate() {
                    if i == last_idx {
                        if let Some(e) = stmt_as_tail_expr(s) {
                            let te = self.check_expr(&e, expected);
                            tail = Some(Box::new(te));
                            continue;
                        }
                    }
                    stmts.push(self.check_stmt(s));
                }
                self.pop_scope();
                let tb = TypedBlock {
                    stmts,
                    span: b.span,
                };
                let ty = if block_always_diverges(&tb) {
                    Ty::Never
                } else if let Some(ref t) = tail {
                    t.ty.clone()
                } else {
                    Ty::UNIT
                };
                TypedExpr {
                    kind: TypedExprKind::BlockExpr { block: tb, tail },
                    ty,
                    span: expr.span,
                }
            }
            ExprKind::ReturnExpr(opt) => {
                let ret_ty = self.ret_ty.clone();
                let (val, is_err_return) = match opt {
                    Some(e) => {
                        let te = self.check_expr(e, Some(&ret_ty));
                        self.expect_type(&ret_ty, &te.ty, e.span, "return expression");
                        let is_err = self.is_err_return_expr(&te);
                        (Some(Box::new(te)), is_err)
                    }
                    None => {
                        self.expect_type(&ret_ty, &Ty::UNIT, expr.span, "return expression");
                        (None, false)
                    }
                };
                if !self.ensures_exprs.is_empty() {
                    return self.wrap_return_expr_with_ensures(val, is_err_return, expr.span);
                }
                TypedExpr {
                    kind: TypedExprKind::ReturnExpr {
                        value: val,
                        is_err_return,
                    },
                    ty: Ty::Never,
                    span: expr.span,
                }
            }
            ExprKind::BreakExpr => {
                if self.loop_depth == 0 {
                    self.checker
                        .diags
                        .error("DL2002", expr.span, "`break` outside of a loop");
                }
                TypedExpr {
                    kind: TypedExprKind::BreakExpr,
                    ty: Ty::Never,
                    span: expr.span,
                }
            }
            ExprKind::ContinueExpr => {
                if self.loop_depth == 0 {
                    self.checker
                        .diags
                        .error("DL2002", expr.span, "`continue` outside of a loop");
                }
                TypedExpr {
                    kind: TypedExprKind::ContinueExpr,
                    ty: Ty::Never,
                    span: expr.span,
                }
            }
        }
    }

    fn check_ident(&mut self, id: &Ident, expected: Option<&Ty>) -> TypedExpr {
        if let Some(local) = self.lookup_local(&id.name) {
            let ty = self.local_ty(local);
            return TypedExpr {
                kind: TypedExprKind::Local(local),
                ty,
                span: id.span,
            };
        }
        if let Some(&cval) = self.env.consts.get(&id.name) {
            let ty = match expected {
                Some(Ty::Prim(p)) if p.is_int() => Ty::Prim(*p),
                _ => Ty::Prim(PrimType::Usize),
            };
            return TypedExpr {
                kind: TypedExprKind::Int(cval as u128),
                ty,
                span: id.span,
            };
        }
        // Unqualified prelude unit variant `None`
        if id.name == "None" {
            if let Some(Ty::Enum(eid)) = expected {
                if let HirTypeDef::Enum(edef) = self.checker.program.get_type(*eid) {
                    if edef.is_option {
                        return TypedExpr {
                            kind: TypedExprKind::EnumLit {
                                type_id: *eid,
                                variant_idx: 1,
                                fields: Vec::new(),
                            },
                            ty: Ty::Enum(*eid),
                            span: id.span,
                        };
                    }
                }
            }
            let eid = self.checker.monomorphize_option(Ty::UNIT, id.span);
            self.checker.diags.error(
                "DL2002",
                id.span,
                "cannot infer type parameter `T` for `None`; provide a type annotation",
            );
            return TypedExpr {
                kind: TypedExprKind::EnumLit {
                    type_id: eid,
                    variant_idx: 1,
                    fields: Vec::new(),
                },
                ty: Ty::Enum(eid),
                span: id.span,
            };
        }
        if let Some(cid) = self
            .checker
            .lookup_const_template_single(self.mod_id, &id.name)
        {
            if let Some(hir_cid) = self.checker.instantiate_const(cid) {
                let ty = self.checker.program.get_const(hir_cid).ty.clone();
                return TypedExpr {
                    kind: TypedExprKind::Const(hir_cid),
                    ty,
                    span: id.span,
                };
            }
        }
        if let Some(sid) = self
            .checker
            .lookup_static_template_single(self.mod_id, &id.name)
        {
            if let Some(hir_sid) = self.checker.instantiate_static(sid) {
                let ty = self.checker.program.get_static(hir_sid).ty.clone();
                return TypedExpr {
                    kind: TypedExprKind::Static(hir_sid),
                    ty,
                    span: id.span,
                };
            }
        }
        if let Some(fid) = self
            .checker
            .lookup_fn_template_single(self.mod_id, &id.name)
        {
            let tmpl = self.checker.fn_templates[fid.0].clone();
            if tmpl.item.generics.is_empty() {
                let fn_id = self.checker.monomorphize_fn(fid, Vec::new(), id.span);
                let fdef = self.checker.program.get_fn(fn_id);
                let fn_ty = Ty::FnPtr {
                    params: fdef.params.iter().map(|p| (p.mode, p.ty.clone())).collect(),
                    ret: Box::new(fdef.ret.clone()),
                    caps: fdef.caps,
                    lock_level: self.checker.fn_lock_levels.get(&fn_id).map(|&v| v as u32),
                };
                return TypedExpr {
                    kind: TypedExprKind::FnRef(fn_id),
                    ty: fn_ty,
                    span: id.span,
                };
            }
        }

        self.checker
            .diags
            .error("DL2001", id.span, format!("undefined symbol `{}`", id.name));
        TypedExpr {
            kind: TypedExprKind::Unit,
            ty: Ty::UNIT,
            span: id.span,
        }
    }

    fn check_binary(
        &mut self,
        op: BinaryOp,
        lhs: &Expr,
        rhs: &Expr,
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        match op {
            BinaryOp::And | BinaryOp::Or => {
                let l = self.check_expr(lhs, Some(&Ty::BOOL));
                let r = self.check_expr(rhs, Some(&Ty::BOOL));
                self.expect_type(&Ty::BOOL, &l.ty, lhs.span, "logical operator");
                self.expect_type(&Ty::BOOL, &r.ty, rhs.span, "logical operator");
                TypedExpr {
                    kind: TypedExprKind::Binary {
                        op,
                        lhs: Box::new(l),
                        rhs: Box::new(r),
                    },
                    ty: Ty::BOOL,
                    span,
                }
            }
            BinaryOp::Eq | BinaryOp::Ne => {
                let (l, r) = if is_unsuffixed_int_expr(lhs) && !is_unsuffixed_int_expr(rhs) {
                    let r = self.check_expr(rhs, None);
                    let l = self.check_expr(lhs, Some(&r.ty));
                    (l, r)
                } else {
                    let l = self.check_expr(lhs, None);
                    let r = self.check_expr(rhs, Some(&l.ty));
                    (l, r)
                };
                if !self.supports_structural_eq(&l.ty) {
                    self.checker.diags.error(
                        "DL2002",
                        lhs.span,
                        format!(
                            "type `{}` does not support structural equality",
                            self.format_ty(&l.ty)
                        ),
                    );
                }
                self.expect_type(&l.ty, &r.ty, rhs.span, "equality comparison");
                TypedExpr {
                    kind: TypedExprKind::Binary {
                        op,
                        lhs: Box::new(l),
                        rhs: Box::new(r),
                    },
                    ty: Ty::BOOL,
                    span,
                }
            }
            BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge => {
                let (l, r) = if is_unsuffixed_int_expr(lhs) && !is_unsuffixed_int_expr(rhs) {
                    let r = self.check_expr(rhs, None);
                    let l = self.check_expr(lhs, Some(&r.ty));
                    (l, r)
                } else {
                    let l = self.check_expr(lhs, None);
                    let r = self.check_expr(rhs, Some(&l.ty));
                    (l, r)
                };
                if !matches!(l.ty, Ty::Prim(p) if p.is_int() || p.is_float())
                    && !matches!(l.ty, Ty::Ptr { .. })
                {
                    self.checker.diags.error(
                        "DL2002",
                        lhs.span,
                        format!("cannot order-compare type `{}`", self.format_ty(&l.ty)),
                    );
                }
                self.expect_type(&l.ty, &r.ty, rhs.span, "comparison");
                TypedExpr {
                    kind: TypedExprKind::Binary {
                        op,
                        lhs: Box::new(l),
                        rhs: Box::new(r),
                    },
                    ty: Ty::BOOL,
                    span,
                }
            }
            BinaryOp::Shl | BinaryOp::Shr => {
                let l = self.check_expr(lhs, expected);
                let r = self.check_expr(rhs, Some(&l.ty));
                if !matches!(l.ty, Ty::Prim(p) if p.is_int()) {
                    self.checker.diags.error(
                        "DL2002",
                        lhs.span,
                        "shift left-hand operand must be an integer",
                    );
                }
                if !matches!(r.ty, Ty::Prim(p) if p.is_int()) {
                    self.checker.diags.error(
                        "DL2002",
                        rhs.span,
                        "shift right-hand operand must be an integer",
                    );
                }
                let ty = l.ty.clone();
                TypedExpr {
                    kind: TypedExprKind::Binary {
                        op,
                        lhs: Box::new(l),
                        rhs: Box::new(r),
                    },
                    ty,
                    span,
                }
            }
            BinaryOp::Add
            | BinaryOp::Sub
            | BinaryOp::Mul
            | BinaryOp::Div
            | BinaryOp::Rem
            | BinaryOp::WrapAdd
            | BinaryOp::WrapSub
            | BinaryOp::WrapMul
            | BinaryOp::BitAnd
            | BinaryOp::BitOr
            | BinaryOp::BitXor => {
                let (l, r) = if expected.is_none()
                    && is_unsuffixed_int_expr(lhs)
                    && !is_unsuffixed_int_expr(rhs)
                {
                    let r = self.check_expr(rhs, None);
                    let l = self.check_expr(lhs, Some(&r.ty));
                    (l, r)
                } else {
                    let l = self.check_expr(lhs, expected);
                    let r = self.check_expr(rhs, Some(&l.ty));
                    (l, r)
                };
                let is_int_only = matches!(
                    op,
                    BinaryOp::WrapAdd
                        | BinaryOp::WrapSub
                        | BinaryOp::WrapMul
                        | BinaryOp::BitAnd
                        | BinaryOp::BitOr
                        | BinaryOp::BitXor
                );
                let valid = if is_int_only {
                    matches!(l.ty, Ty::Prim(p) if p.is_int())
                } else {
                    matches!(l.ty, Ty::Prim(p) if p.is_int() || p.is_float())
                };
                if !valid {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!("invalid operand type `{}` for binary operator", self.format_ty(&l.ty)),
                    );
                }
                self.expect_type(&l.ty, &r.ty, rhs.span, "binary operator");
                let ty = l.ty.clone();
                TypedExpr {
                    kind: TypedExprKind::Binary {
                        op,
                        lhs: Box::new(l),
                        rhs: Box::new(r),
                    },
                    ty,
                    span,
                }
            }
        }
    }

    fn check_field_expr(
        &mut self,
        base: &Expr,
        field: &Ident,
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        // 0. Check primitive associated constants (`u8.MIN`, `u64.MAX`, `i64.MIN`, `usize.MAX`, `.BITS`)
        if let ExprKind::Ident(id) = &base.kind {
            if self.lookup_local(&id.name).is_none() {
                if let Some(prim) = PrimType::from_name(&id.name) {
                    if prim.is_int() {
                        if field.name == "BITS" {
                            let bits: u128 = match prim {
                                PrimType::I8 | PrimType::U8 => 8,
                                PrimType::I16 | PrimType::U16 => 16,
                                PrimType::I32 | PrimType::U32 => 32,
                                PrimType::I64 | PrimType::U64 | PrimType::Isize | PrimType::Usize => 64,
                                _ => 0,
                            };
                            return TypedExpr {
                                kind: TypedExprKind::Int(bits),
                                ty: Ty::Prim(PrimType::U32),
                                span,
                            };
                        }
                        if field.name == "MAX" {
                            let max_val: u128 = match prim {
                                PrimType::U8 => u8::MAX as u128,
                                PrimType::U16 => u16::MAX as u128,
                                PrimType::U32 => u32::MAX as u128,
                                PrimType::U64 | PrimType::Usize => u64::MAX as u128,
                                PrimType::I8 => i8::MAX as u128,
                                PrimType::I16 => i16::MAX as u128,
                                PrimType::I32 => i32::MAX as u128,
                                PrimType::I64 | PrimType::Isize => i64::MAX as u128,
                                _ => 0,
                            };
                            return TypedExpr {
                                kind: TypedExprKind::Int(max_val),
                                ty: Ty::Prim(prim),
                                span,
                            };
                        }
                        if field.name == "MIN" {
                            if prim.is_unsigned() {
                                return TypedExpr {
                                    kind: TypedExprKind::Int(0),
                                    ty: Ty::Prim(prim),
                                    span,
                                };
                            }
                            let (u_prim, bit_pat): (PrimType, u128) = match prim {
                                PrimType::I8 => (PrimType::U8, 0x80u128),
                                PrimType::I16 => (PrimType::U16, 0x8000u128),
                                PrimType::I32 => (PrimType::U32, 0x8000_0000u128),
                                PrimType::I64 => (PrimType::U64, 0x8000_0000_0000_0000u128),
                                PrimType::Isize => (PrimType::Usize, 0x8000_0000_0000_0000u128),
                                _ => (PrimType::U64, 0),
                            };
                            return TypedExpr {
                                kind: TypedExprKind::Cast {
                                    expr: Box::new(TypedExpr {
                                        kind: TypedExprKind::Int(bit_pat),
                                        ty: Ty::Prim(u_prim),
                                        span,
                                    }),
                                    target: Ty::Prim(prim),
                                    requires_raw_ptr: false,
                                },
                                ty: Ty::Prim(prim),
                                span,
                            };
                        }
                    }
                }
            }
        }

        // 1. Check if `base` is an enum type path (e.g. `MapErr.OutOfMemory`, `Option.None`, `Option[u64].None`)
        if let Some(eid) = self.try_resolve_enum_type_expr(base, expected) {
            if let HirTypeDef::Enum(edef) = self.checker.program.get_type(eid) {
                if let Some((vidx, v)) = edef
                    .variants
                    .iter()
                    .enumerate()
                    .find(|(_, v)| v.name == field.name)
                {
                    if !v.fields.is_empty() {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            format!(
                                "enum variant `{}.{}` expects {} argument(s)",
                                edef.name,
                                v.name,
                                v.fields.len()
                            ),
                        );
                    }
                    return TypedExpr {
                        kind: TypedExprKind::EnumLit {
                            type_id: eid,
                            variant_idx: vidx,
                            fields: Vec::new(),
                        },
                        ty: Ty::Enum(eid),
                        span,
                    };
                }
            }
        }

        // 2. Check if `base` is a module path (e.g. `mod.CONST` or `mod.func`)
        if let Some(path) = extract_ident_path(base) {
            if let Some(target_mod) = self.checker.resolve_mod_prefix(self.mod_id, &path) {
                if let Some(&cid) = self.checker.modules[target_mod.0].consts.get(&field.name) {
                    if let Some(hir_cid) = self.checker.instantiate_const(cid) {
                        let ty = self.checker.program.get_const(hir_cid).ty.clone();
                        return TypedExpr {
                            kind: TypedExprKind::Const(hir_cid),
                            ty,
                            span,
                        };
                    }
                }
                if let Some(&sid) = self.checker.modules[target_mod.0].statics.get(&field.name) {
                    if let Some(hir_sid) = self.checker.instantiate_static(sid) {
                        let ty = self.checker.program.get_static(hir_sid).ty.clone();
                        return TypedExpr {
                            kind: TypedExprKind::Static(hir_sid),
                            ty,
                            span,
                        };
                    }
                }
                if let Some(&fid) = self.checker.modules[target_mod.0].fns.get(&field.name) {
                    let fn_id = self.checker.monomorphize_fn(fid, Vec::new(), span);
                    let fdef = self.checker.program.get_fn(fn_id);
                    let fn_ty = Ty::FnPtr {
                        params: fdef.params.iter().map(|p| (p.mode, p.ty.clone())).collect(),
                        ret: Box::new(fdef.ret.clone()),
                        caps: fdef.caps,
                        lock_level: self.checker.fn_lock_levels.get(&fn_id).map(|&v| v as u32),
                    };
                    return TypedExpr {
                        kind: TypedExprKind::FnRef(fn_id),
                        ty: fn_ty,
                        span,
                    };
                }
            }
        }

        // 3. Struct field access on a place
        let full_expr = Expr {
            kind: ExprKind::Field {
                base: Box::new(base.clone()),
                field: field.clone(),
            },
            span,
        };
        if let Some(place) = self.try_check_place(&full_expr) {
            let ty = place.ty.clone();
            return TypedExpr {
                kind: TypedExprKind::PlaceRead(place),
                ty,
                span,
            };
        }

        // 4. Struct field access on a non-place rvalue
        let base_e = self.check_expr(base, None);
        if let Ty::Struct(type_id) = base_e.ty {
            let found = match self.checker.program.get_type(type_id) {
                HirTypeDef::Struct(sdef) => sdef
                    .fields
                    .iter()
                    .enumerate()
                    .find(|(_, f)| f.name == field.name)
                    .map(|(idx, f)| {
                        (
                            idx,
                            f.ty.clone(),
                            f.is_pub,
                            sdef.module_name.clone(),
                            sdef.name.clone(),
                            sdef.is_dyn_interface,
                        )
                    }),
                _ => None,
            };
            if let Some((idx, fty, fis_pub, smod, sname, is_dyn)) = found {
                self.check_struct_field_access(
                    &smod,
                    &sname,
                    is_dyn,
                    &field.name,
                    fis_pub,
                    field.span,
                );
                let tmp = self.alloc_temp_local(base_e.ty.clone(), base.span);
                let place = TypedPlace {
                    base: tmp,
                    projections: vec![TypedProjection::Field {
                        index: idx,
                        name: field.name.clone(),
                        ty: fty.clone(),
                    }],
                    ty: fty.clone(),
                    span,
                };
                return TypedExpr {
                    kind: TypedExprKind::BlockExpr {
                        block: TypedBlock {
                            stmts: vec![TypedStmt::Let {
                                local: tmp,
                                init: base_e,
                                span: base.span,
                            }],
                            span,
                        },
                        tail: Some(Box::new(TypedExpr {
                            kind: TypedExprKind::PlaceRead(place),
                            ty: fty.clone(),
                            span,
                        })),
                    },
                    ty: fty,
                    span,
                };
            }
        }
        self.checker.diags.error(
            "DL2001",
            field.span,
            format!(
                "no field `{}` on type `{}`",
                field.name,
                self.format_ty(&base_e.ty)
            ),
        );
        TypedExpr {
            kind: TypedExprKind::Unit,
            ty: Ty::UNIT,
            span,
        }
    }

    fn try_resolve_type_target(&mut self, expr: &Expr) -> Option<(TypeTemplateId, Vec<MonoArg>)> {
        match &expr.kind {
            ExprKind::Ident(id) => {
                if self.lookup_local(&id.name).is_some() {
                    return None;
                }
                let tid = self
                    .checker
                    .lookup_type_template_single(self.mod_id, &id.name)?;
                Some((tid, Vec::new()))
            }
            ExprKind::Field { .. } => {
                let path = extract_ident_path(expr)?;
                if self.lookup_local(&path[0].name).is_some() {
                    return None;
                }
                let tid = self.checker.lookup_type_template_path(self.mod_id, &path)?;
                Some((tid, Vec::new()))
            }
            ExprKind::Bracket { lhs, args } => {
                let path = extract_ident_path(lhs)?;
                if self.lookup_local(&path[0].name).is_some() {
                    return None;
                }
                let tid = self.checker.lookup_type_template_path(self.mod_id, &path)?;
                let generics = self.checker.type_templates[tid.0].generics.clone();
                let mono_args = self.resolve_expr_generic_args(&generics, args, expr.span);
                Some((tid, mono_args))
            }
            _ => None,
        }
    }

    fn try_resolve_enum_type_expr(&mut self, expr: &Expr, expected: Option<&Ty>) -> Option<TypeId> {
        let (tid, mut mono_args) = self.try_resolve_type_target(expr)?;
        let is_enum = matches!(
            self.checker.type_templates[tid.0].kind,
            crate::resolve::TypeTemplateKind::Enum { .. }
                | crate::resolve::TypeTemplateKind::BuiltinOption
                | crate::resolve::TypeTemplateKind::BuiltinResult
                | crate::resolve::TypeTemplateKind::BuiltinOrdering
        );
        if !is_enum {
            return None;
        }
        let gen_len = self.checker.type_templates[tid.0].generics.len();
        if mono_args.is_empty() && gen_len > 0 {
            if let Some(Ty::Enum(exp_eid)) = expected {
                if let Some((exp_tid, exp_args)) = self.checker.type_mono_args.get(exp_eid) {
                    if *exp_tid == tid {
                        mono_args = exp_args.clone();
                    }
                }
            }
        }
        if mono_args.len() != gen_len {
            return None;
        }
        Some(self.checker.monomorphize_type(tid, mono_args, expr.span))
    }

    fn resolve_expr_generic_args(
        &mut self,
        params: &[GenericParam],
        arg_exprs: &[Expr],
        span: Span,
    ) -> Vec<MonoArg> {
        let mut out = Vec::new();
        for (param, arg_e) in params.iter().zip(arg_exprs.iter()) {
            match param {
                GenericParam::Type { is_linear, name, bounds, .. } => {
                    let ty = self.expr_as_type(arg_e);
                    if !is_linear && self.checker.program.type_kind(&ty).is_linear() {
                        self.checker.diags.push(
                            Diagnostic::error(
                                "DL3105",
                                arg_e.span,
                                format!(
                                    "linear type cannot be passed to non-linear generic parameter `{}`",
                                    name.name
                                ),
                            )
                            .with_help(format!("declare `[linear {}]` to accept linear types", name.name)),
                        );
                    }
                    if !bounds.is_empty() {
                        self.checker.check_type_bounds(self.mod_id, &ty, bounds, arg_e.span);
                    }
                    out.push(MonoArg::Type(ty));
                }
                GenericParam::Const { .. } => {
                    let n = self
                        .checker
                        .eval_const_usize(self.mod_id, arg_e, &self.env)
                        .unwrap_or(0);
                    out.push(MonoArg::Const(n as i128));
                }
                GenericParam::Cap { .. } => {
                    if let ExprKind::Ident(id) = &arg_e.kind {
                        if let Some(c) = Cap::from_name(&id.name) {
                            out.push(MonoArg::Cap(CapSet::single(c)));
                        } else if let Some(&row) = self.env.caps.get(&id.name) {
                            out.push(MonoArg::Cap(row));
                        } else {
                            self.checker.diags.error(
                                "DL2001",
                                arg_e.span,
                                format!("unknown capability `{}`", id.name),
                            );
                            out.push(MonoArg::Cap(CapSet::EMPTY));
                        }
                    } else {
                        out.push(MonoArg::Cap(CapSet::EMPTY));
                    }
                }
            }
        }
        let _ = span;
        out
    }

    fn expr_as_type(&mut self, expr: &Expr) -> Ty {
        match &expr.kind {
            ExprKind::Unit => Ty::UNIT,
            ExprKind::TupleLit(elems) => {
                let tys = elems.iter().map(|e| self.expr_as_type(e)).collect();
                Ty::Tuple(tys)
            }
            ExprKind::Ident(id) => {
                let te = TypeExpr {
                    kind: TypeExprKind::Named {
                        path: vec![id.clone()],
                        args: Vec::new(),
                    },
                    span: expr.span,
                };
                self.checker.resolve_type_expr(self.mod_id, &te, &self.env)
            }
            ExprKind::Field { .. } => {
                if let Some(path) = extract_ident_path(expr) {
                    let te = TypeExpr {
                        kind: TypeExprKind::Named {
                            path,
                            args: Vec::new(),
                        },
                        span: expr.span,
                    };
                    return self.checker.resolve_type_expr(self.mod_id, &te, &self.env);
                }
                self.checker
                    .diags
                    .error("DL2002", expr.span, "expected type in generic argument");
                Ty::UNIT
            }
            ExprKind::Bracket { lhs, args } => {
                if let Some(path) = extract_ident_path(lhs) {
                    let gargs = args
                        .iter()
                        .map(|a| {
                            if let ExprKind::Int { .. } = a.kind {
                                GenericArg::Const(a.clone())
                            } else {
                                GenericArg::Type(TypeExpr {
                                    kind: TypeExprKind::Named {
                                        path: extract_ident_path(a).unwrap_or_default(),
                                        args: Vec::new(),
                                    },
                                    span: a.span,
                                })
                            }
                        })
                        .collect();
                    let te = TypeExpr {
                        kind: TypeExprKind::Named { path, args: gargs },
                        span: expr.span,
                    };
                    return self.checker.resolve_type_expr(self.mod_id, &te, &self.env);
                }
                Ty::UNIT
            }
            _ => {
                self.checker
                    .diags
                    .error("DL2002", expr.span, "expected type in generic argument");
                Ty::UNIT
            }
        }
    }

    fn check_call(
        &mut self,
        callee: &Expr,
        args: &[CallArg],
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        // 1. Builtin intrinsics with generic arg: `size_of[T]()`, `align_of[T]()`, `transmute[T](x)`, `null_ptr[T]()`, `null_mut[T]()`
        //    (module-local / imported generic functions shadow prelude builtins)
        if let ExprKind::Bracket { lhs, args: gargs } = &callee.kind {
            if let ExprKind::Ident(id) = &lhs.kind {
                if self.lookup_local(&id.name).is_none()
                    && self
                        .checker
                        .lookup_fn_template_single(self.mod_id, &id.name)
                        .is_none()
                    && matches!(
                        id.name.as_str(),
                        "size_of" | "align_of" | "offset_of" | "transmute" | "null_ptr" | "null_mut"
                    )
                {
                    return self.check_generic_intrinsic(&id.name, gargs, args, span);
                }
            }
        }

        // 2. Direct function calls, distinct constructors, prelude constructors, and builtin intrinsics
        //    Module-local and imported functions shadow prelude builtins!
        if let ExprKind::Ident(id) = &callee.kind {
            if self.lookup_local(&id.name).is_none() {
                // Direct module-local / imported function call (takes precedence over prelude intrinsics)
                if let Some(fid) = self
                    .checker
                    .lookup_fn_template_single(self.mod_id, &id.name)
                {
                    return self.check_fn_template_call(fid, Vec::new(), None, args, expected, span);
                }
                // Builtin intrinsics
                if let Some(res) = self.try_check_intrinsic(&id.name, args, span) {
                    return res;
                }
                // Prelude constructors: Some, Ok, Err
                if matches!(id.name.as_str(), "Some" | "Ok" | "Err") {
                    return self.check_prelude_ctor(&id.name, args, expected, span);
                }
                // Distinct type constructor: `PhysAddr(val)`
                if let Some(tid) = self
                    .checker
                    .lookup_type_template_single(self.mod_id, &id.name)
                {
                    if matches!(
                        self.checker.type_templates[tid.0].kind,
                        crate::resolve::TypeTemplateKind::Distinct { .. }
                    ) {
                        let type_id = self.checker.monomorphize_type(tid, Vec::new(), span);
                        let underlying = match self.checker.program.get_type(type_id) {
                            HirTypeDef::Distinct(d) => d.underlying.clone(),
                            _ => unreachable!(),
                        };
                        if args.len() != 1 {
                            self.checker.diags.error(
                                "DL2002",
                                span,
                                format!("distinct constructor `{}` expects 1 argument", id.name),
                            );
                            return TypedExpr {
                                kind: TypedExprKind::Unit,
                                ty: Ty::Distinct(type_id),
                                span,
                            };
                        }
                        let inner = self.check_expr(&args[0].expr, Some(&underlying));
                        self.expect_type(&underlying, &inner.ty, args[0].span, "distinct constructor");
                        return TypedExpr {
                            kind: TypedExprKind::DistinctWrap {
                                type_id,
                                inner: Box::new(inner),
                            },
                            ty: Ty::Distinct(type_id),
                            span,
                        };
                    }
                }
            }
        }

        // 3. Explicit generic function or method call: `foo[T, N](args)` or `recv.method[T](args)`
        if let ExprKind::Bracket { lhs, args: gargs } = &callee.kind {
            if let Some(path) = extract_ident_path(lhs) {
                if self.lookup_local(&path[0].name).is_none() {
                    if let Some(fid) = self.checker.lookup_fn_template_path(self.mod_id, &path) {
                        let generics = self.checker.fn_templates[fid.0].item.generics.clone();
                        let mono_args = self.resolve_expr_generic_args(&generics, gargs, span);
                        return self
                            .check_fn_template_call(fid, mono_args, None, args, expected, span);
                    }
                }
            }
            // Explicit generic method call: `recv.method[T](args)`
            if let ExprKind::Field { base, field } = &lhs.kind {
                let recv_is_move = matches!(&base.kind, ExprKind::Move(_));
                let recv_place = self.try_check_place(base);
                let recv_expr = self.check_expr(base, None);
                let type_id = match recv_expr.ty {
                    Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => Some(id),
                    _ => None,
                };
                if let Some(tid_concrete) = type_id {
                    if let Some((tmpl_id, mut impl_args)) =
                        self.checker.type_mono_args.get(&tid_concrete).cloned()
                    {
                        if let Some(&fid) = self
                            .checker
                            .impl_methods
                            .get(&tmpl_id)
                            .and_then(|m| m.get(&field.name))
                        {
                            let fn_generics =
                                self.checker.fn_templates[fid.0].item.generics.clone();
                            let method_mono =
                                self.resolve_expr_generic_args(&fn_generics, gargs, span);
                            impl_args.extend(method_mono);
                            return self.check_fn_template_call(
                                fid,
                                impl_args,
                                Some((recv_expr, recv_place, recv_is_move, base.span)),
                                args,
                                expected,
                                span,
                            );
                        }
                    }
                }
            }
        }

        // 4. `base.name(args)`: atomic/UnsafeCell static ctor, enum variant ctor, bitfield static/instance method, static impl method, module fn, or instance method
        if let ExprKind::Field { base, field } = &callee.kind {
            // 4.0a. UnsafeCell static constructor: `UnsafeCell[T].new(val)`
            if let ExprKind::Bracket { lhs, args: gargs } = &base.kind {
                if let ExprKind::Ident(id) = &lhs.kind {
                    if id.name == "UnsafeCell" && self.lookup_local(&id.name).is_none() {
                        if field.name == "new" {
                            if gargs.len() != 1 || args.len() != 1 {
                                self.checker.diags.error(
                                    "DL2002",
                                    span,
                                    "`UnsafeCell[T].new` expects 1 type argument and 1 value argument",
                                );
                                return TypedExpr {
                                    kind: TypedExprKind::Unit,
                                    ty: Ty::UNIT,
                                    span,
                                };
                            }
                            let elem_ty = self.expr_as_type(&gargs[0]);
                            let val_arg = self.check_call_arg(&args[0], ParamMode::Own, &elem_ty, false);
                            return TypedExpr {
                                kind: TypedExprKind::Intrinsic {
                                    op: HirIntrinsic::UnsafeCellNew(elem_ty.clone()),
                                    args: vec![val_arg],
                                },
                                ty: Ty::UnsafeCell(Box::new(elem_ty)),
                                span,
                            };
                        }
                    }
                }
            }
            // 4.0. Atomic static constructor: `AtomicU64.new(val)`
            if let ExprKind::Ident(id) = &base.kind {
                if self.lookup_local(&id.name).is_none() {
                    if let Some(prim) = AtomicPrim::from_type_name(&id.name) {
                        if field.name == "new" {
                            let inner_ty = Ty::Prim(prim.inner_prim());
                            if args.len() != 1 {
                                self.checker.diags.error(
                                    "DL2002",
                                    span,
                                    format!("`{}.new` expects 1 argument", prim.name()),
                                );
                                return TypedExpr {
                                    kind: TypedExprKind::Unit,
                                    ty: Ty::Atomic(prim),
                                    span,
                                };
                            }
                            let val_arg =
                                self.check_call_arg(&args[0], ParamMode::Read, &inner_ty, false);
                            return TypedExpr {
                                kind: TypedExprKind::Intrinsic {
                                    op: HirIntrinsic::AtomicNew(prim),
                                    args: vec![val_arg],
                                },
                                ty: Ty::Atomic(prim),
                                span,
                            };
                        } else {
                            self.checker.diags.error(
                                "DL2001",
                                field.span,
                                format!(
                                    "no associated function `{}` on `{}`",
                                    field.name,
                                    prim.name()
                                ),
                            );
                            return TypedExpr {
                                kind: TypedExprKind::Unit,
                                ty: Ty::UNIT,
                                span,
                            };
                        }
                    }
                }
            }

            // 4a. Static on a Type (e.g. `Pte.zero()`, `Pte.from_raw(x)`, `PhysAddr.new(x)`, `MapErr.PageFault(v)`, `Option.Some(v)`, `Ring[u64, 4].new()`)
            if let Some((tid, mut type_mono_args)) = self.try_resolve_type_target(base) {
                // Bitfield static methods
                if matches!(
                    self.checker.type_templates[tid.0].kind,
                    crate::resolve::TypeTemplateKind::Bitfield { .. }
                ) {
                    let type_id = self.checker.monomorphize_type(tid, Vec::new(), span);
                    let repr = match self.checker.program.get_type(type_id) {
                        HirTypeDef::Bitfield(b) => b.repr,
                        _ => PrimType::U64,
                    };
                    if field.name == "zero" {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`zero()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::BitfieldZero(type_id),
                                args: Vec::new(),
                            },
                            ty: Ty::Bitfield(type_id),
                            span,
                        };
                    }
                    if field.name == "from_raw" {
                        if args.len() != 1 {
                            self.checker
                                .diags
                                .error("DL2002", span, "`from_raw()` takes 1 argument");
                            return TypedExpr {
                                kind: TypedExprKind::Unit,
                                ty: Ty::Bitfield(type_id),
                                span,
                            };
                        }
                        let raw_ty = Ty::Prim(repr);
                        let v = self.check_expr(&args[0].expr, Some(&raw_ty));
                        self.expect_type(&raw_ty, &v.ty, args[0].span, "from_raw");
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::BitfieldFromRaw(type_id),
                                args: vec![TypedCallArg {
                                    mode: args[0].mode,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: v,
                                    place: None,
                                    span: args[0].span,
                                }],
                            },
                            ty: Ty::Bitfield(type_id),
                            span,
                        };
                    }
                }

                // Enum variant constructor `Enum.Variant(args)`
                let is_enum = matches!(
                    self.checker.type_templates[tid.0].kind,
                    crate::resolve::TypeTemplateKind::Enum { .. }
                        | crate::resolve::TypeTemplateKind::BuiltinOption
                        | crate::resolve::TypeTemplateKind::BuiltinResult
                        | crate::resolve::TypeTemplateKind::BuiltinOrdering
                );
                if is_enum {
                    if tid == self.checker.option_tmpl && field.name == "Some" {
                        return self.check_prelude_ctor("Some", args, expected, span);
                    }
                    if tid == self.checker.result_tmpl
                        && (field.name == "Ok" || field.name == "Err")
                    {
                        return self.check_prelude_ctor(&field.name, args, expected, span);
                    }
                    let gen_len = self.checker.type_templates[tid.0].generics.len();
                    if type_mono_args.is_empty() && gen_len > 0 {
                        if let Some(Ty::Enum(exp_eid)) = expected {
                            if let Some((exp_tid, exp_args)) =
                                self.checker.type_mono_args.get(exp_eid)
                            {
                                if *exp_tid == tid {
                                    type_mono_args = exp_args.clone();
                                }
                            }
                        }
                    }
                    if type_mono_args.len() == gen_len {
                        let eid = self.checker.monomorphize_type(tid, type_mono_args.clone(), span);
                        let variant_info = match self.checker.program.get_type(eid) {
                            HirTypeDef::Enum(edef) => edef
                                .variants
                                .iter()
                                .enumerate()
                                .find(|(_, v)| v.name == field.name)
                                .map(|(idx, v)| (idx, v.fields.clone())),
                            _ => None,
                        };
                        if let Some((vidx, field_tys)) = variant_info {
                            if args.len() != field_tys.len() {
                                self.checker.diags.error(
                                    "DL2002",
                                    span,
                                    format!(
                                        "variant `{}` expects {} argument(s), found {}",
                                        field.name,
                                        field_tys.len(),
                                        args.len()
                                    ),
                                );
                            }
                            let mut typed_fields = Vec::new();
                            for (arg, fty) in args.iter().zip(field_tys.iter()) {
                                let te = self.check_expr(&arg.expr, Some(fty));
                                self.expect_type(fty, &te.ty, arg.span, "enum variant field");
                                let final_te = if arg.mode == CallArgMode::Move {
                                    let t = te.ty.clone();
                                    TypedExpr {
                                        kind: TypedExprKind::Move(Box::new(te)),
                                        ty: t,
                                        span: arg.span,
                                    }
                                } else {
                                    te
                                };
                                typed_fields.push(final_te);
                            }
                            return TypedExpr {
                                kind: TypedExprKind::EnumLit {
                                    type_id: eid,
                                    variant_idx: vidx,
                                    fields: typed_fields,
                                },
                                ty: Ty::Enum(eid),
                                span,
                            };
                        }
                    }
                }

                // Static impl method: `Type.method(args)`
                if let Some(&fid) = self
                    .checker
                    .impl_methods
                    .get(&tid)
                    .and_then(|m| m.get(&field.name))
                {
                    return self.check_fn_template_call(
                        fid,
                        type_mono_args,
                        None,
                        args,
                        expected,
                        span,
                    );
                }
            }

            // 4b. Module-qualified function call: `mod.func(args)`
            if let Some(path) = extract_ident_path(base) {
                if self.lookup_local(&path[0].name).is_none() {
                    if let Some(target_mod) = self.checker.resolve_mod_prefix(self.mod_id, &path) {
                        if let Some(&fid) =
                            self.checker.modules[target_mod.0].fns.get(&field.name)
                        {
                            return self.check_fn_template_call(
                                fid,
                                Vec::new(),
                                None,
                                args,
                                expected,
                                span,
                            );
                        }
                    }
                }
            }

            // 4c. Instance method call: `recv.method(args)` (or `(move recv).method(args)`)
            return self.check_instance_method_call(base, field, args, expected, span);
        }

        // 5. Indirect call through a function pointer expression
        let callee_expr = self.check_expr(callee, None);
        if let Ty::FnPtr { params, ret, .. } = callee_expr.ty.clone() {
            if args.len() != params.len() {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    format!(
                        "function pointer expects {} argument(s), found {}",
                        params.len(),
                        args.len()
                    ),
                );
            }
            let mut typed_args = Vec::with_capacity(args.len());
            for (arg, (pmode, pty)) in args.iter().zip(params.iter()) {
                typed_args.push(self.check_call_arg(arg, *pmode, pty, false));
            }
            return TypedExpr {
                kind: TypedExprKind::CallIndirect {
                    callee: Box::new(callee_expr),
                    args: typed_args,
                },
                ty: *ret,
                span,
            };
        }

        self.checker.diags.error(
            "DL2002",
            callee.span,
            format!("cannot call value of type `{}`", self.format_ty(&callee_expr.ty)),
        );
        TypedExpr {
            kind: TypedExprKind::Unit,
            ty: Ty::UNIT,
            span,
        }
    }

    fn check_instance_method_call(
        &mut self,
        base: &Expr,
        field: &Ident,
        args: &[CallArg],
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        let (recv_is_move, recv_ast) = match &base.kind {
            ExprKind::Move(inner) => (true, inner.as_ref()),
            _ => (false, base),
        };
        let recv_place = self.try_check_place(recv_ast);
        let recv_expr = if let Some(ref p) = recv_place {
            if p.projections.is_empty() {
                TypedExpr {
                    kind: TypedExprKind::Local(p.base),
                    ty: p.ty.clone(),
                    span: recv_ast.span,
                }
            } else {
                TypedExpr {
                    kind: TypedExprKind::PlaceRead(p.clone()),
                    ty: p.ty.clone(),
                    span: recv_ast.span,
                }
            }
        } else {
            self.check_expr(recv_ast, None)
        };

        // Atomic instance methods: load, store, swap, fetch_add, fetch_sub, compare_exchange
        if let Ty::Atomic(prim) = recv_expr.ty {
            let inner_ty = Ty::Prim(prim.inner_prim());
            let ord_ty = self.checker.ordering_ty();
            let make_recv_arg = |recv_expr: TypedExpr, recv_place: Option<TypedPlace>| TypedCallArg {
                mode: CallArgMode::Read,
                param_mode: ParamMode::Read,
                is_receiver: true,
                expr: recv_expr,
                place: recv_place,
                span: base.span,
            };
            match field.name.as_str() {
                "load" => {
                    if args.len() != 1 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            "`load` expects 1 argument (`Ordering`)",
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: inner_ty,
                            span,
                        };
                    }
                    let ord_arg = self.check_call_arg(&args[0], ParamMode::Read, &ord_ty, false);
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicLoad(prim),
                            args: vec![make_recv_arg(recv_expr, recv_place), ord_arg],
                        },
                        ty: inner_ty,
                        span,
                    };
                }
                "store" => {
                    if args.len() != 2 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            "`store` expects 2 arguments (value, `Ordering`)",
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::UNIT,
                            span,
                        };
                    }
                    let val_arg = self.check_call_arg(&args[0], ParamMode::Read, &inner_ty, false);
                    let ord_arg = self.check_call_arg(&args[1], ParamMode::Read, &ord_ty, false);
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicStore(prim),
                            args: vec![make_recv_arg(recv_expr, recv_place), val_arg, ord_arg],
                        },
                        ty: Ty::UNIT,
                        span,
                    };
                }
                "swap" => {
                    if args.len() != 2 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            "`swap` expects 2 arguments (value, `Ordering`)",
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: inner_ty,
                            span,
                        };
                    }
                    let val_arg = self.check_call_arg(&args[0], ParamMode::Read, &inner_ty, false);
                    let ord_arg = self.check_call_arg(&args[1], ParamMode::Read, &ord_ty, false);
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicSwap(prim),
                            args: vec![make_recv_arg(recv_expr, recv_place), val_arg, ord_arg],
                        },
                        ty: inner_ty,
                        span,
                    };
                }
                "fetch_add" | "fetch_sub" => {
                    if matches!(prim, AtomicPrim::Bool) {
                        self.checker.diags.error(
                            "DL2002",
                            field.span,
                            format!("`{}` is not supported on `AtomicBool`", field.name),
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: inner_ty,
                            span,
                        };
                    }
                    if args.len() != 2 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            format!("`{}` expects 2 arguments (value, `Ordering`)", field.name),
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: inner_ty,
                            span,
                        };
                    }
                    let val_arg = self.check_call_arg(&args[0], ParamMode::Read, &inner_ty, false);
                    let ord_arg = self.check_call_arg(&args[1], ParamMode::Read, &ord_ty, false);
                    let op = if field.name == "fetch_add" {
                        HirIntrinsic::AtomicFetchAdd(prim)
                    } else {
                        HirIntrinsic::AtomicFetchSub(prim)
                    };
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op,
                            args: vec![make_recv_arg(recv_expr, recv_place), val_arg, ord_arg],
                        },
                        ty: inner_ty,
                        span,
                    };
                }
                "compare_exchange" => {
                    let result_enum_id =
                        self.checker
                            .monomorphize_result(inner_ty.clone(), inner_ty.clone(), span);
                    if args.len() != 4 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            "`compare_exchange` expects 4 arguments (expected, desired, success_ord, failure_ord)",
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::Enum(result_enum_id),
                            span,
                        };
                    }
                    let exp_arg = self.check_call_arg(&args[0], ParamMode::Read, &inner_ty, false);
                    let des_arg = self.check_call_arg(&args[1], ParamMode::Read, &inner_ty, false);
                    let succ_arg = self.check_call_arg(&args[2], ParamMode::Read, &ord_ty, false);
                    let fail_arg = self.check_call_arg(&args[3], ParamMode::Read, &ord_ty, false);
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::AtomicCompareExchange {
                                prim,
                                result_enum_id,
                            },
                            args: vec![
                                make_recv_arg(recv_expr, recv_place),
                                exp_arg,
                                des_arg,
                                succ_arg,
                                fail_arg,
                            ],
                        },
                        ty: Ty::Enum(result_enum_id),
                        span,
                    };
                }
                _ => {}
            }
        }

        // UnsafeCell[T] instance methods: .get() -> *mut T, .into_inner() -> T
        if let Ty::UnsafeCell(ref elem) = recv_expr.ty {
            let elem_ty = (**elem).clone();
            match field.name.as_str() {
                "get" => {
                    if !args.is_empty() {
                        self.checker.diags.error("DL2002", span, "`UnsafeCell.get` takes 0 arguments");
                    }
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::UnsafeCellGet(elem_ty.clone()),
                            args: vec![TypedCallArg {
                                mode: CallArgMode::Read,
                                param_mode: ParamMode::Read,
                                is_receiver: true,
                                expr: recv_expr,
                                place: recv_place,
                                span: base.span,
                            }],
                        },
                        ty: Ty::Ptr {
                            is_mut: true,
                            elem: Box::new(elem_ty),
                        },
                        span,
                    };
                }
                "into_inner" => {
                    if !args.is_empty() {
                        self.checker.diags.error("DL2002", span, "`UnsafeCell.into_inner` takes 0 arguments");
                    }
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::UnsafeCellIntoInner(elem_ty.clone()),
                            args: vec![TypedCallArg {
                                mode: CallArgMode::Move,
                                param_mode: ParamMode::Own,
                                is_receiver: true,
                                expr: recv_expr,
                                place: recv_place,
                                span: base.span,
                            }],
                        },
                        ty: elem_ty,
                        span,
                    };
                }
                _ => {}
            }
        }

        // Primitive integer convenience methods: popcount/count_ones/ctz/trailing_zeros/clz/leading_zeros/bswap/rotate_*/wrapping_*/saturating_*/checked_*
        if let Ty::Prim(p) = recv_expr.ty {
            if p.is_int() {
                let prim_ty = Ty::Prim(p);
                let make_recv = |re: TypedExpr, rp: Option<TypedPlace>| TypedCallArg {
                    mode: CallArgMode::Read,
                    param_mode: ParamMode::Read,
                    is_receiver: true,
                    expr: re,
                    place: rp,
                    span: base.span,
                };
                match field.name.as_str() {
                    "count_ones" | "popcount" | "trailing_zeros" | "ctz" | "leading_zeros" | "clz" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, format!("`{}` takes 0 arguments", field.name));
                        }
                        let op = match field.name.as_str() {
                            "count_ones" | "popcount" => HirIntrinsic::CountOnes,
                            "trailing_zeros" | "ctz" => HirIntrinsic::TrailingZeros,
                            _ => HirIntrinsic::LeadingZeros,
                        };
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op,
                                args: vec![make_recv(recv_expr, recv_place)],
                            },
                            ty: Ty::Prim(PrimType::U32),
                            span,
                        };
                    }
                    "bswap" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`bswap` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::ByteSwap,
                                args: vec![make_recv(recv_expr, recv_place)],
                            },
                            ty: prim_ty,
                            span,
                        };
                    }
                    "rotate_left" | "rotate_right" if args.len() == 1 => {
                        let shift = self.check_call_arg(&args[0], ParamMode::Read, &Ty::Prim(PrimType::U32), false);
                        let op = if field.name == "rotate_left" {
                            HirIntrinsic::RotateLeft
                        } else {
                            HirIntrinsic::RotateRight
                        };
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op,
                                args: vec![make_recv(recv_expr, recv_place), shift],
                            },
                            ty: prim_ty,
                            span,
                        };
                    }
                    "wrapping_add" | "wrapping_sub" | "wrapping_mul"
                    | "saturating_add" | "saturating_sub" | "saturating_mul" if args.len() == 1 => {
                        let rhs = self.check_call_arg(&args[0], ParamMode::Read, &prim_ty, false);
                        let op = match field.name.as_str() {
                            "wrapping_add" => HirIntrinsic::WrappingAdd,
                            "wrapping_sub" => HirIntrinsic::WrappingSub,
                            "wrapping_mul" => HirIntrinsic::WrappingMul,
                            "saturating_add" => HirIntrinsic::SaturatingAdd,
                            "saturating_sub" => HirIntrinsic::SaturatingSub,
                            _ => HirIntrinsic::SaturatingMul,
                        };
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op,
                                args: vec![make_recv(recv_expr, recv_place), rhs],
                            },
                            ty: prim_ty,
                            span,
                        };
                    }
                    "checked_add" | "checked_sub" | "checked_mul" if args.len() == 1 => {
                        let rhs = self.check_call_arg(&args[0], ParamMode::Read, &prim_ty, false);
                        let opt_id = self.checker.monomorphize_option(prim_ty, span);
                        let op = match field.name.as_str() {
                            "checked_add" => HirIntrinsic::CheckedAdd,
                            "checked_sub" => HirIntrinsic::CheckedSub,
                            _ => HirIntrinsic::CheckedMul,
                        };
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op,
                                args: vec![make_recv(recv_expr, recv_place), rhs],
                            },
                            ty: Ty::Enum(opt_id),
                            span,
                        };
                    }
                    _ => {}
                }
            }
        }

        // `dyn Interface` dynamic method dispatch
        if let Ty::Struct(type_id) = recv_expr.ty {
            if let Some(iface_key) = self.checker.dyn_type_to_iface.get(&type_id).cloned() {
                if let Some(info) = self.checker.dyn_interfaces.get(&iface_key).cloned() {
                    if let Some((midx, (_mname, self_mode, user_params, ret_ty, caps, lock_level))) = info
                        .methods
                        .iter()
                        .enumerate()
                        .find(|(_, (n, ..))| n == &field.name)
                    {
                        if *self_mode == ParamMode::Own {
                            self.checker.diags.error(
                                "DL2009",
                                span,
                                format!(
                                    "cannot call `own self` method `{}` through `dyn {}`",
                                    field.name, info.iface_name
                                ),
                            );
                        } else if *self_mode == ParamMode::Inout {
                            let recv_is_mut = recv_place.as_ref().is_some_and(|p| {
                                let bl = &self.checker.program.functions[self.fn_id.0 as usize]
                                    .locals[p.base.0 as usize];
                                bl.is_mut || bl.is_inout_ptr
                            });
                            if !recv_is_mut {
                                self.checker.diags.error(
                                    "DL3003",
                                    span,
                                    format!(
                                        "cannot call `inout self` method `{}` on immutable `dyn {}`",
                                        field.name, info.iface_name
                                    ),
                                );
                            }
                        }
                        if args.len() != user_params.len() {
                            self.checker.diags.error(
                                "DL2002",
                                span,
                                format!(
                                    "method `{}` on `dyn {}` expects {} argument(s), found {}",
                                    field.name,
                                    info.iface_name,
                                    user_params.len(),
                                    args.len()
                                ),
                            );
                        }

                        let mut call_args = Vec::with_capacity(1 + args.len());
                        // Materialize receiver into temp local to access `.data` and `.vtable`.
                        let tmp = self.alloc_temp_local(recv_expr.ty.clone(), base.span);
                        let data_ptr_ty = Ty::Ptr {
                            is_mut: *self_mode == ParamMode::Inout,
                            elem: Box::new(Ty::Prim(PrimType::U8)),
                        };
                        let raw_data_expr = TypedExpr {
                            kind: TypedExprKind::PlaceRead(TypedPlace {
                                base: tmp,
                                projections: vec![TypedProjection::Field {
                                    index: 0,
                                    name: "data".to_string(),
                                    ty: Ty::Ptr {
                                        is_mut: true,
                                        elem: Box::new(Ty::Prim(PrimType::U8)),
                                    },
                                }],
                                ty: Ty::Ptr {
                                    is_mut: true,
                                    elem: Box::new(Ty::Prim(PrimType::U8)),
                                },
                                span: base.span,
                            }),
                            ty: Ty::Ptr {
                                is_mut: true,
                                elem: Box::new(Ty::Prim(PrimType::U8)),
                            },
                            span: base.span,
                        };
                        let data_expr = if *self_mode == ParamMode::Inout {
                            raw_data_expr
                        } else {
                            TypedExpr {
                                kind: TypedExprKind::Cast {
                                    expr: Box::new(raw_data_expr),
                                    target: data_ptr_ty.clone(),
                                    requires_raw_ptr: false,
                                },
                                ty: data_ptr_ty.clone(),
                                span: base.span,
                            }
                        };
                        call_args.push(TypedCallArg {
                            mode: CallArgMode::Read,
                            param_mode: ParamMode::Read,
                            is_receiver: true,
                            expr: data_expr,
                            place: None,
                            span: base.span,
                        });
                        for (a, (pmode, pty)) in args.iter().zip(user_params.iter()) {
                            call_args.push(self.check_call_arg(a, *pmode, pty, false));
                        }
                        let mut fn_params = vec![(ParamMode::Read, data_ptr_ty)];
                        fn_params.extend(user_params.iter().cloned());
                        let fn_ptr_ty = Ty::FnPtr {
                            params: fn_params,
                            ret: Box::new(ret_ty.clone()),
                            caps: *caps,
                            lock_level: *lock_level,
                        };
                        let vt_ptr_place = TypedPlace {
                            base: tmp,
                            projections: vec![
                                TypedProjection::Field {
                                    index: 1,
                                    name: "vtable".to_string(),
                                    ty: Ty::Ptr {
                                        is_mut: false,
                                        elem: Box::new(Ty::Struct(info.vtable_type_id)),
                                    },
                                },
                                TypedProjection::Deref {
                                    elem_ty: Ty::Struct(info.vtable_type_id),
                                    is_mut_ptr: false,
                                },
                                TypedProjection::Field {
                                    index: midx,
                                    name: field.name.clone(),
                                    ty: fn_ptr_ty.clone(),
                                },
                            ],
                            ty: fn_ptr_ty.clone(),
                            span,
                        };
                        // Wrap ONLY the internal vtable deref in `trust(RawPtr)` so calling
                        // a pure `dyn Interface` method requires NO `can(RawPtr)`, while still
                        // checking the method's own declared caps/lock_level on `CallIndirect`.
                        let fn_local = self.alloc_temp_local(fn_ptr_ty.clone(), span);
                        let load_fn = TypedExpr {
                            kind: TypedExprKind::TrustBlock {
                                caps: vec![("RawPtr".to_string(), span)],
                                body: TypedBlock {
                                    stmts: Vec::new(),
                                    span,
                                },
                                tail: Some(Box::new(TypedExpr {
                                    kind: TypedExprKind::PlaceRead(vt_ptr_place),
                                    ty: fn_ptr_ty.clone(),
                                    span,
                                })),
                            },
                            ty: fn_ptr_ty.clone(),
                            span,
                        };
                        let icall = TypedExpr {
                            kind: TypedExprKind::CallIndirect {
                                callee: Box::new(TypedExpr {
                                    kind: TypedExprKind::Local(fn_local),
                                    ty: fn_ptr_ty,
                                    span,
                                }),
                                args: call_args,
                            },
                            ty: ret_ty.clone(),
                            span,
                        };
                        return TypedExpr {
                            kind: TypedExprKind::BlockExpr {
                                block: TypedBlock {
                                    stmts: vec![
                                        TypedStmt::Let {
                                            local: tmp,
                                            init: recv_expr,
                                            span: base.span,
                                        },
                                        TypedStmt::Let {
                                            local: fn_local,
                                            init: load_fn,
                                            span,
                                        },
                                    ],
                                    span,
                                },
                                tail: Some(Box::new(icall)),
                            },
                            ty: ret_ty.clone(),
                            span,
                        };
                    }
                }
            }
        }

        // Slice / MutSlice / Array convenience methods: .len(), .is_empty(), .as_slice(), .as_mut_slice()
        match &recv_expr.ty {
            Ty::Slice(elem) | Ty::MutSlice(elem) => {
                let is_mut_slice = matches!(recv_expr.ty, Ty::MutSlice(_));
                let elem_ty = (**elem).clone();
                match field.name.as_str() {
                    "len" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`len()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::SliceLen,
                                args: vec![TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: true,
                                    expr: recv_expr,
                                    place: recv_place,
                                    span: base.span,
                                }],
                            },
                            ty: Ty::Prim(PrimType::Usize),
                            span,
                        };
                    }
                    "is_empty" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`is_empty()` takes 0 arguments");
                        }
                        let len_expr = TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::SliceLen,
                                args: vec![TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: true,
                                    expr: recv_expr,
                                    place: recv_place,
                                    span: base.span,
                                }],
                            },
                            ty: Ty::Prim(PrimType::Usize),
                            span,
                        };
                        return TypedExpr {
                            kind: TypedExprKind::Binary {
                                op: BinaryOp::Eq,
                                lhs: Box::new(len_expr),
                                rhs: Box::new(TypedExpr {
                                    kind: TypedExprKind::Int(0),
                                    ty: Ty::Prim(PrimType::Usize),
                                    span,
                                }),
                            },
                            ty: Ty::Prim(PrimType::Bool),
                            span,
                        };
                    }
                    "as_slice" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`as_slice()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::AsSlice,
                                args: vec![TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: true,
                                    expr: recv_expr,
                                    place: recv_place,
                                    span: base.span,
                                }],
                            },
                            ty: Ty::Slice(Box::new(elem_ty)),
                            span,
                        };
                    }
                    "as_mut_slice" if is_mut_slice => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`as_mut_slice()` takes 0 arguments");
                        }
                        return recv_expr;
                    }
                    _ => {}
                }
            }
            Ty::Array { elem, len } => {
                let elem_ty = (**elem).clone();
                let arr_len = *len;
                match field.name.as_str() {
                    "len" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`len()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Int(arr_len as u128),
                            ty: Ty::Prim(PrimType::Usize),
                            span,
                        };
                    }
                    "is_empty" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`is_empty()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Bool(arr_len == 0),
                            ty: Ty::Prim(PrimType::Bool),
                            span,
                        };
                    }
                    "as_slice" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`as_slice()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::AsSlice,
                                args: vec![TypedCallArg {
                                    mode: CallArgMode::Read,
                                    param_mode: ParamMode::Read,
                                    is_receiver: true,
                                    expr: recv_expr,
                                    place: recv_place,
                                    span: base.span,
                                }],
                            },
                            ty: Ty::Slice(Box::new(elem_ty)),
                            span,
                        };
                    }
                    "as_mut_slice" => {
                        if !args.is_empty() {
                            self.checker.diags.error("DL2002", span, "`as_mut_slice()` takes 0 arguments");
                        }
                        return TypedExpr {
                            kind: TypedExprKind::Intrinsic {
                                op: HirIntrinsic::AsMutSlice,
                                args: vec![TypedCallArg {
                                    mode: CallArgMode::Inout,
                                    param_mode: ParamMode::Inout,
                                    is_receiver: true,
                                    expr: recv_expr,
                                    place: recv_place,
                                    span: base.span,
                                }],
                            },
                            ty: Ty::MutSlice(Box::new(elem_ty)),
                            span,
                        };
                    }
                    _ => {}
                }
            }
            _ => {}
        }

        // Bitfield auto-methods
        if let Ty::Bitfield(type_id) = recv_expr.ty {
            let bdef = match self.checker.program.get_type(type_id) {
                HirTypeDef::Bitfield(b) => b.clone(),
                _ => unreachable!(),
            };
            if field.name == "raw" {
                if !args.is_empty() {
                    self.checker.diags.error("DL2002", span, "`raw()` takes 0 arguments");
                }
                return TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::BitfieldRaw(type_id),
                        args: vec![TypedCallArg {
                            mode: CallArgMode::Read,
                            param_mode: ParamMode::Read,
                            is_receiver: true,
                            expr: recv_expr,
                            place: recv_place,
                            span: base.span,
                        }],
                    },
                    ty: Ty::Prim(bdef.repr),
                    span,
                };
            }
            // Getter: `val.<field>()`
            if let Some((fidx, f)) = bdef
                .fields
                .iter()
                .enumerate()
                .find(|(_, f)| f.name == field.name)
            {
                if !args.is_empty() {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!("bitfield getter `{}()` takes 0 arguments", field.name),
                    );
                }
                let ret_ty = if f.is_bool {
                    Ty::BOOL
                } else {
                    Ty::Prim(bdef.repr)
                };
                return TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::BitfieldGet {
                            type_id,
                            field_idx: fidx,
                        },
                        args: vec![TypedCallArg {
                            mode: CallArgMode::Read,
                            param_mode: ParamMode::Read,
                            is_receiver: true,
                            expr: recv_expr,
                            place: recv_place,
                            span: base.span,
                        }],
                    },
                    ty: ret_ty,
                    span,
                };
            }
            // Setter: `val.set_<field>(v)`
            if let Some(fname) = field.name.strip_prefix("set_") {
                if let Some((fidx, f)) = bdef.fields.iter().enumerate().find(|(_, f)| f.name == fname)
                {
                    let val_ty = if f.is_bool {
                        Ty::BOOL
                    } else {
                        Ty::Prim(bdef.repr)
                    };
                    if args.len() != 1 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            format!("bitfield setter `{}` takes 1 argument", field.name),
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::UNIT,
                            span,
                        };
                    }
                    let val_arg = self.check_call_arg(&args[0], ParamMode::Read, &val_ty, false);
                    let recv_arg = TypedCallArg {
                        mode: CallArgMode::Inout,
                        param_mode: ParamMode::Inout,
                        is_receiver: true,
                        expr: recv_expr,
                        place: recv_place,
                        span: base.span,
                    };
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::BitfieldSet {
                                type_id,
                                field_idx: fidx,
                            },
                            args: vec![recv_arg, val_arg],
                        },
                        ty: Ty::UNIT,
                        span,
                    };
                }
            }
            // Copy-update: `val.with_<field>(v)`
            if let Some(fname) = field.name.strip_prefix("with_") {
                if let Some((fidx, f)) = bdef.fields.iter().enumerate().find(|(_, f)| f.name == fname)
                {
                    let val_ty = if f.is_bool {
                        Ty::BOOL
                    } else {
                        Ty::Prim(bdef.repr)
                    };
                    if args.len() != 1 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            format!("bitfield updater `{}` takes 1 argument", field.name),
                        );
                        return TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::Bitfield(type_id),
                            span,
                        };
                    }
                    let val_arg = self.check_call_arg(&args[0], ParamMode::Read, &val_ty, false);
                    let recv_arg = TypedCallArg {
                        mode: CallArgMode::Read,
                        param_mode: ParamMode::Read,
                        is_receiver: true,
                        expr: recv_expr,
                        place: recv_place,
                        span: base.span,
                    };
                    return TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::BitfieldWith {
                                type_id,
                                field_idx: fidx,
                            },
                            args: vec![recv_arg, val_arg],
                        },
                        ty: Ty::Bitfield(type_id),
                        span,
                    };
                }
            }
        }

        // Inherent impl method lookup
        let type_id = match recv_expr.ty {
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => Some(id),
            _ => None,
        };
        if let Some(tid_concrete) = type_id {
            if let Some((tmpl_id, impl_args)) =
                self.checker.type_mono_args.get(&tid_concrete).cloned()
            {
                if let Some(&fid) = self
                    .checker
                    .impl_methods
                    .get(&tmpl_id)
                    .and_then(|m| m.get(&field.name))
                {
                    return self.check_fn_template_call(
                        fid,
                        impl_args,
                        Some((recv_expr, recv_place, recv_is_move, base.span)),
                        args,
                        expected,
                        span,
                    );
                }
            }
        }

        self.checker.diags.error(
            "DL2001",
            field.span,
            format!(
                "no method `{}` on type `{}`",
                field.name,
                self.format_ty(&recv_expr.ty)
            ),
        );
        TypedExpr {
            kind: TypedExprKind::Unit,
            ty: Ty::UNIT,
            span,
        }
    }

    fn check_fn_template_call(
        &mut self,
        fid: FnTemplateId,
        explicit_args: Vec<MonoArg>,
        receiver: Option<(TypedExpr, Option<TypedPlace>, bool, Span)>,
        args: &[CallArg],
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        let tmpl = self.checker.fn_templates[fid.0].clone();
        let total_generics = tmpl.impl_generics.len() + tmpl.item.generics.len();

        let mono_args = if explicit_args.len() == total_generics {
            explicit_args
        } else {
            // Infer missing function-level generic args from call arguments and expected return type!
            self.infer_fn_generics(&tmpl, explicit_args, args, expected, span)
        };

        let fn_id = self.checker.monomorphize_fn(fid, mono_args, span);
        let fdef_params: Vec<(ParamMode, Ty)> = self
            .checker
            .program
            .get_fn(fn_id)
            .params
            .iter()
            .map(|p| (p.mode, p.ty.clone()))
            .collect();
        let fdef_ret = self.checker.program.get_fn(fn_id).ret.clone();
        let fdef_name = self.checker.program.get_fn(fn_id).name.clone();

        let mut typed_args = Vec::with_capacity(fdef_params.len());
        let mut param_idx = 0;

        if let Some((recv_expr, recv_place, recv_is_move, recv_span)) = receiver {
            if let Some(&(pmode, ref pty)) = fdef_params.first() {
                self.expect_type(pty, &recv_expr.ty, recv_span, "method receiver");
                let call_mode = if recv_is_move {
                    CallArgMode::Move
                } else if pmode == ParamMode::Inout {
                    CallArgMode::Inout
                } else {
                    CallArgMode::Read
                };
                typed_args.push(TypedCallArg {
                    mode: call_mode,
                    param_mode: pmode,
                    is_receiver: true,
                    expr: recv_expr,
                    place: recv_place,
                    span: recv_span,
                });
                param_idx = 1;
            }
        }

        let is_variadic = self.checker.program.get_fn(fn_id).is_variadic;
        let expected_arg_count = fdef_params.len().saturating_sub(param_idx);
        if is_variadic {
            if args.len() < expected_arg_count {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    format!(
                        "variadic function `{}` expects at least {} argument(s), found {}",
                        fdef_name,
                        expected_arg_count,
                        args.len()
                    ),
                );
            }
        } else if args.len() != expected_arg_count {
            self.checker.diags.error(
                "DL2002",
                span,
                format!(
                    "function `{}` expects {} argument(s), found {}",
                    fdef_name,
                    expected_arg_count,
                    args.len()
                ),
            );
        }

        for (arg, (pmode, pty)) in args.iter().zip(fdef_params.iter().skip(param_idx)) {
            typed_args.push(self.check_call_arg(arg, *pmode, pty, false));
        }
        if is_variadic && args.len() > expected_arg_count {
            for arg in &args[expected_arg_count..] {
                if arg.mode != CallArgMode::Read {
                    self.checker.diags.error(
                        "DL2002",
                        arg.span,
                        "variadic C arguments must be passed by value (no `inout` or `move`)",
                    );
                }
                let te = self.check_expr(&arg.expr, None);
                if !self.is_c_variadic_compatible(&te.ty) {
                    self.checker.diags.error(
                        "DL2002",
                        arg.span,
                        format!(
                            "variadic C argument type `{}` is not a C-compatible scalar or pointer type",
                            self.format_ty(&te.ty)
                        ),
                    );
                }
                typed_args.push(TypedCallArg {
                    mode: CallArgMode::Read,
                    param_mode: ParamMode::Read,
                    is_receiver: false,
                    expr: te,
                    place: None,
                    span: arg.span,
                });
            }
        }

        TypedExpr {
            kind: TypedExprKind::Call {
                callee: fn_id,
                args: typed_args,
            },
            ty: fdef_ret,
            span,
        }
    }

    fn is_c_variadic_compatible(&self, ty: &Ty) -> bool {
        match ty {
            Ty::Prim(p) => !matches!(p, PrimType::Unit),
            Ty::Ptr { .. } | Ty::FnPtr { .. } | Ty::Bitfield(_) => true,
            Ty::Distinct(id) => match self.checker.program.get_type(*id) {
                HirTypeDef::Distinct(d) => self.is_c_variadic_compatible(&d.underlying),
                _ => false,
            },
            Ty::Enum(id) => match self.checker.program.get_type(*id) {
                HirTypeDef::Enum(e) => e.is_fieldless,
                _ => false,
            },
            _ => false,
        }
    }

    fn infer_fn_generics(
        &mut self,
        tmpl: &crate::resolve::FnTemplate<'a>,
        mut mono_args: Vec<MonoArg>,
        args: &[CallArg],
        expected: Option<&Ty>,
        span: Span,
    ) -> Vec<MonoArg> {
        let mut inferred_types: HashMap<String, Ty> = HashMap::new();
        let mut inferred_consts: HashMap<String, i128> = HashMap::new();
        let mut inferred_caps: HashMap<String, CapSet> = HashMap::new();

        // Pre-populate from any impl_args already provided
        for (p, a) in tmpl.impl_generics.iter().zip(mono_args.iter()) {
            match (p, a) {
                (GenericParam::Type { name, .. }, MonoArg::Type(t)) => {
                    inferred_types.insert(name.name.clone(), t.clone());
                }
                (GenericParam::Const { name, .. }, MonoArg::Const(c)) => {
                    inferred_consts.insert(name.name.clone(), *c);
                }
                (GenericParam::Cap { name, .. }, MonoArg::Cap(c)) => {
                    inferred_caps.insert(name.name.clone(), *c);
                }
                _ => {}
            }
        }

        // Check actual argument types to unify with parameter TypeExprs
        let skip_self = tmpl
            .item
            .params
            .first()
            .map(|p| p.ty.is_none())
            .unwrap_or(false);
        let params_slice = if skip_self {
            &tmpl.item.params[1..]
        } else {
            &tmpl.item.params[..]
        };

        for (param, arg) in params_slice.iter().zip(args.iter()) {
            if let Some(pty_expr) = &param.ty {
                let actual = self.check_expr(&arg.expr, None).ty;
                self.unify_type_expr(
                    pty_expr,
                    &actual,
                    &mut inferred_types,
                    &mut inferred_consts,
                    &mut inferred_caps,
                );
            }
        }

        // Also unify expected return type with function return TypeExpr (e.g. `let p: *u64 = va.as_ptr();`)
        if let (Some(exp_ty), Some(ret_ty_expr)) = (expected, &tmpl.item.ret) {
            self.unify_type_expr(
                ret_ty_expr,
                exp_ty,
                &mut inferred_types,
                &mut inferred_consts,
                &mut inferred_caps,
            );
        }

        // Build full mono_args for remaining function generics
        let start_idx = mono_args.len().saturating_sub(tmpl.impl_generics.len());
        for gp in tmpl.item.generics.iter().skip(start_idx) {
            match gp {
                GenericParam::Type {
                    name,
                    is_linear,
                    bounds,
                    ..
                } => {
                    let ty = inferred_types.get(&name.name).cloned().unwrap_or_else(|| {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            format!("cannot infer generic type parameter `{}`", name.name),
                        );
                        Ty::UNIT
                    });
                    if !is_linear && self.checker.program.type_kind(&ty).is_linear() {
                        self.checker.diags.push(
                            Diagnostic::error(
                                "DL3105",
                                span,
                                format!(
                                    "linear type cannot be passed to non-linear generic parameter `{}`",
                                    name.name
                                ),
                            )
                            .with_help(format!(
                                "declare `[linear {}]` to accept linear types",
                                name.name
                            )),
                        );
                    }
                    if !bounds.is_empty() {
                        self.checker.check_type_bounds(self.mod_id, &ty, bounds, span);
                    }
                    mono_args.push(MonoArg::Type(ty));
                }
                GenericParam::Const { name, .. } => {
                    let val = inferred_consts.get(&name.name).copied().unwrap_or_else(|| {
                        self.checker.diags.error(
                            "DL2006",
                            span,
                            format!("cannot infer const generic parameter `{}`", name.name),
                        );
                        0
                    });
                    mono_args.push(MonoArg::Const(val));
                }
                GenericParam::Cap { name, .. } => {
                    let caps = inferred_caps
                        .get(&name.name)
                        .copied()
                        .unwrap_or(CapSet::EMPTY);
                    mono_args.push(MonoArg::Cap(caps));
                }
            }
        }
        mono_args
    }

    fn unify_type_expr(
        &self,
        pat: &TypeExpr,
        actual: &Ty,
        types: &mut HashMap<String, Ty>,
        consts: &mut HashMap<String, i128>,
        caps: &mut HashMap<String, CapSet>,
    ) {
        match (&pat.kind, actual) {
            (TypeExprKind::Named { path, args }, _) if path.len() == 1 && args.is_empty() => {
                let name = &path[0].name;
                if PrimType::from_name(name).is_none()
                    && name != "Slice"
                    && name != "MutSlice"
                    && self
                        .checker
                        .lookup_type_template_single(self.mod_id, name)
                        .is_none()
                {
                    types.entry(name.clone()).or_insert_with(|| actual.clone());
                }
            }
            (TypeExprKind::Named { path, args }, Ty::Slice(elem))
                if path.len() == 1 && path[0].name == "Slice" && args.len() == 1 =>
            {
                if let GenericArg::Type(t) = &args[0] {
                    self.unify_type_expr(t, elem, types, consts, caps);
                }
            }
            (TypeExprKind::Named { path, args }, Ty::MutSlice(elem))
                if path.len() == 1 && path[0].name == "MutSlice" && args.len() == 1 =>
            {
                if let GenericArg::Type(t) = &args[0] {
                    self.unify_type_expr(t, elem, types, consts, caps);
                }
            }
            (TypeExprKind::Array { elem, len }, Ty::Array { elem: aelem, len: alen }) => {
                self.unify_type_expr(elem, aelem, types, consts, caps);
                if let ExprKind::Ident(id) = &len.kind {
                    consts.entry(id.name.clone()).or_insert(*alen as i128);
                }
            }
            (TypeExprKind::Ptr { elem, .. }, Ty::Ptr { elem: aelem, .. }) => {
                self.unify_type_expr(elem, aelem, types, consts, caps);
            }
            (
                TypeExprKind::FnPtr {
                    params,
                    ret,
                    caps: pcaps,
                },
                Ty::FnPtr {
                    params: aparams,
                    ret: aret,
                    caps: acaps,
                    ..
                },
            ) => {
                for ((_, pt), (_, at)) in params.iter().zip(aparams.iter()) {
                    self.unify_type_expr(pt, at, types, consts, caps);
                }
                if let Some(rt) = ret {
                    self.unify_type_expr(rt, aret, types, consts, caps);
                }
                if let Some(spec) = pcaps {
                    let mut fixed = CapSet::EMPTY;
                    let mut row_var = None;
                    for entry in &spec.entries {
                        match entry {
                            CapEntry::Name(id) => {
                                if let Some(c) = Cap::from_name(&id.name) {
                                    fixed = fixed.union(CapSet::single(c));
                                } else {
                                    row_var = Some(id.name.clone());
                                }
                            }
                            CapEntry::Spread(id) => {
                                row_var = Some(id.name.clone());
                            }
                            CapEntry::LockLevel(_, _) => {}
                        }
                    }
                    if let Some(rv) = row_var {
                        let rem = acaps.difference(fixed);
                        caps.entry(rv)
                            .and_modify(|e| *e = e.union(rem))
                            .or_insert(rem);
                    }
                }
            }
            (
                TypeExprKind::Named { args, .. },
                Ty::Struct(id) | Ty::Enum(id),
            ) => {
                if let Some((_, mono_args)) = self.checker.type_mono_args.get(id) {
                    for (ga, ma) in args.iter().zip(mono_args.iter()) {
                        match (ga, ma) {
                            (GenericArg::Type(t), MonoArg::Type(at)) => {
                                self.unify_type_expr(t, at, types, consts, caps);
                            }
                            (GenericArg::Const(e), MonoArg::Const(ac)) => {
                                if let ExprKind::Ident(id) = &e.kind {
                                    consts.entry(id.name.clone()).or_insert(*ac);
                                }
                            }
                            (GenericArg::Type(t), MonoArg::Const(ac)) => {
                                if let TypeExprKind::Named { path, args } = &t.kind {
                                    if path.len() == 1 && args.is_empty() {
                                        consts.entry(path[0].name.clone()).or_insert(*ac);
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn check_call_arg(
        &mut self,
        arg: &CallArg,
        param_mode: ParamMode,
        expected_ty: &Ty,
        is_receiver: bool,
    ) -> TypedCallArg {
        let place = self.try_check_place(&arg.expr);
        let expr = if arg.mode == CallArgMode::Inout || param_mode == ParamMode::Inout {
            if let Some(ref p) = place {
                self.expect_type(expected_ty, &p.ty, arg.span, "function argument");
                if p.projections.is_empty() {
                    TypedExpr {
                        kind: TypedExprKind::Local(p.base),
                        ty: p.ty.clone(),
                        span: arg.expr.span,
                    }
                } else {
                    TypedExpr {
                        kind: TypedExprKind::PlaceRead(p.clone()),
                        ty: p.ty.clone(),
                        span: arg.expr.span,
                    }
                }
            } else {
                let e = self.check_expr(&arg.expr, Some(expected_ty));
                self.expect_type(expected_ty, &e.ty, arg.span, "function argument");
                self.checker
                    .diags
                    .error("DL2002", arg.span, "`inout` argument must be a mutable place");
                e
            }
        } else {
            let e = self.check_expr(&arg.expr, Some(expected_ty));
            // Implicit coercion to `dyn Interface` parameter
            if let Ty::Struct(fat_id) = expected_ty {
                if let Some(iface_key) = self.checker.dyn_type_to_iface.get(fat_id).cloned() {
                    if &e.ty != expected_ty {
                        let coerced = self.coerce_to_dyn_interface(
                            &arg.expr,
                            e,
                            *fat_id,
                            iface_key,
                            arg.span,
                        );
                        return TypedCallArg {
                            mode: arg.mode,
                            param_mode,
                            is_receiver,
                            expr: coerced,
                            place: None,
                            span: arg.span,
                        };
                    }
                }
            }
            let coerced = match (expected_ty, &e.ty) {
                (Ty::Slice(exp_elem), Ty::Array { elem: act_elem, .. })
                | (Ty::Slice(exp_elem), Ty::MutSlice(act_elem))
                    if exp_elem == act_elem =>
                {
                    let inner_place = place.clone();
                    TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op: HirIntrinsic::AsSlice,
                            args: vec![TypedCallArg {
                                mode: CallArgMode::Read,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: e,
                                place: inner_place,
                                span: arg.span,
                            }],
                        },
                        ty: expected_ty.clone(),
                        span: arg.span,
                    }
                }
                _ => {
                    self.expect_type(expected_ty, &e.ty, arg.span, "function argument");
                    e
                }
            };
            coerced
        };
        TypedCallArg {
            mode: arg.mode,
            param_mode,
            is_receiver,
            expr,
            place,
            span: arg.span,
        }
    }

    fn check_prelude_ctor(
        &mut self,
        name: &str,
        args: &[CallArg],
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        if args.len() != 1 {
            self.checker.diags.error(
                "DL2002",
                span,
                format!("`{}` expects 1 argument, found {}", name, args.len()),
            );
            return TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span,
            };
        }
        match name {
            "Some" => {
                let inner_hint = expected.and_then(|t| self.extract_option_inner(t));
                let val = self.check_expr(&args[0].expr, inner_hint.as_ref());
                let t = inner_hint.unwrap_or_else(|| val.ty.clone());
                self.expect_type(&t, &val.ty, args[0].span, "Some argument");
                let eid = self.checker.monomorphize_option(t, span);
                let val = if args[0].mode == CallArgMode::Move {
                    let ty = val.ty.clone();
                    TypedExpr {
                        kind: TypedExprKind::Move(Box::new(val)),
                        ty,
                        span: args[0].span,
                    }
                } else {
                    val
                };
                TypedExpr {
                    kind: TypedExprKind::EnumLit {
                        type_id: eid,
                        variant_idx: 0,
                        fields: vec![val],
                    },
                    ty: Ty::Enum(eid),
                    span,
                }
            }
            "Ok" => {
                let res_hint = expected.and_then(|t| self.extract_result_types(t));
                let ok_hint = res_hint.as_ref().map(|(ok, _)| ok);
                let val = self.check_expr(&args[0].expr, ok_hint);
                let (ok_ty, err_ty) = match res_hint {
                    Some((o, e)) => {
                        self.expect_type(&o, &val.ty, args[0].span, "Ok argument");
                        (o, e)
                    }
                    None => (val.ty.clone(), Ty::UNIT),
                };
                let eid = self.checker.monomorphize_result(ok_ty, err_ty, span);
                let val = if args[0].mode == CallArgMode::Move {
                    let ty = val.ty.clone();
                    TypedExpr {
                        kind: TypedExprKind::Move(Box::new(val)),
                        ty,
                        span: args[0].span,
                    }
                } else {
                    val
                };
                TypedExpr {
                    kind: TypedExprKind::EnumLit {
                        type_id: eid,
                        variant_idx: 0,
                        fields: vec![val],
                    },
                    ty: Ty::Enum(eid),
                    span,
                }
            }
            "Err" => {
                let res_hint = expected.and_then(|t| self.extract_result_types(t));
                let err_hint = res_hint.as_ref().map(|(_, err)| err);
                let val = self.check_expr(&args[0].expr, err_hint);
                let (ok_ty, err_ty) = match res_hint {
                    Some((o, e)) => {
                        self.expect_type(&e, &val.ty, args[0].span, "Err argument");
                        (o, e)
                    }
                    None => (Ty::UNIT, val.ty.clone()),
                };
                let eid = self.checker.monomorphize_result(ok_ty, err_ty, span);
                let val = if args[0].mode == CallArgMode::Move {
                    let ty = val.ty.clone();
                    TypedExpr {
                        kind: TypedExprKind::Move(Box::new(val)),
                        ty,
                        span: args[0].span,
                    }
                } else {
                    val
                };
                TypedExpr {
                    kind: TypedExprKind::EnumLit {
                        type_id: eid,
                        variant_idx: 1,
                        fields: vec![val],
                    },
                    ty: Ty::Enum(eid),
                    span,
                }
            }
            _ => unreachable!(),
        }
    }

    fn extract_option_inner(&self, ty: &Ty) -> Option<Ty> {
        if let Ty::Enum(eid) = ty {
            if let HirTypeDef::Enum(edef) = self.checker.program.get_type(*eid) {
                if edef.is_option {
                    return edef.variants.first().and_then(|v| v.fields.first().cloned());
                }
            }
        }
        None
    }

    fn extract_result_types(&self, ty: &Ty) -> Option<(Ty, Ty)> {
        if let Ty::Enum(eid) = ty {
            if let HirTypeDef::Enum(edef) = self.checker.program.get_type(*eid) {
                if edef.is_result {
                    let ok = edef.variants.first()?.fields.first()?.clone();
                    let err = edef.variants.get(1)?.fields.first()?.clone();
                    return Some((ok, err));
                }
            }
        }
        None
    }

    fn check_generic_intrinsic(
        &mut self,
        name: &str,
        gargs: &[Expr],
        args: &[CallArg],
        span: Span,
    ) -> TypedExpr {
        if name == "offset_of" {
            if gargs.len() != 2 || !args.is_empty() {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    "`offset_of[Struct, field]()` expects 2 generic arguments (Struct, field) and 0 value arguments",
                );
                return TypedExpr {
                    kind: TypedExprKind::Int(0),
                    ty: Ty::Prim(PrimType::Usize),
                    span,
                };
            }
            let target_ty = self.expr_as_type(&gargs[0]);
            let field_name = match &gargs[1].kind {
                ExprKind::Ident(id) => id.name.clone(),
                _ => {
                    self.checker.diags.error(
                        "DL2002",
                        gargs[1].span,
                        "second argument to `offset_of` must be a field identifier",
                    );
                    String::new()
                }
            };
            if let Ty::Struct(tid) = target_ty {
                if let HirTypeDef::Struct(s) = self.checker.program.get_type(tid) {
                    if !s.fields.iter().any(|f| f.name == field_name) {
                        self.checker.diags.error(
                            "DL2001",
                            gargs[1].span,
                            format!("struct `{}` has no field `{}`", s.name, field_name),
                        );
                    }
                }
            } else {
                self.checker.diags.error(
                    "DL2002",
                    gargs[0].span,
                    "`offset_of` requires a struct type",
                );
            }
            return TypedExpr {
                kind: TypedExprKind::Intrinsic {
                    op: HirIntrinsic::OffsetOf {
                        ty: target_ty,
                        field_name,
                    },
                    args: Vec::new(),
                },
                ty: Ty::Prim(PrimType::Usize),
                span,
            };
        }
        if gargs.len() != 1 {
            self.checker.diags.error(
                "DL2002",
                span,
                format!("intrinsic `{}` expects 1 type argument", name),
            );
            return TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span,
            };
        }
        let target_ty = self.expr_as_type(&gargs[0]);
        match name {
            "size_of" => {
                if !args.is_empty() {
                    self.checker
                        .diags
                        .error("DL2002", span, "`size_of` takes 0 value arguments");
                }
                if self.checker.program.is_opaque_ty(&target_ty) {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!(
                            "cannot take `size_of` of opaque type `{}`",
                            self.format_ty(&target_ty)
                        ),
                    );
                }
                TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::SizeOf(target_ty),
                        args: Vec::new(),
                    },
                    ty: Ty::Prim(PrimType::Usize),
                    span,
                }
            }
            "align_of" => {
                if !args.is_empty() {
                    self.checker
                        .diags
                        .error("DL2002", span, "`align_of` takes 0 value arguments");
                }
                if self.checker.program.is_opaque_ty(&target_ty) {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!(
                            "cannot take `align_of` of opaque type `{}`",
                            self.format_ty(&target_ty)
                        ),
                    );
                }
                TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::AlignOf(target_ty),
                        args: Vec::new(),
                    },
                    ty: Ty::Prim(PrimType::Usize),
                    span,
                }
            }
            "transmute" => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`transmute` takes 1 value argument");
                    return TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: target_ty,
                        span,
                    };
                }
                let val = self.check_expr(&args[0].expr, None);
                let place = self.try_check_place(&args[0].expr);
                TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::Transmute(target_ty.clone()),
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Own,
                            is_receiver: false,
                            expr: val,
                            place,
                            span: args[0].span,
                        }],
                    },
                    ty: target_ty,
                    span,
                }
            }
            "null_ptr" | "null_mut" => {
                if !args.is_empty() {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!("`{}` takes 0 value arguments", name),
                    );
                }
                TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::PtrNull,
                        args: Vec::new(),
                    },
                    ty: Ty::Ptr {
                        is_mut: name == "null_mut",
                        elem: Box::new(target_ty),
                    },
                    span,
                }
            }
            _ => unreachable!(),
        }
    }

    fn try_check_intrinsic(
        &mut self,
        name: &str,
        args: &[CallArg],
        span: Span,
    ) -> Option<TypedExpr> {
        let op = match name {
            "checked_add" => HirIntrinsic::CheckedAdd,
            "checked_sub" => HirIntrinsic::CheckedSub,
            "checked_mul" => HirIntrinsic::CheckedMul,
            "wrapping_add" => HirIntrinsic::WrappingAdd,
            "wrapping_sub" => HirIntrinsic::WrappingSub,
            "wrapping_mul" => HirIntrinsic::WrappingMul,
            "saturating_add" => HirIntrinsic::SaturatingAdd,
            "saturating_sub" => HirIntrinsic::SaturatingSub,
            "saturating_mul" => HirIntrinsic::SaturatingMul,
            "assume" => HirIntrinsic::Assume,
            "min" => HirIntrinsic::Min,
            "max" => HirIntrinsic::Max,
            "clamp" => HirIntrinsic::Clamp,
            "arg_count" => HirIntrinsic::ArgCount,
            "arg_cstr" => HirIntrinsic::ArgCstr,
            "volatile_read"
            | "volatile_read_u8"
            | "volatile_read_u16"
            | "volatile_read_u32"
            | "volatile_read_u64" => HirIntrinsic::VolatileRead,
            "volatile_write"
            | "volatile_write_u8"
            | "volatile_write_u16"
            | "volatile_write_u32"
            | "volatile_write_u64" => HirIntrinsic::VolatileWrite,
            "raw_ptr" => HirIntrinsic::RawPtr,
            "raw_mut" => HirIntrinsic::RawMut,
            "ptr_add" => HirIntrinsic::PtrAdd,
            "ptr_is_null" => HirIntrinsic::PtrIsNull,
            "slice_len" => HirIntrinsic::SliceLen,
            "as_slice" | "slice_from_raw" => HirIntrinsic::AsSlice,
            "as_mut_slice" | "mut_slice_from_raw" => HirIntrinsic::AsMutSlice,
            "sub_slice" => HirIntrinsic::SubSlice,
            "assert" => HirIntrinsic::Assert,
            "assert_eq" => HirIntrinsic::AssertEq,
            "panic" => HirIntrinsic::Panic,
            "print_u64" => HirIntrinsic::PrintU64,
            "print_i64" => HirIntrinsic::PrintI64,
            "print_str" => HirIntrinsic::PrintStr,
            "atomic_fence" => HirIntrinsic::AtomicFence,
            "trailing_zeros" | "ctz" => HirIntrinsic::TrailingZeros,
            "leading_zeros" | "clz" => HirIntrinsic::LeadingZeros,
            "count_ones" | "popcount" => HirIntrinsic::CountOnes,
            "bswap" => HirIntrinsic::ByteSwap,
            "rotate_left" => HirIntrinsic::RotateLeft,
            "rotate_right" => HirIntrinsic::RotateRight,
            "read_u16_le" => HirIntrinsic::ReadU16Le,
            "read_u32_le" => HirIntrinsic::ReadU32Le,
            "read_u64_le" => HirIntrinsic::ReadU64Le,
            "write_u16_le" => HirIntrinsic::WriteU16Le,
            "write_u32_le" => HirIntrinsic::WriteU32Le,
            "write_u64_le" => HirIntrinsic::WriteU64Le,
            "read_u16_be" => HirIntrinsic::ReadU16Be,
            "read_u32_be" => HirIntrinsic::ReadU32Be,
            "read_u64_be" => HirIntrinsic::ReadU64Be,
            "write_u16_be" => HirIntrinsic::WriteU16Be,
            "write_u32_be" => HirIntrinsic::WriteU32Be,
            "write_u64_be" => HirIntrinsic::WriteU64Be,
            _ => return None,
        };

        match op {
            HirIntrinsic::CheckedAdd | HirIntrinsic::CheckedSub | HirIntrinsic::CheckedMul => {
                if args.len() != 2 {
                    self.checker
                        .diags
                        .error("DL2002", span, format!("`{}` expects 2 arguments", name));
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let (a, b) = if is_unsuffixed_int_expr(&args[0].expr)
                    && !is_unsuffixed_int_expr(&args[1].expr)
                {
                    let b = self.check_expr(&args[1].expr, None);
                    let a = self.check_expr(&args[0].expr, Some(&b.ty));
                    (a, b)
                } else {
                    let a = self.check_expr(&args[0].expr, None);
                    let b = self.check_expr(&args[1].expr, Some(&a.ty));
                    (a, b)
                };
                if !matches!(a.ty, Ty::Prim(p) if p.is_int()) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!("`{}` requires integer arguments", name),
                    );
                }
                self.expect_type(&a.ty, &b.ty, args[1].span, name);
                let opt_id = self.checker.monomorphize_option(a.ty.clone(), span);
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: a,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: b,
                                place: None,
                                span: args[1].span,
                            },
                        ],
                    },
                    ty: Ty::Enum(opt_id),
                    span,
                })
            }
            HirIntrinsic::WrappingAdd
            | HirIntrinsic::WrappingSub
            | HirIntrinsic::WrappingMul
            | HirIntrinsic::SaturatingAdd
            | HirIntrinsic::SaturatingSub
            | HirIntrinsic::SaturatingMul => {
                if args.len() != 2 {
                    self.checker
                        .diags
                        .error("DL2002", span, format!("`{}` expects 2 arguments", name));
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let (a, b) = if is_unsuffixed_int_expr(&args[0].expr)
                    && !is_unsuffixed_int_expr(&args[1].expr)
                {
                    let b = self.check_expr(&args[1].expr, None);
                    let a = self.check_expr(&args[0].expr, Some(&b.ty));
                    (a, b)
                } else {
                    let a = self.check_expr(&args[0].expr, None);
                    let b = self.check_expr(&args[1].expr, Some(&a.ty));
                    (a, b)
                };
                if !matches!(a.ty, Ty::Prim(p) if p.is_int()) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!("`{}` requires integer arguments", name),
                    );
                }
                self.expect_type(&a.ty, &b.ty, args[1].span, name);
                let ret_ty = a.ty.clone();
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: a,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: b,
                                place: None,
                                span: args[1].span,
                            },
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::Min | HirIntrinsic::Max => {
                if args.len() != 2 {
                    self.checker
                        .diags
                        .error("DL2002", span, format!("`{}` expects 2 arguments", name));
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let a = self.check_expr(&args[0].expr, None);
                let b = self.check_expr(&args[1].expr, Some(&a.ty));
                if !matches!(a.ty, Ty::Prim(p) if p.is_int() || p.is_float()) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!("`{}` requires numeric arguments", name),
                    );
                }
                self.expect_type(&a.ty, &b.ty, args[1].span, name);
                let ret_ty = a.ty.clone();
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: a,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: b,
                                place: None,
                                span: args[1].span,
                            },
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::Clamp => {
                if args.len() != 3 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`clamp` expects 3 arguments (val, lo, hi)");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let v = self.check_expr(&args[0].expr, None);
                let lo = self.check_expr(&args[1].expr, Some(&v.ty));
                let hi = self.check_expr(&args[2].expr, Some(&v.ty));
                if !matches!(v.ty, Ty::Prim(p) if p.is_int() || p.is_float()) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        "`clamp` requires numeric arguments",
                    );
                }
                self.expect_type(&v.ty, &lo.ty, args[1].span, "clamp");
                self.expect_type(&v.ty, &hi.ty, args[2].span, "clamp");
                let ret_ty = v.ty.clone();
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: v,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: lo,
                                place: None,
                                span: args[1].span,
                            },
                            TypedCallArg {
                                mode: args[2].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: hi,
                                place: None,
                                span: args[2].span,
                            },
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::ArgCount => {
                if !args.is_empty() {
                    self.checker
                        .diags
                        .error("DL2002", span, "`arg_count` takes 0 arguments");
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: Vec::new(),
                    },
                    ty: Ty::Prim(PrimType::Usize),
                    span,
                })
            }
            HirIntrinsic::ArgCstr => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`arg_cstr` expects 1 argument (index)");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::Ptr {
                            is_mut: false,
                            elem: Box::new(Ty::Prim(PrimType::U8)),
                        },
                        span,
                    });
                }
                let idx = self.check_expr(&args[0].expr, Some(&Ty::Prim(PrimType::Usize)));
                if idx.ty != Ty::Prim(PrimType::Usize) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        "`arg_cstr` index must be `usize`",
                    );
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: idx,
                            place: None,
                            span: args[0].span,
                        }],
                    },
                    ty: Ty::Ptr {
                        is_mut: false,
                        elem: Box::new(Ty::Prim(PrimType::U8)),
                    },
                    span,
                })
            }
            HirIntrinsic::VolatileRead => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`volatile_read` expects 1 pointer argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let p = self.check_expr(&args[0].expr, None);
                let ret_ty = match &p.ty {
                    Ty::Ptr { elem, .. } => (**elem).clone(),
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            args[0].span,
                            "`volatile_read` expects a raw pointer",
                        );
                        Ty::UNIT
                    }
                };
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: p,
                            place: None,
                            span: args[0].span,
                        }],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::VolatileWrite => {
                if args.len() != 2 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`volatile_write` expects 2 arguments");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let p = self.check_expr(&args[0].expr, None);
                let elem_ty = match &p.ty {
                    Ty::Ptr { is_mut: true, elem } => (**elem).clone(),
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            args[0].span,
                            "`volatile_write` expects a `*mut T` pointer",
                        );
                        Ty::UNIT
                    }
                };
                let v = self.check_expr(&args[1].expr, Some(&elem_ty));
                self.expect_type(&elem_ty, &v.ty, args[1].span, "volatile_write");
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: p,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: v,
                                place: None,
                                span: args[1].span,
                            },
                        ],
                    },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::RawPtr => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`raw_ptr` expects 1 argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let place = self.try_check_place(&args[0].expr);
                let e = if let Some(ref p) = place {
                    TypedExpr {
                        kind: TypedExprKind::PlaceRead(p.clone()),
                        ty: p.ty.clone(),
                        span: args[0].expr.span,
                    }
                } else {
                    self.check_expr(&args[0].expr, None)
                };
                let ret_ty = Ty::Ptr {
                    is_mut: false,
                    elem: Box::new(e.ty.clone()),
                };
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: e,
                            place,
                            span: args[0].span,
                        }],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::RawMut => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`raw_mut` expects 1 `inout` argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let place = self.try_check_place(&args[0].expr);
                let e = if let Some(ref p) = place {
                    TypedExpr {
                        kind: TypedExprKind::PlaceRead(p.clone()),
                        ty: p.ty.clone(),
                        span: args[0].expr.span,
                    }
                } else {
                    self.checker
                        .diags
                        .error("DL2002", args[0].span, "`raw_mut` expects an assignable place");
                    self.check_expr(&args[0].expr, None)
                };
                let ret_ty = Ty::Ptr {
                    is_mut: true,
                    elem: Box::new(e.ty.clone()),
                };
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Inout,
                            is_receiver: false,
                            expr: e,
                            place,
                            span: args[0].span,
                        }],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::PtrAdd => {
                if args.len() != 2 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`ptr_add` expects 2 arguments (ptr, offset)");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let ptr = self.check_expr(&args[0].expr, None);
                let ret_ty = match &ptr.ty {
                    Ty::Ptr { .. } => ptr.ty.clone(),
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            args[0].span,
                            format!(
                                "`ptr_add` expects a raw pointer `*T` or `*mut T`, found `{}`",
                                self.format_ty(&ptr.ty)
                            ),
                        );
                        Ty::UNIT
                    }
                };
                let offset = self.check_expr(&args[1].expr, Some(&Ty::Prim(PrimType::Usize)));
                if !matches!(offset.ty, Ty::Prim(PrimType::Usize | PrimType::Isize)) {
                    self.checker.diags.error(
                        "DL2002",
                        args[1].span,
                        format!(
                            "`ptr_add` offset must be `usize` or `isize`, found `{}`",
                            self.format_ty(&offset.ty)
                        ),
                    );
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: ptr,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: offset,
                                place: None,
                                span: args[1].span,
                            },
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::PtrIsNull => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`ptr_is_null` expects 1 pointer argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::BOOL,
                        span,
                    });
                }
                let ptr = self.check_expr(&args[0].expr, None);
                if !matches!(ptr.ty, Ty::Ptr { .. }) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!(
                            "`ptr_is_null` expects a raw pointer `*T` or `*mut T`, found `{}`",
                            self.format_ty(&ptr.ty)
                        ),
                    );
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: ptr,
                            place: None,
                            span: args[0].span,
                        }],
                    },
                    ty: Ty::BOOL,
                    span,
                })
            }
            HirIntrinsic::SliceLen => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`slice_len` expects 1 argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::Prim(PrimType::Usize),
                        span,
                    });
                }
                let place = self.try_check_place(&args[0].expr);
                let e = self.check_expr(&args[0].expr, None);
                if !matches!(e.ty, Ty::Slice(_) | Ty::MutSlice(_)) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        "`slice_len` expects `Slice[T]` or `MutSlice[T]`",
                    );
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: e,
                            place,
                            span: args[0].span,
                        }],
                    },
                    ty: Ty::Prim(PrimType::Usize),
                    span,
                })
            }
            HirIntrinsic::AsSlice => {
                if name == "slice_from_raw" || args.len() == 2 {
                    if args.len() != 2 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            "`slice_from_raw` expects 2 arguments (ptr, len)",
                        );
                        return Some(TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::UNIT,
                            span,
                        });
                    }
                    let ptr = self.check_expr(&args[0].expr, None);
                    let len = self.check_expr(&args[1].expr, Some(&Ty::Prim(PrimType::Usize)));
                    let elem_ty = match &ptr.ty {
                        Ty::Ptr { elem, .. } => (**elem).clone(),
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                args[0].span,
                                "`slice_from_raw` expects a raw pointer `*T` or `*mut T`",
                            );
                            Ty::UNIT
                        }
                    };
                    if len.ty != Ty::Prim(PrimType::Usize) {
                        self.checker.diags.error(
                            "DL2002",
                            args[1].span,
                            "`slice_from_raw` length must be `usize`",
                        );
                    }
                    return Some(TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op,
                            args: vec![
                                TypedCallArg {
                                    mode: args[0].mode,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: ptr,
                                    place: None,
                                    span: args[0].span,
                                },
                                TypedCallArg {
                                    mode: args[1].mode,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: len,
                                    place: None,
                                    span: args[1].span,
                                },
                            ],
                        },
                        ty: Ty::Slice(Box::new(elem_ty)),
                        span,
                    });
                }
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`as_slice` expects 1 argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let place = self.try_check_place(&args[0].expr);
                let e = self.check_expr(&args[0].expr, None);
                let elem_ty = match &e.ty {
                    Ty::Array { elem, .. } | Ty::Slice(elem) | Ty::MutSlice(elem) => {
                        (**elem).clone()
                    }
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            args[0].span,
                            "`as_slice` expects an array or slice",
                        );
                        Ty::UNIT
                    }
                };
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: e,
                            place,
                            span: args[0].span,
                        }],
                    },
                    ty: Ty::Slice(Box::new(elem_ty)),
                    span,
                })
            }
            HirIntrinsic::AsMutSlice => {
                if name == "mut_slice_from_raw" || args.len() == 2 {
                    if args.len() != 2 {
                        self.checker.diags.error(
                            "DL2002",
                            span,
                            "`mut_slice_from_raw` expects 2 arguments (ptr, len)",
                        );
                        return Some(TypedExpr {
                            kind: TypedExprKind::Unit,
                            ty: Ty::UNIT,
                            span,
                        });
                    }
                    let ptr = self.check_expr(&args[0].expr, None);
                    let len = self.check_expr(&args[1].expr, Some(&Ty::Prim(PrimType::Usize)));
                    let elem_ty = match &ptr.ty {
                        Ty::Ptr { is_mut: true, elem } => (**elem).clone(),
                        _ => {
                            self.checker.diags.error(
                                "DL2002",
                                args[0].span,
                                "`mut_slice_from_raw` expects a mutable raw pointer `*mut T`",
                            );
                            Ty::UNIT
                        }
                    };
                    if len.ty != Ty::Prim(PrimType::Usize) {
                        self.checker.diags.error(
                            "DL2002",
                            args[1].span,
                            "`mut_slice_from_raw` length must be `usize`",
                        );
                    }
                    return Some(TypedExpr {
                        kind: TypedExprKind::Intrinsic {
                            op,
                            args: vec![
                                TypedCallArg {
                                    mode: args[0].mode,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: ptr,
                                    place: None,
                                    span: args[0].span,
                                },
                                TypedCallArg {
                                    mode: args[1].mode,
                                    param_mode: ParamMode::Read,
                                    is_receiver: false,
                                    expr: len,
                                    place: None,
                                    span: args[1].span,
                                },
                            ],
                        },
                        ty: Ty::MutSlice(Box::new(elem_ty)),
                        span,
                    });
                }
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`as_mut_slice` expects 1 `inout` argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let place = self.try_check_place(&args[0].expr);
                let e = self.check_expr(&args[0].expr, None);
                let elem_ty = match &e.ty {
                    Ty::Array { elem, .. } | Ty::MutSlice(elem) => (**elem).clone(),
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            args[0].span,
                            "`as_mut_slice` expects a mutable array or `MutSlice[T]`",
                        );
                        Ty::UNIT
                    }
                };
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Inout,
                            is_receiver: false,
                            expr: e,
                            place,
                            span: args[0].span,
                        }],
                    },
                    ty: Ty::MutSlice(Box::new(elem_ty)),
                    span,
                })
            }
            HirIntrinsic::SubSlice => {
                if args.len() != 3 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`sub_slice` expects 3 arguments (slice, lo, hi)");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let place0 = self.try_check_place(&args[0].expr);
                let s = self.check_expr(&args[0].expr, None);
                let ret_ty = match &s.ty {
                    Ty::Slice(_) | Ty::MutSlice(_) => s.ty.clone(),
                    _ => {
                        self.checker.diags.error(
                            "DL2002",
                            args[0].span,
                            "`sub_slice` expects `Slice[T]` or `MutSlice[T]`",
                        );
                        Ty::UNIT
                    }
                };
                let usize_ty = Ty::Prim(PrimType::Usize);
                let lo = self.check_call_arg(&args[1], ParamMode::Read, &usize_ty, false);
                let hi = self.check_call_arg(&args[2], ParamMode::Read, &usize_ty, false);
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: s,
                                place: place0,
                                span: args[0].span,
                            },
                            lo,
                            hi,
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::Assert => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`assert` expects 1 `bool` argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let cond = self.check_call_arg(&args[0], ParamMode::Read, &Ty::BOOL, false);
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![cond],
                    },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::Assume => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`assume` expects 1 bool argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let c = self.check_call_arg(&args[0], ParamMode::Read, &Ty::BOOL, false);
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic { op, args: vec![c] },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::AssertEq => {
                if args.len() != 2 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`assert_eq` expects 2 arguments");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let (a, b) = if is_unsuffixed_int_expr(&args[0].expr)
                    && !is_unsuffixed_int_expr(&args[1].expr)
                {
                    let b = self.check_expr(&args[1].expr, None);
                    let a = self.check_expr(&args[0].expr, Some(&b.ty));
                    (a, b)
                } else {
                    let a = self.check_expr(&args[0].expr, None);
                    let b = self.check_expr(&args[1].expr, Some(&a.ty));
                    (a, b)
                };
                if !self.supports_structural_eq(&a.ty) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!(
                            "type `{}` does not support structural equality in `assert_eq`",
                            self.format_ty(&a.ty)
                        ),
                    );
                }
                self.expect_type(&a.ty, &b.ty, args[1].span, "assert_eq");
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: a,
                                place: None,
                                span: args[0].span,
                            },
                            TypedCallArg {
                                mode: args[1].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: b,
                                place: None,
                                span: args[1].span,
                            },
                        ],
                    },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::Panic => {
                let mut targs = Vec::new();
                if let Some(a0) = args.first() {
                    let str_ty = Ty::Slice(Box::new(Ty::Prim(PrimType::U8)));
                    targs.push(self.check_call_arg(a0, ParamMode::Read, &str_ty, false));
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic { op, args: targs },
                    ty: Ty::Never,
                    span,
                })
            }
            HirIntrinsic::PrintU64 => {
                let mut targs = Vec::new();
                if args.len() == 1 {
                    targs.push(self.check_call_arg(
                        &args[0],
                        ParamMode::Read,
                        &Ty::Prim(PrimType::U64),
                        false,
                    ));
                } else {
                    self.checker
                        .diags
                        .error("DL2002", span, "`print_u64` expects 1 `u64` argument");
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic { op, args: targs },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::PrintI64 => {
                let mut targs = Vec::new();
                if args.len() == 1 {
                    targs.push(self.check_call_arg(
                        &args[0],
                        ParamMode::Read,
                        &Ty::Prim(PrimType::I64),
                        false,
                    ));
                } else {
                    self.checker
                        .diags
                        .error("DL2002", span, "`print_i64` expects 1 `i64` argument");
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic { op, args: targs },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::PrintStr => {
                let mut targs = Vec::new();
                if args.len() == 1 {
                    let str_ty = Ty::Slice(Box::new(Ty::Prim(PrimType::U8)));
                    targs.push(self.check_call_arg(&args[0], ParamMode::Read, &str_ty, false));
                } else {
                    self.checker
                        .diags
                        .error("DL2002", span, "`print_str` expects 1 `Slice[u8]` argument");
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic { op, args: targs },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::AtomicFence => {
                let ord_ty = self.checker.ordering_ty();
                let mut targs = Vec::new();
                if args.len() == 1 {
                    targs.push(self.check_call_arg(&args[0], ParamMode::Read, &ord_ty, false));
                } else {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        "`atomic_fence` expects 1 `Ordering` argument",
                    );
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic { op, args: targs },
                    ty: Ty::UNIT,
                    span,
                })
            }
            HirIntrinsic::TrailingZeros
            | HirIntrinsic::LeadingZeros
            | HirIntrinsic::CountOnes => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, format!("`{}` expects 1 argument", name));
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::Prim(PrimType::U32),
                        span,
                    });
                }
                let x = self.check_expr(&args[0].expr, None);
                if !matches!(x.ty, Ty::Prim(p) if p.is_unsigned()) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!(
                            "`{}` expects an unsigned integer argument, found `{}`",
                            name,
                            self.format_ty(&x.ty)
                        ),
                    );
                }
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: x,
                            place: None,
                            span: args[0].span,
                        }],
                    },
                    ty: Ty::Prim(PrimType::U32),
                    span,
                })
            }
            HirIntrinsic::ByteSwap => {
                if args.len() != 1 {
                    self.checker
                        .diags
                        .error("DL2002", span, "`bswap` expects 1 argument");
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let x = self.check_expr(&args[0].expr, None);
                if !matches!(
                    x.ty,
                    Ty::Prim(PrimType::U16 | PrimType::U32 | PrimType::U64)
                ) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!(
                            "`bswap` expects a `u16`, `u32`, or `u64` argument, found `{}`",
                            self.format_ty(&x.ty)
                        ),
                    );
                }
                let ret_ty = x.ty.clone();
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![TypedCallArg {
                            mode: args[0].mode,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: x,
                            place: None,
                            span: args[0].span,
                        }],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::RotateLeft | HirIntrinsic::RotateRight => {
                if args.len() != 2 {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!("`{}` expects 2 arguments (value, shift)", name),
                    );
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let x = self.check_expr(&args[0].expr, None);
                if !matches!(
                    x.ty,
                    Ty::Prim(
                        PrimType::U8
                            | PrimType::U16
                            | PrimType::U32
                            | PrimType::U64
                            | PrimType::Usize
                    )
                ) {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!(
                            "`{}` expects an unsigned integer argument, found `{}`",
                            name,
                            self.format_ty(&x.ty)
                        ),
                    );
                }
                let n = self.check_call_arg(
                    &args[1],
                    ParamMode::Read,
                    &Ty::Prim(PrimType::U32),
                    false,
                );
                let ret_ty = x.ty.clone();
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: x,
                                place: None,
                                span: args[0].span,
                            },
                            n,
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::ReadU16Le
            | HirIntrinsic::ReadU32Le
            | HirIntrinsic::ReadU64Le
            | HirIntrinsic::ReadU16Be
            | HirIntrinsic::ReadU32Be
            | HirIntrinsic::ReadU64Be => {
                let ret_ty = match op {
                    HirIntrinsic::ReadU16Le | HirIntrinsic::ReadU16Be => Ty::Prim(PrimType::U16),
                    HirIntrinsic::ReadU32Le | HirIntrinsic::ReadU32Be => Ty::Prim(PrimType::U32),
                    HirIntrinsic::ReadU64Le | HirIntrinsic::ReadU64Be => Ty::Prim(PrimType::U64),
                    _ => unreachable!(),
                };
                if args.len() != 2 {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!("`{}` expects 2 arguments (slice, offset)", name),
                    );
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: ret_ty,
                        span,
                    });
                }
                let place0 = self.try_check_place(&args[0].expr);
                let slice_e = self.check_expr(&args[0].expr, None);
                let is_u8_slice = matches!(
                    &slice_e.ty,
                    Ty::Slice(inner) | Ty::MutSlice(inner) if **inner == Ty::Prim(PrimType::U8)
                );
                if !is_u8_slice {
                    self.checker.diags.error(
                        "DL2002",
                        args[0].span,
                        format!(
                            "`{}` expects `Slice[u8]` or `MutSlice[u8]`, found `{}`",
                            name,
                            self.format_ty(&slice_e.ty)
                        ),
                    );
                }
                let off_arg = self.check_call_arg(
                    &args[1],
                    ParamMode::Read,
                    &Ty::Prim(PrimType::Usize),
                    false,
                );
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![
                            TypedCallArg {
                                mode: args[0].mode,
                                param_mode: ParamMode::Read,
                                is_receiver: false,
                                expr: slice_e,
                                place: place0,
                                span: args[0].span,
                            },
                            off_arg,
                        ],
                    },
                    ty: ret_ty,
                    span,
                })
            }
            HirIntrinsic::WriteU16Le
            | HirIntrinsic::WriteU32Le
            | HirIntrinsic::WriteU64Le
            | HirIntrinsic::WriteU16Be
            | HirIntrinsic::WriteU32Be
            | HirIntrinsic::WriteU64Be => {
                let val_ty = match op {
                    HirIntrinsic::WriteU16Le | HirIntrinsic::WriteU16Be => Ty::Prim(PrimType::U16),
                    HirIntrinsic::WriteU32Le | HirIntrinsic::WriteU32Be => Ty::Prim(PrimType::U32),
                    HirIntrinsic::WriteU64Le | HirIntrinsic::WriteU64Be => Ty::Prim(PrimType::U64),
                    _ => unreachable!(),
                };
                if args.len() != 3 {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        format!("`{}` expects 3 arguments (mut_slice, offset, value)", name),
                    );
                    return Some(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
                let mut_slice_ty = Ty::MutSlice(Box::new(Ty::Prim(PrimType::U8)));
                let s_param_mode = if args[0].mode == CallArgMode::Inout {
                    ParamMode::Inout
                } else {
                    ParamMode::Read
                };
                let slice_arg =
                    self.check_call_arg(&args[0], s_param_mode, &mut_slice_ty, false);
                let off_arg = self.check_call_arg(
                    &args[1],
                    ParamMode::Read,
                    &Ty::Prim(PrimType::Usize),
                    false,
                );
                let val_arg = self.check_call_arg(&args[2], ParamMode::Read, &val_ty, false);
                Some(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op,
                        args: vec![slice_arg, off_arg, val_arg],
                    },
                    ty: Ty::UNIT,
                    span,
                })
            }
            _ => None,
        }
    }

    fn check_struct_lit(
        &mut self,
        path: &[Ident],
        generic_args: &[GenericArg],
        fields: &[(Ident, Expr)],
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        let Some(tid) = self.checker.lookup_type_template_path(self.mod_id, path) else {
            let full = path
                .iter()
                .map(|i| i.name.as_str())
                .collect::<Vec<_>>()
                .join(".");
            self.checker
                .diags
                .error("DL2001", span, format!("undefined struct `{}`", full));
            return TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span,
            };
        };

        let generics = self.checker.type_templates[tid.0].generics.clone();
        let mono_args = if !generic_args.is_empty() {
            // Resolve via TypeExpr::Named to reuse validation (DL3105, DL2006)
            let te = TypeExpr {
                kind: TypeExprKind::Named {
                    path: path.to_vec(),
                    args: generic_args.to_vec(),
                },
                span,
            };
            let ty = self.checker.resolve_type_expr(self.mod_id, &te, &self.env);
            if let Ty::Struct(id) = ty {
                self.checker
                    .type_mono_args
                    .get(&id)
                    .map(|(_, a)| a.clone())
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        } else if !generics.is_empty() {
            if let Some(Ty::Struct(exp_id)) = expected {
                if let Some((exp_tid, exp_args)) = self.checker.type_mono_args.get(exp_id) {
                    if *exp_tid == tid {
                        exp_args.clone()
                    } else {
                        Vec::new()
                    }
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        if mono_args.len() != generics.len() {
            self.checker.diags.error(
                "DL2002",
                span,
                format!(
                    "struct `{}` requires {} generic argument(s)",
                    self.checker.type_templates[tid.0].name,
                    generics.len()
                ),
            );
            return TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span,
            };
        }

        let type_id = self.checker.monomorphize_type(tid, mono_args, span);
        let sdef = match self.checker.program.get_type(type_id) {
            HirTypeDef::Struct(s) if s.is_opaque => {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    format!("cannot instantiate opaque type `{}` by value", s.name),
                );
                return TypedExpr {
                    kind: TypedExprKind::Unit,
                    ty: Ty::UNIT,
                    span,
                };
            }
            HirTypeDef::Struct(s) => s.clone(),
            _ => {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    format!(
                        "`{}` is not a struct",
                        self.checker.program.get_type(type_id).name()
                    ),
                );
                return TypedExpr {
                    kind: TypedExprKind::Unit,
                    ty: Ty::UNIT,
                    span,
                };
            }
        };

        let mut seen = HashSet::new();
        let mut typed_fields = Vec::with_capacity(fields.len());
        for (fname, fexpr) in fields {
            if !seen.insert(fname.name.clone()) {
                self.checker.diags.error(
                    "DL2002",
                    fname.span,
                    format!("duplicate field `{}` in struct literal", fname.name),
                );
                continue;
            }
            if let Some((idx, fdef)) = sdef
                .fields
                .iter()
                .enumerate()
                .find(|(_, f)| f.name == fname.name)
            {
                self.check_struct_field_access(
                    &sdef.module_name,
                    &sdef.name,
                    sdef.is_dyn_interface,
                    &fdef.name,
                    fdef.is_pub,
                    fname.span,
                );
                let te = self.check_expr(fexpr, Some(&fdef.ty));
                self.expect_type(&fdef.ty, &te.ty, fexpr.span, "struct literal field");
                typed_fields.push((idx, te));
            } else {
                self.checker.diags.error(
                    "DL2001",
                    fname.span,
                    format!("unknown field `{}` on struct `{}`", fname.name, sdef.name),
                );
            }
        }
        for fdef in &sdef.fields {
            if !seen.contains(&fdef.name) {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    format!("missing field `{}` in struct `{}` literal", fdef.name, sdef.name),
                );
            }
        }

        TypedExpr {
            kind: TypedExprKind::StructLit {
                type_id,
                fields: typed_fields,
            },
            ty: Ty::Struct(type_id),
            span,
        }
    }

    fn check_try(
        &mut self,
        inner: &Expr,
        else_handler: Option<&(Ident, Box<Expr>)>,
        span: Span,
    ) -> TypedExpr {
        let te = self.check_expr(inner, None);
        let (enum_id, is_result, ok_ty, err_ty) = match te.ty {
            Ty::Enum(eid) => match self.checker.program.get_type(eid) {
                HirTypeDef::Enum(edef) if edef.is_result => (
                    eid,
                    true,
                    edef.variants[0].fields[0].clone(),
                    edef.variants[1].fields[0].clone(),
                ),
                HirTypeDef::Enum(edef) if edef.is_option => (
                    eid,
                    false,
                    edef.variants[0].fields[0].clone(),
                    Ty::UNIT,
                ),
                _ => {
                    self.checker.diags.error(
                        "DL2002",
                        inner.span,
                        "`try` requires a `Result[T, E]` or `Option[T]` expression",
                    );
                    return TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    };
                }
            },
            _ => {
                self.checker.diags.error(
                    "DL2002",
                    inner.span,
                    "`try` requires a `Result[T, E]` or `Option[T]` expression",
                );
                return TypedExpr {
                    kind: TypedExprKind::Unit,
                    ty: Ty::UNIT,
                    span,
                };
            }
        };

        if let Some((err_ident, handler_expr)) = else_handler {
            self.push_scope();
            let err_local =
                self.alloc_local(err_ident.name.clone(), err_ty, false, false, err_ident.span);
            let typed_handler = self.check_expr(handler_expr, Some(&ok_ty));
            if typed_handler.ty != Ty::Never {
                self.expect_type(&ok_ty, &typed_handler.ty, handler_expr.span, "try else handler");
            }
            self.pop_scope();
            return TypedExpr {
                kind: TypedExprKind::Try {
                    expr: Box::new(te),
                    enum_id,
                    ok_variant: 0,
                    err_variant: 1,
                    ret_enum_id: enum_id,
                    ret_err_variant: 1,
                    else_handler: Some((err_local, Box::new(typed_handler))),
                },
                ty: ok_ty,
                span,
            };
        }

        // No else handler: enclosing function must return compatible Result/Option.
        let ret_enum_id = match self.ret_ty {
            Ty::Enum(reid) => match self.checker.program.get_type(reid) {
                HirTypeDef::Enum(redef) if is_result && redef.is_result => {
                    let ret_err_ty = &redef.variants[1].fields[0];
                    if *ret_err_ty != err_ty {
                        self.checker.diags.push(
                            Diagnostic::error(
                                "DL2002",
                                span,
                                format!(
                                    "`try` error type `{}` does not match function return error type `{}`",
                                    self.format_ty(&err_ty),
                                    self.format_ty(ret_err_ty)
                                ),
                            )
                            .with_help("use `try expr else |e| return Err(...)` to convert error types explicitly"),
                        );
                    }
                    reid
                }
                HirTypeDef::Enum(redef) if !is_result && redef.is_option => reid,
                _ => {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        "`try` cannot propagate error in a function with incompatible return type",
                    );
                    enum_id
                }
            },
            _ => {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    "`try` requires the enclosing function to return `Result` or `Option`",
                );
                enum_id
            }
        };

        // If the enclosing function has `ensures(...)` contracts, synthesize an `else_handler`
        // so `try` error exits also check all `ensures` predicates before returning `Err(e)` / `None`!
        let synthesized_else = if !self.ensures_exprs.is_empty() {
            let err_local = self.alloc_temp_local(err_ty.clone(), span);
            let err_val = TypedExpr {
                kind: TypedExprKind::EnumLit {
                    type_id: ret_enum_id,
                    variant_idx: 1,
                    fields: if is_result {
                        vec![TypedExpr {
                            kind: TypedExprKind::Local(err_local),
                            ty: err_ty,
                            span,
                        }]
                    } else {
                        Vec::new()
                    },
                },
                ty: self.ret_ty.clone(),
                span,
            };
            let ret_with_ens =
                self.wrap_return_expr_with_ensures(Some(Box::new(err_val)), true, span);
            Some((err_local, Box::new(ret_with_ens)))
        } else {
            None
        };

        TypedExpr {
            kind: TypedExprKind::Try {
                expr: Box::new(te),
                enum_id,
                ok_variant: 0,
                err_variant: 1,
                ret_enum_id,
                ret_err_variant: 1,
                else_handler: synthesized_else,
            },
            ty: ok_ty,
            span,
        }
    }

    fn check_ensure_stmt(&mut self, args: &[CallArg], span: Span) -> TypedStmt {
        if args.len() != 2 {
            self.checker.diags.error(
                "DL2002",
                span,
                "`ensure(cond, err)` expects 2 arguments",
            );
            return TypedStmt::Expr(TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::UNIT,
                span,
            });
        }
        let cond_e = self.check_expr(&args[0].expr, Some(&Ty::BOOL));
        self.expect_type(&Ty::BOOL, &cond_e.ty, args[0].span, "`ensure` condition");

        let ret_ty = self.ret_ty.clone();
        let (ret_enum_id, ret_err_ty) = match ret_ty {
            Ty::Enum(reid) => match self.checker.program.get_type(reid) {
                HirTypeDef::Enum(redef) if redef.is_result => {
                    (reid, redef.variants[1].fields[0].clone())
                }
                _ => {
                    self.checker.diags.error(
                        "DL2002",
                        span,
                        "`ensure` requires the enclosing function to return `Result[T, E]`",
                    );
                    let _ = self.check_expr(&args[1].expr, None);
                    return TypedStmt::Expr(TypedExpr {
                        kind: TypedExprKind::Unit,
                        ty: Ty::UNIT,
                        span,
                    });
                }
            },
            _ => {
                self.checker.diags.error(
                    "DL2002",
                    span,
                    "`ensure` requires the enclosing function to return `Result[T, E]`",
                );
                let _ = self.check_expr(&args[1].expr, None);
                return TypedStmt::Expr(TypedExpr {
                    kind: TypedExprKind::Unit,
                    ty: Ty::UNIT,
                    span,
                });
            }
        };

        let err_e = self.check_expr(&args[1].expr, Some(&ret_err_ty));
        self.expect_type(&ret_err_ty, &err_e.ty, args[1].span, "`ensure` error");

        let err_val = TypedExpr {
            kind: TypedExprKind::EnumLit {
                type_id: ret_enum_id,
                variant_idx: 1,
                fields: vec![err_e],
            },
            ty: ret_ty,
            span,
        };
        let then_stmt = if !self.ensures_exprs.is_empty() {
            let wrapped = self.wrap_return_expr_with_ensures(Some(Box::new(err_val)), true, span);
            TypedStmt::Expr(wrapped)
        } else {
            TypedStmt::Return {
                value: Some(err_val),
                is_err_return: true,
                span,
            }
        };

        TypedStmt::If {
            cond: TypedExpr {
                kind: TypedExprKind::Unary {
                    op: UnaryOp::Not,
                    expr: Box::new(cond_e),
                },
                ty: Ty::BOOL,
                span: args[0].span,
            },
            then_block: TypedBlock {
                stmts: vec![then_stmt],
                span,
            },
            else_block: None,
            span,
        }
    }

    fn wrap_return_expr_with_ensures(
        &mut self,
        val: Option<Box<TypedExpr>>,
        is_err_return: bool,
        span: Span,
    ) -> TypedExpr {
        let ret_ty = self.ret_ty.clone();
        if let Some(te) = val {
            self.push_scope();
            let res_local = self.alloc_local("result".to_string(), ret_ty.clone(), false, false, span);
            let ensures = self.ensures_exprs.clone();
            let mut stmts = vec![TypedStmt::Let {
                local: res_local,
                init: *te,
                span,
            }];
            for ens in &ensures {
                let cond = self.check_expr(ens, Some(&Ty::BOOL));
                self.expect_type(&Ty::BOOL, &cond.ty, ens.span, "ensures contract");
                self.check_contract_pure(&cond, "ensures");
                stmts.push(TypedStmt::Expr(TypedExpr {
                    kind: TypedExprKind::Intrinsic {
                        op: HirIntrinsic::Assume,
                        args: vec![TypedCallArg {
                            mode: CallArgMode::Read,
                            param_mode: ParamMode::Read,
                            is_receiver: false,
                            expr: cond,
                            place: None,
                            span: ens.span,
                        }],
                    },
                    ty: Ty::UNIT,
                    span: ens.span,
                }));
            }
            self.pop_scope();
            let ret_val = TypedExpr {
                kind: TypedExprKind::Local(res_local),
                ty: ret_ty,
                span,
            };
            TypedExpr {
                kind: TypedExprKind::BlockExpr {
                    block: TypedBlock { stmts, span },
                    tail: Some(Box::new(TypedExpr {
                        kind: TypedExprKind::ReturnExpr {
                            value: Some(Box::new(ret_val)),
                            is_err_return,
                        },
                        ty: Ty::Never,
                        span,
                    })),
                },
                ty: Ty::Never,
                span,
            }
        } else {
            let stmts = self.build_unit_ensures_stmts(span);
            TypedExpr {
                kind: TypedExprKind::BlockExpr {
                    block: TypedBlock { stmts, span },
                    tail: Some(Box::new(TypedExpr {
                        kind: TypedExprKind::ReturnExpr {
                            value: None,
                            is_err_return: false,
                        },
                        ty: Ty::Never,
                        span,
                    })),
                },
                ty: Ty::Never,
                span,
            }
        }
    }

    fn coerce_to_dyn_interface(
        &mut self,
        src_ast: &Expr,
        src_expr: TypedExpr,
        fat_type_id: TypeId,
        iface_key: (ModId, String),
        span: Span,
    ) -> TypedExpr {
        let concrete_ty = src_expr.ty.clone();
        self.checker.verify_type_satisfies_interface(
            self.mod_id,
            &concrete_ty,
            &iface_key.1,
            span,
        );
        let Some(info) = self.checker.dyn_interfaces.get(&iface_key).cloned() else {
            return TypedExpr {
                kind: TypedExprKind::Unit,
                ty: Ty::Struct(fat_type_id),
                span,
            };
        };

        // Build or reuse the static vtable + C23 thunks for `(concrete_ty, iface_key)`.
        let vt_cache_key = (concrete_ty.clone(), iface_key.clone());
        let vt_static_id = if let Some(&sid) = self.checker.dyn_vtable_cache.get(&vt_cache_key) {
            sid
        } else {
            let target_info = match concrete_ty {
                Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                    self.checker.type_mono_args.get(&id).cloned()
                }
                _ => None,
            };
            let mut vt_field_vals = Vec::with_capacity(info.methods.len());
            for (midx, (mname, self_mode, user_params, ret_ty, caps, lock_level)) in
                info.methods.iter().enumerate()
            {
                let concrete_fn_id = target_info.as_ref().and_then(|(tmpl_id, impl_args)| {
                    let fid_opt = self
                        .checker
                        .impl_methods
                        .get(tmpl_id)
                        .and_then(|m| m.get(mname))
                        .copied();
                    fid_opt.map(|fid| self.checker.monomorphize_fn(fid, impl_args.clone(), span))
                });
                let thunk_fn_id = FnId(self.checker.program.functions.len() as u32);
                let thunk_c_name = format!(
                    "dl_thunk_{}_{}_{}",
                    info.vtable_type_id.0, midx, thunk_fn_id.0
                );
                let self_ptr_ty = Ty::Ptr {
                    is_mut: *self_mode == ParamMode::Inout,
                    elem: Box::new(Ty::Prim(PrimType::U8)),
                };
                let mut locals = Vec::new();
                let mut params = Vec::new();
                let p0_local = LocalId(0);
                locals.push(HirLocal {
                    id: p0_local,
                    name: "_self_raw".to_string(),
                    ty: self_ptr_ty.clone(),
                    is_mut: false,
                    is_inout_ptr: false,
                    span,
                });
                params.push(HirParam {
                    local: p0_local,
                    name: "_self_raw".to_string(),
                    mode: ParamMode::Read,
                    ty: self_ptr_ty.clone(),
                    span,
                });
                let mut fwd_param_locals = Vec::new();
                for (pidx, (pmode, pty)) in user_params.iter().enumerate() {
                    let lid = LocalId(locals.len() as u32);
                    let is_inout_ptr = *pmode == ParamMode::Inout;
                    locals.push(HirLocal {
                        id: lid,
                        name: format!("_arg_{}", pidx),
                        ty: pty.clone(),
                        is_mut: is_inout_ptr || *pmode == ParamMode::Own,
                        is_inout_ptr,
                        span,
                    });
                    params.push(HirParam {
                        local: lid,
                        name: format!("_arg_{}", pidx),
                        mode: *pmode,
                        ty: pty.clone(),
                        span,
                    });
                    fwd_param_locals.push((lid, *pmode, pty.clone()));
                }
                let typed_ptr_ty = Ty::Ptr {
                    is_mut: *self_mode == ParamMode::Inout,
                    elem: Box::new(concrete_ty.clone()),
                };
                let typed_ptr_local = LocalId(locals.len() as u32);
                locals.push(HirLocal {
                    id: typed_ptr_local,
                    name: "_self_typed".to_string(),
                    ty: typed_ptr_ty.clone(),
                    is_mut: false,
                    is_inout_ptr: false,
                    span,
                });

                self.checker.program.functions.push(HirFnDef {
                    id: thunk_fn_id,
                    module_name: self.checker.modules[info.iface_mod.0].path.clone(),
                    name: format!("__thunk_{}_{}", info.iface_name, mname),
                    c_name: thunk_c_name,
                    is_extern: false,
                    is_export: false,
                    is_test: false,
                    is_irq_handler: false,
                    is_variadic: false,
                    abi: None,
                    no_red_zone: false,
                    section: None,
                    params,
                    ret: ret_ty.clone(),
                    caps: *caps,
                    trusted_caps: CapSet::single(Cap::RawPtr),
                    locals,
                    body: None,
                    span,
                });
                if let Some(lvl) = lock_level {
                    self.checker.fn_lock_levels.insert(thunk_fn_id, *lvl as u16);
                }

                // Synthesize thunk TypedBlock:
                //   let _self_typed = _self_raw as *ConcreteTy; (or *mut ConcreteTy)
                //   trust(RawPtr) { return concrete_fn(*_self_typed, _arg_0, ...); }
                let mut thunk_stmts = Vec::new();
                if let Some(callee_id) = concrete_fn_id {
                    thunk_stmts.push(TypedStmt::Let {
                        local: typed_ptr_local,
                        init: TypedExpr {
                            kind: TypedExprKind::Cast {
                                expr: Box::new(TypedExpr {
                                    kind: TypedExprKind::Local(p0_local),
                                    ty: self_ptr_ty,
                                    span,
                                }),
                                target: typed_ptr_ty.clone(),
                                requires_raw_ptr: false,
                            },
                            ty: typed_ptr_ty,
                            span,
                        },
                        span,
                    });
                    let deref_place = TypedPlace {
                        base: typed_ptr_local,
                        projections: vec![TypedProjection::Deref {
                            elem_ty: concrete_ty.clone(),
                            is_mut_ptr: *self_mode == ParamMode::Inout,
                        }],
                        ty: concrete_ty.clone(),
                        span,
                    };
                    let mut call_args = vec![TypedCallArg {
                        mode: if *self_mode == ParamMode::Inout {
                            CallArgMode::Inout
                        } else {
                            CallArgMode::Read
                        },
                        param_mode: *self_mode,
                        is_receiver: true,
                        expr: TypedExpr {
                            kind: TypedExprKind::PlaceRead(deref_place.clone()),
                            ty: concrete_ty.clone(),
                            span,
                        },
                        place: Some(deref_place),
                        span,
                    }];
                    for (lid, pmode, pty) in fwd_param_locals {
                        let place = TypedPlace {
                            base: lid,
                            projections: Vec::new(),
                            ty: pty.clone(),
                            span,
                        };
                        call_args.push(TypedCallArg {
                            mode: match pmode {
                                ParamMode::Inout => CallArgMode::Inout,
                                ParamMode::Own => CallArgMode::Move,
                                ParamMode::Read => CallArgMode::Read,
                            },
                            param_mode: pmode,
                            is_receiver: false,
                            expr: TypedExpr {
                                kind: TypedExprKind::Local(lid),
                                ty: pty,
                                span,
                            },
                            place: Some(place),
                            span,
                        });
                    }
                    let call_expr = TypedExpr {
                        kind: TypedExprKind::Call {
                            callee: callee_id,
                            args: call_args,
                        },
                        ty: ret_ty.clone(),
                        span,
                    };
                    let trust_stmt = if *ret_ty == Ty::UNIT {
                        TypedStmt::Trust {
                            caps: vec![("RawPtr".to_string(), span)],
                            body: TypedBlock {
                                stmts: vec![TypedStmt::Expr(call_expr)],
                                span,
                            },
                        }
                    } else {
                        TypedStmt::Trust {
                            caps: vec![("RawPtr".to_string(), span)],
                            body: TypedBlock {
                                stmts: vec![TypedStmt::Return {
                                    value: Some(call_expr),
                                    is_err_return: false,
                                    span,
                                }],
                                span,
                            },
                        }
                    };
                    thunk_stmts.push(trust_stmt);
                }
                self.checker
                    .typed_bodies
                    .insert(thunk_fn_id, TypedBlock { stmts: thunk_stmts, span });
                vt_field_vals.push((midx, HirConstVal::FnRef(thunk_fn_id)));
            }

            let sid = StaticId(self.checker.program.statics.len() as u32);
            let vt_static_c_name = format!("dl_vtable_inst_{}_{}", info.vtable_type_id.0, sid.0);
            self.checker.program.statics.push(HirStaticDef {
                id: sid,
                module_name: self.checker.modules[info.iface_mod.0].path.clone(),
                name: format!("__vtable_inst_{}_{}", info.iface_name, sid.0),
                c_name: vt_static_c_name,
                ty: Ty::Struct(info.vtable_type_id),
                init: Some(HirConstVal::Struct(vt_field_vals)),
                is_extern: false,
                section: None,
                span,
            });
            self.checker.dyn_vtable_cache.insert(vt_cache_key, sid);
            sid
        };

        // Construct fat pointer `{ data: raw_ptr(src) as *mut u8, vtable: raw_ptr(vt_static) }`
        // inside `trust(RawPtr)` so casting `x as dyn Iface` requires NO `can(RawPtr)`.
        let src_place = self.try_check_place(src_ast);
        let raw_data = TypedExpr {
            kind: TypedExprKind::Intrinsic {
                op: HirIntrinsic::RawPtr,
                args: vec![TypedCallArg {
                    mode: CallArgMode::Read,
                    param_mode: ParamMode::Read,
                    is_receiver: false,
                    expr: src_expr,
                    place: src_place,
                    span: src_ast.span,
                }],
            },
            ty: Ty::Ptr {
                is_mut: false,
                elem: Box::new(concrete_ty),
            },
            span,
        };
        let data_ptr = TypedExpr {
            kind: TypedExprKind::Cast {
                expr: Box::new(raw_data),
                target: Ty::Ptr {
                    is_mut: true,
                    elem: Box::new(Ty::Prim(PrimType::U8)),
                },
                requires_raw_ptr: false,
            },
            ty: Ty::Ptr {
                is_mut: true,
                elem: Box::new(Ty::Prim(PrimType::U8)),
            },
            span,
        };
        let vtable_ptr = TypedExpr {
            kind: TypedExprKind::Intrinsic {
                op: HirIntrinsic::RawPtr,
                args: vec![TypedCallArg {
                    mode: CallArgMode::Read,
                    param_mode: ParamMode::Read,
                    is_receiver: false,
                    expr: TypedExpr {
                        kind: TypedExprKind::Static(vt_static_id),
                        ty: Ty::Struct(info.vtable_type_id),
                        span,
                    },
                    place: None,
                    span,
                }],
            },
            ty: Ty::Ptr {
                is_mut: false,
                elem: Box::new(Ty::Struct(info.vtable_type_id)),
            },
            span,
        };
        let fat_lit = TypedExpr {
            kind: TypedExprKind::StructLit {
                type_id: fat_type_id,
                fields: vec![(0, data_ptr), (1, vtable_ptr)],
            },
            ty: Ty::Struct(fat_type_id),
            span,
        };
        TypedExpr {
            kind: TypedExprKind::TrustBlock {
                caps: vec![("RawPtr".to_string(), span)],
                body: TypedBlock {
                    stmts: Vec::new(),
                    span,
                },
                tail: Some(Box::new(fat_lit)),
            },
            ty: Ty::Struct(fat_type_id),
            span,
        }
    }

    fn check_match(
        &mut self,
        scrutinee: &Expr,
        arms: &[MatchArm],
        expected: Option<&Ty>,
        span: Span,
    ) -> TypedExpr {
        let scrut = self.check_expr(scrutinee, None);
        let scrut_ty = scrut.ty.clone();

        let mut typed_arms = Vec::with_capacity(arms.len());
        let mut result_ty: Option<Ty> = expected.cloned();

        for arm in arms {
            self.push_scope();
            let mut bound = Vec::new();
            let pat = self.check_pattern(&arm.pattern, &scrut_ty, &mut bound);
            let guard = arm.guard.as_ref().map(|g| {
                let tg = self.check_expr(g, Some(&Ty::BOOL));
                self.expect_type(&Ty::BOOL, &tg.ty, g.span, "match guard");
                Box::new(tg)
            });
            let body = self.check_expr(&arm.body, result_ty.as_ref());
            self.pop_scope();

            if body.ty != Ty::Never {
                if let Some(ref rt) = result_ty {
                    self.expect_type(rt, &body.ty, arm.body.span, "match arm");
                } else {
                    result_ty = Some(body.ty.clone());
                }
            }
            typed_arms.push(TypedMatchArm {
                pattern: pat,
                bound_locals: bound,
                guard,
                body,
                span: arm.span,
            });
        }

        // Exhaustiveness check (DL2004)
        self.check_match_exhaustiveness(&scrut_ty, &typed_arms, span);

        let final_ty = if typed_arms.iter().all(|a| a.body.ty == Ty::Never) && !typed_arms.is_empty()
        {
            Ty::Never
        } else {
            result_ty.unwrap_or(Ty::UNIT)
        };

        TypedExpr {
            kind: TypedExprKind::Match {
                scrutinee: Box::new(scrut),
                arms: typed_arms,
            },
            ty: final_ty,
            span,
        }
    }

    fn check_pattern(
        &mut self,
        pat: &Pattern,
        scrut_ty: &Ty,
        bound: &mut Vec<LocalId>,
    ) -> HirPattern {
        match &pat.kind {
            PatternKind::Wildcard => {
                if matches!(scrut_ty, Ty::Struct(_) | Ty::Tuple(_) | Ty::Distinct(_))
                    && self.checker.program.type_kind(scrut_ty).is_linear()
                {
                    self.checker.diags.push(
                        Diagnostic::error(
                            "DL3101",
                            pat.span,
                            format!(
                                "cannot discard linear value of type `{}` with `_`",
                                self.format_ty(scrut_ty)
                            ),
                        )
                        .with_help("bind the linear value to a variable and consume it"),
                    );
                }
                HirPattern::Wildcard
            }
            PatternKind::Int(v) => {
                if !matches!(scrut_ty, Ty::Prim(p) if p.is_int()) {
                    self.checker.diags.error(
                        "DL2002",
                        pat.span,
                        format!("integer pattern cannot match type `{}`", self.format_ty(scrut_ty)),
                    );
                }
                HirPattern::Int(*v)
            }
            PatternKind::NegInt(v) => {
                if !matches!(scrut_ty, Ty::Prim(p) if p.is_signed()) {
                    self.checker.diags.error(
                        "DL2002",
                        pat.span,
                        format!(
                            "negative integer pattern cannot match non-signed type `{}`",
                            self.format_ty(scrut_ty)
                        ),
                    );
                }
                HirPattern::NegInt(*v)
            }
            PatternKind::Bool(b) => {
                self.expect_type(scrut_ty, &Ty::BOOL, pat.span, "bool pattern");
                HirPattern::Bool(*b)
            }
            PatternKind::Char(c) => {
                self.expect_type(scrut_ty, &Ty::Prim(PrimType::U8), pat.span, "char pattern");
                HirPattern::Char(*c)
            }
            PatternKind::Ident(id) => {
                // Check if this is a unit variant of the scrutinee enum (e.g. `None` or unit variant name)
                if let Ty::Enum(eid) = scrut_ty {
                    let match_unit = match self.checker.program.get_type(*eid) {
                        HirTypeDef::Enum(edef) => edef
                            .variants
                            .iter()
                            .enumerate()
                            .find(|(_, v)| v.name == id.name && v.fields.is_empty())
                            .map(|(idx, _)| idx),
                        _ => None,
                    };
                    if let Some(vidx) = match_unit {
                        return HirPattern::Variant {
                            type_id: *eid,
                            variant_idx: vidx,
                            bindings: Vec::new(),
                        };
                    }
                }
                let local = self.alloc_local(id.name.clone(), scrut_ty.clone(), false, false, id.span);
                bound.push(local);
                HirPattern::Bind(local)
            }
            PatternKind::Tuple(pats) => {
                let Ty::Tuple(elem_tys) = scrut_ty else {
                    self.checker.diags.error(
                        "DL2002",
                        pat.span,
                        format!(
                            "tuple pattern cannot match non-tuple type `{}`",
                            self.format_ty(scrut_ty)
                        ),
                    );
                    return HirPattern::Wildcard;
                };
                if pats.len() != elem_tys.len() {
                    self.checker.diags.error(
                        "DL2002",
                        pat.span,
                        format!(
                            "tuple pattern has {} element(s), but type `{}` has {}",
                            pats.len(),
                            self.format_ty(scrut_ty),
                            elem_tys.len()
                        ),
                    );
                }
                let mut hir_pats = Vec::with_capacity(pats.len());
                for (sub_pat, ety) in pats.iter().zip(elem_tys.iter()) {
                    hir_pats.push(self.check_pattern(sub_pat, ety, bound));
                }
                HirPattern::Tuple(hir_pats)
            }
            PatternKind::Or(alts) => {
                let mut hir_alts = Vec::with_capacity(alts.len());
                for alt in alts {
                    let mut alt_bound = Vec::new();
                    let h = self.check_pattern(alt, scrut_ty, &mut alt_bound);
                    if !alt_bound.is_empty() {
                        self.checker.diags.error(
                            "DL2002",
                            alt.span,
                            "or-pattern alternatives cannot bind variables",
                        );
                    }
                    hir_alts.push(h);
                }
                HirPattern::Or(hir_alts)
            }
            PatternKind::Variant { path, bindings } => {
                let Ty::Enum(eid) = *scrut_ty else {
                    self.checker.diags.error(
                        "DL2002",
                        pat.span,
                        format!(
                            "variant pattern cannot match non-enum type `{}`",
                            self.format_ty(scrut_ty)
                        ),
                    );
                    return HirPattern::Wildcard;
                };
                let vname = path.last().map(|i| i.name.as_str()).unwrap_or("");
                let variant_info = match self.checker.program.get_type(eid) {
                    HirTypeDef::Enum(edef) => edef
                        .variants
                        .iter()
                        .enumerate()
                        .find(|(_, v)| v.name == vname)
                        .map(|(idx, v)| (idx, v.fields.clone())),
                    _ => None,
                };
                let Some((vidx, field_tys)) = variant_info else {
                    self.checker.diags.error(
                        "DL2001",
                        pat.span,
                        format!(
                            "unknown variant `{}` for enum `{}`",
                            vname,
                            self.checker.program.get_type(eid).name()
                        ),
                    );
                    return HirPattern::Wildcard;
                };
                if bindings.len() != field_tys.len() {
                    self.checker.diags.error(
                        "DL2002",
                        pat.span,
                        format!(
                            "variant `{}` has {} field(s), pattern has {}",
                            vname,
                            field_tys.len(),
                            bindings.len()
                        ),
                    );
                }
                let mut hir_bindings = Vec::with_capacity(bindings.len());
                for (bpat, fty) in bindings.iter().zip(field_tys.iter()) {
                    hir_bindings.push(self.check_pattern(bpat, fty, bound));
                }
                HirPattern::Variant {
                    type_id: eid,
                    variant_idx: vidx,
                    bindings: hir_bindings,
                }
            }
        }
    }

    fn check_match_exhaustiveness(&mut self, scrut_ty: &Ty, arms: &[TypedMatchArm], span: Span) {
        // Guarded arms may fail at runtime and therefore do not guarantee coverage.
        let rows: Vec<Vec<&HirPattern>> = arms
            .iter()
            .filter(|a| a.guard.is_none())
            .map(|a| vec![&a.pattern])
            .collect();
        if self.is_pattern_matrix_exhaustive(std::slice::from_ref(scrut_ty), &rows) {
            return;
        }
        match scrut_ty {
            Ty::Prim(PrimType::Bool) => {
                self.checker.diags.error(
                    "DL2004",
                    span,
                    "non-exhaustive match on `bool`: cover both `true` and `false`",
                );
            }
            Ty::Enum(eid) => {
                let variants: Vec<String> = match self.checker.program.get_type(*eid) {
                    HirTypeDef::Enum(edef) => edef.variants.iter().map(|v| v.name.clone()).collect(),
                    _ => Vec::new(),
                };
                let mut covered = vec![false; variants.len()];
                fn mark_covered_variants(pat: &HirPattern, covered: &mut [bool]) {
                    match pat {
                        HirPattern::Variant {
                            variant_idx,
                            bindings,
                            ..
                        } => {
                            if bindings.iter().all(is_irrefutable_pattern)
                                && *variant_idx < covered.len()
                            {
                                covered[*variant_idx] = true;
                            }
                        }
                        HirPattern::Or(alts) => {
                            for alt in alts {
                                mark_covered_variants(alt, covered);
                            }
                        }
                        _ => {}
                    }
                }
                for arm in arms {
                    if arm.guard.is_none() {
                        mark_covered_variants(&arm.pattern, &mut covered);
                    }
                }
                let missing: Vec<&str> = variants
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| !covered[*i])
                    .map(|(_, n)| n.as_str())
                    .collect();
                if !missing.is_empty() {
                    self.checker.diags.error(
                        "DL2004",
                        span,
                        format!(
                            "non-exhaustive match: missing variant(s) {}",
                            missing.join(", ")
                        ),
                    );
                } else {
                    self.checker.diags.error(
                        "DL2004",
                        span,
                        "non-exhaustive match: add a wildcard `_` arm",
                    );
                }
            }
            _ => {
                self.checker.diags.error(
                    "DL2004",
                    span,
                    "non-exhaustive match: add a wildcard `_` arm",
                );
            }
        }
    }

    fn is_pattern_matrix_exhaustive(&self, tys: &[Ty], rows: &[Vec<&HirPattern>]) -> bool {
        if rows.is_empty() {
            return false;
        }
        if tys.is_empty() {
            return true;
        }
        // Expand any leading `HirPattern::Or` alternatives into separate matrix rows.
        if rows.iter().any(|r| matches!(r[0], HirPattern::Or(_))) {
            fn push_expanded<'a>(pat: &'a HirPattern, rest: &[&'a HirPattern], out: &mut Vec<Vec<&'a HirPattern>>) {
                match pat {
                    HirPattern::Or(alts) => {
                        for alt in alts {
                            push_expanded(alt, rest, out);
                        }
                    }
                    other => {
                        let mut nr = Vec::with_capacity(1 + rest.len());
                        nr.push(other);
                        nr.extend_from_slice(rest);
                        out.push(nr);
                    }
                }
            }
            let mut flat = Vec::with_capacity(rows.len());
            for row in rows {
                push_expanded(row[0], &row[1..], &mut flat);
            }
            return self.is_pattern_matrix_exhaustive(tys, &flat);
        }
        let first_ty = &tys[0];
        let rest_tys = &tys[1..];

        match first_ty {
            Ty::Tuple(elem_tys) => {
                let mut expanded_tys = Vec::with_capacity(elem_tys.len() + rest_tys.len());
                expanded_tys.extend(elem_tys.iter().cloned());
                expanded_tys.extend(rest_tys.iter().cloned());

                let mut expanded_rows = Vec::new();
                for row in rows {
                    match row[0] {
                        HirPattern::Tuple(sub) if sub.len() == elem_tys.len() => {
                            let mut nr = Vec::with_capacity(sub.len() + row.len() - 1);
                            nr.extend(sub.iter());
                            nr.extend(&row[1..]);
                            expanded_rows.push(nr);
                        }
                        HirPattern::Wildcard | HirPattern::Bind(_) => {
                            let mut nr = Vec::with_capacity(elem_tys.len() + row.len() - 1);
                            nr.extend(std::iter::repeat_n(&HirPattern::Wildcard, elem_tys.len()));
                            nr.extend(&row[1..]);
                            expanded_rows.push(nr);
                        }
                        _ => {}
                    }
                }
                self.is_pattern_matrix_exhaustive(&expanded_tys, &expanded_rows)
            }
            Ty::Prim(PrimType::Bool) => [true, false].iter().all(|&b| {
                let sub_rows: Vec<Vec<&HirPattern>> = rows
                    .iter()
                    .filter_map(|row| match row[0] {
                        HirPattern::Bool(v) if *v == b => Some(row[1..].to_vec()),
                        HirPattern::Wildcard | HirPattern::Bind(_) => Some(row[1..].to_vec()),
                        _ => None,
                    })
                    .collect();
                self.is_pattern_matrix_exhaustive(rest_tys, &sub_rows)
            }),
            Ty::Enum(eid) => {
                let variants: Vec<Vec<Ty>> = match self.checker.program.get_type(*eid) {
                    HirTypeDef::Enum(edef) => {
                        edef.variants.iter().map(|v| v.fields.clone()).collect()
                    }
                    _ => return false,
                };
                if variants.is_empty() {
                    return true;
                }
                variants.iter().enumerate().all(|(vidx, v_fields)| {
                    let mut expanded_tys = Vec::with_capacity(v_fields.len() + rest_tys.len());
                    expanded_tys.extend(v_fields.iter().cloned());
                    expanded_tys.extend(rest_tys.iter().cloned());

                    let mut sub_rows = Vec::new();
                    for row in rows {
                        match row[0] {
                            HirPattern::Variant {
                                variant_idx,
                                bindings,
                                ..
                            } if *variant_idx == vidx && bindings.len() == v_fields.len() => {
                                let mut nr = Vec::with_capacity(bindings.len() + row.len() - 1);
                                nr.extend(bindings.iter());
                                nr.extend(&row[1..]);
                                sub_rows.push(nr);
                            }
                            HirPattern::Wildcard | HirPattern::Bind(_) => {
                                let mut nr = Vec::with_capacity(v_fields.len() + row.len() - 1);
                                nr.extend(std::iter::repeat_n(
                                    &HirPattern::Wildcard,
                                    v_fields.len(),
                                ));
                                nr.extend(&row[1..]);
                                sub_rows.push(nr);
                            }
                            _ => {}
                        }
                    }
                    self.is_pattern_matrix_exhaustive(&expanded_tys, &sub_rows)
                })
            }
            _ => {
                let sub_rows: Vec<Vec<&HirPattern>> = rows
                    .iter()
                    .filter_map(|row| match row[0] {
                        HirPattern::Wildcard | HirPattern::Bind(_) => Some(row[1..].to_vec()),
                        _ => None,
                    })
                    .collect();
                self.is_pattern_matrix_exhaustive(rest_tys, &sub_rows)
            }
        }
    }
}

fn is_irrefutable_pattern(pat: &HirPattern) -> bool {
    match pat {
        HirPattern::Wildcard | HirPattern::Bind(_) => true,
        HirPattern::Tuple(sub) => sub.iter().all(is_irrefutable_pattern),
        HirPattern::Or(alts) => alts.iter().any(is_irrefutable_pattern),
        _ => false,
    }
}

fn is_asm_scalar_ty(ty: &Ty) -> bool {
    matches!(ty, Ty::Prim(p) if p.is_int() || *p == PrimType::Bool) || matches!(ty, Ty::Ptr { .. })
}

fn extract_ident_path(expr: &Expr) -> Option<Vec<Ident>> {
    match &expr.kind {
        ExprKind::Ident(id) => Some(vec![id.clone()]),
        ExprKind::Field { base, field } => {
            let mut p = extract_ident_path(base)?;
            p.push(field.clone());
            Some(p)
        }
        _ => None,
    }
}

fn is_unsuffixed_int_expr(expr: &Expr) -> bool {
    match &expr.kind {
        ExprKind::Int { suffix: None, .. } => true,
        ExprKind::Unary {
            op: UnaryOp::Neg | UnaryOp::BitNot,
            expr: inner,
        } => is_unsuffixed_int_expr(inner),
        ExprKind::Binary { lhs, rhs, .. } => {
            is_unsuffixed_int_expr(lhs) && is_unsuffixed_int_expr(rhs)
        }
        ExprKind::Block(b) if b.stmts.len() == 1 => {
            stmt_as_tail_expr(&b.stmts[0]).is_some_and(|e| is_unsuffixed_int_expr(&e))
        }
        _ => false,
    }
}

pub fn block_always_diverges(block: &TypedBlock) -> bool {
    for stmt in &block.stmts {
        if stmt_always_diverges(stmt) {
            return true;
        }
    }
    false
}

fn stmt_always_diverges(stmt: &TypedStmt) -> bool {
    match stmt {
        TypedStmt::Return { .. } => true,
        TypedStmt::Expr(e) => expr_always_diverges(e),
        TypedStmt::If {
            then_block,
            else_block: Some(eb),
            ..
        } => block_always_diverges(then_block) && block_always_diverges(eb),
        TypedStmt::Loop { body, .. } => !block_has_break(body),
        TypedStmt::Block(b)
        | TypedStmt::Trust { body: b, .. }
        | TypedStmt::LockScope { body: b, .. } => block_always_diverges(b),
        _ => false,
    }
}

fn expr_always_diverges(expr: &TypedExpr) -> bool {
    if expr.ty == Ty::Never {
        return true;
    }
    match &expr.kind {
        TypedExprKind::ReturnExpr { .. }
        | TypedExprKind::BreakExpr
        | TypedExprKind::ContinueExpr => true,
        TypedExprKind::Match { arms, .. } => {
            !arms.is_empty() && arms.iter().all(|a| expr_always_diverges(&a.body))
        }
        TypedExprKind::IfExpr {
            then_expr,
            else_expr,
            ..
        } => expr_always_diverges(then_expr) && expr_always_diverges(else_expr),
        TypedExprKind::BlockExpr { block, tail } => {
            block_always_diverges(block)
                || tail.as_ref().map(|t| expr_always_diverges(t)).unwrap_or(false)
        }
        TypedExprKind::TrustBlock { body, .. } => block_always_diverges(body),
        _ => false,
    }
}

fn block_has_break(block: &TypedBlock) -> bool {
    for stmt in &block.stmts {
        match stmt {
            TypedStmt::Break(_) => return true,
            TypedStmt::Let { init, .. } | TypedStmt::Assign { value: init, .. } => {
                if expr_has_break(init) {
                    return true;
                }
            }
            TypedStmt::Expr(e) => {
                if expr_has_break(e) {
                    return true;
                }
            }
            TypedStmt::Return { value: Some(v), .. } => {
                if expr_has_break(v) {
                    return true;
                }
            }
            TypedStmt::If {
                cond,
                then_block,
                else_block,
                ..
            } => {
                if expr_has_break(cond)
                    || block_has_break(then_block)
                    || else_block
                        .as_ref()
                        .map(block_has_break)
                        .unwrap_or(false)
                {
                    return true;
                }
            }
            TypedStmt::Block(b) | TypedStmt::Trust { body: b, .. } => {
                if block_has_break(b) {
                    return true;
                }
            }
            // Nested loops catch their own breaks
            TypedStmt::While { .. }
            | TypedStmt::Loop { .. }
            | TypedStmt::For { .. }
            | TypedStmt::ForEach { .. } => {}
            _ => {}
        }
    }
    false
}

fn expr_has_break(expr: &TypedExpr) -> bool {
    match &expr.kind {
        TypedExprKind::BreakExpr => true,
        TypedExprKind::Match { scrutinee, arms } => {
            expr_has_break(scrutinee) || arms.iter().any(|a| expr_has_break(&a.body))
        }
        TypedExprKind::IfExpr {
            cond,
            then_expr,
            else_expr,
        } => expr_has_break(cond) || expr_has_break(then_expr) || expr_has_break(else_expr),
        TypedExprKind::BlockExpr { block, tail } => {
            block_has_break(block) || tail.as_ref().map(|t| expr_has_break(t)).unwrap_or(false)
        }
        TypedExprKind::TrustBlock { body, tail, .. } => {
            block_has_break(body) || tail.as_ref().map(|t| expr_has_break(t)).unwrap_or(false)
        }
        TypedExprKind::Try {
            expr: inner,
            else_handler,
            ..
        } => {
            expr_has_break(inner)
                || else_handler
                    .as_ref()
                    .map(|(_, h)| expr_has_break(h))
                    .unwrap_or(false)
        }
        TypedExprKind::ReturnExpr { value: Some(v), .. } => expr_has_break(v),
        TypedExprKind::Unary { expr: inner, .. }
        | TypedExprKind::Cast { expr: inner, .. }
        | TypedExprKind::Move(inner)
        | TypedExprKind::DistinctWrap { inner, .. } => expr_has_break(inner),
        TypedExprKind::PlaceRead(place) => place.projections.iter().any(|p| match p {
            TypedProjection::Index { index, .. } => expr_has_break(index),
            _ => false,
        }),
        TypedExprKind::Binary { lhs, rhs, .. } => expr_has_break(lhs) || expr_has_break(rhs),
        TypedExprKind::Call { args, .. } | TypedExprKind::Intrinsic { args, .. } => {
            args.iter().any(|a| expr_has_break(&a.expr))
        }
        TypedExprKind::CallIndirect { callee, args } => {
            expr_has_break(callee) || args.iter().any(|a| expr_has_break(&a.expr))
        }
        TypedExprKind::StructLit { fields, .. } => fields.iter().any(|(_, e)| expr_has_break(e)),
        TypedExprKind::EnumLit { fields, .. }
        | TypedExprKind::ArrayLit(fields)
        | TypedExprKind::TupleLit(fields) => fields.iter().any(expr_has_break),
        TypedExprKind::ArrayRepeat { value, .. } => expr_has_break(value),
        _ => false,
    }
}

fn stmt_as_tail_expr(s: &Stmt) -> Option<Expr> {
    match &s.kind {
        StmtKind::Expr(e) => Some(e.clone()),
        StmtKind::Trust { caps, body } => Some(Expr {
            kind: ExprKind::TrustBlock {
                caps: caps.clone(),
                body: body.clone(),
            },
            span: s.span,
        }),
        StmtKind::Block(b) => Some(Expr {
            kind: ExprKind::Block(b.clone()),
            span: s.span,
        }),
        StmtKind::If {
            cond,
            then_block,
            else_branch: Some(eb),
        } => {
            let else_expr = match eb {
                ElseBranch::Block(b) => Expr {
                    kind: ExprKind::Block(b.clone()),
                    span: b.span,
                },
                ElseBranch::If(elif) => stmt_as_tail_expr(elif)?,
            };
            Some(Expr {
                kind: ExprKind::IfExpr {
                    cond: Box::new(cond.clone()),
                    then_expr: Box::new(Expr {
                        kind: ExprKind::Block(then_block.clone()),
                        span: then_block.span,
                    }),
                    else_expr: Box::new(else_expr),
                },
                span: s.span,
            })
        }
        _ => None,
    }
}
