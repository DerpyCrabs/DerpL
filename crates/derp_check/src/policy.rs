use derp_ast::{ItemKind, Module};
use derp_diag::{DiagBag, Diagnostic, Span};
use derp_hir::*;

use crate::typed::{TypedBlock, TypedExpr, TypedExprKind, TypedStmt};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CheckPolicy {
    pub forbid_caps: Vec<String>,
    pub allow_caps: Vec<String>,
    pub allow_imports: Vec<String>,
    pub warn_large_copy_bytes: Option<usize>,
}

impl CheckPolicy {
    pub fn is_empty(&self) -> bool {
        self.forbid_caps.is_empty()
            && self.allow_caps.is_empty()
            && self.allow_imports.is_empty()
            && self.warn_large_copy_bytes.is_none()
    }
}

fn is_std_module(mod_name: &str) -> bool {
    mod_name == "std" || mod_name.starts_with("std.")
}

fn parse_cap_list(names: &[String]) -> CapSet {
    let mut set = CapSet::EMPTY;
    for n in names {
        if let Some(c) = Cap::from_name(n.trim()) {
            set = set.union(CapSet::single(c));
        }
    }
    set
}

fn import_matches_pattern(target: &str, pattern: &str) -> bool {
    let pat = pattern.trim();
    if pat == "*" {
        return true;
    }
    if let Some(prefix) = pat.strip_suffix(".*") {
        return target == prefix || target.starts_with(&format!("{prefix}."));
    }
    target == pat
}

pub fn enforce_import_policy(
    modules: &[(&str, &Module)],
    policy: &CheckPolicy,
    diags: &mut DiagBag,
) {
    if policy.allow_imports.is_empty() {
        return;
    }
    for &(mod_name, module) in modules {
        if is_std_module(mod_name) {
            continue;
        }
        for item in &module.items {
            if let ItemKind::Import(imp) = &item.kind {
                let target_path: String = imp
                    .path
                    .iter()
                    .map(|id| id.name.as_str())
                    .collect::<Vec<_>>()
                    .join(".");
                let allowed = policy
                    .allow_imports
                    .iter()
                    .any(|pat| import_matches_pattern(&target_path, pat));
                if !allowed {
                    diags.push(
                        Diagnostic::error(
                            "DL2010",
                            item.span,
                            format!(
                                "import `{}` in module `{}` is disallowed by `[policy].allow_imports`",
                                target_path, mod_name
                            ),
                        )
                        .with_help(format!(
                            "allowed import patterns: {}",
                            policy.allow_imports.join(", ")
                        )),
                    );
                }
            }
        }
    }
}

pub fn enforce_cap_policy(
    program: &HirProgram,
    fn_id: FnId,
    typed_body: Option<&TypedBlock>,
    policy: &CheckPolicy,
    diags: &mut DiagBag,
) {
    if policy.forbid_caps.is_empty() && policy.allow_caps.is_empty() {
        return;
    }
    let f = program.get_fn(fn_id);
    if is_std_module(&f.module_name) {
        return;
    }
    let forbidden = parse_cap_list(&policy.forbid_caps);
    let allowed = if policy.allow_caps.is_empty() {
        None
    } else {
        Some(parse_cap_list(&policy.allow_caps))
    };

    // 1. Check declared function capabilities + trusted capabilities.
    let combined = f.caps.union(f.trusted_caps);
    let violated_forbid = combined.intersect(forbidden);
    if !violated_forbid.is_empty() {
        diags.error(
            "DL4006",
            f.span,
            format!(
                "function `{}` uses forbidden capability {} (disallowed by `[policy].forbid_caps`)",
                f.name,
                violated_forbid.names().join(", ")
            ),
        );
    }
    if let Some(allow_set) = allowed {
        let disallowed = combined.difference(allow_set);
        if !disallowed.is_empty() {
            diags.error(
                "DL4006",
                f.span,
                format!(
                    "function `{}` uses capability {} not permitted by `[policy].allow_caps`",
                    f.name,
                    disallowed.names().join(", ")
                ),
            );
        }
    }

    // 2. Also inspect every `trust(...)` block directly in the typed body so even an empty
    //    or unused `trust(RawPtr) { ... }` is caught with its exact span.
    if let Some(body) = typed_body {
        check_trust_policy_in_block(body, forbidden, allowed, diags);
    }
}

