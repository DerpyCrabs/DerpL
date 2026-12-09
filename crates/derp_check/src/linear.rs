use derp_ast::{AssignOp, CallArgMode, ParamMode};
use derp_diag::{DiagBag, Diagnostic, Span};
use derp_hir::*;

use crate::typed::*;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum VarState {
    Uninitialized,
    Live,
    LiveDeferred(usize),
    LiveWithErrDefer(usize),
    Moved(Span),
}

#[derive(Clone, Debug)]
struct DeferEntry {
    id: usize,
    is_err: bool,
    stmt: HirStmt,
    captured_linear: Vec<LocalId>,
}

#[derive(Clone, Debug)]
struct ScopeFrame {
    locals: Vec<LocalId>,
    is_loop: bool,
    defers: Vec<DeferEntry>,
}

pub fn check_and_lower_linear(
    program: &HirProgram,
    fn_id: FnId,
    body: &TypedBlock,
    diags: &mut DiagBag,
) -> HirBlock {
    let fn_def = program.get_fn(fn_id);
    let num_locals = fn_def.locals.len();

    let mut states = vec![VarState::Uninitialized; num_locals];
    let mut is_owned_linear = vec![false; num_locals];
    let mut is_borrowed_param = vec![false; num_locals];
    let mut decl_scope = vec![0usize; num_locals];

    let mut root_locals = Vec::new();
    for p in &fn_def.params {
        let idx = p.local.0 as usize;
        states[idx] = VarState::Live;
        decl_scope[idx] = 0;
        if p.mode == ParamMode::Own {
            if program.type_kind(&p.ty).is_linear() {
                is_owned_linear[idx] = true;
            }
            root_locals.push(p.local);
        } else {
            is_borrowed_param[idx] = true;
        }
    }

    let mut ctx = LinearCtx {
        program,
        fn_def,
        diags,
        states,
        is_owned_linear,
        is_borrowed_param,
        decl_scope,
        scopes: vec![ScopeFrame {
            locals: root_locals,
            is_loop: false,
            defers: Vec::new(),
        }],
        next_defer_id: 0,
        diverged: false,
        break_states: Vec::new(),
    };

    let hir_body = ctx.lower_block(body, false);

    // If function can fall off the end (unit return), check root params were consumed.
    if !ctx.diverged {
        let root_locals = ctx.scopes[0].locals.clone();
        for local in root_locals {
            if ctx.is_owned_linear[local.0 as usize]
                && !matches!(ctx.states[local.0 as usize], VarState::Moved(_))
            {
                let ldef = &ctx.fn_def.locals[local.0 as usize];
                ctx.diags.push(
                    Diagnostic::error(
                        "DL3101",
                        ldef.span,
                        format!("unconsumed linear parameter `{}` at function exit", ldef.name),
                    )
                    .with_help("move this linear value into a consuming function or return it"),
                );
            }
        }
    }

    hir_body
}

struct LinearCtx<'a> {
    program: &'a HirProgram,
    fn_def: &'a HirFnDef,
    diags: &'a mut DiagBag,
    states: Vec<VarState>,
    is_owned_linear: Vec<bool>,
    is_borrowed_param: Vec<bool>,
    decl_scope: Vec<usize>,
    scopes: Vec<ScopeFrame>,
    next_defer_id: usize,
    diverged: bool,
    /// Stack of break target states for enclosing loops.
    break_states: Vec<Vec<(Vec<VarState>, Span)>>,
}

impl<'a> LinearCtx<'a> {
    fn local_is_linear(&self, id: LocalId) -> bool {
        let ty = &self.fn_def.locals[id.0 as usize].ty;
        self.program.type_kind(ty).is_linear()
    }

    fn local_is_copy(&self, id: LocalId) -> bool {
        let ty = &self.fn_def.locals[id.0 as usize].ty;
        self.program.type_kind(ty).is_copy()
    }

    fn declare_local(&mut self, id: LocalId, is_inout_alias: bool) {
        let idx = id.0 as usize;
        self.states[idx] = VarState::Live;
        let depth = self.scopes.len() - 1;
        self.decl_scope[idx] = depth;
        if !is_inout_alias && self.local_is_linear(id) {
            self.is_owned_linear[idx] = true;
        }
        if is_inout_alias {
            self.is_borrowed_param[idx] = true;
        }
        self.scopes[depth].locals.push(id);
    }

    fn use_read(&mut self, id: LocalId, span: Span) {
        if let VarState::Moved(_) = self.states[id.0 as usize] {
            let name = &self.fn_def.locals[id.0 as usize].name;
            self.diags.error(
                "DL3001",
                span,
                format!("use of moved value `{}`", name),
            );
        }
    }

    fn use_move(&mut self, id: LocalId, span: Span) {
        if self.local_is_copy(id) {
            self.use_read(id, span);
            return;
        }
        let idx = id.0 as usize;
        let name = self.fn_def.locals[idx].name.clone();
        if self.is_borrowed_param[idx] {
            self.diags.error(
                "DL3102",
                span,
                format!("cannot move out of borrowed binding `{}`", name),
            );
            return;
        }
        match self.states[idx] {
            VarState::Live | VarState::LiveWithErrDefer(_) => {
                // Moving a LiveWithErrDefer variable statically disarms its errdefer!
                self.states[idx] = VarState::Moved(span);
            }
            VarState::LiveDeferred(_) => {
                self.diags.push(
                    Diagnostic::error(
                        "DL3102",
                        span,
                        format!(
                            "cannot move linear value `{}` because it is reserved by `defer`",
                            name
                        ),
                    )
                    .with_help("use `errdefer` if the value is meant to be moved on the normal path"),
                );
            }
            VarState::Moved(_) => {
                if self.local_is_linear(id) {
                    self.diags.error(
                        "DL3102",
                        span,
                        format!("double-move of linear value `{}`", name),
                    );
                } else {
                    self.diags.error(
                        "DL3001",
                        span,
                        format!("use of moved value `{}`", name),
                    );
                }
            }
            VarState::Uninitialized => {
                self.states[idx] = VarState::Moved(span);
            }
        }
    }

