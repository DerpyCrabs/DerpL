use std::collections::HashMap;

use derp_ast::CallArgMode;
use derp_diag::{DiagBag, Diagnostic, Span};
use derp_hir::*;

use crate::resolve::TypeMeta;
use crate::typed::*;

pub fn check_caps(
    program: &HirProgram,
    fn_id: FnId,
    body: &TypedBlock,
    type_meta: &HashMap<TypeId, TypeMeta>,
    fn_lock_levels: &HashMap<FnId, u16>,
    diags: &mut DiagBag,
) -> CapSet {
    let fn_def = program.get_fn(fn_id);

    // Check @irq_handler declared capabilities (DL4003)
    if fn_def.is_irq_handler {
        let forbidden = fn_def.caps.intersect(CapSet::IRQ_FORBIDDEN);
        if !forbidden.is_empty() {
            diags.push(
                Diagnostic::error(
                    "DL4003",
                    fn_def.span,
                    format!(
                        "`@irq_handler` function `{}` cannot declare forbidden capability: {}",
                        fn_def.name,
                        forbidden.names().join(", ")
                    ),
                )
                .with_help("interrupt handlers cannot use `Alloc`, `Block`, or `IrqUnsafe`"),
            );
        }
    }

    let mut initial_proofs = Vec::new();
    for p in &fn_def.params {
        if let Some(cap) = proof_cap_of_ty(&p.ty, type_meta) {
            initial_proofs.push((p.local, cap));
        }
    }

    let mut checker = CapChecker {
        program,
        fn_def,
        type_meta,
        fn_lock_levels,
        active_caps: fn_def.caps,
        trusted_caps: CapSet::EMPTY,
        active_lock_level: fn_lock_levels.get(&fn_id).copied(),
        live_proofs: initial_proofs,
        diags,
    };
    checker.check_block(body);
    checker.trusted_caps
}

fn proof_cap_of_ty(ty: &Ty, type_meta: &HashMap<TypeId, TypeMeta>) -> Option<Cap> {
    match ty {
        Ty::Struct(id) => type_meta.get(id).and_then(|m| m.proof_cap),
        _ => None,
    }
}

fn is_cpu_local_ty(ty: &Ty, type_meta: &HashMap<TypeId, TypeMeta>) -> bool {
    match ty {
        Ty::Struct(id) => type_meta.get(id).is_some_and(|m| m.cpu_local),
        _ => false,
    }
}

struct CapChecker<'a> {
    program: &'a HirProgram,
    fn_def: &'a HirFnDef,
    type_meta: &'a HashMap<TypeId, TypeMeta>,
    fn_lock_levels: &'a HashMap<FnId, u16>,
    active_caps: CapSet,
    trusted_caps: CapSet,
    active_lock_level: Option<u16>,
    live_proofs: Vec<(LocalId, Cap)>,
    diags: &'a mut DiagBag,
}

impl<'a> CapChecker<'a> {
    fn revoke_proof_expr(&mut self, expr: &TypedExpr) {
        match &expr.kind {
            TypedExprKind::Local(id) => {
                self.live_proofs.retain(|(lid, _)| lid != id);
            }
            TypedExprKind::PlaceRead(p) if p.projections.is_empty() => {
                self.live_proofs.retain(|(lid, _)| lid != &p.base);
            }
            TypedExprKind::Move(inner) => self.revoke_proof_expr(inner),
            _ => {}
        }
    }

    fn effective_caps(&self) -> CapSet {
        let mut caps = self.active_caps;
        for &(_, c) in &self.live_proofs {
            caps = caps.union(CapSet::single(c));
        }
        caps
    }

    fn require_lock_level(&mut self, req: u16, span: Span, what: &str) {
        let ok = self.active_lock_level.is_some_and(|cur| req <= cur);
        if !ok {
            let cur_desc = match self.active_lock_level {
                Some(cur) => format!("LockLevel <= {}", cur),
                None => "none (no locks permitted here)".to_string(),
            };
            self.diags.push(
                Diagnostic::error(
                    "DL4005",
                    span,
                    format!(
                        "lock-ordering violation for {}: requires `LockLevel <= {}`, but active level is {}",
                        what, req, cur_desc
                    ),
                )
                .with_help("acquire locks strictly from higher level to lower level, or declare `can(LockLevel <= N)`"),
            );
        }
    }