fn check_trust_caps(
    caps: &[(String, Span)],
    forbidden: CapSet,
    allowed: Option<CapSet>,
    diags: &mut DiagBag,
) {
    for (name, sp) in caps {
        if let Some(c) = Cap::from_name(name) {
            if forbidden.contains(c) {
                diags.error(
                    "DL4006",
                    *sp,
                    format!(
                        "`trust({})` is forbidden by `[policy].forbid_caps`",
                        c.name()
                    ),
                );
            }
            if let Some(allow_set) = allowed {
                if !allow_set.contains(c) {
                    diags.error(
                        "DL4006",
                        *sp,
                        format!(
                            "`trust({})` is not permitted by `[policy].allow_caps`",
                            c.name()
                        ),
                    );
                }
            }
        }
    }
}

fn check_trust_policy_in_block(
    block: &TypedBlock,
    forbidden: CapSet,
    allowed: Option<CapSet>,
    diags: &mut DiagBag,
) {
    for stmt in &block.stmts {
        check_trust_policy_in_stmt(stmt, forbidden, allowed, diags);
    }
}

fn check_trust_policy_in_stmt(
    stmt: &TypedStmt,
    forbidden: CapSet,
    allowed: Option<CapSet>,
    diags: &mut DiagBag,
) {
    match stmt {
        TypedStmt::Let { init, .. }
        | TypedStmt::Assign { value: init, .. }
        | TypedStmt::Unpack { value: init, .. }
        | TypedStmt::LetTuple { value: init, .. } => {
            check_trust_policy_in_expr(init, forbidden, allowed, diags);
        }
        TypedStmt::Expr(e) | TypedStmt::StaticAssert { cond: e, .. } => {
            check_trust_policy_in_expr(e, forbidden, allowed, diags);
        }
        TypedStmt::Return { value: Some(e), .. } => {
            check_trust_policy_in_expr(e, forbidden, allowed, diags);
        }
        TypedStmt::Defer(inner, _) | TypedStmt::ErrDefer(inner, _) => {
            check_trust_policy_in_stmt(inner, forbidden, allowed, diags);
        }
        TypedStmt::If {
            cond,
            then_block,
            else_block,
            ..
        } => {
            check_trust_policy_in_expr(cond, forbidden, allowed, diags);
            check_trust_policy_in_block(then_block, forbidden, allowed, diags);
            if let Some(eb) = else_block {
                check_trust_policy_in_block(eb, forbidden, allowed, diags);
            }
        }
        TypedStmt::While { cond, body, .. } => {
            check_trust_policy_in_expr(cond, forbidden, allowed, diags);
            check_trust_policy_in_block(body, forbidden, allowed, diags);
        }
        TypedStmt::Loop { body, .. } => {
            check_trust_policy_in_block(body, forbidden, allowed, diags);
        }
        TypedStmt::For {
            start, end, body, ..
        } => {
            check_trust_policy_in_expr(start, forbidden, allowed, diags);
            check_trust_policy_in_expr(end, forbidden, allowed, diags);
            check_trust_policy_in_block(body, forbidden, allowed, diags);
        }
        TypedStmt::ForEach { iterable, body, .. } => {
            check_trust_policy_in_expr(iterable, forbidden, allowed, diags);
            check_trust_policy_in_block(body, forbidden, allowed, diags);
        }
        TypedStmt::Block(b) | TypedStmt::LockScope { body: b, .. } => {
            check_trust_policy_in_block(b, forbidden, allowed, diags);
        }
        TypedStmt::Trust { caps, body } => {
            check_trust_caps(caps, forbidden, allowed, diags);
            check_trust_policy_in_block(body, forbidden, allowed, diags);
        }
        TypedStmt::Asm { inputs, .. } => {
            for inp in inputs {
                check_trust_policy_in_expr(inp, forbidden, allowed, diags);
            }
        }
        TypedStmt::LetInout { .. }
        | TypedStmt::Return { value: None, .. }
        | TypedStmt::Break(_)
        | TypedStmt::Continue(_) => {}
    }
}