    fn is_errdefer_armed(&self, entry: &DeferEntry, states: &[VarState]) -> bool {
        if !entry.is_err {
            return true;
        }
        if entry.captured_linear.is_empty() {
            return true;
        }
        entry
            .captured_linear
            .iter()
            .all(|v| states[v.0 as usize] == VarState::LiveWithErrDefer(entry.id))
    }

    fn collect_cleanups_from_scope(
        &self,
        from_scope_idx: usize,
        include_errdefers: bool,
        sim_states: &mut [VarState],
    ) -> Vec<HirStmt> {
        let mut cleanups = Vec::new();
        for scope in self.scopes[from_scope_idx..].iter().rev() {
            for entry in scope.defers.iter().rev() {
                if entry.is_err {
                    if include_errdefers && self.is_errdefer_armed(entry, sim_states) {
                        for &v in &entry.captured_linear {
                            sim_states[v.0 as usize] = VarState::Moved(Span::default());
                        }
                        cleanups.push(entry.stmt.clone());
                    }
                } else {
                    for &v in &entry.captured_linear {
                        sim_states[v.0 as usize] = VarState::Moved(Span::default());
                    }
                    cleanups.push(entry.stmt.clone());
                }
            }
        }
        cleanups
    }

    fn check_scopes_consumed(&mut self, from_scope_idx: usize, sim_states: &[VarState], exit_span: Span) {
        let mut unconsumed = Vec::new();
        for scope in &self.scopes[from_scope_idx..] {
            for &local in &scope.locals {
                let idx = local.0 as usize;
                if self.is_owned_linear[idx] && !matches!(sim_states[idx], VarState::Moved(_)) {
                    unconsumed.push(local);
                }
            }
        }
        for local in unconsumed {
            let ldef = &self.fn_def.locals[local.0 as usize];
            self.diags.push(
                Diagnostic::error(
                    "DL3101",
                    exit_span,
                    format!("unconsumed linear value `{}` on scope/function exit", ldef.name),
                )
                .with_help("consume it via `move`, attach `defer`/`errdefer`, or return it"),
            );
        }
    }

    fn lower_block(&mut self, block: &TypedBlock, is_loop: bool) -> HirBlock {
        let scope_idx = self.scopes.len();
        self.scopes.push(ScopeFrame {
            locals: Vec::new(),
            is_loop,
            defers: Vec::new(),
        });

        let mut hir_stmts = Vec::new();
        for stmt in &block.stmts {
            if self.diverged {
                // Dead code after return/break/continue: skip typestate errors.
                continue;
            }
            if let TypedStmt::Unpack {
                temp_local,
                bindings,
                value,
                span,
            } = stmt
            {
                let hir_val = self.lower_expr(value, true);
                // Do not mark temp_local as an owned linear variable to check at scope exit,
                // because unpacking immediately consumes it into its fields below.
                hir_stmts.push(HirStmt::Let {
                    local: *temp_local,
                    init: hir_val,
                    span: *span,
                });
                for (field_idx, field_name, maybe_local, fty, bspan) in bindings {
                    if let Some(local) = maybe_local {
                        self.declare_local(*local, false);
                        hir_stmts.push(HirStmt::Let {
                            local: *local,
                            init: HirExpr {
                                kind: HirExprKind::PlaceRead(HirPlace {
                                    base: *temp_local,
                                    projections: vec![HirProjection::Field {
                                        index: *field_idx,
                                        name: field_name.clone(),
                                        ty: fty.clone(),
                                    }],
                                    ty: fty.clone(),
                                    span: *bspan,
                                }),
                                ty: fty.clone(),
                                span: *bspan,
                            },
                            span: *bspan,
                        });
                    }
                }
                continue;
            }
            if let TypedStmt::LetTuple {
                temp_local,
                bindings,
                value,
                span,
            } = stmt
            {
                let hir_val = self.lower_expr(value, true);
                hir_stmts.push(HirStmt::Let {
                    local: *temp_local,
                    init: hir_val,
                    span: *span,
                });
                for (elem_idx, maybe_local, ety, bspan) in bindings {
                    if let Some(local) = maybe_local {
                        self.declare_local(*local, false);
                        hir_stmts.push(HirStmt::Let {
                            local: *local,
                            init: HirExpr {
                                kind: HirExprKind::PlaceRead(HirPlace {
                                    base: *temp_local,
                                    projections: vec![HirProjection::TupleField {
                                        index: *elem_idx,
                                        ty: ety.clone(),
                                    }],
                                    ty: ety.clone(),
                                    span: *bspan,
                                }),
                                ty: ety.clone(),
                                span: *bspan,
                            },
                            span: *bspan,
                        });
                    }
                }
                continue;
            }
            if let Some(hs) = self.lower_stmt(stmt) {
                hir_stmts.push(hs);
            }
        }

        let exit_cleanup = if !self.diverged {
            let mut sim_states = self.states.clone();
            let cleanups = self.collect_cleanups_from_scope(scope_idx, false, &mut sim_states);
            self.check_scopes_consumed(scope_idx, &sim_states, block.span);
            self.states = sim_states;
            cleanups
        } else {
            Vec::new()
        };

        self.scopes.pop();
        HirBlock {
            stmts: hir_stmts,
            exit_cleanup,
            span: block.span,
        }
    }