    fn require_caps(&mut self, required: CapSet, span: Span, what: &str) {
        if required.is_empty() {
            return;
        }
        let eff_caps = self.effective_caps();
        if required.contains(Cap::Block)
            && (eff_caps.contains(Cap::IrqMasked) || eff_caps.contains(Cap::PinnedCpu))
        {
            self.diags.push(
                Diagnostic::error(
                    "DL4003",
                    span,
                    format!(
                        "cannot call blocking function while holding IrqMasked/PinnedCpu ({})",
                        what
                    ),
                )
                .with_help("release `IrqGuard`/`CpuPin` before performing blocking operations"),
            );
        }
        if self.fn_def.is_irq_handler {
            let forbidden = required.intersect(CapSet::IRQ_FORBIDDEN);
            if !forbidden.is_empty() {
                self.diags.push(
                    Diagnostic::error(
                        "DL4003",
                        span,
                        format!(
                            "`@irq_handler` cannot perform {} requiring forbidden capability: {}",
                            what,
                            forbidden.names().join(", ")
                        ),
                    )
                    .with_help("remove operations requiring `Alloc`, `Block`, or `IrqUnsafe` from interrupt handlers"),
                );
                // Check any remaining non-forbidden missing caps
                let rest = required.difference(CapSet::IRQ_FORBIDDEN);
                if rest.is_subset_of(eff_caps) {
                    return;
                }
            }
        }
        if !required.is_subset_of(eff_caps) {
            let missing = required.difference(eff_caps);
            let names = missing.names().join(", ");
            let help = if missing.is_subset_of(CapSet::TRUSTABLE) {
                format!("add `can({})` to `{}` or wrap in `trust({})`", names, self.fn_def.name, names)
            } else {
                format!("add `can({})` to `{}`", names, self.fn_def.name)
            };
            self.diags.push(
                Diagnostic::error(
                    "DL4001",
                    span,
                    format!(
                        "missing capability `{}` for {} in `{}`",
                        names, what, self.fn_def.name
                    ),
                )
                .with_help(help),
            );
        }
    }

    fn check_trust_block(
        &mut self,
        caps: &[(String, Span)],
        body: &TypedBlock,
        tail: Option<&TypedExpr>,
    ) {
        let saved = self.active_caps;
        for (name, span) in caps {
            match Cap::from_name(name) {
                Some(cap) if cap.is_trustable() => {
                    let s = CapSet::single(cap);
                    self.active_caps = self.active_caps.union(s);
                    self.trusted_caps = self.trusted_caps.union(s);
                }
                Some(cap) => {
                    self.diags.push(
                        Diagnostic::error(
                            "DL4002",
                            *span,
                            format!(
                                "cannot discharge architectural capability `{}` with `trust(...)`",
                                cap.name()
                            ),
                        )
                        .with_help("only `RawPtr`, `Asm`, `Transmute`, and `Ffi` can be discharged with `trust`"),
                    );
                }
                None => {
                    self.diags.error(
                        "DL2001",
                        *span,
                        format!("unknown capability `{}` in `trust(...)`", name),
                    );
                }
            }
        }
        self.check_block(body);
        if let Some(t) = tail {
            self.check_expr(t);
        }
        self.active_caps = saved;
    }

    fn check_place(&mut self, place: &TypedPlace) {
        let mut touches_cpu_local = self
            .fn_def
            .locals
            .get(place.base.0 as usize)
            .is_some_and(|l| is_cpu_local_ty(&l.ty, self.type_meta))
            || is_cpu_local_ty(&place.ty, self.type_meta);
        for proj in &place.projections {
            match proj {
                TypedProjection::Index { index, elem_ty } => {
                    self.check_expr(index);
                    if is_cpu_local_ty(elem_ty, self.type_meta) {
                        touches_cpu_local = true;
                    }
                }
                TypedProjection::Deref { elem_ty, .. } => {
                    self.require_caps(
                        CapSet::single(Cap::RawPtr),
                        place.span,
                        "raw pointer dereference",
                    );
                    if is_cpu_local_ty(elem_ty, self.type_meta) {
                        touches_cpu_local = true;
                    }
                }
                TypedProjection::Field { ty, .. }
                | TypedProjection::TupleField { ty, .. }
                | TypedProjection::DistinctInner { ty } => {
                    if is_cpu_local_ty(ty, self.type_meta) {
                        touches_cpu_local = true;
                    }
                }
            }
        }
        if touches_cpu_local {
            self.require_caps(
                CapSet::single(Cap::PinnedCpu),
                place.span,
                "access to `@cpu_local` value",
            );
        }
    }

    fn check_block(&mut self, block: &TypedBlock) {
        let saved_len = self.live_proofs.len();
        for stmt in &block.stmts {
            self.check_stmt(stmt);
        }
        self.live_proofs.truncate(saved_len);
    }