fn check_trust_policy_in_expr(
    expr: &TypedExpr,
    forbidden: CapSet,
    allowed: Option<CapSet>,
    diags: &mut DiagBag,
) {
    match &expr.kind {
        TypedExprKind::TrustBlock { caps, body, tail } => {
            check_trust_caps(caps, forbidden, allowed, diags);
            check_trust_policy_in_block(body, forbidden, allowed, diags);
            if let Some(t) = tail {
                check_trust_policy_in_expr(t, forbidden, allowed, diags);
            }
        }
        TypedExprKind::BlockExpr { block, tail } => {
            check_trust_policy_in_block(block, forbidden, allowed, diags);
            if let Some(t) = tail {
                check_trust_policy_in_expr(t, forbidden, allowed, diags);
            }
        }
        TypedExprKind::Unary { expr: e, .. }
        | TypedExprKind::Move(e)
        | TypedExprKind::Cast { expr: e, .. }
        | TypedExprKind::DistinctWrap { inner: e, .. }
        | TypedExprKind::ArrayRepeat { value: e, .. } => {
            check_trust_policy_in_expr(e, forbidden, allowed, diags);
        }
        TypedExprKind::Binary { lhs, rhs, .. } => {
            check_trust_policy_in_expr(lhs, forbidden, allowed, diags);
            check_trust_policy_in_expr(rhs, forbidden, allowed, diags);
        }
        TypedExprKind::Call { args, .. } | TypedExprKind::Intrinsic { args, .. } => {
            for a in args {
                check_trust_policy_in_expr(&a.expr, forbidden, allowed, diags);
            }
        }
        TypedExprKind::CallIndirect { callee, args } => {
            check_trust_policy_in_expr(callee, forbidden, allowed, diags);
            for a in args {
                check_trust_policy_in_expr(&a.expr, forbidden, allowed, diags);
            }
        }
        TypedExprKind::StructLit { fields, .. } => {
            for (_, e) in fields {
                check_trust_policy_in_expr(e, forbidden, allowed, diags);
            }
        }
        TypedExprKind::EnumLit { fields, .. }
        | TypedExprKind::ArrayLit(fields)
        | TypedExprKind::TupleLit(fields) => {
            for e in fields {
                check_trust_policy_in_expr(e, forbidden, allowed, diags);
            }
        }
        TypedExprKind::Try {
            expr: inner,
            else_handler,
            ..
        } => {
            check_trust_policy_in_expr(inner, forbidden, allowed, diags);
            if let Some((_, h)) = else_handler {
                check_trust_policy_in_expr(h, forbidden, allowed, diags);
            }
        }
        TypedExprKind::Match { scrutinee, arms } => {
            check_trust_policy_in_expr(scrutinee, forbidden, allowed, diags);
            for arm in arms {
                if let Some(g) = &arm.guard {
                    check_trust_policy_in_expr(g, forbidden, allowed, diags);
                }
                check_trust_policy_in_expr(&arm.body, forbidden, allowed, diags);
            }
        }
        TypedExprKind::IfExpr {
            cond,
            then_expr,
            else_expr,
        } => {
            check_trust_policy_in_expr(cond, forbidden, allowed, diags);
            check_trust_policy_in_expr(then_expr, forbidden, allowed, diags);
            check_trust_policy_in_expr(else_expr, forbidden, allowed, diags);
        }
        TypedExprKind::ReturnExpr { value: Some(e), .. } => {
            check_trust_policy_in_expr(e, forbidden, allowed, diags);
        }
        _ => {}
    }
}

fn align_up(offset: usize, align: usize) -> usize {
    if align <= 1 {
        offset
    } else {
        (offset + align - 1) & !(align - 1)
    }
}