    fn lower_stmt(&mut self, stmt: &TypedStmt) -> Option<HirStmt> {
        match stmt {
            TypedStmt::Let { local, init, span } => {
                let hir_init = self.lower_expr(init, true);
                self.declare_local(*local, false);
                Some(HirStmt::Let {
                    local: *local,
                    init: hir_init,
                    span: *span,
                })
            }
            TypedStmt::LetInout { local, place, span } => {
                let hir_place = self.lower_place(place);
                self.declare_local(*local, true);
                Some(HirStmt::LetInout {
                    local: *local,
                    place: hir_place,
                    span: *span,
                })
            }
            TypedStmt::Unpack {
                temp_local,
                bindings,
                value,
                span,
            } => {
                let hir_val = self.lower_expr(value, true);
                let mut stmts = vec![HirStmt::Let {
                    local: *temp_local,
                    init: hir_val,
                    span: *span,
                }];
                for (field_idx, field_name, maybe_local, fty, bspan) in bindings {
                    if let Some(local) = maybe_local {
                        self.declare_local(*local, false);
                        stmts.push(HirStmt::Let {
                            local: *local,
                            init: HirExpr {
                                kind: HirExprKind::PlaceRead(HirPlace {
                                    base: *temp_local,
                                    projections: vec![HirProjection::Field {
                                        index: *field_idx,
                                        name: field_name.clone(),
                                        ty: fty.clone(),
                                    }],
                                    ty: fty.clone(),
                                    span: *bspan,
                                }),
                                ty: fty.clone(),
                                span: *bspan,
                            },
                            span: *bspan,
                        });
                    }
                }
                Some(HirStmt::Block(HirBlock {
                    stmts,
                    exit_cleanup: Vec::new(),
                    span: *span,
                }))
            }
            TypedStmt::LetTuple {
                temp_local,
                bindings,
                value,
                span,
            } => {
                let hir_val = self.lower_expr(value, true);
                let mut stmts = vec![HirStmt::Let {
                    local: *temp_local,
                    init: hir_val,
                    span: *span,
                }];
                for (elem_idx, maybe_local, ety, bspan) in bindings {
                    if let Some(local) = maybe_local {
                        self.declare_local(*local, false);
                        stmts.push(HirStmt::Let {
                            local: *local,
                            init: HirExpr {
                                kind: HirExprKind::PlaceRead(HirPlace {
                                    base: *temp_local,
                                    projections: vec![HirProjection::TupleField {
                                        index: *elem_idx,
                                        ty: ety.clone(),
                                    }],
                                    ty: ety.clone(),
                                    span: *bspan,
                                }),
                                ty: ety.clone(),
                                span: *bspan,
                            },
                            span: *bspan,
                        });
                    }
                }
                Some(HirStmt::Block(HirBlock {
                    stmts,
                    exit_cleanup: Vec::new(),
                    span: *span,
                }))
            }
            TypedStmt::Assign {
                place,
                op,
                value,
                span,
            } => {
                let hir_val = self.lower_expr(value, true);
                if place.projections.is_empty() && *op == AssignOp::Assign {
                    let idx = place.base.0 as usize;
                    if self.is_owned_linear[idx]
                        && !matches!(
                            self.states[idx],
                            VarState::Moved(_) | VarState::Uninitialized
                        )
                    {
                        let name = &self.fn_def.locals[idx].name;
                        self.diags.push(
                            Diagnostic::error(
                                "DL3102",
                                *span,
                                format!("cannot overwrite live linear variable `{}`", name),
                            )
                            .with_help("consume the previous value with `move` before reassigning"),
                        );
                    }
                    self.states[idx] = VarState::Live;
                } else {
                    self.use_read(place.base, *span);
                    if self.program.type_kind(&place.ty).is_linear() {
                        self.diags.error(
                            "DL3102",
                            *span,
                            "cannot overwrite live linear field",
                        );
                    }
                }
                let hir_place = self.lower_place_no_base_check(place);
                Some(HirStmt::Assign {
                    place: hir_place,
                    op: *op,
                    value: hir_val,
                    span: *span,
                })
            }
            TypedStmt::Expr(e) => {
                let consumed = !self.program.type_kind(&e.ty).is_copy();
                let he = self.lower_expr(e, consumed);
                // If an expression produces a linear value and discards it as a statement!
                if self.program.type_kind(&e.ty).is_linear() && e.ty != Ty::Never {
                    self.diags.push(
                        Diagnostic::error(
                            "DL3101",
                            e.span,
                            "discarded linear expression value",
                        )
                        .with_help("bind the linear value to a variable and consume it"),
                    );
                }
                if e.ty == Ty::Never {
                    self.diverged = true;
                }
                Some(HirStmt::Expr(he))
            }
            TypedStmt::Return {
                value,
                is_err_return,
                span,
            } => {
                let hir_val = value.as_ref().map(|v| self.lower_expr(v, true));
                let mut sim_states = self.states.clone();
                let cleanup =
                    self.collect_cleanups_from_scope(0, *is_err_return, &mut sim_states);
                self.check_scopes_consumed(0, &sim_states, *span);
                self.diverged = true;
                Some(HirStmt::Return {
                    value: hir_val,
                    cleanup,
                    span: *span,
                })
            }
            TypedStmt::Defer(inner, span) => {
                self.register_defer(inner, false, *span);
                None
            }
            TypedStmt::ErrDefer(inner, span) => {
                self.register_defer(inner, true, *span);
                None
            }
            TypedStmt::If {
                cond,
                then_block,
                else_block,
                span,
            } => {
                let hir_cond = self.lower_expr(cond, false);
                let pre_states = self.states.clone();

                let hir_then = self.lower_block(then_block, false);
                let then_diverged = self.diverged;
                let then_states = self.states.clone();

                self.states = pre_states.clone();
                self.diverged = false;

                let (hir_else, else_diverged, else_states) = if let Some(eb) = else_block {
                    let hb = self.lower_block(eb, false);
                    (Some(hb), self.diverged, self.states.clone())
                } else {
                    (None, false, pre_states)
                };

                match (then_diverged, else_diverged) {
                    (true, true) => {
                        self.diverged = true;
                    }
                    (true, false) => {
                        self.diverged = false;
                        self.states = else_states;
                    }
                    (false, true) => {
                        self.diverged = false;
                        self.states = then_states;
                    }
                    (false, false) => {
                        self.diverged = false;
                        self.check_branch_consistency(&then_states, &else_states, *span);
                        self.states = then_states;
                    }
                }

                Some(HirStmt::If {
                    cond: hir_cond,
                    then_block: hir_then,
                    else_block: hir_else,
                    span: *span,
                })
            }
            TypedStmt::While { cond, body, span } => {
                let hir_cond = self.lower_expr(cond, false);
                let pre_states = self.states.clone();
                self.break_states.push(Vec::new());
                let hir_body = self.lower_block(body, true);
                let breaks = self.break_states.pop().unwrap_or_default();

                if !self.diverged {
                    let post = self.states.clone();
                    self.check_loop_invariance(&pre_states, &post, *span);
                }
                for (bstate, bspan) in &breaks {
                    self.check_branch_consistency(&pre_states, bstate, *bspan);
                }
                self.states = pre_states;
                self.diverged = false;

                Some(HirStmt::While {
                    cond: hir_cond,
                    body: hir_body,
                    span: *span,
                })
            }
            TypedStmt::Loop { body, span } => {
                let pre_states = self.states.clone();
                self.break_states.push(Vec::new());
                let hir_body = self.lower_block(body, true);
                let breaks = self.break_states.pop().unwrap_or_default();

                if !self.diverged {
                    let post = self.states.clone();
                    self.check_loop_invariance(&pre_states, &post, *span);
                }
                if breaks.is_empty() {
                    self.diverged = true;
                } else {
                    let first = breaks[0].0.clone();
                    for (bstate, bspan) in breaks.iter().skip(1) {
                        self.check_branch_consistency(&first, bstate, *bspan);
                    }
                    self.states = first;
                    self.diverged = false;
                }

                Some(HirStmt::Loop {
                    body: hir_body,
                    span: *span,
                })
            }
            TypedStmt::For {
                var,
                start,
                end,
                inclusive,
                body,
                span,
            } => {
                let hir_start = self.lower_expr(start, false);
                let hir_end = self.lower_expr(end, false);
                self.declare_local(*var, false);
                let pre_states = self.states.clone();
                self.break_states.push(Vec::new());
                let hir_body = self.lower_block(body, true);
                let breaks = self.break_states.pop().unwrap_or_default();

                if !self.diverged {
                    let post = self.states.clone();
                    self.check_loop_invariance(&pre_states, &post, *span);
                }
                for (bstate, bspan) in &breaks {
                    self.check_branch_consistency(&pre_states, bstate, *bspan);
                }
                self.states = pre_states;
                self.diverged = false;

                Some(HirStmt::For {
                    var: *var,
                    start: hir_start,
                    end: hir_end,
                    inclusive: *inclusive,
                    body: hir_body,
                    span: *span,
                })
            }
            TypedStmt::ForEach {
                index_var,
                var,
                iterable,
                body,
                span,
                ..
            } => {
                let hir_iter = self.lower_expr(iterable, false);
                if let Some(iv) = index_var {
                    self.declare_local(*iv, false);
                }
                self.declare_local(*var, false);
                let pre_states = self.states.clone();
                self.break_states.push(Vec::new());
                let hir_body = self.lower_block(body, true);
                let breaks = self.break_states.pop().unwrap_or_default();

                if !self.diverged {
                    let post = self.states.clone();
                    self.check_loop_invariance(&pre_states, &post, *span);
                }
                for (bstate, bspan) in &breaks {
                    self.check_branch_consistency(&pre_states, bstate, *bspan);
                }
                self.states = pre_states;
                self.diverged = false;

                Some(HirStmt::ForEach {
                    index_var: *index_var,
                    var: *var,
                    iterable: hir_iter,
                    body: hir_body,
                    span: *span,
                })
            }
            TypedStmt::Break(span) => {
                let loop_scope = self
                    .scopes
                    .iter()
                    .rposition(|s| s.is_loop)
                    .unwrap_or(self.scopes.len() - 1);
                let mut sim_states = self.states.clone();
                let cleanup = self.collect_cleanups_from_scope(loop_scope, false, &mut sim_states);
                self.check_scopes_consumed(loop_scope, &sim_states, *span);
                if let Some(bs) = self.break_states.last_mut() {
                    bs.push((sim_states, *span));
                }
                self.diverged = true;
                Some(HirStmt::Break {
                    cleanup,
                    span: *span,
                })
            }
            TypedStmt::Continue(span) => {
                let loop_scope = self
                    .scopes
                    .iter()
                    .rposition(|s| s.is_loop)
                    .unwrap_or(self.scopes.len() - 1);
                let mut sim_states = self.states.clone();
                let cleanup = self.collect_cleanups_from_scope(loop_scope, false, &mut sim_states);
                self.check_scopes_consumed(loop_scope, &sim_states, *span);
                self.diverged = true;
                Some(HirStmt::Continue {
                    cleanup,
                    span: *span,
                })
            }
            TypedStmt::Block(b)
            | TypedStmt::Trust { body: b, .. }
            | TypedStmt::LockScope { body: b, .. } => {
                Some(HirStmt::Block(self.lower_block(b, false)))
            }
            TypedStmt::StaticAssert { cond, msg, span } => Some(HirStmt::StaticAssert {
                cond: self.lower_expr(cond, false),
                msg: msg.clone(),
                span: *span,
            }),
            TypedStmt::Asm {
                template,
                inputs,
                outputs,
                clobbers,
                span,
            } => {
                let hir_inputs = inputs.iter().map(|e| self.lower_expr(e, false)).collect();
                let hir_outputs = outputs.iter().map(|p| self.lower_place(p)).collect();
                Some(HirStmt::Asm {
                    template: template.clone(),
                    inputs: hir_inputs,
                    outputs: hir_outputs,
                    clobbers: clobbers.clone(),
                    span: *span,
                })
            }
        }
    }

