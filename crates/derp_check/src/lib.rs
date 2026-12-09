mod borrow;
mod caps;
mod derive;
mod linear;
pub mod policy;
mod resolve;
mod typeck;
mod typed;

#[cfg(test)]
mod tests;

use derp_ast::Module;
use derp_diag::DiagBag;
use derp_hir::{FnId, HirProgram};

pub use crate::policy::CheckPolicy;
use crate::resolve::Checker;

pub fn check_modules(modules: &[(&str, &Module)]) -> (HirProgram, DiagBag) {
    check_modules_with_policy(modules, &CheckPolicy::default())
}

pub fn check_modules_with_policy(
    modules: &[(&str, &Module)],
    policy: &CheckPolicy,
) -> (HirProgram, DiagBag) {
    let mut pre_diags = DiagBag::new();
    policy::enforce_import_policy(modules, policy, &mut pre_diags);
    let expanded: Vec<(&str, Module)> = modules
        .iter()
        .map(|(name, m)| (*name, derive::expand_module_derives(m, &mut pre_diags)))
        .collect();
    let expanded_refs: Vec<(&str, &Module)> = expanded
        .iter()
        .map(|(name, m)| (*name, m))
        .collect();
    let mut checker = Checker::new(&expanded_refs);
    checker.diags.extend(pre_diags);

    // 1. Eagerly instantiate non-generic items (consts, types, functions).
    checker.instantiate_non_generic_items();

    // 2. Type-check all function bodies (monomorphizing generics on demand).
    checker.check_all_bodies();

    // 3. Run borrow/aliasing, capability, and linear typestate + cleanup lowering on every checked body.
    let fn_count = checker.program.functions.len();
    for idx in 0..fn_count {
        let fn_id = FnId(idx as u32);
        let Some(typed_body) = checker.typed_bodies.get(&fn_id).cloned() else {
            // Still check @irq_handler declared caps even for bodyless extern decls if any
            if checker.program.functions[idx].is_irq_handler {
                let empty = typed::TypedBlock {
                    stmts: Vec::new(),
                    span: checker.program.functions[idx].span,
                };
                caps::check_caps(
                    &checker.program,
                    fn_id,
                    &empty,
                    &checker.type_meta,
                    &checker.fn_lock_levels,
                    &mut checker.diags,
                );
            }
            policy::enforce_cap_policy(&checker.program, fn_id, None, policy, &mut checker.diags);
            continue;
        };

        // Pass A: Lexical borrow & call-site aliasing check
        borrow::check_borrows(&checker.program, fn_id, &typed_body, &mut checker.diags);

        // Pass B: Static capability bitset verification
        let trusted = caps::check_caps(
            &checker.program,
            fn_id,
            &typed_body,
            &checker.type_meta,
            &checker.fn_lock_levels,
            &mut checker.diags,
        );
        checker.program.functions[idx].trusted_caps = trusted;

        // Pass B2: Package capability policy enforcement (`[policy].forbid_caps` / `allow_caps`)
        policy::enforce_cap_policy(
            &checker.program,
            fn_id,
            Some(&typed_body),
            policy,
            &mut checker.diags,
        );

        // Pass C: Linear typestate + defer/errdefer verification & HIR lowering
        let hir_body =
            linear::check_and_lower_linear(&checker.program, fn_id, &typed_body, &mut checker.diags);
        checker.program.functions[idx].body = Some(hir_body);

        // Pass D: Large value copy warning (`[policy].warn_large_copy_bytes`)
        policy::check_large_copies(&checker.program, fn_id, policy, &mut checker.diags);
    }

    (checker.program, checker.diags)
}