pub fn estimate_ty_layout(program: &HirProgram, ty: &Ty) -> (usize, usize) {
    match ty {
        Ty::Prim(p) => match p {
            PrimType::Unit => (0, 1),
            PrimType::Bool | PrimType::I8 | PrimType::U8 => (1, 1),
            PrimType::I16 | PrimType::U16 => (2, 2),
            PrimType::I32 | PrimType::U32 | PrimType::F32 => (4, 4),
            PrimType::I64 | PrimType::U64 | PrimType::Isize | PrimType::Usize | PrimType::F64 => {
                (8, 8)
            }
        },
        Ty::Atomic(a) => estimate_ty_layout(program, &Ty::Prim(a.inner_prim())),
        Ty::UnsafeCell(inner) => estimate_ty_layout(program, inner),
        Ty::Ptr { .. } | Ty::FnPtr { .. } => (8, 8),
        Ty::Slice(_) | Ty::MutSlice(_) => (16, 8),
        Ty::Never => (0, 1),
        Ty::Array { elem, len } => {
            let (es, ea) = estimate_ty_layout(program, elem);
            (es.saturating_mul(*len), ea)
        }
        Ty::Tuple(elems) => {
            let mut offset = 0usize;
            let mut max_align = 1usize;
            for e in elems {
                let (s, a) = estimate_ty_layout(program, e);
                max_align = max_align.max(a);
                offset = align_up(offset, a).saturating_add(s);
            }
            (align_up(offset, max_align), max_align)
        }
        Ty::Struct(id) => match program.get_type(*id) {
            HirTypeDef::Struct(s) => {
                if s.is_opaque {
                    return (0, 1);
                }
                let mut offset = 0usize;
                let mut max_align = s.align.unwrap_or(1) as usize;
                for f in &s.fields {
                    let (fs, fa) = estimate_ty_layout(program, &f.ty);
                    let eff_a = if s.packed { 1 } else { fa };
                    max_align = max_align.max(eff_a);
                    offset = align_up(offset, eff_a).saturating_add(fs);
                }
                (align_up(offset, max_align), max_align)
            }
            _ => (0, 1),
        },
        Ty::Enum(id) => match program.get_type(*id) {
            HirTypeDef::Enum(e) => {
                if e.is_fieldless {
                    return (4, 4);
                }
                let mut max_payload = 0usize;
                let mut max_align = 4usize;
                for v in &e.variants {
                    let mut v_off = 0usize;
                    let mut v_align = 1usize;
                    for fty in &v.fields {
                        let (fs, fa) = estimate_ty_layout(program, fty);
                        v_align = v_align.max(fa);
                        v_off = align_up(v_off, fa).saturating_add(fs);
                    }
                    max_align = max_align.max(v_align);
                    max_payload = max_payload.max(align_up(v_off, v_align));
                }
                let total = align_up(4, max_align).saturating_add(max_payload);
                (align_up(total, max_align), max_align)
            }
            _ => (0, 1),
        },
        Ty::Distinct(id) => match program.get_type(*id) {
            HirTypeDef::Distinct(d) => estimate_ty_layout(program, &d.underlying),
            _ => (0, 1),
        },
        Ty::Bitfield(id) => match program.get_type(*id) {
            HirTypeDef::Bitfield(b) => estimate_ty_layout(program, &Ty::Prim(b.repr)),
            _ => (8, 8),
        },
    }
}

pub fn check_large_copies(
    program: &HirProgram,
    fn_id: FnId,
    policy: &CheckPolicy,
    diags: &mut DiagBag,
) {
    let Some(threshold) = policy.warn_large_copy_bytes else {
        return;
    };
    let f = program.get_fn(fn_id);
    if is_std_module(&f.module_name) {
        return;
    }
    let Some(body) = &f.body else {
        return;
    };
    warn_large_copies_in_block(program, body, threshold, diags);
}

fn maybe_warn_large_copy(
    program: &HirProgram,
    expr: &HirExpr,
    threshold: usize,
    diags: &mut DiagBag,
) {
    if !matches!(
        expr.kind,
        HirExprKind::Local(_) | HirExprKind::PlaceRead(_) | HirExprKind::Static(_) | HirExprKind::Const(_)
    ) {
        return;
    }
    if let Ty::Struct(id) = expr.ty {
        let (size, _) = estimate_ty_layout(program, &expr.ty);
        if size > threshold {
            let name = program.get_type(id).name();
            diags.push(
                Diagnostic::warning(
                    "DL5001",
                    expr.span,
                    format!(
                        "copying struct `{}` ({} bytes) by value exceeds `warn_large_copy_bytes` ({} bytes)",
                        name, size, threshold
                    ),
                )
                .with_help("pass by read/inout parameter or avoid copying large structs by value"),
            );
        }
    }
}

fn warn_large_copies_in_block(
    program: &HirProgram,
    block: &HirBlock,
    threshold: usize,
    diags: &mut DiagBag,
) {
    for stmt in &block.stmts {
        warn_large_copies_in_stmt(program, stmt, threshold, diags);
    }
}