    fn register_defer(&mut self, inner: &TypedStmt, is_err: bool, span: Span) {
        let defer_id = self.next_defer_id;
        self.next_defer_id += 1;

        let saved_states = self.states.clone();
        let saved_diverged = self.diverged;

        let hir_inner = self
            .lower_stmt(inner)
            .unwrap_or_else(|| HirStmt::Block(HirBlock {
                stmts: Vec::new(),
                exit_cleanup: Vec::new(),
                span,
            }));

        let after_states = self.states.clone();
        self.states = saved_states;
        self.diverged = saved_diverged;

        // Detect which linear variables were moved by this defer/errdefer.
        let mut captured_linear = Vec::new();
        let cur_depth = self.scopes.len() - 1;
        for idx in 0..self.states.len() {
            if !self.is_owned_linear[idx] {
                continue;
            }
            let was_moved_here = !matches!(self.states[idx], VarState::Moved(_))
                && matches!(after_states[idx], VarState::Moved(_));
            if was_moved_here {
                let local_id = LocalId(idx as u32);
                let var_decl_depth = self.decl_scope[idx];

                // Loop-crossing check for errdefer (DL3104)
                if is_err {
                    let crosses_loop = (var_decl_depth + 1..=cur_depth)
                        .any(|d| self.scopes[d].is_loop);
                    if crosses_loop {
                        let name = &self.fn_def.locals[idx].name;
                        self.diags.push(
                            Diagnostic::error(
                                "DL3104",
                                span,
                                format!(
                                    "`errdefer` inside a loop cannot capture outer linear variable `{}`",
                                    name
                                ),
                            )
                            .with_help("declare the `errdefer` in the same scope where the linear variable is declared"),
                        );
                        continue;
                    }
                }

                match self.states[idx] {
                    VarState::Live => {
                        self.states[idx] = if is_err {
                            VarState::LiveWithErrDefer(defer_id)
                        } else {
                            VarState::LiveDeferred(defer_id)
                        };
                        captured_linear.push(local_id);
                    }
                    VarState::LiveDeferred(_) | VarState::LiveWithErrDefer(_) => {
                        let name = &self.fn_def.locals[idx].name;
                        self.diags.error(
                            "DL3102",
                            span,
                            format!(
                                "linear variable `{}` already has an attached `defer` or `errdefer`",
                                name
                            ),
                        );
                    }
                    _ => {}
                }
            }
        }

        if let Some(scope) = self.scopes.last_mut() {
            scope.defers.push(DeferEntry {
                id: defer_id,
                is_err,
                stmt: hir_inner,
                captured_linear,
            });
        }
    }