    fn check_stmt(&mut self, stmt: &TypedStmt) {
        match stmt {
            TypedStmt::Let { local, init, .. } => {
                self.check_expr(init);
                if let Some(cap) = proof_cap_of_ty(&init.ty, self.type_meta) {
                    self.live_proofs.push((*local, cap));
                }
            }
            TypedStmt::LetInout { place, .. } => self.check_place(place),
            TypedStmt::Unpack { value, .. } | TypedStmt::LetTuple { value, .. } => {
                self.check_expr(value)
            }
            TypedStmt::Assign { place, value, .. } => {
                self.check_place(place);
                self.check_expr(value);
            }
            TypedStmt::Expr(e) => self.check_expr(e),
            TypedStmt::Return { value, .. } => {
                if let Some(v) = value {
                    self.check_expr(v);
                }
            }
            TypedStmt::Defer(inner, _) | TypedStmt::ErrDefer(inner, _) => {
                // Defer/ErrDefer execute at scope/error exit, not at the declaration site:
                // check their capability requirements without revoking `live_proofs` for subsequent statements.
                let saved_proofs = self.live_proofs.clone();
                self.check_stmt(inner);
                self.live_proofs = saved_proofs;
            }
            TypedStmt::If {
                cond,
                then_block,
                else_block,
                ..
            } => {
                self.check_expr(cond);
                self.check_block(then_block);
                if let Some(eb) = else_block {
                    self.check_block(eb);
                }
            }
            TypedStmt::While { cond, body, .. } => {
                self.check_expr(cond);
                self.check_block(body);
            }
            TypedStmt::Loop { body, .. } => self.check_block(body),
            TypedStmt::For {
                start, end, body, ..
            } => {
                self.check_expr(start);
                self.check_expr(end);
                self.check_block(body);
            }
            TypedStmt::ForEach { iterable, body, .. } => {
                self.check_expr(iterable);
                self.check_block(body);
            }
            TypedStmt::Break(_) | TypedStmt::Continue(_) => {}
            TypedStmt::Block(b) => self.check_block(b),
            TypedStmt::Trust { caps, body, .. } => self.check_trust_block(caps, body, None),
            TypedStmt::Asm {
                inputs,
                outputs,
                span,
                ..
            } => {
                for inp in inputs {
                    self.check_expr(inp);
                }
                for out in outputs {
                    self.check_place(out);
                }
                self.require_caps(CapSet::single(Cap::Asm), *span, "inline assembly");
            }
            TypedStmt::StaticAssert { cond, .. } => {
                self.check_expr(cond);
            }
            TypedStmt::LockScope { level, body, span } => {
                self.require_lock_level(*level, *span, &format!("`lock_scope({})`", level));
                let saved = self.active_lock_level;
                self.active_lock_level = if *level == 0 { None } else { Some(level - 1) };
                self.check_block(body);
                self.active_lock_level = saved;
            }
        }
    }