fn warn_large_copies_in_stmt(
    program: &HirProgram,
    stmt: &HirStmt,
    threshold: usize,
    diags: &mut DiagBag,
) {
    match stmt {
        HirStmt::Let { init, .. } => {
            maybe_warn_large_copy(program, init, threshold, diags);
            warn_large_copies_in_expr(program, init, threshold, diags);
        }
        HirStmt::Assign { value, .. } => {
            maybe_warn_large_copy(program, value, threshold, diags);
            warn_large_copies_in_expr(program, value, threshold, diags);
        }
        HirStmt::Expr(e) => warn_large_copies_in_expr(program, e, threshold, diags),
        HirStmt::Return { value: Some(e), .. } => {
            maybe_warn_large_copy(program, e, threshold, diags);
            warn_large_copies_in_expr(program, e, threshold, diags);
        }
        HirStmt::If {
            cond,
            then_block,
            else_block,
            ..
        } => {
            warn_large_copies_in_expr(program, cond, threshold, diags);
            warn_large_copies_in_block(program, then_block, threshold, diags);
            if let Some(eb) = else_block {
                warn_large_copies_in_block(program, eb, threshold, diags);
            }
        }
        HirStmt::While { cond, body, .. } => {
            warn_large_copies_in_expr(program, cond, threshold, diags);
            warn_large_copies_in_block(program, body, threshold, diags);
        }
        HirStmt::Loop { body, .. } => {
            warn_large_copies_in_block(program, body, threshold, diags);
        }
        HirStmt::For {
            start, end, body, ..
        } => {
            warn_large_copies_in_expr(program, start, threshold, diags);
            warn_large_copies_in_expr(program, end, threshold, diags);
            warn_large_copies_in_block(program, body, threshold, diags);
        }
        HirStmt::ForEach { iterable, body, .. } => {
            warn_large_copies_in_expr(program, iterable, threshold, diags);
            warn_large_copies_in_block(program, body, threshold, diags);
        }
        HirStmt::Block(b) => warn_large_copies_in_block(program, b, threshold, diags),
        _ => {}
    }
}

fn warn_large_copies_in_expr(
    program: &HirProgram,
    expr: &HirExpr,
    threshold: usize,
    diags: &mut DiagBag,
) {
    match &expr.kind {
        HirExprKind::Call { args, .. } | HirExprKind::Intrinsic { args, .. } => {
            for a in args {
                if let HirCallArg::Value(e) = a {
                    maybe_warn_large_copy(program, e, threshold, diags);
                    warn_large_copies_in_expr(program, e, threshold, diags);
                }
            }
        }
        HirExprKind::CallIndirect { callee, args } => {
            warn_large_copies_in_expr(program, callee, threshold, diags);
            for a in args {
                if let HirCallArg::Value(e) = a {
                    maybe_warn_large_copy(program, e, threshold, diags);
                    warn_large_copies_in_expr(program, e, threshold, diags);
                }
            }
        }
        HirExprKind::BlockExpr { block, tail } => {
            warn_large_copies_in_block(program, block, threshold, diags);
            if let Some(t) = tail {
                warn_large_copies_in_expr(program, t, threshold, diags);
            }
        }
        HirExprKind::IfExpr {
            cond,
            then_expr,
            else_expr,
        } => {
            warn_large_copies_in_expr(program, cond, threshold, diags);
            warn_large_copies_in_expr(program, then_expr, threshold, diags);
            warn_large_copies_in_expr(program, else_expr, threshold, diags);
        }
        HirExprKind::Match { scrutinee, arms } => {
            warn_large_copies_in_expr(program, scrutinee, threshold, diags);
            for arm in arms {
                if let Some(g) = &arm.guard {
                    warn_large_copies_in_expr(program, g, threshold, diags);
                }
                warn_large_copies_in_expr(program, &arm.body, threshold, diags);
            }
        }
        HirExprKind::StructLit { fields, .. } => {
            for (_, e) in fields {
                maybe_warn_large_copy(program, e, threshold, diags);
                warn_large_copies_in_expr(program, e, threshold, diags);
            }
        }
        HirExprKind::EnumLit { fields, .. }
        | HirExprKind::ArrayLit(fields)
        | HirExprKind::TupleLit(fields) => {
            for e in fields {
                maybe_warn_large_copy(program, e, threshold, diags);
                warn_large_copies_in_expr(program, e, threshold, diags);
            }
        }
        HirExprKind::Try {
            expr: inner,
            else_handler,
            ..
        } => {
            warn_large_copies_in_expr(program, inner, threshold, diags);
            if let Some((_, h)) = else_handler {
                warn_large_copies_in_expr(program, h, threshold, diags);
            }
        }
        _ => {}
    }
}