    fn check_branch_consistency(&mut self, a: &[VarState], b: &[VarState], span: Span) {
        for idx in 0..a.len().min(b.len()) {
            if !self.is_owned_linear[idx] {
                continue;
            }
            if matches!(a[idx], VarState::Uninitialized)
                || matches!(b[idx], VarState::Uninitialized)
            {
                continue;
            }
            let a_moved = matches!(a[idx], VarState::Moved(_));
            let b_moved = matches!(b[idx], VarState::Moved(_));
            if a_moved != b_moved || (a[idx] != b[idx] && !(a_moved && b_moved)) {
                let name = &self.fn_def.locals[idx].name;
                self.diags.push(
                    Diagnostic::error(
                        "DL3103",
                        span,
                        format!(
                            "inconsistent linearity across branches for linear variable `{}`",
                            name
                        ),
                    )
                    .with_help("consume the linear variable on either all branches or none"),
                );
            }
        }
    }

    fn check_loop_invariance(&mut self, pre: &[VarState], post: &[VarState], span: Span) {
        for idx in 0..pre.len().min(post.len()) {
            if !self.is_owned_linear[idx] {
                continue;
            }
            if matches!(pre[idx], VarState::Uninitialized) {
                continue;
            }
            let pre_moved = matches!(pre[idx], VarState::Moved(_));
            let post_moved = matches!(post[idx], VarState::Moved(_));
            if pre_moved != post_moved {
                let name = &self.fn_def.locals[idx].name;
                self.diags.error(
                    "DL3103",
                    span,
                    format!(
                        "loop body inconsistently consumes outer linear variable `{}`",
                        name
                    ),
                );
            }
        }
    }

    fn lower_place(&mut self, place: &TypedPlace) -> HirPlace {
        self.use_read(place.base, place.span);
        self.lower_place_no_base_check(place)
    }

    fn lower_place_no_base_check(&mut self, place: &TypedPlace) -> HirPlace {
        let mut projs = Vec::with_capacity(place.projections.len());
        for p in &place.projections {
            match p {
                TypedProjection::Field { index, name, ty } => projs.push(HirProjection::Field {
                    index: *index,
                    name: name.clone(),
                    ty: ty.clone(),
                }),
                TypedProjection::TupleField { index, ty } => {
                    projs.push(HirProjection::TupleField {
                        index: *index,
                        ty: ty.clone(),
                    })
                }
                TypedProjection::DistinctInner { ty } => {
                    projs.push(HirProjection::DistinctInner { ty: ty.clone() })
                }
                TypedProjection::Index { index, elem_ty } => {
                    let idx_e = self.lower_expr(index, false);
                    projs.push(HirProjection::Index {
                        index: Box::new(idx_e),
                        elem_ty: elem_ty.clone(),
                    });
                }
                TypedProjection::Deref { elem_ty, .. } => {
                    projs.push(HirProjection::Deref {
                        elem_ty: elem_ty.clone(),
                    });
                }
            }
        }
        HirPlace {
            base: place.base,
            projections: projs,
            ty: place.ty.clone(),
            span: place.span,
        }
    }

