use std::collections::HashSet;

use derp_ast::{CallArgMode, ParamMode};
use derp_diag::{DiagBag, Diagnostic, Span};
use derp_hir::{FnId, HirFnDef, HirIntrinsic, HirProgram, HirTypeDef, LocalId, Ty};

use crate::typed::*;

pub fn check_borrows(
    program: &HirProgram,
    fn_id: FnId,
    body: &TypedBlock,
    diags: &mut DiagBag,
) {
    let fn_def = program.get_fn(fn_id);
    let mut checker = BorrowChecker {
        program,
        fn_def,
        diags,
        lock_scopes: Vec::new(),
        local_backed_views: HashSet::new(),
        future_live_stack: Vec::new(),
        loop_live_stack: Vec::new(),
        deferred_live_stack: Vec::new(),
        used_in_stmt: HashSet::new(),
    };
    checker.check_block(body);
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum LockKind {
    /// Lexical `let x = inout place;` — exclusive for the entire enclosing block.
    LexicalInout,
    /// `MutSlice[T]` — exclusive borrow while alias is live.
    MutBorrow,
    /// `Slice[T]`, `@scoped_guard`, or `dyn Interface` — shared borrow while alias is live.
    SharedBorrow,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum AccessKind {
    Read,
    Mut,
    Move,
}

#[derive(Clone, Debug)]
struct BorrowLock {
    root: LocalId,
    alias: LocalId,
    kind: LockKind,
    #[allow(dead_code)]
    span: Span,
    consumed: bool,
    used_before: bool,
}

struct BorrowChecker<'a> {
    program: &'a HirProgram,
    fn_def: &'a HirFnDef,
    diags: &'a mut DiagBag,
    /// Per-block stack of active borrow locks.
    lock_scopes: Vec<Vec<BorrowLock>>,
    /// Locals holding a view/guard derived from local stack storage or `own` param (cannot be returned).
    local_backed_views: HashSet<LocalId>,
    /// Stack of locals used in the current or remaining statements of enclosing blocks.
    future_live_stack: Vec<HashSet<LocalId>>,
    /// Stack of (lock_scopes depth at loop entry, locals used anywhere inside enclosing loops).
    /// Only borrows created strictly outside the loop (`lock_depth < loop_depth`) are loop-carried.
    loop_live_stack: Vec<(usize, HashSet<LocalId>)>,
    /// Per-block stack of locals referenced in `defer`/`errdefer` statements (live until block exit).
    deferred_live_stack: Vec<HashSet<LocalId>>,
    /// Locals used during the current statement (flushed to `used_before` after the statement).
    used_in_stmt: HashSet<LocalId>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum PlaceStep {
    Field(usize),
    DistinctInner,
    Wildcard, // Index or Deref (cannot prove disjointness)
}

#[derive(Clone, Debug)]
struct PlaceKey {
    base: LocalId,
    steps: Vec<PlaceStep>,
}

impl PlaceKey {
    fn from_place(place: &TypedPlace) -> Self {
        let mut steps = Vec::with_capacity(place.projections.len());
        for proj in &place.projections {
            match proj {
                TypedProjection::Field { index, .. }
                | TypedProjection::TupleField { index, .. } => steps.push(PlaceStep::Field(*index)),
                TypedProjection::DistinctInner { .. } => steps.push(PlaceStep::DistinctInner),
                TypedProjection::Index { .. } | TypedProjection::Deref { .. } => {
                    steps.push(PlaceStep::Wildcard);
                }
            }
        }
        Self {
            base: place.base,
            steps,
        }
    }

    fn from_local(local: LocalId) -> Self {
        Self {
            base: local,
            steps: Vec::new(),
        }
    }

    fn overlaps(&self, other: &PlaceKey) -> bool {
        if self.base != other.base {
            return false;
        }
        for (a, b) in self.steps.iter().zip(other.steps.iter()) {
            match (a, b) {
                (PlaceStep::Field(x), PlaceStep::Field(y)) if x != y => return false,
                (PlaceStep::Wildcard, _) | (_, PlaceStep::Wildcard) => return true,
                _ => {}
            }
        }
        true
    }
}

impl<'a> BorrowChecker<'a> {
    fn is_alias_live(&self, lock: &BorrowLock, lock_depth: usize) -> bool {
        if lock.consumed {
            return false;
        }
        if lock.kind == LockKind::LexicalInout {
            return true;
        }
        if !lock.used_before {
            return true;
        }
        if self
            .future_live_stack
            .iter()
            .any(|s| s.contains(&lock.alias))
        {
            return true;
        }
        if self
            .loop_live_stack
            .iter()
            .any(|(loop_depth, s)| lock_depth < *loop_depth && s.contains(&lock.alias))
        {
            return true;
        }
        if self
            .deferred_live_stack
            .iter()
            .any(|s| s.contains(&lock.alias))
        {
            return true;
        }
        false
    }

    fn active_conflict_lock(&self, local: LocalId, access: AccessKind) -> Option<&BorrowLock> {
        for (depth, scope) in self.lock_scopes.iter().enumerate().rev() {
            for lock in scope {
                if lock.root != local || !self.is_alias_live(lock, depth) {
                    continue;
                }
                let conflicts = match (lock.kind, access) {
                    (LockKind::LexicalInout, _) => true,
                    (LockKind::MutBorrow, _) => true,
                    (LockKind::SharedBorrow, AccessKind::Read) => false,
                    (LockKind::SharedBorrow, AccessKind::Mut | AccessKind::Move) => true,
                };
                if conflicts {
                    return Some(lock);
                }
            }
        }
        None
    }

    fn check_not_locked(&mut self, local: LocalId, access: AccessKind, use_span: Span) {
        if let Some(lock) = self.active_conflict_lock(local, access) {
            let name = &self.fn_def.locals[local.0 as usize].name;
            let (msg, help) = match lock.kind {
                LockKind::LexicalInout => (
                    format!(
                        "cannot access `{}` while an active lexical `inout` borrow locks it",
                        name
                    ),
                    "use the `inout` binding instead, or end its scope before accessing the root",
                ),
                LockKind::MutBorrow => (
                    format!(
                        "cannot access `{}` while an active mutable slice borrow locks it",
                        name
                    ),
                    "end the mutable slice's use before accessing the borrowed root",
                ),
                LockKind::SharedBorrow => (
                    format!(
                        "cannot mutate or move `{}` while an active shared borrow/guard locks it",
                        name
                    ),
                    "end the borrow or release/unlock the guard before mutating or moving the root",
                ),
            };
            self.diags
                .push(Diagnostic::error("DL3002", use_span, msg).with_help(help));
        }
    }

    fn mark_alias_consumed(&mut self, local: LocalId) {
        for scope in self.lock_scopes.iter_mut().rev() {
            for lock in scope.iter_mut() {
                if lock.alias == local {
                    lock.consumed = true;
                }
            }
        }
    }

    fn flush_stmt_uses(&mut self) {
        if self.used_in_stmt.is_empty() {
            return;
        }
        for scope in &mut self.lock_scopes {
            for lock in scope.iter_mut() {
                if self.used_in_stmt.contains(&lock.alias) {
                    lock.used_before = true;
                }
            }
        }
        self.used_in_stmt.clear();
    }

    fn roots_for_alias(&self, local: LocalId) -> Vec<LocalId> {
        let mut roots = Vec::new();
        for scope in &self.lock_scopes {
            for lock in scope {
                if lock.alias == local && !lock.consumed && !roots.contains(&lock.root) {
                    roots.push(lock.root);
                }
            }
        }
        roots
    }

    fn extract_local_roots_from_place_or_expr(&self, expr: &TypedExpr) -> Vec<LocalId> {
        match &expr.kind {
            TypedExprKind::Local(id) => {
                let transitive = self.roots_for_alias(*id);
                if !transitive.is_empty() {
                    transitive
                } else {
                    vec![*id]
                }
            }
            TypedExprKind::PlaceRead(p) => {
                let transitive = self.roots_for_alias(p.base);
                if !transitive.is_empty() {
                    transitive
                } else {
                    vec![p.base]
                }
            }
            TypedExprKind::Move(inner) => self.extract_local_roots_from_place_or_expr(inner),
            _ => Vec::new(),
        }
    }

    /// Returns true if `ty` is a type whose values borrow a root local (Slice, MutSlice, @scoped_guard, dyn Interface, or Option/Result of guard).
    fn is_borrowing_ty(&self, ty: &Ty) -> bool {
        matches!(ty, Ty::Slice(_) | Ty::MutSlice(_))
            || self.program.is_scoped_guard_ty(ty)
            || self.program.is_dyn_interface_ty(ty)
            || self.program.contains_scoped_guard(ty)
    }

    fn lock_kind_for_ty(&self, ty: &Ty) -> LockKind {
        match ty {
            Ty::MutSlice(_) => LockKind::MutBorrow,
            _ => LockKind::SharedBorrow,
        }
    }

    /// Extract root `LocalId`s that an initializing expression of a borrowing type borrows from.
    fn extract_borrowed_roots(&self, expr: &TypedExpr) -> Vec<LocalId> {
        if !self.is_borrowing_ty(&expr.ty) {
            return Vec::new();
        }
        let mut roots = Vec::new();
        let mut push_unique = |id: LocalId| {
            if !roots.contains(&id) {
                roots.push(id);
            }
        };
        match &expr.kind {
            TypedExprKind::Local(id) => {
                for r in self.roots_for_alias(*id) {
                    push_unique(r);
                }
            }
            TypedExprKind::PlaceRead(p) => {
                for r in self.roots_for_alias(p.base) {
                    push_unique(r);
                }
            }
            TypedExprKind::Move(inner) => {
                for r in self.extract_borrowed_roots(inner) {
                    push_unique(r);
                }
            }
            TypedExprKind::Intrinsic { op, args } => match op {
                HirIntrinsic::AsSlice | HirIntrinsic::AsMutSlice => {
                    if args.len() == 1 {
                        let first = &args[0];
                        if let Some(ref p) = first.place {
                            let tr = self.roots_for_alias(p.base);
                            if !tr.is_empty() {
                                for r in tr {
                                    push_unique(r);
                                }
                            } else {
                                push_unique(p.base);
                            }
                        } else {
                            for r in self.extract_local_roots_from_place_or_expr(&first.expr) {
                                push_unique(r);
                            }
                        }
                    }
                }
                HirIntrinsic::SubSlice => {
                    if let Some(first) = args.first() {
                        let mut found = self.extract_borrowed_roots(&first.expr);
                        if found.is_empty() {
                            found = self.extract_local_roots_from_place_or_expr(&first.expr);
                        }
                        for r in found {
                            push_unique(r);
                        }
                    }
                }
                _ => {}
            },
            TypedExprKind::Call { args, .. } | TypedExprKind::CallIndirect { args, .. } => {
                for a in args {
                    // Own parameters transfer ownership rather than borrowing from the caller's place
                    // (except slices/views which already carry a borrow).
                    if a.param_mode == ParamMode::Own
                        && !matches!(a.expr.ty, Ty::Slice(_) | Ty::MutSlice(_))
                    {
                        continue;
                    }
                    let is_borrow_arg = a.param_mode == ParamMode::Inout
                        || matches!(
                            a.expr.ty,
                            Ty::Slice(_)
                                | Ty::MutSlice(_)
                                | Ty::Array { .. }
                                | Ty::Struct(_)
                                | Ty::Tuple(_)
                                | Ty::Distinct(_)
                                | Ty::UnsafeCell(_)
                                | Ty::Atomic(_)
                        );
                    if !is_borrow_arg {
                        continue;
                    }
                    if matches!(a.expr.ty, Ty::Slice(_) | Ty::MutSlice(_)) {
                        for r in self.extract_borrowed_roots(&a.expr) {
                            push_unique(r);
                        }
                    } else if let Some(ref p) = a.place {
                        let tr = self.roots_for_alias(p.base);
                        if !tr.is_empty() {
                            for r in tr {
                                push_unique(r);
                            }
                        } else {
                            push_unique(p.base);
                        }
                    } else {
                        for r in self.extract_local_roots_from_place_or_expr(&a.expr) {
                            push_unique(r);
                        }
                    }
                }
            }
            TypedExprKind::Cast { expr: inner, .. } => {
                // e.g. `x as dyn Iface` or `raw_ptr(x) as *mut u8`
                if self.program.is_dyn_interface_ty(&expr.ty) {
                    for r in self.extract_local_roots_from_place_or_expr(inner) {
                        push_unique(r);
                    }
                }
            }
            TypedExprKind::StructLit { fields, .. } if self.program.is_dyn_interface_ty(&expr.ty) => {
                // `dyn Interface` fat pointer `{ data: raw_ptr(x) as *mut u8, vtable: ... }`
                if let Some((_, data_expr)) = fields.first() {
                    let inner = match &data_expr.kind {
                        TypedExprKind::Cast { expr: e, .. } => e.as_ref(),
                        _ => data_expr,
                    };
                    if let TypedExprKind::Intrinsic {
                        op: HirIntrinsic::RawPtr | HirIntrinsic::RawMut,
                        args,
                    } = &inner.kind
                    {
                        if let Some(first) = args.first() {
                            if let Some(ref p) = first.place {
                                let tr = self.roots_for_alias(p.base);
                                if !tr.is_empty() {
                                    for r in tr {
                                        push_unique(r);
                                    }
                                } else {
                                    push_unique(p.base);
                                }
                            } else {
                                for r in self.extract_local_roots_from_place_or_expr(&first.expr) {
                                    push_unique(r);
                                }
                            }
                        }
                    }
                }
            }
            TypedExprKind::EnumLit { fields, .. } => {
                for f in fields {
                    for r in self.extract_borrowed_roots(f) {
                        push_unique(r);
                    }
                }
            }
            TypedExprKind::IfExpr {
                then_expr,
                else_expr,
                ..
            } => {
                for r in self.extract_borrowed_roots(then_expr) {
                    push_unique(r);
                }
                for r in self.extract_borrowed_roots(else_expr) {
                    push_unique(r);
                }
            }
            TypedExprKind::Match { arms, .. } => {
                for arm in arms {
                    for r in self.extract_borrowed_roots(&arm.body) {
                        push_unique(r);
                    }
                }
            }
            TypedExprKind::BlockExpr { block, tail }
            | TypedExprKind::TrustBlock {
                body: block, tail, ..
            } => {
                if let Some(t) = tail {
                    let mut raw_roots = self.extract_borrowed_roots(t);
                    if raw_roots.is_empty() {
                        raw_roots = self.extract_local_roots_from_place_or_expr(t);
                    }
                    for r in raw_roots {
                        // Resolve temporary `let tmp = slice_expr;` bindings inside the block
                        // (e.g. lowered open-ended sub-slicing `s[lo..]` / `s[..]`).
                        let mut resolved = false;
                        for st in &block.stmts {
                            if let TypedStmt::Let { local, init, .. } = st {
                                if *local == r {
                                    let mut inner = self.extract_borrowed_roots(init);
                                    if inner.is_empty() {
                                        inner = self.extract_local_roots_from_place_or_expr(init);
                                    }
                                    for ir in inner {
                                        push_unique(ir);
                                    }
                                    resolved = true;
                                    break;
                                }
                            }
                        }
                        if !resolved {
                            push_unique(r);
                        }
                    }
                }
            }
            _ => {}
        }
        roots
    }

    fn check_place_mutable(&mut self, place: &TypedPlace, span: Span) {
        // Walk projections to track current type and check Deref/Slice immutability.
        let base_local = &self.fn_def.locals[place.base.0 as usize];
        let mut cur_ty = &base_local.ty;
        let mut mutable = base_local.is_mut || base_local.is_inout_ptr;

        for proj in &place.projections {
            match proj {
                TypedProjection::Field { ty, .. } | TypedProjection::TupleField { ty, .. } => {
                    cur_ty = ty;
                }
                TypedProjection::DistinctInner { ty } => {
                    cur_ty = ty;
                }
                TypedProjection::Index { elem_ty, .. } => {
                    match cur_ty {
                        Ty::Slice(_) => {
                            mutable = false;
                        }
                        Ty::MutSlice(_) => {
                            // Indexing a MutSlice[T] is mutable even if the slice binding itself is `let`.
                            mutable = true;
                        }
                        _ => {}
                    }
                    cur_ty = elem_ty;
                }
                TypedProjection::Deref {
                    elem_ty,
                    is_mut_ptr,
                } => {
                    mutable = *is_mut_ptr;
                    cur_ty = elem_ty;
                }
            }
        }

        if !mutable {
            self.diags.push(
                Diagnostic::error(
                    "DL3003",
                    span,
                    format!("cannot mutate immutable binding `{}`", base_local.name),
                )
                .with_help(format!("declare `var {}` or pass `inout`", base_local.name)),
            );
        }
    }

    fn check_place_indices(&mut self, place: &TypedPlace) {
        for proj in &place.projections {
            if let TypedProjection::Index { index, .. } = proj {
                self.check_expr(index);
            }
        }
    }

    fn check_block_with_tail(&mut self, stmts: &[TypedStmt], tail: Option<&TypedExpr>) {
        self.lock_scopes.push(Vec::new());
        self.deferred_live_stack.push(HashSet::new());

        // Precompute suffix liveness sets for each statement index i: locals referenced in stmts[i..] + tail.
        let n = stmts.len();
        let mut suffix_live: Vec<HashSet<LocalId>> = vec![HashSet::new(); n + 1];
        if let Some(t) = tail {
            collect_locals_in_expr(t, &mut suffix_live[n]);
        }
        for i in (0..n).rev() {
            let mut set = suffix_live[i + 1].clone();
            collect_locals_in_stmt(&stmts[i], &mut set);
            suffix_live[i] = set;
        }

        for (i, stmt) in stmts.iter().enumerate() {
            self.future_live_stack.push(suffix_live[i + 1].clone());
            self.check_stmt(stmt);
            self.future_live_stack.pop();
            self.flush_stmt_uses();
        }
        if let Some(t) = tail {
            self.check_expr(t);
            self.flush_stmt_uses();
        }

        self.deferred_live_stack.pop();
        self.lock_scopes.pop();
    }

    fn check_block(&mut self, block: &TypedBlock) {
        self.check_block_with_tail(&block.stmts, None);
    }

    fn is_borrowed_param(&self, id: LocalId) -> bool {
        self.fn_def.params.iter().any(|p| {
            p.local == id
                && (p.mode == ParamMode::Inout
                    || matches!(p.ty, Ty::Slice(_) | Ty::MutSlice(_))
                    || (p.mode == ParamMode::Read
                        && matches!(
                            p.ty,
                            Ty::Array { .. }
                                | Ty::Struct(_)
                                | Ty::Tuple(_)
                                | Ty::Distinct(_)
                                | Ty::UnsafeCell(_)
                                | Ty::Atomic(_)
                        )))
        })
    }

    fn is_local_backed_view(&self, expr: &TypedExpr) -> bool {
        match &expr.kind {
            TypedExprKind::Local(id) => self.local_backed_views.contains(id),
            TypedExprKind::PlaceRead(p) => {
                p.projections.is_empty() && self.local_backed_views.contains(&p.base)
            }
            TypedExprKind::Move(inner) => self.is_local_backed_view(inner),
            TypedExprKind::Intrinsic { op, args } => match op {
                HirIntrinsic::AsSlice | HirIntrinsic::AsMutSlice => {
                    // 2-arg form is `slice_from_raw(ptr, len)` / `mut_slice_from_raw(ptr, len)` (RawPtr-gated).
                    if args.len() != 1 {
                        return false;
                    }
                    if let Some(first) = args.first() {
                        match &first.expr.kind {
                            TypedExprKind::Static(_)
                            | TypedExprKind::Const(_)
                            | TypedExprKind::Str(_) => false,
                            TypedExprKind::Local(id) => {
                                if matches!(first.expr.ty, Ty::Slice(_) | Ty::MutSlice(_)) {
                                    self.is_local_backed_view(&first.expr)
                                } else {
                                    !self.is_borrowed_param(*id)
                                }
                            }
                            TypedExprKind::PlaceRead(p) => {
                                if matches!(first.expr.ty, Ty::Slice(_) | Ty::MutSlice(_)) {
                                    self.is_local_backed_view(&first.expr)
                                } else {
                                    !self.is_borrowed_param(p.base)
                                }
                            }
                            _ => {
                                if matches!(first.expr.ty, Ty::Slice(_) | Ty::MutSlice(_)) {
                                    self.is_local_backed_view(&first.expr)
                                } else {
                                    true
                                }
                            }
                        }
                    } else {
                        false
                    }
                }
                HirIntrinsic::SubSlice => args
                    .first()
                    .map(|a| self.is_local_backed_view(&a.expr))
                    .unwrap_or(false),
                _ => false,
            },
            TypedExprKind::Call { args, .. }
                if self.is_borrowing_ty(&expr.ty) =>
            {
                // Scoped return projection: if any borrow-carrying input argument is a local,
                // temporary, or `own` param (not a caller-borrowed parameter), then the returned
                // view/guard borrows local storage and cannot escape via `return`.
                args.iter().any(|a| self.arg_is_local_backed(a))
            }
            TypedExprKind::CallIndirect { args, .. }
                if self.is_borrowing_ty(&expr.ty) =>
            {
                // Conservatively treat CallIndirect returning a view/guard as local-backed
                // if any argument is local/temporary/own-param or local-backed.
                args.iter().any(|a| self.arg_is_local_backed(a))
            }
            TypedExprKind::EnumLit { fields, .. } if self.is_borrowing_ty(&expr.ty) => {
                fields.iter().any(|f| self.is_local_backed_view(f))
            }
            TypedExprKind::IfExpr {
                then_expr,
                else_expr,
                ..
            } => self.is_local_backed_view(then_expr) || self.is_local_backed_view(else_expr),
            TypedExprKind::Match { arms, .. } => {
                arms.iter().any(|a| self.is_local_backed_view(&a.body))
            }
            TypedExprKind::BlockExpr { block, tail }
            | TypedExprKind::TrustBlock {
                body: block, tail, ..
            } => {
                let tail_backed = tail
                    .as_deref()
                    .map(|t| self.is_local_backed_view(t))
                    .unwrap_or(false);
                if tail_backed {
                    return true;
                }
                if let Some(t) = tail {
                    let mut raw_roots = self.extract_borrowed_roots(t);
                    if raw_roots.is_empty() {
                        raw_roots = self.extract_local_roots_from_place_or_expr(t);
                    }
                    for r in raw_roots {
                        for st in &block.stmts {
                            if let TypedStmt::Let { local, init, .. } = st {
                                if *local == r && self.is_local_backed_view(init) {
                                    return true;
                                }
                            }
                        }
                    }
                }
                false
            }
            _ => false,
        }
    }

    fn arg_is_local_backed(&self, a: &TypedCallArg) -> bool {
        if self.is_local_backed_view(&a.expr) {
            return true;
        }
        let is_borrow_arg = a.param_mode == ParamMode::Inout
            || matches!(
                a.expr.ty,
                Ty::Slice(_)
                    | Ty::MutSlice(_)
                    | Ty::Array { .. }
                    | Ty::Struct(_)
                    | Ty::Tuple(_)
                    | Ty::Distinct(_)
                    | Ty::UnsafeCell(_)
                    | Ty::Atomic(_)
            );
        if !is_borrow_arg {
            return false;
        }
        match &a.expr.kind {
            TypedExprKind::Local(id) => !self.is_borrowed_param(*id),
            TypedExprKind::PlaceRead(p) => !self.is_borrowed_param(p.base),
            TypedExprKind::Move(inner) => match &inner.kind {
                TypedExprKind::Local(id) => !self.is_borrowed_param(*id),
                TypedExprKind::PlaceRead(p) => !self.is_borrowed_param(p.base),
                _ => true,
            },
            TypedExprKind::Static(_) | TypedExprKind::Const(_) | TypedExprKind::Str(_) => false,
            _ => true,
        }
    }

    fn format_ty_brief(&self, ty: &Ty) -> String {
        match ty {
            Ty::Prim(p) => p.name().to_string(),
            Ty::Atomic(a) => a.name().to_string(),
            Ty::UnsafeCell(inner) => format!("UnsafeCell[{}]", self.format_ty_brief(inner)),
            Ty::Slice(inner) => format!("Slice[{}]", self.format_ty_brief(inner)),
            Ty::MutSlice(inner) => format!("MutSlice[{}]", self.format_ty_brief(inner)),
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                self.program.get_type(*id).name().to_string()
            }
            Ty::Array { elem, len } => format!("[{}; {}]", self.format_ty_brief(elem), len),
            Ty::Tuple(elems) => {
                let parts: Vec<String> = elems.iter().map(|e| self.format_ty_brief(e)).collect();
                format!("({})", parts.join(", "))
            }
            Ty::Ptr { is_mut, elem } => {
                if *is_mut {
                    format!("*mut {}", self.format_ty_brief(elem))
                } else {
                    format!("*{}", self.format_ty_brief(elem))
                }
            }
            Ty::FnPtr { .. } => "fn(...)".to_string(),
            Ty::Never => "Never".to_string(),
        }
    }

    fn check_return_view_escape(&mut self, value: &TypedExpr, span: Span) {
        if self.is_local_backed_view(value) {
            let ty_desc = self.format_ty_brief(&value.ty);
            self.diags.push(
                Diagnostic::error(
                    "DL2005",
                    span,
                    format!(
                        "cannot return `{}` borrowing local stack storage or an `own` parameter",
                        ty_desc
                    ),
                )
                .with_help(
                    "only static data or views/guards derived from caller-borrowed (`in`/`inout`) parameters may be returned",
                ),
            );
        }
    }

    fn check_stmt(&mut self, stmt: &TypedStmt) {
        match stmt {
            TypedStmt::Let { local, init, span } => {
                // Extract borrowed roots BEFORE checking `init` so `var g2 = move g;` transfers `g`'s lock to `g2`.
                let borrowed_roots = self.extract_borrowed_roots(init);
                let is_local_backed = self.is_local_backed_view(init);
                let local_def = &self.fn_def.locals[local.0 as usize];
                let is_mut_dyn = self.program.is_dyn_interface_ty(&init.ty)
                    && (local_def.is_mut || local_def.is_inout_ptr);
                let lock_kind = if is_mut_dyn {
                    LockKind::MutBorrow
                } else {
                    self.lock_kind_for_ty(&init.ty)
                };

                self.check_expr(init);

                // Creating a mutable `var d = x as dyn Iface` requires `x` to be mutable!
                if is_mut_dyn {
                    for &root in &borrowed_roots {
                        let root_local = &self.fn_def.locals[root.0 as usize];
                        if !root_local.is_mut && !root_local.is_inout_ptr {
                            self.diags.push(
                                Diagnostic::error(
                                    "DL3003",
                                    *span,
                                    format!(
                                        "cannot create mutable `dyn Interface` view of immutable binding `{}`",
                                        root_local.name
                                    ),
                                )
                                .with_help(format!("declare `var {}` or bind `let` instead of `var`", root_local.name)),
                            );
                        }
                    }
                }

                if is_local_backed {
                    self.local_backed_views.insert(*local);
                }
                if !borrowed_roots.is_empty() {
                    if let Some(scope) = self.lock_scopes.last_mut() {
                        for root in borrowed_roots {
                            if root != *local {
                                scope.push(BorrowLock {
                                    root,
                                    alias: *local,
                                    kind: lock_kind,
                                    span: *span,
                                    consumed: false,
                                    used_before: false,
                                });
                            }
                        }
                    }
                }
            }
            TypedStmt::LetInout { local, place, span } => {
                self.check_place_indices(place);
                self.check_not_locked(place.base, AccessKind::Mut, *span);
                self.check_place_mutable(place, *span);
                if let Some(scope) = self.lock_scopes.last_mut() {
                    scope.push(BorrowLock {
                        root: place.base,
                        alias: *local,
                        kind: LockKind::LexicalInout,
                        span: *span,
                        consumed: false,
                        used_before: false,
                    });
                }
            }
            TypedStmt::Unpack { value, .. } | TypedStmt::LetTuple { value, .. } => {
                self.check_expr(value);
            }
            TypedStmt::Assign {
                place,
                value,
                span,
                ..
            } => {
                let is_local_backed = place.projections.is_empty() && self.is_local_backed_view(value);
                let borrowed_roots = if place.projections.is_empty() {
                    self.extract_borrowed_roots(value)
                } else {
                    Vec::new()
                };
                let lock_kind = self.lock_kind_for_ty(&value.ty);

                self.check_expr(value);
                if is_local_backed {
                    self.local_backed_views.insert(place.base);
                }
                self.check_place_indices(place);
                self.check_not_locked(place.base, AccessKind::Mut, *span);
                self.check_place_mutable(place, *span);
                self.used_in_stmt.insert(place.base);

                if !borrowed_roots.is_empty() {
                    if let Some(scope) = self.lock_scopes.last_mut() {
                        for root in borrowed_roots {
                            if root != place.base {
                                scope.push(BorrowLock {
                                    root,
                                    alias: place.base,
                                    kind: lock_kind,
                                    span: *span,
                                    consumed: false,
                                    used_before: false,
                                });
                            }
                        }
                    }
                }
            }
            TypedStmt::Expr(e) => {
                self.check_expr(e);
            }
            TypedStmt::Return { value, span, .. } => {
                if let Some(v) = value {
                    self.check_expr(v);
                    self.check_return_view_escape(v, *span);
                }
            }
            TypedStmt::Defer(inner, _) | TypedStmt::ErrDefer(inner, _) => {
                // Any local referenced by a defer/errdefer stays live until block exit!
                if let Some(def_set) = self.deferred_live_stack.last_mut() {
                    collect_locals_in_stmt(inner, def_set);
                }
                // Defer/ErrDefer run at block/error exit after local borrows end,
                // so check their internal call-site modes and mutability without
                // revoking or conflicting with outer locks at the declaration site.
                let saved = std::mem::take(&mut self.lock_scopes);
                self.check_stmt(inner);
                self.lock_scopes = saved;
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
                let mut loop_locals = HashSet::new();
                collect_locals_in_expr(cond, &mut loop_locals);
                collect_locals_in_block(body, &mut loop_locals);
                self.loop_live_stack
                    .push((self.lock_scopes.len(), loop_locals));
                self.check_expr(cond);
                self.check_block(body);
                self.loop_live_stack.pop();
            }
            TypedStmt::Loop { body, .. } => {
                let mut loop_locals = HashSet::new();
                collect_locals_in_block(body, &mut loop_locals);
                self.loop_live_stack
                    .push((self.lock_scopes.len(), loop_locals));
                self.check_block(body);
                self.loop_live_stack.pop();
            }
            TypedStmt::For {
                start, end, body, ..
            } => {
                self.check_expr(start);
                self.check_expr(end);
                let mut loop_locals = HashSet::new();
                collect_locals_in_block(body, &mut loop_locals);
                self.loop_live_stack
                    .push((self.lock_scopes.len(), loop_locals));
                self.check_block(body);
                self.loop_live_stack.pop();
            }
            TypedStmt::ForEach {
                var,
                iterable,
                iterable_place,
                body,
                span,
                ..
            } => {
                self.check_expr(iterable);
                let mut iter_roots = Vec::new();
                if let Some(p) = iterable_place {
                    let tr = self.roots_for_alias(p.base);
                    if !tr.is_empty() {
                        for r in tr {
                            if !iter_roots.contains(&r) {
                                iter_roots.push(r);
                            }
                        }
                    }
                    if !iter_roots.contains(&p.base) {
                        iter_roots.push(p.base);
                    }
                } else {
                    for r in self.extract_borrowed_roots(iterable) {
                        if !iter_roots.contains(&r) {
                            iter_roots.push(r);
                        }
                    }
                    for r in self.extract_local_roots_from_place_or_expr(iterable) {
                        if !iter_roots.contains(&r) {
                            iter_roots.push(r);
                        }
                    }
                }

                let mut loop_locals = HashSet::new();
                collect_locals_in_block(body, &mut loop_locals);
                // Keep `var` live throughout the loop body so the shared lock on `iter_roots`
                // prevents mutating the iterated slice/array anywhere inside the loop.
                loop_locals.insert(*var);
                self.lock_scopes.push(Vec::new());
                for root in iter_roots {
                    self.lock_scopes.last_mut().unwrap().push(BorrowLock {
                        root,
                        alias: *var,
                        kind: LockKind::SharedBorrow,
                        span: *span,
                        consumed: false,
                        used_before: false,
                    });
                }
                self.loop_live_stack
                    .push((self.lock_scopes.len(), loop_locals));
                self.check_block(body);
                self.loop_live_stack.pop();
                self.lock_scopes.pop();
            }
            TypedStmt::Break(_) | TypedStmt::Continue(_) => {}
            TypedStmt::Block(b)
            | TypedStmt::Trust { body: b, .. }
            | TypedStmt::LockScope { body: b, .. } => {
                self.check_block(b);
            }
            TypedStmt::StaticAssert { cond, .. } => {
                self.check_expr(cond);
            }
            TypedStmt::Asm {
                inputs, outputs, ..
            } => {
                for inp in inputs {
                    self.check_expr(inp);
                }
                for out in outputs {
                    self.check_place_indices(out);
                    self.check_not_locked(out.base, AccessKind::Mut, out.span);
                    self.check_place_mutable(out, out.span);
                    self.used_in_stmt.insert(out.base);
                }
            }
        }
    }

    fn check_expr(&mut self, expr: &TypedExpr) {
        match &expr.kind {
            TypedExprKind::Int(_)
            | TypedExprKind::Float(_)
            | TypedExprKind::Bool(_)
            | TypedExprKind::Char(_)
            | TypedExprKind::Str(_)
            | TypedExprKind::Unit
            | TypedExprKind::Const(_)
            | TypedExprKind::Static(_)
            | TypedExprKind::FnRef(_) => {}
            TypedExprKind::Local(id) => {
                self.check_not_locked(*id, AccessKind::Read, expr.span);
                self.used_in_stmt.insert(*id);
            }
            TypedExprKind::PlaceRead(place) => {
                self.check_place_indices(place);
                self.check_not_locked(place.base, AccessKind::Read, expr.span);
                self.used_in_stmt.insert(place.base);
            }
            TypedExprKind::Move(inner) => {
                match &inner.kind {
                    TypedExprKind::Local(id) => {
                        self.check_not_locked(*id, AccessKind::Move, expr.span);
                        self.used_in_stmt.insert(*id);
                        self.mark_alias_consumed(*id);
                    }
                    TypedExprKind::PlaceRead(place) => {
                        self.check_place_indices(place);
                        self.check_not_locked(place.base, AccessKind::Move, expr.span);
                        self.used_in_stmt.insert(place.base);
                        if place.projections.is_empty() {
                            self.mark_alias_consumed(place.base);
                        }
                    }
                    _ => self.check_expr(inner),
                }
            }
            TypedExprKind::Unary { expr: inner, .. } => {
                self.check_expr(inner);
            }
            TypedExprKind::Binary { lhs, rhs, .. } => {
                self.check_expr(lhs);
                self.check_expr(rhs);
            }
            TypedExprKind::Call { args, .. } | TypedExprKind::Intrinsic { args, .. } => {
                self.check_call_args(args);
            }
            TypedExprKind::CallIndirect { callee, args } => {
                self.check_expr(callee);
                self.check_call_args(args);
            }
            TypedExprKind::StructLit { fields, .. } => {
                for (_, f) in fields {
                    self.check_expr(f);
                }
            }
            TypedExprKind::DistinctWrap { inner, .. } => {
                self.check_expr(inner);
            }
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
            TypedExprKind::ArrayRepeat { value, .. } => {
                self.check_expr(value);
            }
            TypedExprKind::Cast { expr: inner, .. } => {
                self.check_expr(inner);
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
                let scrutinee_roots = self.extract_borrowed_roots(scrutinee);
                let scrutinee_local_backed = self.is_local_backed_view(scrutinee);
                self.check_expr(scrutinee);
                self.flush_stmt_uses();
                for arm in arms {
                    self.lock_scopes.push(Vec::new());
                    if !scrutinee_roots.is_empty() {
                        for &bl in &arm.bound_locals {
                            let bl_ty = &self.fn_def.locals[bl.0 as usize].ty;
                            if self.is_borrowing_ty(bl_ty) {
                                let lk = self.lock_kind_for_ty(bl_ty);
                                if scrutinee_local_backed {
                                    self.local_backed_views.insert(bl);
                                }
                                if let Some(scope) = self.lock_scopes.last_mut() {
                                    for &root in &scrutinee_roots {
                                        scope.push(BorrowLock {
                                            root,
                                            alias: bl,
                                            kind: lk,
                                            span: arm.span,
                                            consumed: false,
                                            used_before: false,
                                        });
                                    }
                                }
                            }
                        }
                    }
                    if let Some(g) = &arm.guard {
                        self.check_expr(g);
                    }
                    self.check_expr(&arm.body);
                    self.lock_scopes.pop();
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
            TypedExprKind::TrustBlock { body, tail, .. } => {
                self.check_block_with_tail(&body.stmts, tail.as_deref());
            }
            TypedExprKind::BlockExpr { block, tail } => {
                self.check_block_with_tail(&block.stmts, tail.as_deref());
            }
            TypedExprKind::ReturnExpr { value, .. } => {
                if let Some(v) = value {
                    self.check_expr(v);
                    self.check_return_view_escape(v, expr.span);
                }
            }
            TypedExprKind::BreakExpr | TypedExprKind::ContinueExpr => {}
        }
    }

    fn check_call_args(&mut self, args: &[TypedCallArg]) {
        let mut place_uses: Vec<(bool, bool, PlaceKey, Span)> = Vec::new();

        for arg in args {
            // 1. Check call-site mode annotations (DL3004), mutability (DL3003), and active locks (DL3002)
            match arg.param_mode {
                ParamMode::Inout => {
                    if !arg.is_receiver && arg.mode != CallArgMode::Inout {
                        self.diags.push(
                            Diagnostic::error(
                                "DL3004",
                                arg.span,
                                "missing `inout` at call site for `inout` parameter",
                            )
                            .with_help("prefix the argument with `inout`"),
                        );
                    }
                    if let Some(ref p) = arg.place {
                        self.check_not_locked(p.base, AccessKind::Mut, arg.span);
                        self.check_place_mutable(p, arg.span);
                    } else if let TypedExprKind::Local(id) = arg.expr.kind {
                        self.check_not_locked(id, AccessKind::Mut, arg.span);
                    }
                }
                ParamMode::Own => {
                    let is_non_copy = !self.program.type_kind(&arg.expr.ty).is_copy();
                    let is_place_expr = arg.place.is_some()
                        || matches!(
                            arg.expr.kind,
                            TypedExprKind::Local(_) | TypedExprKind::PlaceRead(_)
                        );
                    let has_move = arg.mode == CallArgMode::Move
                        || matches!(arg.expr.kind, TypedExprKind::Move(_));
                    if is_non_copy && is_place_expr && !has_move {
                        let help = if arg.is_receiver {
                            "wrap the receiver as `(move receiver).method(...)` to explicitly transfer ownership"
                        } else {
                            "prefix the argument with `move`"
                        };
                        self.diags.push(
                            Diagnostic::error(
                                "DL3004",
                                arg.span,
                                "missing `move` at call site for linear/affine `own` parameter",
                            )
                            .with_help(help),
                        );
                    }
                    if has_move || is_non_copy {
                        match &arg.expr.kind {
                            TypedExprKind::Local(id) => {
                                self.check_not_locked(*id, AccessKind::Move, arg.span);
                                self.mark_alias_consumed(*id);
                            }
                            TypedExprKind::PlaceRead(p) => {
                                self.check_not_locked(p.base, AccessKind::Move, arg.span);
                                if p.projections.is_empty() {
                                    self.mark_alias_consumed(p.base);
                                }
                            }
                            _ => {}
                        }
                    }
                }
                ParamMode::Read => {
                    if arg.mode == CallArgMode::Inout {
                        self.diags.error(
                            "DL3004",
                            arg.span,
                            "unexpected `inout` for read-only parameter",
                        );
                    }
                }
            }

            // 2. Recursively check the argument expression (and active lexical borrow locks)
            self.check_expr(&arg.expr);

            // 3. Collect place key for pairwise aliasing check
            let is_inout = arg.param_mode == ParamMode::Inout || arg.mode == CallArgMode::Inout;
            let is_read_by_val_copy = !is_inout
                && arg.param_mode == ParamMode::Read
                && arg.mode == CallArgMode::Read
                && is_by_value_copy_non_view(self.program, &arg.expr.ty);
            if let Some(ref p) = arg.place {
                place_uses.push((is_inout, is_read_by_val_copy, PlaceKey::from_place(p), arg.span));
            } else if let Some(key) = extract_expr_place_key(&arg.expr) {
                place_uses.push((is_inout, is_read_by_val_copy, key, arg.span));
            }
        }

        // 4. Pairwise call-site aliasing check (DL3002)
        for i in 0..place_uses.len() {
            for j in (i + 1)..place_uses.len() {
                let (inout_i, read_copy_i, ref key_i, _span_i) = place_uses[i];
                let (inout_j, read_copy_j, ref key_j, span_j) = place_uses[j];
                if (inout_i || inout_j) && key_i.overlaps(key_j) {
                    // Allow reading a by-value `Copy` non-view sub-projection (e.g. `self.method(self.field)`)
                    // alongside an `inout` parent: C23 evaluates by-value args before calling into `self`.
                    let safe_copy_field_read = (inout_i
                        && !inout_j
                        && read_copy_j
                        && key_j.steps.len() > key_i.steps.len())
                        || (inout_j
                            && !inout_i
                            && read_copy_i
                            && key_i.steps.len() > key_j.steps.len());
                    if safe_copy_field_read {
                        continue;
                    }
                    let name = &self.fn_def.locals[key_i.base.0 as usize].name;
                    self.diags.push(
                        Diagnostic::error(
                            "DL3002",
                            span_j,
                            format!(
                                "aliasing violation: overlapping `inout` and another access to `{}` in the same call",
                                name
                            ),
                        )
                        .with_help("pass disjoint variables or provably disjoint struct fields"),
                    );
                }
            }
        }
    }
}

fn collect_locals_in_place(place: &TypedPlace, out: &mut HashSet<LocalId>) {
    out.insert(place.base);
    for proj in &place.projections {
        if let TypedProjection::Index { index, .. } = proj {
            collect_locals_in_expr(index, out);
        }
    }
}

fn collect_locals_in_block(block: &TypedBlock, out: &mut HashSet<LocalId>) {
    for stmt in &block.stmts {
        collect_locals_in_stmt(stmt, out);
    }
}

fn collect_locals_in_stmt(stmt: &TypedStmt, out: &mut HashSet<LocalId>) {
    match stmt {
        TypedStmt::Let { init, .. } => collect_locals_in_expr(init, out),
        TypedStmt::LetInout { place, .. } => collect_locals_in_place(place, out),
        TypedStmt::Unpack { value, .. } | TypedStmt::LetTuple { value, .. } => {
            collect_locals_in_expr(value, out)
        }
        TypedStmt::Assign { place, value, .. } => {
            collect_locals_in_place(place, out);
            collect_locals_in_expr(value, out);
        }
        TypedStmt::Expr(e) => collect_locals_in_expr(e, out),
        TypedStmt::Return { value, .. } => {
            if let Some(v) = value {
                collect_locals_in_expr(v, out);
            }
        }
        TypedStmt::Defer(inner, _) | TypedStmt::ErrDefer(inner, _) => {
            collect_locals_in_stmt(inner, out);
        }
        TypedStmt::If {
            cond,
            then_block,
            else_block,
            ..
        } => {
            collect_locals_in_expr(cond, out);
            collect_locals_in_block(then_block, out);
            if let Some(eb) = else_block {
                collect_locals_in_block(eb, out);
            }
        }
        TypedStmt::While { cond, body, .. } => {
            collect_locals_in_expr(cond, out);
            collect_locals_in_block(body, out);
        }
        TypedStmt::Loop { body, .. } => collect_locals_in_block(body, out),
        TypedStmt::For {
            start, end, body, ..
        } => {
            collect_locals_in_expr(start, out);
            collect_locals_in_expr(end, out);
            collect_locals_in_block(body, out);
        }
        TypedStmt::ForEach { iterable, body, .. } => {
            collect_locals_in_expr(iterable, out);
            collect_locals_in_block(body, out);
        }
        TypedStmt::Break(_) | TypedStmt::Continue(_) => {}
        TypedStmt::Block(b)
        | TypedStmt::Trust { body: b, .. }
        | TypedStmt::LockScope { body: b, .. } => collect_locals_in_block(b, out),
        TypedStmt::StaticAssert { cond, .. } => collect_locals_in_expr(cond, out),
        TypedStmt::Asm {
            inputs, outputs, ..
        } => {
            for inp in inputs {
                collect_locals_in_expr(inp, out);
            }
            for o in outputs {
                collect_locals_in_place(o, out);
            }
        }
    }
}

fn collect_locals_in_expr(expr: &TypedExpr, out: &mut HashSet<LocalId>) {
    match &expr.kind {
        TypedExprKind::Int(_)
        | TypedExprKind::Float(_)
        | TypedExprKind::Bool(_)
        | TypedExprKind::Char(_)
        | TypedExprKind::Str(_)
        | TypedExprKind::Unit
        | TypedExprKind::Const(_)
        | TypedExprKind::Static(_)
        | TypedExprKind::FnRef(_)
        | TypedExprKind::BreakExpr
        | TypedExprKind::ContinueExpr => {}
        TypedExprKind::Local(id) => {
            out.insert(*id);
        }
        TypedExprKind::PlaceRead(p) => collect_locals_in_place(p, out),
        TypedExprKind::Move(inner)
        | TypedExprKind::Unary { expr: inner, .. }
        | TypedExprKind::DistinctWrap { inner, .. }
        | TypedExprKind::ArrayRepeat { value: inner, .. }
        | TypedExprKind::Cast { expr: inner, .. } => collect_locals_in_expr(inner, out),
        TypedExprKind::Binary { lhs, rhs, .. } => {
            collect_locals_in_expr(lhs, out);
            collect_locals_in_expr(rhs, out);
        }
        TypedExprKind::Call { args, .. } | TypedExprKind::Intrinsic { args, .. } => {
            for a in args {
                collect_locals_in_expr(&a.expr, out);
                if let Some(ref p) = a.place {
                    collect_locals_in_place(p, out);
                }
            }
        }
        TypedExprKind::CallIndirect { callee, args } => {
            collect_locals_in_expr(callee, out);
            for a in args {
                collect_locals_in_expr(&a.expr, out);
                if let Some(ref p) = a.place {
                    collect_locals_in_place(p, out);
                }
            }
        }
        TypedExprKind::StructLit { fields, .. } => {
            for (_, f) in fields {
                collect_locals_in_expr(f, out);
            }
        }
        TypedExprKind::EnumLit { fields, .. } => {
            for f in fields {
                collect_locals_in_expr(f, out);
            }
        }
        TypedExprKind::ArrayLit(elems) | TypedExprKind::TupleLit(elems) => {
            for e in elems {
                collect_locals_in_expr(e, out);
            }
        }
        TypedExprKind::Try {
            expr: inner,
            else_handler,
            ..
        } => {
            collect_locals_in_expr(inner, out);
            if let Some((_, h)) = else_handler {
                collect_locals_in_expr(h, out);
            }
        }
        TypedExprKind::Match { scrutinee, arms } => {
            collect_locals_in_expr(scrutinee, out);
            for arm in arms {
                if let Some(g) = &arm.guard {
                    collect_locals_in_expr(g, out);
                }
                collect_locals_in_expr(&arm.body, out);
            }
        }
        TypedExprKind::IfExpr {
            cond,
            then_expr,
            else_expr,
        } => {
            collect_locals_in_expr(cond, out);
            collect_locals_in_expr(then_expr, out);
            collect_locals_in_expr(else_expr, out);
        }
        TypedExprKind::TrustBlock { body, tail, .. }
        | TypedExprKind::BlockExpr { block: body, tail } => {
            collect_locals_in_block(body, out);
            if let Some(t) = tail {
                collect_locals_in_expr(t, out);
            }
        }
        TypedExprKind::ReturnExpr { value, .. } => {
            if let Some(v) = value {
                collect_locals_in_expr(v, out);
            }
        }
    }
}

fn is_by_value_copy_non_view(program: &HirProgram, ty: &Ty) -> bool {
    match ty {
        Ty::Prim(_) | Ty::Ptr { .. } | Ty::FnPtr { .. } | Ty::Bitfield(_) => true,
        Ty::Distinct(id) => match program.get_type(*id) {
            HirTypeDef::Distinct(d) => is_by_value_copy_non_view(program, &d.underlying),
            _ => false,
        },
        Ty::Enum(id) => {
            if !program.type_kind(ty).is_copy() {
                return false;
            }
            match program.get_type(*id) {
                HirTypeDef::Enum(e) => e.variants.iter().all(|v| {
                    v.fields
                        .iter()
                        .all(|f| is_by_value_copy_non_view(program, f))
                }),
                _ => false,
            }
        }
        Ty::Struct(_)
        | Ty::Tuple(_)
        | Ty::Array { .. }
        | Ty::Slice(_)
        | Ty::MutSlice(_)
        | Ty::Atomic(_)
        | Ty::UnsafeCell(_)
        | Ty::Never => false,
    }
}

fn extract_expr_place_key(expr: &TypedExpr) -> Option<PlaceKey> {
    match &expr.kind {
        TypedExprKind::Local(id) => Some(PlaceKey::from_local(*id)),
        TypedExprKind::PlaceRead(p) => Some(PlaceKey::from_place(p)),
        TypedExprKind::Move(inner) => extract_expr_place_key(inner),
        _ => None,
    }
}