    fn check_expr(&mut self, expr: &TypedExpr) {
        if is_cpu_local_ty(&expr.ty, self.type_meta) {
            self.require_caps(
                CapSet::single(Cap::PinnedCpu),
                expr.span,
                "access to `@cpu_local` value",
            );
        }
        match &expr.kind {
            TypedExprKind::Int(_)
            | TypedExprKind::Float(_)
            | TypedExprKind::Bool(_)
            | TypedExprKind::Char(_)
            | TypedExprKind::Str(_)
            | TypedExprKind::Unit
            | TypedExprKind::Local(_)
            | TypedExprKind::Const(_)
            | TypedExprKind::FnRef(_) => {}
            TypedExprKind::Static(sid) => {
                let sdef = self.program.get_static(*sid);
                if sdef.is_extern {
                    self.require_caps(
                        CapSet::single(Cap::Ffi),
                        expr.span,
                        &format!("access to extern static `{}`", sdef.name),
                    );
                }
            }
            TypedExprKind::PlaceRead(place) => self.check_place(place),
            TypedExprKind::Move(inner) => {
                self.check_expr(inner);
                match &inner.kind {
                    TypedExprKind::Local(id) => {
                        self.live_proofs.retain(|(lid, _)| lid != id);
                    }
                    TypedExprKind::PlaceRead(p) if p.projections.is_empty() => {
                        self.live_proofs.retain(|(lid, _)| lid != &p.base);
                    }
                    _ => {}
                }
            }
            TypedExprKind::Unary { expr: inner, .. } => self.check_expr(inner),
            TypedExprKind::Binary { lhs, rhs, .. } => {
                self.check_expr(lhs);
                self.check_expr(rhs);
            }
            TypedExprKind::Call { callee, args } => {
                for a in args {
                    self.check_expr(&a.expr);
                    if let Some(ref p) = a.place {
                        self.check_place(p);
                    }
                    if a.mode == CallArgMode::Move {
                        self.revoke_proof_expr(&a.expr);
                    }
                }
                let callee_def = self.program.get_fn(*callee);
                let mut req = callee_def.caps;
                if callee_def.is_extern {
                    req = req.union(CapSet::single(Cap::Ffi));
                }
                self.require_caps(req, expr.span, &format!("call to `{}`", callee_def.name));
                if let Some(&req_lvl) = self.fn_lock_levels.get(callee) {
                    self.require_lock_level(req_lvl, expr.span, &format!("call to `{}`", callee_def.name));
                }
            }
            TypedExprKind::CallIndirect { callee, args } => {
                self.check_expr(callee);
                for a in args {
                    self.check_expr(&a.expr);
                    if let Some(ref p) = a.place {
                        self.check_place(p);
                    }
                    if a.mode == CallArgMode::Move {
                        self.revoke_proof_expr(&a.expr);
                    }
                }
                if let Ty::FnPtr {
                    caps, lock_level, ..
                } = callee.ty
                {
                    self.require_caps(caps, expr.span, "indirect function call");
                    if let Some(req_lvl) = lock_level {
                        self.require_lock_level(req_lvl as u16, expr.span, "indirect function call");
                    }
                }
            }
            TypedExprKind::Intrinsic { op, args } => {
                for a in args {
                    self.check_expr(&a.expr);
                    if let Some(ref p) = a.place {
                        self.check_place(p);
                    }
                    if a.mode == CallArgMode::Move {
                        self.revoke_proof_expr(&a.expr);
                    }
                }
                let req = match op {
                    HirIntrinsic::VolatileRead
                    | HirIntrinsic::VolatileWrite
                    | HirIntrinsic::RawPtr
                    | HirIntrinsic::RawMut
                    | HirIntrinsic::PtrAdd => CapSet::single(Cap::RawPtr),
                    HirIntrinsic::AsSlice | HirIntrinsic::AsMutSlice if args.len() == 2 => {
                        CapSet::single(Cap::RawPtr)
                    }
                    HirIntrinsic::Transmute(_) => CapSet::single(Cap::Transmute),
                    HirIntrinsic::Panic => CapSet::single(Cap::Panic),
                    HirIntrinsic::Assert | HirIntrinsic::AssertEq => {
                        if self.fn_def.is_test {
                            CapSet::EMPTY
                        } else {
                            CapSet::single(Cap::Panic)
                        }
                    }
                    _ => CapSet::EMPTY,
                };
                self.require_caps(req, expr.span, "builtin intrinsic");
            }
            TypedExprKind::StructLit { type_id, fields } => {
                if let Some(cap) = self.type_meta.get(type_id).and_then(|m| m.proof_cap) {
                    let sname = self.program.get_type(*type_id).name();
                    self.require_caps(
                        CapSet::single(Cap::Asm),
                        expr.span,
                        &format!(
                            "constructing `@proof_cap({})` struct `{}`",
                            cap.name(),
                            sname
                        ),
                    );
                }
                for (_, f) in fields {
                    self.check_expr(f);
                }
            }
            TypedExprKind::DistinctWrap { inner, .. } => self.check_expr(inner),
            TypedExprKind::EnumLit { fields, .. } => {
                for f in fields {
                    self.check_expr(f);
                }
            }
            TypedExprKind::ArrayLit(elems) | TypedExprKind::TupleLit(elems) => {
                for e in elems {
                    self.check_expr(e);
                }
            }
            TypedExprKind::ArrayRepeat { value, .. } => self.check_expr(value),
            TypedExprKind::Cast {
                expr: inner,
                requires_raw_ptr,
                ..
            } => {
                self.check_expr(inner);
                if *requires_raw_ptr {
                    self.require_caps(
                        CapSet::single(Cap::RawPtr),
                        expr.span,
                        "integer-to-pointer cast",
                    );
                }
            }
            TypedExprKind::Try {
                expr: inner,
                else_handler,
                ..
            } => {
                self.check_expr(inner);
                if let Some((_, handler)) = else_handler {
                    self.check_expr(handler);
                }
            }
            TypedExprKind::Match { scrutinee, arms } => {
                self.check_expr(scrutinee);
                for arm in arms {
                    if let Some(g) = &arm.guard {
                        self.check_expr(g);
                    }
                    self.check_expr(&arm.body);
                }
            }
            TypedExprKind::IfExpr {
                cond,
                then_expr,
                else_expr,
            } => {
                self.check_expr(cond);
                self.check_expr(then_expr);
                self.check_expr(else_expr);
            }
            TypedExprKind::TrustBlock { caps, body, tail } => {
                self.check_trust_block(caps, body, tail.as_deref())
            }
            TypedExprKind::BlockExpr { block, tail } => {
                self.check_block(block);
                if let Some(t) = tail {
                    self.check_expr(t);
                }
            }
            TypedExprKind::ReturnExpr { value, .. } => {
                if let Some(v) = value {
                    self.check_expr(v);
                }
            }
            TypedExprKind::BreakExpr | TypedExprKind::ContinueExpr => {}
        }
    }
}