    fn lower_expr(&mut self, expr: &TypedExpr, consume: bool) -> HirExpr {
        let kind = match &expr.kind {
            TypedExprKind::Int(v) => HirExprKind::Int(*v),
            TypedExprKind::Float(v) => HirExprKind::Float(*v),
            TypedExprKind::Bool(b) => HirExprKind::Bool(*b),
            TypedExprKind::Char(c) => HirExprKind::Char(*c),
            TypedExprKind::Str(s) => HirExprKind::Str(s.clone()),
            TypedExprKind::Unit => HirExprKind::Unit,
            TypedExprKind::TupleLit(elems) => {
                let mut helems = Vec::with_capacity(elems.len());
                for e in elems {
                    helems.push(self.lower_expr(e, true));
                }
                HirExprKind::TupleLit(helems)
            }
            TypedExprKind::Const(id) => HirExprKind::Const(*id),
            TypedExprKind::Static(id) => HirExprKind::Static(*id),
            TypedExprKind::FnRef(id) => HirExprKind::FnRef(*id),
            TypedExprKind::Local(id) => {
                if consume {
                    self.use_move(*id, expr.span);
                } else {
                    self.use_read(*id, expr.span);
                }
                HirExprKind::Local(*id)
            }
            TypedExprKind::PlaceRead(place) => {
                if consume && !place.projections.is_empty() {
                    let proj_kind = self.program.type_kind(&place.ty);
                    let via_deref = place
                        .projections
                        .iter()
                        .any(|p| matches!(p, TypedProjection::Deref { .. }));
                    if !proj_kind.is_copy() && !via_deref {
                        if proj_kind.is_linear() {
                            self.diags.error(
                                "DL3102",
                                expr.span,
                                "cannot move or copy a linear value out of a field, tuple element, or array index (unpack the container with `let ... = move ...` instead)",
                            );
                        } else {
                            self.diags.error(
                                "DL3004",
                                expr.span,
                                "cannot move or copy a non-Copy value out of a field, tuple element, or array index",
                            );
                        }
                    }
                }
                if consume && place.projections.is_empty() {
                    self.use_move(place.base, expr.span);
                } else {
                    self.use_read(place.base, expr.span);
                }
                HirExprKind::PlaceRead(self.lower_place_no_base_check(place))
            }
            TypedExprKind::Move(inner) => {
                let he = self.lower_expr(inner, true);
                return he;
            }
            TypedExprKind::Unary { op, expr: inner } => HirExprKind::Unary {
                op: *op,
                expr: Box::new(self.lower_expr(inner, false)),
            },
            TypedExprKind::Binary { op, lhs, rhs } => HirExprKind::Binary {
                op: *op,
                lhs: Box::new(self.lower_expr(lhs, false)),
                rhs: Box::new(self.lower_expr(rhs, false)),
            },
            TypedExprKind::Call { callee, args } => {
                let hargs = self.lower_call_args(args);
                HirExprKind::Call {
                    callee: *callee,
                    args: hargs,
                }
            }
            TypedExprKind::CallIndirect { callee, args } => {
                let hc = self.lower_expr(callee, false);
                let hargs = self.lower_call_args(args);
                HirExprKind::CallIndirect {
                    callee: Box::new(hc),
                    args: hargs,
                }
            }
            TypedExprKind::Intrinsic { op, args } => {
                let hargs = self.lower_call_args(args);
                HirExprKind::Intrinsic {
                    op: op.clone(),
                    args: hargs,
                }
            }
            TypedExprKind::StructLit { type_id, fields } => {
                let mut hfields = Vec::with_capacity(fields.len());
                for (idx, f) in fields {
                    hfields.push((*idx, self.lower_expr(f, true)));
                }
                HirExprKind::StructLit {
                    type_id: *type_id,
                    fields: hfields,
                }
            }
            TypedExprKind::DistinctWrap { type_id, inner } => HirExprKind::DistinctWrap {
                type_id: *type_id,
                inner: Box::new(self.lower_expr(inner, true)),
            },
            TypedExprKind::EnumLit {
                type_id,
                variant_idx,
                fields,
            } => {
                let mut hfields = Vec::with_capacity(fields.len());
                for f in fields {
                    hfields.push(self.lower_expr(f, true));
                }
                HirExprKind::EnumLit {
                    type_id: *type_id,
                    variant_idx: *variant_idx,
                    fields: hfields,
                }
            }
            TypedExprKind::ArrayLit(elems) => {
                let mut helems = Vec::with_capacity(elems.len());
                for e in elems {
                    helems.push(self.lower_expr(e, true));
                }
                HirExprKind::ArrayLit(helems)
            }
            TypedExprKind::ArrayRepeat { value, count } => HirExprKind::ArrayRepeat {
                value: Box::new(self.lower_expr(value, false)),
                count: *count,
            },
            TypedExprKind::Cast {
                expr: inner,
                target,
                ..
            } => HirExprKind::Cast {
                expr: Box::new(self.lower_expr(inner, false)),
                target: target.clone(),
            },
            TypedExprKind::Try {
                expr: inner,
                enum_id,
                ok_variant,
                err_variant,
                ret_enum_id,
                ret_err_variant,
                else_handler,
            } => {
                let hinner = self.lower_expr(inner, true);
                if let Some((err_local, handler)) = else_handler {
                    let pre_states = self.states.clone();
                    let pre_diverged = self.diverged;

                    self.scopes.push(ScopeFrame {
                        locals: Vec::new(),
                        is_loop: false,
                        defers: Vec::new(),
                    });
                    self.declare_local(*err_local, false);
                    let hhandler = self.lower_expr(handler, consume);
                    let handler_diverged = self.diverged;
                    let handler_states = self.states.clone();
                    self.scopes.pop();

                    if !handler_diverged {
                        self.check_branch_consistency(&pre_states, &handler_states, expr.span);
                    }
                    self.states = pre_states;
                    self.diverged = pre_diverged;

                    HirExprKind::Try {
                        expr: Box::new(hinner),
                        enum_id: *enum_id,
                        ok_variant: *ok_variant,
                        err_variant: *err_variant,
                        ret_enum_id: *ret_enum_id,
                        ret_err_variant: *ret_err_variant,
                        err_cleanup: Vec::new(),
                        else_handler: Some((*err_local, Box::new(hhandler))),
                    }
                } else {
                    // Direct early error return: materialize active defers + armed errdefers!
                    let mut sim_states = self.states.clone();
                    let err_cleanup = self.collect_cleanups_from_scope(0, true, &mut sim_states);
                    self.check_scopes_consumed(0, &sim_states, expr.span);

                    HirExprKind::Try {
                        expr: Box::new(hinner),
                        enum_id: *enum_id,
                        ok_variant: *ok_variant,
                        err_variant: *err_variant,
                        ret_enum_id: *ret_enum_id,
                        ret_err_variant: *ret_err_variant,
                        err_cleanup,
                        else_handler: None,
                    }
                }
            }
            TypedExprKind::Match { scrutinee, arms } => {
                let scrut_is_linear = self.program.type_kind(&scrutinee.ty).is_linear();
                let hscrut = self.lower_expr(scrutinee, scrut_is_linear);
                let pre_states = self.states.clone();

                let mut hir_arms = Vec::with_capacity(arms.len());
                let mut non_diverging_states: Vec<(Vec<VarState>, Span)> = Vec::new();

                for arm in arms {
                    self.states = pre_states.clone();
                    self.diverged = false;
                    let scope_idx = self.scopes.len();
                    self.scopes.push(ScopeFrame {
                        locals: Vec::new(),
                        is_loop: false,
                        defers: Vec::new(),
                    });
                    for &bl in &arm.bound_locals {
                        self.declare_local(bl, false);
                    }
                    let hguard = arm.guard.as_ref().map(|g| {
                        let before_g = self.states.clone();
                        let hg = self.lower_expr(g, false);
                        self.check_branch_consistency(&before_g, &self.states.clone(), g.span);
                        Box::new(hg)
                    });
                    let hbody = self.lower_expr(&arm.body, consume);
                    let arm_diverged = self.diverged || arm.body.ty == Ty::Never;
                    if !arm_diverged {
                        let sim = self.states.clone();
                        self.check_scopes_consumed(scope_idx, &sim, arm.span);
                        non_diverging_states.push((self.states.clone(), arm.span));
                    }
                    self.scopes.pop();
                    hir_arms.push(HirMatchArm {
                        pattern: arm.pattern.clone(),
                        guard: hguard,
                        body: hbody,
                        span: arm.span,
                    });
                }

                if non_diverging_states.is_empty() {
                    self.diverged = true;
                } else {
                    let first = non_diverging_states[0].0.clone();
                    for (st, sp) in non_diverging_states.iter().skip(1) {
                        self.check_branch_consistency(&first, st, *sp);
                    }
                    self.states = first;
                    self.diverged = false;
                }

                HirExprKind::Match {
                    scrutinee: Box::new(hscrut),
                    arms: hir_arms,
                }
            }
            TypedExprKind::IfExpr {
                cond,
                then_expr,
                else_expr,
            } => {
                let hc = self.lower_expr(cond, false);
                let pre_states = self.states.clone();

                let ht = self.lower_expr(then_expr, consume);
                let t_div = self.diverged || then_expr.ty == Ty::Never;
                let t_st = self.states.clone();

                self.states = pre_states;
                self.diverged = false;
                let he = self.lower_expr(else_expr, consume);
                let e_div = self.diverged || else_expr.ty == Ty::Never;
                let e_st = self.states.clone();

                match (t_div, e_div) {
                    (true, true) => self.diverged = true,
                    (true, false) => {
                        self.diverged = false;
                        self.states = e_st;
                    }
                    (false, true) => {
                        self.diverged = false;
                        self.states = t_st;
                    }
                    (false, false) => {
                        self.diverged = false;
                        self.check_branch_consistency(&t_st, &e_st, expr.span);
                        self.states = t_st;
                    }
                }

                HirExprKind::IfExpr {
                    cond: Box::new(hc),
                    then_expr: Box::new(ht),
                    else_expr: Box::new(he),
                }
            }
            TypedExprKind::TrustBlock {
                body: block, tail, ..
            }
            | TypedExprKind::BlockExpr { block, tail } => {
                let scope_idx = self.scopes.len();
                self.scopes.push(ScopeFrame {
                    locals: Vec::new(),
                    is_loop: false,
                    defers: Vec::new(),
                });
                let mut hir_stmts = Vec::new();
                for s in &block.stmts {
                    if self.diverged {
                        continue;
                    }
                    if let TypedStmt::Unpack {
                        temp_local,
                        bindings,
                        value,
                        span,
                    } = s
                    {
                        let hir_val = self.lower_expr(value, true);
                        hir_stmts.push(HirStmt::Let {
                            local: *temp_local,
                            init: hir_val,
                            span: *span,
                        });
                        for (field_idx, field_name, maybe_local, fty, bspan) in bindings {
                            if let Some(local) = maybe_local {
                                self.declare_local(*local, false);
                                hir_stmts.push(HirStmt::Let {
                                    local: *local,
                                    init: HirExpr {
                                        kind: HirExprKind::PlaceRead(HirPlace {
                                            base: *temp_local,
                                            projections: vec![HirProjection::Field {
                                                index: *field_idx,
                                                name: field_name.clone(),
                                                ty: fty.clone(),
                                            }],
                                            ty: fty.clone(),
                                            span: *bspan,
                                        }),
                                        ty: fty.clone(),
                                        span: *bspan,
                                    },
                                    span: *bspan,
                                });
                            }
                        }
                        continue;
                    }
                    if let TypedStmt::LetTuple {
                        temp_local,
                        bindings,
                        value,
                        span,
                    } = s
                    {
                        let hir_val = self.lower_expr(value, true);
                        hir_stmts.push(HirStmt::Let {
                            local: *temp_local,
                            init: hir_val,
                            span: *span,
                        });
                        for (elem_idx, maybe_local, ety, bspan) in bindings {
                            if let Some(local) = maybe_local {
                                self.declare_local(*local, false);
                                hir_stmts.push(HirStmt::Let {
                                    local: *local,
                                    init: HirExpr {
                                        kind: HirExprKind::PlaceRead(HirPlace {
                                            base: *temp_local,
                                            projections: vec![HirProjection::TupleField {
                                                index: *elem_idx,
                                                ty: ety.clone(),
                                            }],
                                            ty: ety.clone(),
                                            span: *bspan,
                                        }),
                                        ty: ety.clone(),
                                        span: *bspan,
                                    },
                                    span: *bspan,
                                });
                            }
                        }
                        continue;
                    }
                    if let Some(hs) = self.lower_stmt(s) {
                        hir_stmts.push(hs);
                    }
                }
                let htail = if !self.diverged {
                    tail.as_ref().map(|t| Box::new(self.lower_expr(t, consume)))
                } else {
                    None
                };
                let exit_cleanup = if !self.diverged {
                    let mut sim = self.states.clone();
                    let cleanups = self.collect_cleanups_from_scope(scope_idx, false, &mut sim);
                    self.check_scopes_consumed(scope_idx, &sim, block.span);
                    self.states = sim;
                    cleanups
                } else {
                    Vec::new()
                };
                self.scopes.pop();
                HirExprKind::BlockExpr {
                    block: HirBlock {
                        stmts: hir_stmts,
                        exit_cleanup,
                        span: block.span,
                    },
                    tail: htail,
                }
            }
            TypedExprKind::ReturnExpr {
                value,
                is_err_return,
            } => {
                let hval = value.as_ref().map(|v| Box::new(self.lower_expr(v, true)));
                let mut sim_states = self.states.clone();
                let cleanup =
                    self.collect_cleanups_from_scope(0, *is_err_return, &mut sim_states);
                self.check_scopes_consumed(0, &sim_states, expr.span);
                self.diverged = true;
                HirExprKind::ReturnExpr {
                    value: hval,
                    cleanup,
                }
            }
            TypedExprKind::BreakExpr => {
                let loop_scope = self
                    .scopes
                    .iter()
                    .rposition(|s| s.is_loop)
                    .unwrap_or(self.scopes.len() - 1);
                let mut sim_states = self.states.clone();
                let cleanup =
                    self.collect_cleanups_from_scope(loop_scope, false, &mut sim_states);
                self.check_scopes_consumed(loop_scope, &sim_states, expr.span);
                if let Some(bs) = self.break_states.last_mut() {
                    bs.push((sim_states, expr.span));
                }
                self.diverged = true;
                HirExprKind::BreakExpr { cleanup }
            }
            TypedExprKind::ContinueExpr => {
                let loop_scope = self
                    .scopes
                    .iter()
                    .rposition(|s| s.is_loop)
                    .unwrap_or(self.scopes.len() - 1);
                let mut sim_states = self.states.clone();
                let cleanup =
                    self.collect_cleanups_from_scope(loop_scope, false, &mut sim_states);
                self.check_scopes_consumed(loop_scope, &sim_states, expr.span);
                self.diverged = true;
                HirExprKind::ContinueExpr { cleanup }
            }
        };

        HirExpr {
            kind,
            ty: expr.ty.clone(),
            span: expr.span,
        }
    }

    fn lower_call_args(&mut self, args: &[TypedCallArg]) -> Vec<HirCallArg> {
        let mut out = Vec::with_capacity(args.len());
        for arg in args {
            match arg.param_mode {
                ParamMode::Inout => {
                    if let Some(ref p) = arg.place {
                        let hp = self.lower_place(p);
                        out.push(HirCallArg::Inout(hp));
                    } else {
                        let he = self.lower_expr(&arg.expr, false);
                        out.push(HirCallArg::Value(he));
                    }
                }
                ParamMode::Own => {
                    let he = self.lower_expr(&arg.expr, true);
                    out.push(HirCallArg::Value(he));
                }
                ParamMode::Read => {
                    let is_non_copy = !self.program.type_kind(&arg.expr.ty).is_copy();
                    if is_non_copy {
                        if let Some(ref p) = arg.place {
                            let hp = self.lower_place(p);
                            out.push(HirCallArg::ReadPlace(hp));
                            continue;
                        }
                        if let TypedExprKind::Static(sid) = arg.expr.kind {
                            out.push(HirCallArg::StaticRef(sid));
                            continue;
                        }
                    }
                    let consume = arg.mode == CallArgMode::Move;
                    let he = self.lower_expr(&arg.expr, consume);
                    out.push(HirCallArg::Value(he));
                }
            }
        }
        out
    }
}
