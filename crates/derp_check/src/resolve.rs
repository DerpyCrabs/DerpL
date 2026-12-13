use std::collections::{HashMap, VecDeque};

use derp_ast::*;
use derp_diag::{DiagBag, Diagnostic, Span};
use derp_hir::*;

use crate::typed::TypedBlock;

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct ModId(pub usize);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct TypeTemplateId(pub usize);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct FnTemplateId(pub usize);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct ConstTemplateId(pub usize);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct StaticTemplateId(pub usize);

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum MonoArg {
    Type(Ty),
    Const(i128),
    Cap(CapSet),
}

#[derive(Clone, Debug, Default)]
pub struct GenericEnv {
    pub types: HashMap<String, Ty>,
    pub consts: HashMap<String, i128>,
    pub caps: HashMap<String, CapSet>,
    pub self_ty: Option<Ty>,
}

#[derive(Clone, Debug)]
pub enum TypeTemplateKind<'a> {
    BuiltinOption,
    BuiltinResult,
    BuiltinOrdering,
    Struct {
        attrs: &'a [Attr],
        item: &'a StructItem,
        span: Span,
    },
    Enum {
        item: &'a EnumItem,
        span: Span,
    },
    Distinct {
        item: &'a DistinctTypeItem,
        span: Span,
    },
    Opaque {
        attrs: &'a [Attr],
        item: &'a OpaqueTypeItem,
        span: Span,
    },
    Bitfield {
        item: &'a BitfieldItem,
        span: Span,
    },
}

#[derive(Clone, Debug)]
pub struct TypeTemplate<'a> {
    pub mod_id: ModId,
    pub name: String,
    pub is_pub: bool,
    pub generics: Vec<GenericParam>,
    pub kind: TypeTemplateKind<'a>,
}

#[derive(Clone, Debug)]
pub struct ConstTemplate<'a> {
    pub mod_id: ModId,
    pub is_pub: bool,
    pub item: &'a ConstItem,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct StaticTemplate<'a> {
    pub mod_id: ModId,
    pub is_pub: bool,
    pub attrs: &'a [Attr],
    pub item: &'a StaticItem,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct FnTemplate<'a> {
    pub mod_id: ModId,
    pub is_pub: bool,
    pub attrs: &'a [Attr],
    pub item: &'a FnItem,
    pub impl_target: Option<TypeTemplateId>,
    pub impl_generics: Vec<GenericParam>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct ModInfo {
    pub path: String,
    pub types: HashMap<String, TypeTemplateId>,
    pub consts: HashMap<String, ConstTemplateId>,
    pub statics: HashMap<String, StaticTemplateId>,
    pub fns: HashMap<String, FnTemplateId>,
    /// `import a.b;` -> alias `"b"` -> `ModId`
    pub mod_aliases: HashMap<String, ModId>,
    /// `import a.b.{Foo, bar};` -> imported items
    pub imported_types: HashMap<String, TypeTemplateId>,
    pub imported_consts: HashMap<String, ConstTemplateId>,
    pub imported_statics: HashMap<String, StaticTemplateId>,
    pub imported_fns: HashMap<String, FnTemplateId>,
}

#[derive(Clone, Debug, Default)]
pub struct TypeMeta {
    pub not_send: bool,
    pub not_sync: bool,
    pub cpu_local: bool,
    pub trusted_send: bool,
    pub trusted_sync: bool,
    pub trusted_sync_shared: bool,
    pub scoped_guard: bool,
    pub proof_cap: Option<Cap>,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct InterfaceTemplate<'a> {
    pub mod_id: ModId,
    pub is_pub: bool,
    pub item: &'a InterfaceItem,
    pub span: Span,
}

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub struct DynInterfaceInfo {
    pub iface_name: String,
    pub iface_mod: ModId,
    pub vtable_type_id: TypeId,
    pub fat_type_id: TypeId,
    pub methods: Vec<(String, ParamMode, Vec<(ParamMode, Ty)>, Ty, CapSet, Option<u32>)>,
}

#[derive(Clone, Debug)]
pub enum ConstEvalVal {
    Int(i128),
    Float(f64),
    Bool(bool),
    Str(String),
    Array(Vec<ConstEvalVal>),
}

pub struct Checker<'a> {
    pub program: HirProgram,
    pub diags: DiagBag,
    pub typed_bodies: HashMap<FnId, TypedBlock>,

    pub modules: Vec<ModInfo>,
    pub mod_by_path: HashMap<String, ModId>,
    pub type_templates: Vec<TypeTemplate<'a>>,
    pub const_templates: Vec<ConstTemplate<'a>>,
    pub static_templates: Vec<StaticTemplate<'a>>,
    pub fn_templates: Vec<FnTemplate<'a>>,
    /// Map from TypeTemplateId -> method name -> FnTemplateId
    pub impl_methods: HashMap<TypeTemplateId, HashMap<String, FnTemplateId>>,
    /// Concurrency & proof-token metadata per concrete TypeId.
    pub type_meta: HashMap<TypeId, TypeMeta>,
    /// Static lock-ordering level per FnId (`can(LockLevel <= N)`).
    pub fn_lock_levels: HashMap<FnId, u16>,
    /// Top-level `static_assert(...)` declarations.
    pub static_asserts: Vec<(ModId, &'a StaticAssertItem, Span)>,
    /// Declared interfaces: (ModId, name) -> InterfaceTemplate.
    pub interfaces: HashMap<(ModId, String), InterfaceTemplate<'a>>,
    /// Explicit `impl Interface for Type` declarations to verify.
    pub explicit_iface_impls: Vec<(ModId, String, TypeTemplateId, Span)>,
    /// Cached `dyn Interface` fat-pointer representations.
    pub dyn_interfaces: HashMap<(ModId, String), DynInterfaceInfo>,
    /// Map from dyn fat-struct TypeId -> (ModId, iface_name).
    pub dyn_type_to_iface: HashMap<TypeId, (ModId, String)>,
    /// Cached static vtables for `(concrete_ty, (iface_mod, iface_name))` -> `StaticId`.
    pub dyn_vtable_cache: HashMap<(Ty, (ModId, String)), StaticId>,

    pub option_tmpl: TypeTemplateId,
    pub result_tmpl: TypeTemplateId,
    pub ordering_tmpl: TypeTemplateId,

    pub type_mono_cache: HashMap<(TypeTemplateId, Vec<MonoArg>), TypeId>,
    pub type_mono_args: HashMap<TypeId, (TypeTemplateId, Vec<MonoArg>)>,
    pub fn_mono_cache: HashMap<(FnTemplateId, Vec<MonoArg>), FnId>,
    pub const_cache: HashMap<ConstTemplateId, ConstId>,
    pub static_cache: HashMap<StaticTemplateId, StaticId>,

    pub pending_fn_bodies: VecDeque<(FnId, FnTemplateId, Vec<MonoArg>)>,
}

impl<'a> Checker<'a> {
    pub fn new(raw_modules: &[(&str, &'a Module)]) -> Self {
        let mut checker = Self {
            program: HirProgram::default(),
            diags: DiagBag::new(),
            typed_bodies: HashMap::new(),
            modules: Vec::new(),
            mod_by_path: HashMap::new(),
            type_templates: Vec::new(),
            const_templates: Vec::new(),
            static_templates: Vec::new(),
            fn_templates: Vec::new(),
            impl_methods: HashMap::new(),
            type_meta: HashMap::new(),
            fn_lock_levels: HashMap::new(),
            static_asserts: Vec::new(),
            interfaces: HashMap::new(),
            explicit_iface_impls: Vec::new(),
            dyn_interfaces: HashMap::new(),
            dyn_type_to_iface: HashMap::new(),
            dyn_vtable_cache: HashMap::new(),
            option_tmpl: TypeTemplateId(0),
            result_tmpl: TypeTemplateId(1),
            ordering_tmpl: TypeTemplateId(2),
            type_mono_cache: HashMap::new(),
            type_mono_args: HashMap::new(),
            fn_mono_cache: HashMap::new(),
            const_cache: HashMap::new(),
            static_cache: HashMap::new(),
            pending_fn_bodies: VecDeque::new(),
        };

        // 0. Register built-in prelude module and Option / Result / Ordering templates.
        let prelude_mod = ModId(0);
        checker.modules.push(ModInfo {
            path: "<prelude>".to_string(),
            types: HashMap::new(),
            consts: HashMap::new(),
            statics: HashMap::new(),
            fns: HashMap::new(),
            mod_aliases: HashMap::new(),
            imported_types: HashMap::new(),
            imported_consts: HashMap::new(),
            imported_statics: HashMap::new(),
            imported_fns: HashMap::new(),
        });

        let opt_id = TypeTemplateId(checker.type_templates.len());
        checker.type_templates.push(TypeTemplate {
            mod_id: prelude_mod,
            name: "Option".to_string(),
            is_pub: true,
            generics: vec![GenericParam::Type {
                name: Ident::new("T", Span::default()),
                is_linear: true,
                bounds: Vec::new(),
                span: Span::default(),
            }],
            kind: TypeTemplateKind::BuiltinOption,
        });
        checker.option_tmpl = opt_id;
        checker.modules[0]
            .types
            .insert("Option".to_string(), opt_id);

        let res_id = TypeTemplateId(checker.type_templates.len());
        checker.type_templates.push(TypeTemplate {
            mod_id: prelude_mod,
            name: "Result".to_string(),
            is_pub: true,
            generics: vec![
                GenericParam::Type {
                    name: Ident::new("T", Span::default()),
                    is_linear: true,
                    bounds: Vec::new(),
                    span: Span::default(),
                },
                GenericParam::Type {
                    name: Ident::new("E", Span::default()),
                    is_linear: true,
                    bounds: Vec::new(),
                    span: Span::default(),
                },
            ],
            kind: TypeTemplateKind::BuiltinResult,
        });
        checker.result_tmpl = res_id;
        checker.modules[0]
            .types
            .insert("Result".to_string(), res_id);

        let ord_id = TypeTemplateId(checker.type_templates.len());
        checker.type_templates.push(TypeTemplate {
            mod_id: prelude_mod,
            name: "Ordering".to_string(),
            is_pub: true,
            generics: Vec::new(),
            kind: TypeTemplateKind::BuiltinOrdering,
        });
        checker.ordering_tmpl = ord_id;
        checker.modules[0]
            .types
            .insert("Ordering".to_string(), ord_id);

        // 1. Register user modules.
        let mut user_mods: Vec<(ModId, &'a Module)> = Vec::new();
        for &(path, module) in raw_modules {
            let mod_id = ModId(checker.modules.len());
            checker.mod_by_path.insert(path.to_string(), mod_id);
            checker.modules.push(ModInfo {
                path: path.to_string(),
                types: HashMap::new(),
                consts: HashMap::new(),
                statics: HashMap::new(),
                fns: HashMap::new(),
                mod_aliases: HashMap::new(),
                imported_types: HashMap::new(),
                imported_consts: HashMap::new(),
                imported_statics: HashMap::new(),
                imported_fns: HashMap::new(),
            });
            user_mods.push((mod_id, module));
        }

        // 2. Collect top-level items (types, consts, fns).
        for &(mod_id, module) in &user_mods {
            for item in &module.items {
                match &item.kind {
                    ItemKind::Struct(s) => {
                        let tid = TypeTemplateId(checker.type_templates.len());
                        checker.type_templates.push(TypeTemplate {
                            mod_id,
                            name: s.name.name.clone(),
                            is_pub: item.is_pub,
                            generics: s.generics.clone(),
                            kind: TypeTemplateKind::Struct {
                                attrs: &item.attrs,
                                item: s,
                                span: item.span,
                            },
                        });
                        checker.modules[mod_id.0]
                            .types
                            .insert(s.name.name.clone(), tid);
                    }
                    ItemKind::Enum(e) => {
                        let tid = TypeTemplateId(checker.type_templates.len());
                        checker.type_templates.push(TypeTemplate {
                            mod_id,
                            name: e.name.name.clone(),
                            is_pub: item.is_pub,
                            generics: e.generics.clone(),
                            kind: TypeTemplateKind::Enum {
                                item: e,
                                span: item.span,
                            },
                        });
                        checker.modules[mod_id.0]
                            .types
                            .insert(e.name.name.clone(), tid);
                    }
                    ItemKind::DistinctType(d) => {
                        let tid = TypeTemplateId(checker.type_templates.len());
                        checker.type_templates.push(TypeTemplate {
                            mod_id,
                            name: d.name.name.clone(),
                            is_pub: item.is_pub,
                            generics: Vec::new(),
                            kind: TypeTemplateKind::Distinct {
                                item: d,
                                span: item.span,
                            },
                        });
                        checker.modules[mod_id.0]
                            .types
                            .insert(d.name.name.clone(), tid);
                    }
                    ItemKind::OpaqueType(o) => {
                        let tid = TypeTemplateId(checker.type_templates.len());
                        checker.type_templates.push(TypeTemplate {
                            mod_id,
                            name: o.name.name.clone(),
                            is_pub: item.is_pub,
                            generics: Vec::new(),
                            kind: TypeTemplateKind::Opaque {
                                attrs: &item.attrs,
                                item: o,
                                span: item.span,
                            },
                        });
                        checker.modules[mod_id.0]
                            .types
                            .insert(o.name.name.clone(), tid);
                    }
                    ItemKind::Bitfield(b) => {
                        let tid = TypeTemplateId(checker.type_templates.len());
                        checker.type_templates.push(TypeTemplate {
                            mod_id,
                            name: b.name.name.clone(),
                            is_pub: item.is_pub,
                            generics: Vec::new(),
                            kind: TypeTemplateKind::Bitfield {
                                item: b,
                                span: item.span,
                            },
                        });
                        checker.modules[mod_id.0]
                            .types
                            .insert(b.name.name.clone(), tid);
                    }
                    ItemKind::Const(c) => {
                        let cid = ConstTemplateId(checker.const_templates.len());
                        checker.const_templates.push(ConstTemplate {
                            mod_id,
                            is_pub: item.is_pub,
                            item: c,
                            span: item.span,
                        });
                        checker.modules[mod_id.0]
                            .consts
                            .insert(c.name.name.clone(), cid);
                    }
                    ItemKind::Static(s) => {
                        let sid = StaticTemplateId(checker.static_templates.len());
                        checker.static_templates.push(StaticTemplate {
                            mod_id,
                            is_pub: item.is_pub,
                            attrs: &item.attrs,
                            item: s,
                            span: item.span,
                        });
                        checker.modules[mod_id.0]
                            .statics
                            .insert(s.name.name.clone(), sid);
                    }
                    ItemKind::Fn(f) => {
                        let fid = FnTemplateId(checker.fn_templates.len());
                        checker.fn_templates.push(FnTemplate {
                            mod_id,
                            is_pub: item.is_pub,
                            attrs: &item.attrs,
                            item: f,
                            impl_target: None,
                            impl_generics: Vec::new(),
                            span: item.span,
                        });
                        checker.modules[mod_id.0]
                            .fns
                            .insert(f.name.name.clone(), fid);
                    }
                    ItemKind::StaticAssert(sa) => {
                        checker.static_asserts.push((mod_id, sa, item.span));
                    }
                    ItemKind::Interface(iface) => {
                        checker.interfaces.insert(
                            (mod_id, iface.name.name.clone()),
                            InterfaceTemplate {
                                mod_id,
                                is_pub: item.is_pub,
                                item: iface,
                                span: item.span,
                            },
                        );
                    }
                    ItemKind::Import(_) | ItemKind::Impl(_) => {}
                }
            }
        }

        // 3. Resolve imports across modules.
        for &(mod_id, module) in &user_mods {
            for item in &module.items {
                if let ItemKind::Import(imp) = &item.kind {
                    checker.process_import(mod_id, imp, item.span);
                }
            }
        }

        // 4. Register inherent impl blocks.
        for &(mod_id, module) in &user_mods {
            for item in &module.items {
                if let ItemKind::Impl(imp) = &item.kind {
                    let target_tid = checker.lookup_type_template_single(mod_id, &imp.target.name);
                    let Some(target_tid) = target_tid else {
                        checker.diags.error(
                            "DL2001",
                            imp.target.span,
                            format!("undefined type `{}` in impl block", imp.target.name),
                        );
                        continue;
                    };
                    if imp.interface_name.is_none() {
                        let target_mod = checker.type_templates[target_tid.0].mod_id;
                        let target_mod_path = &checker.modules[target_mod.0].path;
                        let cur_mod_path = &checker.modules[mod_id.0].path;
                        if !same_package(target_mod_path, cur_mod_path) {
                            checker.diags.error(
                                "DL2001",
                                imp.target.span,
                                format!(
                                    "cannot define inherent `impl` for type `{}` from external package `{}`",
                                    imp.target.name, target_mod_path
                                ),
                            );
                            continue;
                        }
                    }
                    for method_item in &imp.methods {
                        if let ItemKind::Fn(f) = &method_item.kind {
                            let fid = FnTemplateId(checker.fn_templates.len());
                            checker.fn_templates.push(FnTemplate {
                                mod_id,
                                is_pub: method_item.is_pub || imp.interface_name.is_some(),
                                attrs: &method_item.attrs,
                                item: f,
                                impl_target: Some(target_tid),
                                impl_generics: imp.generics.clone(),
                                span: method_item.span,
                            });
                            checker
                                .impl_methods
                                .entry(target_tid)
                                .or_default()
                                .insert(f.name.name.clone(), fid);
                        }
                    }
                    if let Some(ref iface_ident) = imp.interface_name {
                        checker.explicit_iface_impls.push((
                            mod_id,
                            iface_ident.name.clone(),
                            target_tid,
                            item.span,
                        ));
                    }
                }
            }
        }

        checker
    }

    fn process_import(&mut self, mod_id: ModId, imp: &ImportItem, span: Span) {
        let target_path: String = imp
            .path
            .iter()
            .map(|id| id.name.as_str())
            .collect::<Vec<_>>()
            .join(".");
        let Some(&target_mod) = self.mod_by_path.get(&target_path) else {
            self.diags.error(
                "DL2001",
                span,
                format!("unknown module `{}` in import", target_path),
            );
            return;
        };

        if let Some(names) = &imp.names {
            for sym in names {
                let name = &sym.name;
                let local_name = sym.alias.as_ref().unwrap_or(&sym.name);
                let mut found = false;
                if let Some(&tid) = self.modules[target_mod.0].types.get(&name.name) {
                    if self.type_templates[tid.0].is_pub || target_mod == mod_id {
                        self.modules[mod_id.0]
                            .imported_types
                            .insert(local_name.name.clone(), tid);
                        found = true;
                    }
                }
                if let Some(&cid) = self.modules[target_mod.0].consts.get(&name.name) {
                    if self.const_templates[cid.0].is_pub || target_mod == mod_id {
                        self.modules[mod_id.0]
                            .imported_consts
                            .insert(local_name.name.clone(), cid);
                        found = true;
                    }
                }
                if let Some(&sid) = self.modules[target_mod.0].statics.get(&name.name) {
                    if self.static_templates[sid.0].is_pub || target_mod == mod_id {
                        self.modules[mod_id.0]
                            .imported_statics
                            .insert(local_name.name.clone(), sid);
                        found = true;
                    }
                }
                if let Some(&fid) = self.modules[target_mod.0].fns.get(&name.name) {
                    if self.fn_templates[fid.0].is_pub || target_mod == mod_id {
                        self.modules[mod_id.0]
                            .imported_fns
                            .insert(local_name.name.clone(), fid);
                        found = true;
                    }
                }
                if !found {
                    self.diags.error(
                        "DL2001",
                        name.span,
                        format!(
                            "symbol `{}` not found or not public in module `{}`",
                            name.name, target_path
                        ),
                    );
                }
            }
        } else if let Some(last) = imp.path.last() {
            self.modules[mod_id.0]
                .mod_aliases
                .insert(last.name.clone(), target_mod);
        }
    }

    pub fn lookup_type_template_single(&self, mod_id: ModId, name: &str) -> Option<TypeTemplateId> {
        let m = &self.modules[mod_id.0];
        if let Some(&tid) = m.types.get(name) {
            return Some(tid);
        }
        if let Some(&tid) = m.imported_types.get(name) {
            return Some(tid);
        }
        if let Some(&tid) = self.modules[0].types.get(name) {
            return Some(tid);
        }
        None
    }

    pub fn lookup_type_template_path(
        &self,
        mod_id: ModId,
        path: &[Ident],
    ) -> Option<TypeTemplateId> {
        if path.is_empty() {
            return None;
        }
        if path.len() == 1 {
            return self.lookup_type_template_single(mod_id, &path[0].name);
        }
        let target_mod = self.resolve_mod_prefix(mod_id, &path[..path.len() - 1])?;
        let item_name = &path[path.len() - 1].name;
        let &tid = self.modules[target_mod.0].types.get(item_name)?;
        if self.type_templates[tid.0].is_pub || target_mod == mod_id {
            Some(tid)
        } else {
            None
        }
    }

    pub fn lookup_fn_template_single(&self, mod_id: ModId, name: &str) -> Option<FnTemplateId> {
        let m = &self.modules[mod_id.0];
        if let Some(&fid) = m.fns.get(name) {
            return Some(fid);
        }
        if let Some(&fid) = m.imported_fns.get(name) {
            return Some(fid);
        }
        None
    }

    pub fn lookup_fn_template_path(&self, mod_id: ModId, path: &[Ident]) -> Option<FnTemplateId> {
        if path.is_empty() {
            return None;
        }
        if path.len() == 1 {
            return self.lookup_fn_template_single(mod_id, &path[0].name);
        }
        let target_mod = self.resolve_mod_prefix(mod_id, &path[..path.len() - 1])?;
        let item_name = &path[path.len() - 1].name;
        let &fid = self.modules[target_mod.0].fns.get(item_name)?;
        if self.fn_templates[fid.0].is_pub || target_mod == mod_id {
            Some(fid)
        } else {
            None
        }
    }

    pub fn lookup_const_template_single(
        &self,
        mod_id: ModId,
        name: &str,
    ) -> Option<ConstTemplateId> {
        let m = &self.modules[mod_id.0];
        if let Some(&cid) = m.consts.get(name) {
            return Some(cid);
        }
        if let Some(&cid) = m.imported_consts.get(name) {
            return Some(cid);
        }
        None
    }

    pub fn lookup_static_template_single(
        &self,
        mod_id: ModId,
        name: &str,
    ) -> Option<StaticTemplateId> {
        let m = &self.modules[mod_id.0];
        if let Some(&sid) = m.statics.get(name) {
            return Some(sid);
        }
        if let Some(&sid) = m.imported_statics.get(name) {
            return Some(sid);
        }
        None
    }

    pub fn resolve_mod_prefix(&self, mod_id: ModId, prefix: &[Ident]) -> Option<ModId> {
        if prefix.len() == 1 {
            if let Some(&m) = self.modules[mod_id.0].mod_aliases.get(&prefix[0].name) {
                return Some(m);
            }
        }
        let full: String = prefix
            .iter()
            .map(|id| id.name.as_str())
            .collect::<Vec<_>>()
            .join(".");
        self.mod_by_path.get(&full).copied()
    }

    /// Eagerly instantiate all non-generic types, consts, and functions so all errors are caught.
    pub fn instantiate_non_generic_items(&mut self) {
        // 1. Consts
        let const_count = self.const_templates.len();
        for i in 0..const_count {
            self.instantiate_const(ConstTemplateId(i));
        }

        // 2. Non-generic types (skip prelude builtins 0 and 1 which are generic)
        let type_count = self.type_templates.len();
        for i in 2..type_count {
            if self.type_templates[i].generics.is_empty() {
                let span = self.type_template_span(TypeTemplateId(i));
                self.monomorphize_type(TypeTemplateId(i), Vec::new(), span);
            }
        }

        // 2b. Statics
        let static_count = self.static_templates.len();
        for i in 0..static_count {
            self.instantiate_static(StaticTemplateId(i));
        }

        // 3. Non-generic functions and methods on non-generic types
        let fn_count = self.fn_templates.len();
        for i in 0..fn_count {
            let tmpl = &self.fn_templates[i];
            if tmpl.impl_generics.is_empty() && tmpl.item.generics.is_empty() {
                let span = tmpl.span;
                self.monomorphize_fn(FnTemplateId(i), Vec::new(), span);
            }
        }

        // 4. Verify explicit `impl Interface for Type` declarations for non-generic types
        let explicit_impls = self.explicit_iface_impls.clone();
        for (mod_id, iface_name, target_tid, span) in explicit_impls {
            if self.type_templates[target_tid.0].generics.is_empty() {
                if let Some(&tid) = self.type_mono_cache.get(&(target_tid, Vec::new())) {
                    let ty = self.type_id_to_ty(tid);
                    self.verify_type_satisfies_interface(mod_id, &ty, &iface_name, span);
                }
            }
        }
    }

    pub fn type_template_span(&self, tid: TypeTemplateId) -> Span {
        match &self.type_templates[tid.0].kind {
            TypeTemplateKind::BuiltinOption
            | TypeTemplateKind::BuiltinResult
            | TypeTemplateKind::BuiltinOrdering => Span::default(),
            TypeTemplateKind::Struct { span, .. }
            | TypeTemplateKind::Enum { span, .. }
            | TypeTemplateKind::Distinct { span, .. }
            | TypeTemplateKind::Opaque { span, .. }
            | TypeTemplateKind::Bitfield { span, .. } => *span,
        }
    }

    pub fn ordering_ty(&mut self) -> Ty {
        let tid = self.monomorphize_type(self.ordering_tmpl, Vec::new(), Span::default());
        Ty::Enum(tid)
    }

    fn const_eval_to_hir(
        &mut self,
        ty: &Ty,
        val: ConstEvalVal,
        span: Span,
        name: &str,
    ) -> HirConstVal {
        match (ty, val) {
            (Ty::Prim(p), ConstEvalVal::Int(v)) if p.is_signed() => HirConstVal::Int(v),
            (Ty::Prim(p), ConstEvalVal::Int(v)) if p.is_unsigned() => {
                if v < 0 {
                    self.diags.error(
                        "DL2006",
                        span,
                        format!("negative value `{}` for unsigned const `{}`", v, name),
                    );
                    HirConstVal::Uint(0)
                } else {
                    HirConstVal::Uint(v as u128)
                }
            }
            (Ty::Prim(p), ConstEvalVal::Float(f)) if p.is_float() => HirConstVal::Float(f),
            (Ty::Prim(PrimType::Bool), ConstEvalVal::Bool(b)) => HirConstVal::Bool(b),
            (Ty::Slice(elem), ConstEvalVal::Str(s)) if **elem == Ty::Prim(PrimType::U8) => {
                HirConstVal::Str(s)
            }
            (Ty::Array { elem, len }, ConstEvalVal::Array(vals)) => {
                if vals.len() != *len {
                    self.diags.error(
                        "DL2002",
                        span,
                        format!(
                            "const `{}` array length mismatch: expected {}, found {}",
                            name,
                            len,
                            vals.len()
                        ),
                    );
                }
                let mut out = Vec::with_capacity(*len);
                for v in vals.into_iter().take(*len) {
                    out.push(self.const_eval_to_hir(elem, v, span, name));
                }
                HirConstVal::Array(out)
            }
            _ => {
                self.diags.error(
                    "DL2002",
                    span,
                    format!("const `{}` value does not match declared type", name),
                );
                HirConstVal::Int(0)
            }
        }
    }

    pub fn instantiate_const(&mut self, cid: ConstTemplateId) -> Option<ConstId> {
        if let Some(&id) = self.const_cache.get(&cid) {
            return Some(id);
        }
        let tmpl = self.const_templates[cid.0].clone();
        let env = GenericEnv::default();
        let ty = self.resolve_type_expr(tmpl.mod_id, &tmpl.item.ty, &env);
        let val = self.eval_const_expr(tmpl.mod_id, &tmpl.item.value, &env);
        let hir_val = match val {
            Some(v) => self.const_eval_to_hir(&ty, v, tmpl.item.value.span, &tmpl.item.name.name),
            None => {
                self.diags.error(
                    "DL2006",
                    tmpl.item.value.span,
                    format!("could not evaluate const `{}` at compile time", tmpl.item.name.name),
                );
                HirConstVal::Int(0)
            }
        };

        let id = ConstId(self.program.consts.len() as u32);
        let mod_path = self.modules[tmpl.mod_id.0].path.clone();
        let c_name = mangle_const_name(&mod_path, &tmpl.item.name.name, id);
        self.program.consts.push(HirConstDef {
            id,
            module_name: mod_path,
            name: tmpl.item.name.name.clone(),
            c_name,
            ty,
            value: hir_val,
            span: tmpl.span,
        });
        self.const_cache.insert(cid, id);
        Some(id)
    }

    pub fn instantiate_static(&mut self, sid: StaticTemplateId) -> Option<StaticId> {
        if let Some(&id) = self.static_cache.get(&sid) {
            return Some(id);
        }
        let tmpl = self.static_templates[sid.0].clone();
        let env = GenericEnv::default();
        let ty = self.resolve_type_expr(tmpl.mod_id, &tmpl.item.ty, &env);
        let section = extract_section_attr(tmpl.attrs, &mut self.diags);
        let is_extern = tmpl.attrs.iter().any(|a| a.name.name == "extern");

        let init = if is_extern {
            if let Some(ref val_expr) = tmpl.item.value {
                self.diags.error(
                    "DL2006",
                    val_expr.span,
                    format!(
                        "extern static `{}` cannot have an initializer",
                        tmpl.item.name.name
                    ),
                );
            }
            None
        } else {
            if !self.is_sync(&ty) {
                self.diags.push(
                    Diagnostic::error(
                        "DL4004",
                        tmpl.item.ty.span,
                        format!("static `{}` requires a `Sync` type", tmpl.item.name.name),
                    )
                    .with_help("wrap interior mutability in a synchronized lock (`SpinMutex[T]`, `RwLock[T]`, `Atomic*`) or mark a safe wrapper `@trusted_sync`"),
                );
            }
            if let Some(ref val_expr) = tmpl.item.value {
                let val = self.eval_static_init_val(
                    tmpl.mod_id,
                    &ty,
                    val_expr,
                    &env,
                    &tmpl.item.name.name,
                );
                Some(val)
            } else {
                self.diags.error(
                    "DL2006",
                    tmpl.span,
                    format!(
                        "non-extern static `{}` must have an initializer",
                        tmpl.item.name.name
                    ),
                );
                Some(HirConstVal::Int(0))
            }
        };

        let id = StaticId(self.program.statics.len() as u32);
        let mod_path = self.modules[tmpl.mod_id.0].path.clone();
        let c_name = if is_extern {
            tmpl.item.name.name.clone()
        } else {
            mangle_static_name(&mod_path, &tmpl.item.name.name, id)
        };
        self.program.statics.push(HirStaticDef {
            id,
            module_name: mod_path,
            name: tmpl.item.name.name.clone(),
            c_name,
            ty,
            init,
            is_extern,
            section,
            span: tmpl.span,
        });
        self.static_cache.insert(sid, id);
        Some(id)
    }

    fn eval_static_init_val(
        &mut self,
        mod_id: ModId,
        ty: &Ty,
        val_expr: &Expr,
        env: &GenericEnv,
        static_name: &str,
    ) -> HirConstVal {
        match ty {
            Ty::Atomic(prim) => {
                let mut parsed = None;
                if let ExprKind::Call { callee, args } = &val_expr.kind {
                    if let ExprKind::Field { base, field } = &callee.kind {
                        if field.name == "new" {
                            if let ExprKind::Ident(id) = &base.kind {
                                if let Some(ctor_prim) = AtomicPrim::from_type_name(&id.name) {
                                    parsed = Some((ctor_prim, args));
                                }
                            }
                        }
                    }
                }
                if let Some((ctor_prim, args)) = parsed {
                    if ctor_prim != *prim || args.len() != 1 {
                        self.diags.error(
                            "DL2002",
                            val_expr.span,
                            format!("invalid `{}.new` initializer for static `{}`", prim.name(), static_name),
                        );
                        return HirConstVal::Uint(0);
                    }
                    let inner_ty = Ty::Prim(prim.inner_prim());
                    let inner_v = self.eval_static_init_val(mod_id, &inner_ty, &args[0].expr, env, static_name);
                    HirConstVal::Atomic(Box::new(inner_v))
                } else {
                    self.diags.error(
                        "DL2006",
                        val_expr.span,
                        format!(
                            "atomic static `{}` must be initialized with `{}.new(const_expr)`",
                            static_name,
                            prim.name()
                        ),
                    );
                    HirConstVal::Uint(0)
                }
            }
            Ty::UnsafeCell(elem) => {
                if let ExprKind::Call { callee, args } = &val_expr.kind {
                    if let ExprKind::Field { base, field } = &callee.kind {
                        let is_uc = match &base.kind {
                            ExprKind::Ident(id) => id.name == "UnsafeCell",
                            ExprKind::Specialize { lhs, .. } => {
                                matches!(&lhs.kind, ExprKind::Ident(id) if id.name == "UnsafeCell")
                            }
                            _ => false,
                        };
                        if is_uc && field.name == "new" && args.len() == 1 {
                            let inner_v = self.eval_static_init_val(
                                mod_id,
                                elem,
                                &args[0].expr,
                                env,
                                static_name,
                            );
                            return HirConstVal::UnsafeCell(Box::new(inner_v));
                        }
                    }
                }
                self.diags.error(
                    "DL2006",
                    val_expr.span,
                    format!(
                        "`UnsafeCell` in static `{}` must be initialized with `UnsafeCell[T].new(const_expr)`",
                        static_name
                    ),
                );
                HirConstVal::Int(0)
            }
            Ty::Prim(p) => {
                let val = self.eval_const_expr(mod_id, val_expr, env);
                match (p, val) {
                    (p, Some(ConstEvalVal::Int(v))) if p.is_signed() => HirConstVal::Int(v),
                    (p, Some(ConstEvalVal::Int(v))) if p.is_unsigned() => {
                        if v < 0 {
                            self.diags.error(
                                "DL2006",
                                val_expr.span,
                                format!("negative value `{}` for unsigned static `{}`", v, static_name),
                            );
                            HirConstVal::Uint(0)
                        } else {
                            HirConstVal::Uint(v as u128)
                        }
                    }
                    (p, Some(ConstEvalVal::Float(f))) if p.is_float() => HirConstVal::Float(f),
                    (PrimType::Bool, Some(ConstEvalVal::Bool(b))) => HirConstVal::Bool(b),
                    (PrimType::Unit, _) => HirConstVal::Int(0),
                    _ => {
                        self.diags.error(
                            "DL2006",
                            val_expr.span,
                            format!("could not evaluate static `{}` initializer at compile time", static_name),
                        );
                        HirConstVal::Int(0)
                    }
                }
            }
            Ty::Distinct(tid) => {
                let uty = match self.program.get_type(*tid) {
                    HirTypeDef::Distinct(d) => d.underlying.clone(),
                    _ => Ty::UNIT,
                };
                if let ExprKind::Call { args, .. } = &val_expr.kind {
                    if args.len() == 1 {
                        return self.eval_static_init_val(mod_id, &uty, &args[0].expr, env, static_name);
                    }
                }
                self.eval_static_init_val(mod_id, &uty, val_expr, env, static_name)
            }
            Ty::Array { elem, len } => {
                match &val_expr.kind {
                    ExprKind::ArrayLit(elems) => {
                        let vals: Vec<HirConstVal> = elems
                            .iter()
                            .take(*len)
                            .map(|e| self.eval_static_init_val(mod_id, elem, e, env, static_name))
                            .collect();
                        HirConstVal::Array(vals)
                    }
                    ExprKind::ArrayRepeat { value, .. } => {
                        let v = self.eval_static_init_val(mod_id, elem, value, env, static_name);
                        HirConstVal::Array(vec![v; *len])
                    }
                    _ => {
                        self.diags.error(
                            "DL2006",
                            val_expr.span,
                            format!("could not evaluate array static `{}` at compile time", static_name),
                        );
                        HirConstVal::Array(Vec::new())
                    }
                }
            }
            Ty::Tuple(elems) => {
                if let ExprKind::TupleLit(es) = &val_expr.kind {
                    let vals: Vec<HirConstVal> = es
                        .iter()
                        .zip(elems.iter())
                        .map(|(e, t)| self.eval_static_init_val(mod_id, t, e, env, static_name))
                        .collect();
                    HirConstVal::Tuple(vals)
                } else {
                    self.diags.error(
                        "DL2006",
                        val_expr.span,
                        format!("could not evaluate tuple static `{}` at compile time", static_name),
                    );
                    HirConstVal::Tuple(Vec::new())
                }
            }
            Ty::Struct(tid) => {
                let sfields: Vec<(String, Ty)> = match self.program.get_type(*tid) {
                    HirTypeDef::Struct(s) => s.fields.iter().map(|f| (f.name.clone(), f.ty.clone())).collect(),
                    _ => Vec::new(),
                };
                match &val_expr.kind {
                    ExprKind::StructLit { fields, .. } => {
                        let mut out = Vec::with_capacity(sfields.len());
                        for (fidx, (fname, fty)) in sfields.iter().enumerate() {
                            if let Some((_, fexpr)) = fields.iter().find(|(n, _)| &n.name == fname) {
                                let fv = self.eval_static_init_val(mod_id, fty, fexpr, env, static_name);
                                out.push((fidx, fv));
                            } else {
                                self.diags.error(
                                    "DL2002",
                                    val_expr.span,
                                    format!("missing field `{}` in static struct initializer", fname),
                                );
                                out.push((fidx, HirConstVal::Int(0)));
                            }
                        }
                        HirConstVal::Struct(out)
                    }
                    ExprKind::Call { callee, args } => {
                        // Support simple single-return `Type.new(const_args...)` constructors in statics!
                        if let ExprKind::Field { field, .. } = &callee.kind {
                            if let Some((tmpl_id, _)) = self.type_mono_args.get(tid).cloned() {
                                if let Some(&fid) = self.impl_methods.get(&tmpl_id).and_then(|m| m.get(&field.name)) {
                                    let ftmpl = self.fn_templates[fid.0].clone();
                                    if let Some(ref body) = ftmpl.item.body {
                                        if body.stmts.len() == 1 {
                                            if let StmtKind::Return(Some(ref ret_e)) = body.stmts[0].kind {
                                                // Bind const params into env
                                                let mut sub_env = env.clone();
                                                let mut ok_params = args.len() == ftmpl.item.params.len();
                                                let mut param_expr_map: HashMap<String, &Expr> = HashMap::new();
                                                if ok_params {
                                                    for (p, a) in ftmpl.item.params.iter().zip(args.iter()) {
                                                        param_expr_map.insert(p.name.name.clone(), &a.expr);
                                                        if let Some(ConstEvalVal::Int(iv)) =
                                                            self.eval_const_expr(mod_id, &a.expr, env)
                                                        {
                                                            sub_env.consts.insert(p.name.name.clone(), iv);
                                                        }
                                                    }
                                                }
                                                if ok_params {
                                                    if let ExprKind::StructLit { fields, .. } = &ret_e.kind {
                                                        let mut out = Vec::with_capacity(sfields.len());
                                                        for (fidx, (fname, fty)) in sfields.iter().enumerate() {
                                                            if let Some((_, fexpr)) = fields.iter().find(|(n, _)| &n.name == fname) {
                                                                // Substitute direct param ident or UnsafeCell.new(param)
                                                                let resolved_expr = substitute_static_param(fexpr, &param_expr_map);
                                                                let fv = self.eval_static_init_val(
                                                                    ftmpl.mod_id,
                                                                    fty,
                                                                    &resolved_expr,
                                                                    &sub_env,
                                                                    static_name,
                                                                );
                                                                out.push((fidx, fv));
                                                            } else {
                                                                ok_params = false;
                                                            }
                                                        }
                                                        if ok_params {
                                                            return HirConstVal::Struct(out);
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        self.diags.error(
                            "DL2006",
                            val_expr.span,
                            format!(
                                "could not evaluate static struct `{}` constructor at compile time",
                                static_name
                            ),
                        );
                        HirConstVal::Struct(Vec::new())
                    }
                    _ => {
                        self.diags.error(
                            "DL2006",
                            val_expr.span,
                            format!(
                                "static struct `{}` must be initialized with a struct literal or const constructor",
                                static_name
                            ),
                        );
                        HirConstVal::Struct(Vec::new())
                    }
                }
            }
            _ => {
                self.diags.error(
                    "DL2002",
                    val_expr.span,
                    format!(
                        "unsupported static type for `{}`",
                        static_name
                    ),
                );
                HirConstVal::Int(0)
            }
        }
    }

    pub fn is_send(&self, ty: &Ty) -> bool {
        let mut visited = std::collections::HashSet::new();
        self.is_send_rec(ty, &mut visited)
    }

    fn is_send_rec(&self, ty: &Ty, visited: &mut std::collections::HashSet<TypeId>) -> bool {
        match ty {
            Ty::Prim(_) | Ty::Atomic(_) | Ty::Bitfield(_) | Ty::FnPtr { .. } | Ty::Never => true,
            Ty::Ptr { .. } => false,
            Ty::UnsafeCell(elem) => self.is_send_rec(elem, visited),
            Ty::Slice(elem) => self.is_sync_rec(elem, visited),
            Ty::MutSlice(elem) => self.is_send_rec(elem, visited),
            Ty::Array { elem, .. } => self.is_send_rec(elem, visited),
            Ty::Tuple(elems) => elems.iter().all(|e| self.is_send_rec(e, visited)),
            Ty::Struct(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                let meta = self.type_meta.get(id);
                if let Some(m) = meta {
                    if m.cpu_local || m.not_send {
                        return false;
                    }
                    if m.trusted_send {
                        // A `@trusted_send` wrapper like `SpinMutex[T]` is `Send` whenever all `UnsafeCell[T]` payloads are `Send`.
                        if let HirTypeDef::Struct(s) = self.program.get_type(*id) {
                            return s.fields.iter().all(|f| match &f.ty {
                                Ty::UnsafeCell(inner) => self.is_send_rec(inner, visited),
                                Ty::Ptr { .. } => true,
                                other => self.is_send_rec(other, visited),
                            });
                        }
                        return true;
                    }
                }
                if let HirTypeDef::Struct(s) = self.program.get_type(*id) {
                    s.fields.iter().all(|f| self.is_send_rec(&f.ty, visited))
                } else {
                    true
                }
            }
            Ty::Enum(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                if let HirTypeDef::Enum(e) = self.program.get_type(*id) {
                    e.variants
                        .iter()
                        .all(|v| v.fields.iter().all(|f| self.is_send_rec(f, visited)))
                } else {
                    true
                }
            }
            Ty::Distinct(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                if let HirTypeDef::Distinct(d) = self.program.get_type(*id) {
                    self.is_send_rec(&d.underlying, visited)
                } else {
                    true
                }
            }
        }
    }

    pub fn is_sync(&self, ty: &Ty) -> bool {
        let mut visited = std::collections::HashSet::new();
        self.is_sync_rec(ty, &mut visited)
    }

    fn is_sync_rec(&self, ty: &Ty, visited: &mut std::collections::HashSet<TypeId>) -> bool {
        match ty {
            Ty::Prim(_) | Ty::Atomic(_) | Ty::Bitfield(_) | Ty::FnPtr { .. } | Ty::Never => true,
            Ty::Ptr { .. } | Ty::UnsafeCell(_) => false,
            Ty::Slice(elem) | Ty::MutSlice(elem) | Ty::Array { elem, .. } => {
                self.is_sync_rec(elem, visited)
            }
            Ty::Tuple(elems) => elems.iter().all(|e| self.is_sync_rec(e, visited)),
            Ty::Struct(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                let meta = self.type_meta.get(id);
                if let Some(m) = meta {
                    if m.not_sync || m.cpu_local {
                        return false;
                    }
                    if m.trusted_sync_shared {
                        // Shared-read lock wrapper (e.g. `RwLock[T]`): `Sync` iff all `UnsafeCell[T]` inner types
                        // and generic type arguments are BOTH `Send` AND `Sync`!
                        let generics_ok = self
                            .type_mono_args
                            .get(id)
                            .map(|(_, args)| {
                                args.iter().all(|a| match a {
                                    MonoArg::Type(t) => self.is_send(t) && self.is_sync_rec(t, visited),
                                    _ => true,
                                })
                            })
                            .unwrap_or(true);
                        if !generics_ok {
                            return false;
                        }
                        if let HirTypeDef::Struct(s) = self.program.get_type(*id) {
                            return s.fields.iter().all(|f| match &f.ty {
                                Ty::UnsafeCell(inner) => {
                                    self.is_send(inner) && self.is_sync_rec(inner, visited)
                                }
                                Ty::Ptr { .. } => true,
                                other => self.is_sync_rec(other, visited),
                            });
                        }
                        return true;
                    }
                    if m.trusted_sync {
                        // Synchronized lock wrapper (e.g. `SpinMutex[T]`): `Sync` iff all `UnsafeCell[T]` inner types are `Send`!
                        if let HirTypeDef::Struct(s) = self.program.get_type(*id) {
                            return s.fields.iter().all(|f| match &f.ty {
                                Ty::UnsafeCell(inner) => self.is_send(inner),
                                Ty::Ptr { .. } => true,
                                other => self.is_sync_rec(other, visited),
                            });
                        }
                        return true;
                    }
                }
                if let HirTypeDef::Struct(s) = self.program.get_type(*id) {
                    s.fields.iter().all(|f| self.is_sync_rec(&f.ty, visited))
                } else {
                    true
                }
            }
            Ty::Enum(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                if let HirTypeDef::Enum(e) = self.program.get_type(*id) {
                    e.variants
                        .iter()
                        .all(|v| v.fields.iter().all(|f| self.is_sync_rec(f, visited)))
                } else {
                    true
                }
            }
            Ty::Distinct(id) => {
                if !visited.insert(*id) {
                    return true;
                }
                if let HirTypeDef::Distinct(d) = self.program.get_type(*id) {
                    self.is_sync_rec(&d.underlying, visited)
                } else {
                    true
                }
            }
        }
    }

    pub fn lookup_interface(&self, mod_id: ModId, name: &str) -> Option<(ModId, InterfaceTemplate<'a>)> {
        if let Some(it) = self.interfaces.get(&(mod_id, name.to_string())) {
            return Some((mod_id, it.clone()));
        }
        for ((m, n), it) in &self.interfaces {
            if n == name && (it.is_pub || *m == mod_id) {
                return Some((*m, it.clone()));
            }
        }
        None
    }

    pub fn check_type_bounds(
        &mut self,
        mod_id: ModId,
        ty: &Ty,
        bounds: &[Ident],
        span: Span,
    ) {
        for b in bounds {
            match b.name.as_str() {
                "Send" => {
                    if !self.is_send(ty) {
                        self.diags.error(
                            "DL4004",
                            span,
                            "type argument does not satisfy `Send` bound",
                        );
                    }
                }
                "Sync" => {
                    if !self.is_sync(ty) {
                        self.diags.error(
                            "DL4004",
                            span,
                            "type argument does not satisfy `Sync` bound",
                        );
                    }
                }
                iface_name => {
                    self.verify_type_satisfies_interface(mod_id, ty, iface_name, span);
                }
            }
        }
    }

    pub fn verify_type_satisfies_interface(
        &mut self,
        mod_id: ModId,
        ty: &Ty,
        iface_name: &str,
        span: Span,
    ) {
        let Some((iface_mod, iface_tmpl)) = self.lookup_interface(mod_id, iface_name) else {
            self.diags.error(
                "DL2001",
                span,
                format!("unknown interface or bound `{}`", iface_name),
            );
            return;
        };
        let (target_tid, target_mono_args) = match ty {
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                match self.type_mono_args.get(id).cloned() {
                    Some((t, args)) => (Some(t), args),
                    None => (None, Vec::new()),
                }
            }
            _ => (None, Vec::new()),
        };
        let Some(target_tid) = target_tid else {
            self.diags.error(
                "DL2009",
                span,
                format!("type does not implement interface `{}`", iface_name),
            );
            return;
        };
        let methods_map = self.impl_methods.get(&target_tid).cloned().unwrap_or_default();
        let target_name = self.type_templates[target_tid.0].name.clone();
        let mut iface_env = GenericEnv::default();
        iface_env.self_ty = Some(ty.clone());

        for req_m in &iface_tmpl.item.methods {
            let Some(&fid) = methods_map.get(&req_m.name.name) else {
                self.diags.error(
                    "DL2009",
                    span,
                    format!(
                        "type `{}` is missing method `{}` required by interface `{}`",
                        target_name, req_m.name.name, iface_name
                    ),
                );
                continue;
            };
            let impl_tmpl = self.fn_templates[fid.0].clone();
            let impl_fn = impl_tmpl.item;
            if impl_fn.params.len() != req_m.params.len() {
                self.diags.error(
                    "DL2009",
                    span,
                    format!(
                        "method `{}` on `{}` has {} params, but interface `{}` requires {}",
                        req_m.name.name,
                        target_name,
                        impl_fn.params.len(),
                        iface_name,
                        req_m.params.len()
                    ),
                );
                continue;
            }
            let impl_env = self.build_fn_generic_env(&impl_tmpl, &target_mono_args);
            for (idx, (ip, rp)) in impl_fn.params.iter().zip(req_m.params.iter()).enumerate() {
                if ip.mode != rp.mode {
                    self.diags.error(
                        "DL2009",
                        span,
                        format!(
                            "parameter mode mismatch in method `{}` for interface `{}`",
                            req_m.name.name, iface_name
                        ),
                    );
                }
                let impl_pty = match &ip.ty {
                    Some(te) => self.resolve_type_expr(impl_tmpl.mod_id, te, &impl_env),
                    None => ty.clone(),
                };
                let req_pty = match &rp.ty {
                    Some(te) => self.resolve_type_expr(iface_mod, te, &iface_env),
                    None => ty.clone(),
                };
                if impl_pty != req_pty {
                    self.diags.error(
                        "DL2009",
                        span,
                        format!(
                            "parameter {} type mismatch in method `{}` on `{}` for interface `{}`",
                            idx, req_m.name.name, target_name, iface_name
                        ),
                    );
                }
            }
            let impl_ret = match &impl_fn.ret {
                Some(r) => self.resolve_type_expr(impl_tmpl.mod_id, r, &impl_env),
                None => Ty::UNIT,
            };
            let req_ret = match &req_m.ret {
                Some(r) => self.resolve_type_expr(iface_mod, r, &iface_env),
                None => Ty::UNIT,
            };
            if impl_ret != req_ret {
                self.diags.error(
                    "DL2009",
                    span,
                    format!(
                        "return type mismatch in method `{}` on `{}` for interface `{}`",
                        req_m.name.name, target_name, iface_name
                    ),
                );
            }
            let req_caps = self.resolve_cap_spec(&req_m.caps, &iface_env);
            let impl_caps = self.resolve_cap_spec(&impl_fn.caps, &impl_env);
            if !impl_caps.is_subset_of(req_caps) {
                self.diags.error(
                    "DL4001",
                    span,
                    format!(
                        "method `{}` requires more capabilities than declared by interface `{}`",
                        req_m.name.name, iface_name
                    ),
                );
            }
            let req_lvl = Self::extract_lock_level(&req_m.caps);
            let impl_lvl = Self::extract_lock_level(&impl_fn.caps);
            if !lock_level_le(impl_lvl.map(|v| v as u32), req_lvl.map(|v| v as u32)) {
                self.diags.error(
                    "DL4005",
                    span,
                    format!(
                        "method `{}` requires a higher `LockLevel` than declared by interface `{}`",
                        req_m.name.name, iface_name
                    ),
                );
            }
        }
    }

    pub fn resolve_dyn_interface(&mut self, mod_id: ModId, iface_name: &str, span: Span) -> Ty {
        let Some((iface_mod, iface_tmpl)) = self.lookup_interface(mod_id, iface_name) else {
            self.diags.error(
                "DL2001",
                span,
                format!("unknown interface `{}` in `dyn {}`", iface_name, iface_name),
            );
            return Ty::UNIT;
        };
        let key = (iface_mod, iface_name.to_string());
        if let Some(info) = self.dyn_interfaces.get(&key) {
            return Ty::Struct(info.fat_type_id);
        }
        // Check object safety: `own self` methods are forbidden on `dyn Interface`.
        for m in &iface_tmpl.item.methods {
            if let Some(first) = m.params.first() {
                if first.mode == ParamMode::Own {
                    self.diags.error(
                        "DL2009",
                        span,
                        format!(
                            "interface `{}` is not object-safe for `dyn {}`: method `{}` takes `own self`",
                            iface_name, iface_name, m.name.name
                        ),
                    );
                }
            }
        }
        // Build VTable struct + Fat pointer struct `{ data: *mut u8, vtable: *VTable }`
        let env = GenericEnv::default();
        let mut vt_fields = Vec::new();
        let mut method_sigs = Vec::new();
        for m in &iface_tmpl.item.methods {
            let self_mode = m.params.first().map(|p| p.mode).unwrap_or(ParamMode::Read);
            let mut fn_params = vec![(
                ParamMode::Read,
                Ty::Ptr {
                    is_mut: self_mode == ParamMode::Inout,
                    elem: Box::new(Ty::Prim(PrimType::U8)),
                },
            )];
            let mut user_params = Vec::new();
            for p in m.params.iter().skip(1) {
                let pt = match &p.ty {
                    Some(te) => self.resolve_type_expr(iface_mod, te, &env),
                    None => Ty::UNIT,
                };
                fn_params.push((p.mode, pt.clone()));
                user_params.push((p.mode, pt));
            }
            let ret_ty = match &m.ret {
                Some(r) => self.resolve_type_expr(iface_mod, r, &env),
                None => Ty::UNIT,
            };
            let caps = self.resolve_cap_spec(&m.caps, &env);
            let lock_level = Self::extract_lock_level(&m.caps).map(|v| v as u32);
            let fn_ptr_ty = Ty::FnPtr {
                params: fn_params,
                ret: Box::new(ret_ty.clone()),
                caps,
                lock_level,
            };
            vt_fields.push(HirStructField {
                name: m.name.name.clone(),
                ty: fn_ptr_ty,
                is_pub: true,
                offset: None,
                span: m.name.span,
            });
            method_sigs.push((m.name.name.clone(), self_mode, user_params, ret_ty, caps, lock_level));
        }

        let iface_mod_path = self.modules[iface_mod.0].path.clone();
        let vtable_type_id = TypeId(self.program.types.len() as u32);
        let vt_c_name = format!("dl_vtable_{}_{}", sanitize_c_ident(iface_name), vtable_type_id.0);
        self.program.types.push(HirTypeDef::Struct(HirStructDef {
            id: vtable_type_id,
            module_name: iface_mod_path.clone(),
            name: format!("__vtable_{}", iface_name),
            c_name: vt_c_name,
            is_linear: false,
            is_scoped_guard: false,
            is_dyn_interface: false,
            is_opaque: false,
            repr_c: false,
            packed: false,
            align: None,
            fields: vt_fields,
            kind: Kind::Copy,
            span,
        }));

        let fat_type_id = TypeId(self.program.types.len() as u32);
        let fat_c_name = format!("dl_dyn_{}_{}", sanitize_c_ident(iface_name), fat_type_id.0);
        self.program.types.push(HirTypeDef::Struct(HirStructDef {
            id: fat_type_id,
            module_name: iface_mod_path,
            name: format!("dyn {}", iface_name),
            c_name: fat_c_name,
            is_linear: false,
            is_scoped_guard: false,
            is_dyn_interface: true,
            is_opaque: false,
            repr_c: false,
            packed: false,
            align: None,
            fields: vec![
                HirStructField {
                    name: "data".to_string(),
                    ty: Ty::Ptr {
                        is_mut: true,
                        elem: Box::new(Ty::Prim(PrimType::U8)),
                    },
                    is_pub: true,
                    offset: None,
                    span,
                },
                HirStructField {
                    name: "vtable".to_string(),
                    ty: Ty::Ptr {
                        is_mut: false,
                        elem: Box::new(Ty::Struct(vtable_type_id)),
                    },
                    is_pub: true,
                    offset: None,
                    span,
                },
            ],
            kind: Kind::Copy,
            span,
        }));

        self.dyn_type_to_iface.insert(fat_type_id, key.clone());
        self.dyn_interfaces.insert(
            key,
            DynInterfaceInfo {
                iface_name: iface_name.to_string(),
                iface_mod,
                vtable_type_id,
                fat_type_id,
                methods: method_sigs,
            },
        );
        Ty::Struct(fat_type_id)
    }

    fn hir_const_to_eval_val(val: &HirConstVal) -> ConstEvalVal {
        match val {
            HirConstVal::Int(v) => ConstEvalVal::Int(*v),
            HirConstVal::Uint(v) => ConstEvalVal::Int(*v as i128),
            HirConstVal::Float(f) => ConstEvalVal::Float(*f),
            HirConstVal::Bool(b) => ConstEvalVal::Bool(*b),
            HirConstVal::Str(s) => ConstEvalVal::Str(s.clone()),
            HirConstVal::Array(elems) => {
                ConstEvalVal::Array(elems.iter().map(Self::hir_const_to_eval_val).collect())
            }
            HirConstVal::Atomic(inner) | HirConstVal::UnsafeCell(inner) => {
                Self::hir_const_to_eval_val(inner)
            }
            HirConstVal::Tuple(_) | HirConstVal::Struct(_) | HirConstVal::FnRef(_) => ConstEvalVal::Int(0),
        }
    }

    fn const_expr_unsigned_bits(
        &mut self,
        mod_id: ModId,
        expr: &Expr,
        env: &GenericEnv,
    ) -> Option<u32> {
        match &expr.kind {
            ExprKind::Int { suffix: Some(s), .. } => match s.as_str() {
                "u8" => Some(8),
                "u16" => Some(16),
                "u32" => Some(32),
                "u64" | "usize" => Some(64),
                _ => None,
            },
            ExprKind::Cast { ty, .. } => match self.resolve_type_expr(mod_id, ty, env) {
                Ty::Prim(PrimType::U8) => Some(8),
                Ty::Prim(PrimType::U16) => Some(16),
                Ty::Prim(PrimType::U32) => Some(32),
                Ty::Prim(PrimType::U64 | PrimType::Usize) => Some(64),
                _ => None,
            },
            ExprKind::Ident(id) => {
                let cid = self.lookup_const_template_single(mod_id, &id.name)?;
                let hir_cid = self.instantiate_const(cid)?;
                match self.program.get_const(hir_cid).ty {
                    Ty::Prim(PrimType::U8) => Some(8),
                    Ty::Prim(PrimType::U16) => Some(16),
                    Ty::Prim(PrimType::U32) => Some(32),
                    Ty::Prim(PrimType::U64 | PrimType::Usize) => Some(64),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    pub fn eval_const_expr(
        &mut self,
        mod_id: ModId,
        expr: &Expr,
        env: &GenericEnv,
    ) -> Option<ConstEvalVal> {
        match &expr.kind {
            ExprKind::Int { value, .. } => Some(ConstEvalVal::Int(*value as i128)),
            ExprKind::Float { value, .. } => Some(ConstEvalVal::Float(*value)),
            ExprKind::Bool(b) => Some(ConstEvalVal::Bool(*b)),
            ExprKind::Char(c) => Some(ConstEvalVal::Int(*c as i128)),
            ExprKind::Str(s) => Some(ConstEvalVal::Str(s.clone())),
            ExprKind::ArrayLit(elems) => {
                let mut vals = Vec::with_capacity(elems.len());
                for e in elems {
                    vals.push(self.eval_const_expr(mod_id, e, env)?);
                }
                Some(ConstEvalVal::Array(vals))
            }
            ExprKind::ArrayRepeat { value, count } => {
                let val = self.eval_const_expr(mod_id, value, env)?;
                let n = match self.eval_const_expr(mod_id, count, env)? {
                    ConstEvalVal::Int(n) if n >= 0 => usize::try_from(n).ok()?,
                    _ => return None,
                };
                Some(ConstEvalVal::Array(vec![val; n]))
            }
            ExprKind::Ident(id) => {
                if let Some(&v) = env.consts.get(&id.name) {
                    return Some(ConstEvalVal::Int(v));
                }
                if let Some(cid) = self.lookup_const_template_single(mod_id, &id.name) {
                    let hir_cid = self.instantiate_const(cid)?;
                    let val = self.program.get_const(hir_cid).value.clone();
                    return Some(Self::hir_const_to_eval_val(&val));
                }
                None
            }
            ExprKind::Field { base, field } => {
                if let ExprKind::Ident(id) = &base.kind {
                    if let Some(prim) = PrimType::from_name(&id.name) {
                        if prim.is_int() {
                            return match field.name.as_str() {
                                "BITS" => Some(ConstEvalVal::Int(match prim {
                                    PrimType::I8 | PrimType::U8 => 8,
                                    PrimType::I16 | PrimType::U16 => 16,
                                    PrimType::I32 | PrimType::U32 => 32,
                                    PrimType::I64 | PrimType::U64 | PrimType::Isize | PrimType::Usize => 64,
                                    _ => return None,
                                })),
                                "MAX" => Some(ConstEvalVal::Int(match prim {
                                    PrimType::U8 => u8::MAX as i128,
                                    PrimType::U16 => u16::MAX as i128,
                                    PrimType::U32 => u32::MAX as i128,
                                    PrimType::U64 | PrimType::Usize => u64::MAX as i128,
                                    PrimType::I8 => i8::MAX as i128,
                                    PrimType::I16 => i16::MAX as i128,
                                    PrimType::I32 => i32::MAX as i128,
                                    PrimType::I64 | PrimType::Isize => i64::MAX as i128,
                                    _ => return None,
                                })),
                                "MIN" => Some(ConstEvalVal::Int(match prim {
                                    PrimType::U8 | PrimType::U16 | PrimType::U32 | PrimType::U64 | PrimType::Usize => 0,
                                    PrimType::I8 => i8::MIN as i128,
                                    PrimType::I16 => i16::MIN as i128,
                                    PrimType::I32 => i32::MIN as i128,
                                    PrimType::I64 | PrimType::Isize => i64::MIN as i128,
                                    _ => return None,
                                })),
                                _ => None,
                            };
                        }
                    }
                }
                None
            }
            ExprKind::Unary { op, expr: inner } => {
                let v = self.eval_const_expr(mod_id, inner, env)?;
                match (op, v) {
                    (UnaryOp::Neg, ConstEvalVal::Int(n)) => Some(ConstEvalVal::Int(n.wrapping_neg())),
                    (UnaryOp::Neg, ConstEvalVal::Float(f)) => Some(ConstEvalVal::Float(-f)),
                    (UnaryOp::Not, ConstEvalVal::Bool(b)) => Some(ConstEvalVal::Bool(!b)),
                    (UnaryOp::BitNot, ConstEvalVal::Int(n)) => {
                        if let Some(bits) = self.const_expr_unsigned_bits(mod_id, inner, env) {
                            let mask: i128 = if bits == 64 {
                                u64::MAX as i128
                            } else {
                                (1i128 << bits) - 1
                            };
                            Some(ConstEvalVal::Int((!n) & mask))
                        } else {
                            Some(ConstEvalVal::Int(!n))
                        }
                    }
                    _ => None,
                }
            }
            ExprKind::Binary { op, lhs, rhs } => {
                let l = self.eval_const_expr(mod_id, lhs, env)?;
                let r = self.eval_const_expr(mod_id, rhs, env)?;
                match (l, r) {
                    (ConstEvalVal::Int(a), ConstEvalVal::Int(b)) => match op {
                        BinaryOp::Add | BinaryOp::WrapAdd => Some(ConstEvalVal::Int(a.wrapping_add(b))),
                        BinaryOp::Sub | BinaryOp::WrapSub => Some(ConstEvalVal::Int(a.wrapping_sub(b))),
                        BinaryOp::Mul | BinaryOp::WrapMul => Some(ConstEvalVal::Int(a.wrapping_mul(b))),
                        BinaryOp::Div => if b != 0 { Some(ConstEvalVal::Int(a / b)) } else { None },
                        BinaryOp::Rem => if b != 0 { Some(ConstEvalVal::Int(a % b)) } else { None },
                        BinaryOp::BitAnd => Some(ConstEvalVal::Int(a & b)),
                        BinaryOp::BitOr => Some(ConstEvalVal::Int(a | b)),
                        BinaryOp::BitXor => Some(ConstEvalVal::Int(a ^ b)),
                        BinaryOp::Shl => Some(ConstEvalVal::Int(a.wrapping_shl(b as u32))),
                        BinaryOp::Shr => Some(ConstEvalVal::Int(a.wrapping_shr(b as u32))),
                        BinaryOp::Eq => Some(ConstEvalVal::Bool(a == b)),
                        BinaryOp::Ne => Some(ConstEvalVal::Bool(a != b)),
                        BinaryOp::Lt => Some(ConstEvalVal::Bool(a < b)),
                        BinaryOp::Le => Some(ConstEvalVal::Bool(a <= b)),
                        BinaryOp::Gt => Some(ConstEvalVal::Bool(a > b)),
                        BinaryOp::Ge => Some(ConstEvalVal::Bool(a >= b)),
                        _ => None,
                    },
                    (ConstEvalVal::Bool(a), ConstEvalVal::Bool(b)) => match op {
                        BinaryOp::And => Some(ConstEvalVal::Bool(a && b)),
                        BinaryOp::Or => Some(ConstEvalVal::Bool(a || b)),
                        BinaryOp::Eq => Some(ConstEvalVal::Bool(a == b)),
                        BinaryOp::Ne => Some(ConstEvalVal::Bool(a != b)),
                        _ => None,
                    },
                    _ => None,
                }
            }
            ExprKind::Cast { expr: inner, ty } => {
                let v = self.eval_const_expr(mod_id, inner, env)?;
                let target = self.resolve_type_expr(mod_id, ty, env);
                match (v, target) {
                    (ConstEvalVal::Int(n), Ty::Prim(p)) if p.is_int() => Some(ConstEvalVal::Int(n)),
                    (ConstEvalVal::Int(n), Ty::Prim(p)) if p.is_float() => Some(ConstEvalVal::Float(n as f64)),
                    (ConstEvalVal::Bool(b), Ty::Prim(p)) if p.is_int() => {
                        Some(ConstEvalVal::Int(if b { 1 } else { 0 }))
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }

    pub fn eval_const_usize(
        &mut self,
        mod_id: ModId,
        expr: &Expr,
        env: &GenericEnv,
    ) -> Option<usize> {
        match self.eval_const_expr(mod_id, expr, env) {
            Some(ConstEvalVal::Int(n)) if n >= 0 => usize::try_from(n).ok(),
            _ => {
                self.diags.error(
                    "DL2006",
                    expr.span,
                    "expected non-negative compile-time `usize` constant",
                );
                None
            }
        }
    }

    pub fn resolve_cap_spec(&mut self, spec: &Option<CapSpec>, env: &GenericEnv) -> CapSet {
        let Some(spec) = spec else {
            return CapSet::EMPTY;
        };
        let mut set = CapSet::EMPTY;
        for entry in &spec.entries {
            match entry {
                CapEntry::Name(id) => {
                    if let Some(cap) = Cap::from_name(&id.name) {
                        set = set.union(CapSet::single(cap));
                    } else if let Some(&row_caps) = env.caps.get(&id.name) {
                        set = set.union(row_caps);
                    } else {
                        self.diags.error(
                            "DL2001",
                            id.span,
                            format!("unknown capability `{}`", id.name),
                        );
                    }
                }
                CapEntry::Spread(id) => {
                    if let Some(&row_caps) = env.caps.get(&id.name) {
                        set = set.union(row_caps);
                    } else {
                        self.diags.error(
                            "DL2001",
                            id.span,
                            format!("unknown capability row parameter `{}`", id.name),
                        );
                    }
                }
                CapEntry::LockLevel(_, _) => {}
            }
        }
        set
    }

    pub fn extract_lock_level(spec: &Option<CapSpec>) -> Option<u16> {
        let spec = spec.as_ref()?;
        let mut level: Option<u16> = None;
        for entry in &spec.entries {
            if let CapEntry::LockLevel(n, _) = entry {
                level = Some(level.map_or(*n, |cur| cur.max(*n)));
            }
        }
        level
    }

    pub fn resolve_type_expr(&mut self, mod_id: ModId, ty_expr: &TypeExpr, env: &GenericEnv) -> Ty {
        match &ty_expr.kind {
            TypeExprKind::Unit => Ty::UNIT,
            TypeExprKind::Tuple(elems) => {
                let resolved = elems
                    .iter()
                    .map(|e| self.resolve_type_expr(mod_id, e, env))
                    .collect();
                Ty::Tuple(resolved)
            }
            TypeExprKind::Named { path, args } => {
                if path.len() == 1 {
                    let name = &path[0].name;
                    if name == "Self" {
                        if let Some(self_ty) = &env.self_ty {
                            return self_ty.clone();
                        }
                        self.diags
                            .error("DL2001", ty_expr.span, "`Self` is only valid inside an impl block");
                        return Ty::UNIT;
                    }
                    if let Some(t) = env.types.get(name) {
                        return t.clone();
                    }
                    if name == "Never" {
                        if !args.is_empty() {
                            self.diags.error(
                                "DL2002",
                                ty_expr.span,
                                "`Never` takes no generic arguments",
                            );
                        }
                        return Ty::Never;
                    }
                    if let Some(p) = PrimType::from_name(name) {
                        if !args.is_empty() {
                            self.diags.error(
                                "DL2002",
                                ty_expr.span,
                                format!("primitive type `{}` takes no generic arguments", name),
                            );
                        }
                        return Ty::Prim(p);
                    }
                    if let Some(ap) = AtomicPrim::from_type_name(name) {
                        if !args.is_empty() {
                            self.diags.error(
                                "DL2002",
                                ty_expr.span,
                                format!("atomic type `{}` takes no generic arguments", name),
                            );
                        }
                        return Ty::Atomic(ap);
                    }
                    if name == "UnsafeCell" {
                        if args.len() != 1 {
                            self.diags.error(
                                "DL2002",
                                ty_expr.span,
                                "`UnsafeCell` expects 1 type argument",
                            );
                            return Ty::UNIT;
                        }
                        let elem = match &args[0] {
                            GenericArg::Type(t) => self.resolve_type_expr(mod_id, t, env),
                            GenericArg::Const(e) => {
                                self.diags.error(
                                    "DL2002",
                                    e.span,
                                    "`UnsafeCell` expects a type argument, not a constant",
                                );
                                Ty::UNIT
                            }
                        };
                        return Ty::UnsafeCell(Box::new(elem));
                    }
                    if name == "Slice" || name == "MutSlice" {
                        if args.len() != 1 {
                            self.diags.error(
                                "DL2002",
                                ty_expr.span,
                                format!("`{}` expects 1 type argument", name),
                            );
                            return Ty::UNIT;
                        }
                        let elem = match &args[0] {
                            GenericArg::Type(t) => self.resolve_type_expr(mod_id, t, env),
                            GenericArg::Const(e) => {
                                self.diags.error(
                                    "DL2002",
                                    e.span,
                                    format!("`{}` expects a type argument, not a constant", name),
                                );
                                Ty::UNIT
                            }
                        };
                        return if name == "Slice" {
                            Ty::Slice(Box::new(elem))
                        } else {
                            Ty::MutSlice(Box::new(elem))
                        };
                    }
                }

                let Some(tid) = self.lookup_type_template_path(mod_id, path) else {
                    let full = path
                        .iter()
                        .map(|i| i.name.as_str())
                        .collect::<Vec<_>>()
                        .join(".");
                    self.diags
                        .error("DL2001", ty_expr.span, format!("undefined type `{}`", full));
                    return Ty::UNIT;
                };

                let generics = self.type_templates[tid.0].generics.clone();
                if args.len() != generics.len() {
                    self.diags.error(
                        "DL2002",
                        ty_expr.span,
                        format!(
                            "type `{}` expects {} generic argument(s), found {}",
                            self.type_templates[tid.0].name,
                            generics.len(),
                            args.len()
                        ),
                    );
                    return Ty::UNIT;
                }

                let mut mono_args = Vec::with_capacity(args.len());
                for (param, arg) in generics.iter().zip(args.iter()) {
                    match (param, arg) {
                        (GenericParam::Type { is_linear, name, bounds, .. }, GenericArg::Type(t)) => {
                            let resolved = self.resolve_type_expr(mod_id, t, env);
                            if !is_linear && self.program.type_kind(&resolved).is_linear() {
                                self.diags.push(
                                    Diagnostic::error(
                                        "DL3105",
                                        t.span,
                                        format!(
                                            "linear type cannot be passed to non-linear generic parameter `{}`",
                                            name.name
                                        ),
                                    )
                                    .with_help(format!("declare `[linear {}]` to accept linear types", name.name)),
                                );
                            }
                            if !bounds.is_empty() {
                                self.check_type_bounds(mod_id, &resolved, bounds, t.span);
                            }
                            mono_args.push(MonoArg::Type(resolved));
                        }
                        (GenericParam::Const { name, .. }, GenericArg::Const(e)) => {
                            if let Some(n) = self.eval_const_usize(mod_id, e, env) {
                                mono_args.push(MonoArg::Const(n as i128));
                            } else {
                                mono_args.push(MonoArg::Const(0));
                            }
                            let _ = name;
                        }
                        (GenericParam::Const { .. }, GenericArg::Type(t)) => {
                            // Parser might parse a single identifier in generic arg position as TypeExpr::Named.
                            if let TypeExprKind::Named { path, args } = &t.kind {
                                if path.len() == 1 && args.is_empty() {
                                    let ident_expr = Expr {
                                        kind: ExprKind::Ident(path[0].clone()),
                                        span: t.span,
                                    };
                                    if let Some(n) = self.eval_const_usize(mod_id, &ident_expr, env)
                                    {
                                        mono_args.push(MonoArg::Const(n as i128));
                                        continue;
                                    }
                                }
                            }
                            self.diags.error(
                                "DL2006",
                                t.span,
                                "expected compile-time constant for const generic parameter",
                            );
                            mono_args.push(MonoArg::Const(0));
                        }
                        (GenericParam::Type { .. }, GenericArg::Const(e)) => {
                            self.diags.error(
                                "DL2002",
                                e.span,
                                "expected type argument, found constant expression",
                            );
                            mono_args.push(MonoArg::Type(Ty::UNIT));
                        }
                        (GenericParam::Cap { .. }, _) => {
                            mono_args.push(MonoArg::Cap(CapSet::EMPTY));
                        }
                    }
                }

                let type_id = self.monomorphize_type(tid, mono_args, ty_expr.span);
                self.type_id_to_ty(type_id)
            }
            TypeExprKind::Array { elem, len } => {
                let elem_ty = self.resolve_type_expr(mod_id, elem, env);
                if self.program.contains_second_class_view(&elem_ty) {
                    self.diags.error(
                        "DL2005",
                        elem.span,
                        "second-class view or `@scoped_guard` cannot be stored in an array",
                    );
                }
                let count = self.eval_const_usize(mod_id, len, env).unwrap_or(0);
                Ty::Array {
                    elem: Box::new(elem_ty),
                    len: count,
                }
            }
            TypeExprKind::Ptr { is_mut, elem } => {
                let elem_ty = self.resolve_type_expr(mod_id, elem, env);
                Ty::Ptr {
                    is_mut: *is_mut,
                    elem: Box::new(elem_ty),
                }
            }
            TypeExprKind::FnPtr { params, ret, caps } => {
                let mut resolved_params = Vec::with_capacity(params.len());
                for (mode, pty) in params {
                    resolved_params.push((*mode, self.resolve_type_expr(mod_id, pty, env)));
                }
                let resolved_ret = match ret {
                    Some(r) => {
                        let rt = self.resolve_type_expr(mod_id, r, env);
                        self.check_return_view(&rt, r.span);
                        rt
                    }
                    None => Ty::UNIT,
                };
                let resolved_caps = self.resolve_cap_spec(caps, env);
                let lock_level = Self::extract_lock_level(caps).map(|v| v as u32);
                Ty::FnPtr {
                    params: resolved_params,
                    ret: Box::new(resolved_ret),
                    caps: resolved_caps,
                    lock_level,
                }
            }
            TypeExprKind::DynInterface(iface) => {
                self.resolve_dyn_interface(mod_id, &iface.name, ty_expr.span)
            }
        }
    }

    pub fn check_return_view(&mut self, ty: &Ty, span: Span) {
        if self.program.contains_second_class_view(ty) {
            // SPEC §3.3: forbidden as function return values (except top-level `Slice[u8]`)
            let is_str_slice = matches!(ty, Ty::Slice(inner) if **inner == Ty::Prim(PrimType::U8));
            if !is_str_slice {
                self.diags.error(
                    "DL2005",
                    span,
                    "second-class view or `@scoped_guard` cannot be returned from this function pointer",
                );
            }
        }
    }

    pub fn check_return_view_for_fn(&mut self, ty: &Ty, params: &[HirParam], span: Span) {
        if !self.program.contains_second_class_view(ty) {
            return;
        }
        // `dyn Interface` can never be returned from a function.
        if self.program.is_dyn_interface_ty(ty) {
            self.diags.error(
                "DL2005",
                span,
                "second-class `dyn Interface` view cannot be returned from a function",
            );
            return;
        }
        let is_borrowable_param = |p: &HirParam| -> bool {
            p.mode == ParamMode::Inout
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
                    ))
        };
        if self.program.contains_scoped_guard(ty) {
            // `@scoped_guard` (or `Option[Guard]` / `Result[Guard, E]`) may only be returned
            // from a function/method that has a borrowed input parameter (`in`/`inout`).
            if params.iter().any(is_borrowable_param) {
                return;
            }
            self.diags.error(
                "DL2005",
                span,
                "`@scoped_guard` cannot be returned from a function without a borrowed input parameter",
            );
            return;
        }
        match ty {
            Ty::Slice(inner) if **inner == Ty::Prim(PrimType::U8) => {
                // Static/string or borrowed Slice[u8] return is permitted (borrow checker enforces no local/own escape).
                return;
            }
            Ty::Slice(_) => {
                // Scoped return projection (single-input lifetime elision):
                // allowed when there is exactly one borrow-carrying input parameter (excluding `own` params!).
                let borrow_inputs = params.iter().filter(|p| is_borrowable_param(p)).count();
                if borrow_inputs == 1 {
                    return;
                }
            }
            Ty::MutSlice(_) => {
                let mut_inputs = params
                    .iter()
                    .filter(|p| {
                        p.mode == ParamMode::Inout
                            || (p.mode == ParamMode::Read && matches!(p.ty, Ty::MutSlice(_)))
                    })
                    .count();
                if mut_inputs == 1 {
                    return;
                }
            }
            _ => {}
        }
        self.diags.error(
            "DL2005",
            span,
            "second-class view cannot be returned from a function (requires single-input borrowed projection or top-level `Slice[u8]`)",
        );
    }

    pub fn type_id_to_ty(&self, id: TypeId) -> Ty {
        match self.program.get_type(id) {
            HirTypeDef::Struct(_) => Ty::Struct(id),
            HirTypeDef::Enum(_) => Ty::Enum(id),
            HirTypeDef::Distinct(_) => Ty::Distinct(id),
            HirTypeDef::Bitfield(_) => Ty::Bitfield(id),
        }
    }

    pub fn monomorphize_option(&mut self, inner: Ty, span: Span) -> TypeId {
        self.monomorphize_type(self.option_tmpl, vec![MonoArg::Type(inner)], span)
    }

    pub fn monomorphize_result(&mut self, ok_ty: Ty, err_ty: Ty, span: Span) -> TypeId {
        self.monomorphize_type(
            self.result_tmpl,
            vec![MonoArg::Type(ok_ty), MonoArg::Type(err_ty)],
            span,
        )
    }

    pub fn monomorphize_type(
        &mut self,
        tid: TypeTemplateId,
        mono_args: Vec<MonoArg>,
        use_span: Span,
    ) -> TypeId {
        let key = (tid, mono_args.clone());
        if let Some(&existing) = self.type_mono_cache.get(&key) {
            return existing;
        }

        let tmpl = self.type_templates[tid.0].clone();
        let type_id = TypeId(self.program.types.len() as u32);
        let mod_path = self.modules[tmpl.mod_id.0].path.clone();
        let is_pub_non_generic_repr_c_struct = tmpl.is_pub
            && tmpl.generics.is_empty()
            && mono_args.is_empty()
            && match &tmpl.kind {
                TypeTemplateKind::Struct { attrs, .. } => attrs.iter().any(|a| {
                    a.name.name == "repr"
                        && matches!(a.args.first(), Some(AttrArg::Ident(id)) if id.name == "C")
                }),
                _ => false,
            };
        let is_extern_opaque = matches!(
            &tmpl.kind,
            TypeTemplateKind::Opaque { attrs, .. } if attrs.iter().any(|a| a.name.name == "extern")
        );
        let c_name = if is_extern_opaque
            || (is_pub_non_generic_repr_c_struct
                && !self.program.types.iter().any(|t| t.c_name() == tmpl.name))
        {
            tmpl.name.clone()
        } else {
            mangle_type_name(&mod_path, &tmpl.name, type_id, !mono_args.is_empty())
        };

        // Build generic env for this instantiation.
        let mut env = GenericEnv::default();
        for (param, arg) in tmpl.generics.iter().zip(mono_args.iter()) {
            match (param, arg) {
                (GenericParam::Type { name, .. }, MonoArg::Type(ty)) => {
                    env.types.insert(name.name.clone(), ty.clone());
                }
                (GenericParam::Const { name, .. }, MonoArg::Const(val)) => {
                    env.consts.insert(name.name.clone(), *val);
                }
                (GenericParam::Cap { name, .. }, MonoArg::Cap(caps)) => {
                    env.caps.insert(name.name.clone(), *caps);
                }
                _ => {}
            }
        }

        // Insert placeholder first to break recursive type cycles.
        let placeholder = match &tmpl.kind {
            TypeTemplateKind::BuiltinOption => HirTypeDef::Enum(HirEnumDef {
                id: type_id,
                name: "Option".to_string(),
                c_name: c_name.clone(),
                is_linear: false,
                is_option: true,
                is_result: false,
                variants: Vec::new(),
                is_fieldless: false,
                kind: Kind::Copy,
                span: Span::default(),
            }),
            TypeTemplateKind::BuiltinResult => HirTypeDef::Enum(HirEnumDef {
                id: type_id,
                name: "Result".to_string(),
                c_name: c_name.clone(),
                is_linear: false,
                is_option: false,
                is_result: true,
                variants: Vec::new(),
                is_fieldless: false,
                kind: Kind::Copy,
                span: Span::default(),
            }),
            TypeTemplateKind::BuiltinOrdering => HirTypeDef::Enum(HirEnumDef {
                id: type_id,
                name: "Ordering".to_string(),
                c_name: c_name.clone(),
                is_linear: false,
                is_option: false,
                is_result: false,
                variants: Vec::new(),
                is_fieldless: true,
                kind: Kind::Copy,
                span: Span::default(),
            }),
            TypeTemplateKind::Struct { item, span, .. } => HirTypeDef::Struct(HirStructDef {
                id: type_id,
                module_name: mod_path.clone(),
                name: item.name.name.clone(),
                c_name: c_name.clone(),
                is_linear: item.is_linear,
                is_scoped_guard: false,
                is_dyn_interface: false,
                is_opaque: false,
                repr_c: false,
                packed: false,
                align: None,
                fields: Vec::new(),
                kind: if item.is_linear {
                    Kind::Linear
                } else {
                    Kind::Copy
                },
                span: *span,
            }),
            TypeTemplateKind::Opaque { item, span, .. } => HirTypeDef::Struct(HirStructDef {
                id: type_id,
                module_name: mod_path.clone(),
                name: item.name.name.clone(),
                c_name: c_name.clone(),
                is_linear: false,
                is_scoped_guard: false,
                is_dyn_interface: false,
                is_opaque: true,
                repr_c: true,
                packed: false,
                align: None,
                fields: Vec::new(),
                kind: Kind::Copy,
                span: *span,
            }),
            TypeTemplateKind::Enum { item, span, .. } => HirTypeDef::Enum(HirEnumDef {
                id: type_id,
                name: item.name.name.clone(),
                c_name: c_name.clone(),
                is_linear: item.is_linear,
                is_option: false,
                is_result: false,
                variants: Vec::new(),
                is_fieldless: true,
                kind: if item.is_linear {
                    Kind::Linear
                } else {
                    Kind::Copy
                },
                span: *span,
            }),
            TypeTemplateKind::Distinct { item, span } => HirTypeDef::Distinct(HirDistinctDef {
                id: type_id,
                name: item.name.name.clone(),
                c_name: c_name.clone(),
                underlying: Ty::UNIT,
                kind: Kind::Copy,
                span: *span,
            }),
            TypeTemplateKind::Bitfield { item, span } => HirTypeDef::Bitfield(HirBitfieldDef {
                id: type_id,
                name: item.name.name.clone(),
                c_name: c_name.clone(),
                repr: PrimType::U64,
                fields: Vec::new(),
                span: *span,
            }),
        };

        self.program.types.push(placeholder);
        self.type_mono_cache.insert(key, type_id);
        self.type_mono_args.insert(type_id, (tid, mono_args.clone()));

        // Now populate the actual definition.
        match tmpl.kind {
            TypeTemplateKind::BuiltinOption => {
                let t = env.types.get("T").cloned().unwrap_or(Ty::UNIT);
                if self.program.contains_second_class_view(&t) && !self.program.contains_scoped_guard(&t) {
                    self.diags.error(
                        "DL2005",
                        use_span,
                        "second-class view cannot be stored inside `Option[T]`",
                    );
                }
                let kind = self.program.type_kind(&t);
                let def = HirEnumDef {
                    id: type_id,
                    name: "Option".to_string(),
                    c_name,
                    is_linear: kind.is_linear(),
                    is_option: true,
                    is_result: false,
                    variants: vec![
                        HirEnumVariant {
                            name: "Some".to_string(),
                            fields: vec![t],
                            span: Span::default(),
                        },
                        HirEnumVariant {
                            name: "None".to_string(),
                            fields: Vec::new(),
                            span: Span::default(),
                        },
                    ],
                    is_fieldless: false,
                    kind,
                    span: Span::default(),
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Enum(def);
            }
            TypeTemplateKind::BuiltinResult => {
                let t = env.types.get("T").cloned().unwrap_or(Ty::UNIT);
                let e = env.types.get("E").cloned().unwrap_or(Ty::UNIT);
                let bad_t = self.program.contains_second_class_view(&t) && !self.program.contains_scoped_guard(&t);
                let bad_e = self.program.contains_second_class_view(&e) && !self.program.contains_scoped_guard(&e);
                if bad_t || bad_e {
                    self.diags.error(
                        "DL2005",
                        use_span,
                        "second-class view cannot be stored inside `Result[T, E]`",
                    );
                }
                let kind = self
                    .program
                    .type_kind(&t)
                    .join(self.program.type_kind(&e));
                let def = HirEnumDef {
                    id: type_id,
                    name: "Result".to_string(),
                    c_name,
                    is_linear: kind.is_linear(),
                    is_option: false,
                    is_result: true,
                    variants: vec![
                        HirEnumVariant {
                            name: "Ok".to_string(),
                            fields: vec![t],
                            span: Span::default(),
                        },
                        HirEnumVariant {
                            name: "Err".to_string(),
                            fields: vec![e],
                            span: Span::default(),
                        },
                    ],
                    is_fieldless: false,
                    kind,
                    span: Span::default(),
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Enum(def);
            }
            TypeTemplateKind::BuiltinOrdering => {
                let def = HirEnumDef {
                    id: type_id,
                    name: "Ordering".to_string(),
                    c_name,
                    is_linear: false,
                    is_option: false,
                    is_result: false,
                    variants: vec![
                        HirEnumVariant {
                            name: "Relaxed".to_string(),
                            fields: Vec::new(),
                            span: Span::default(),
                        },
                        HirEnumVariant {
                            name: "Acquire".to_string(),
                            fields: Vec::new(),
                            span: Span::default(),
                        },
                        HirEnumVariant {
                            name: "Release".to_string(),
                            fields: Vec::new(),
                            span: Span::default(),
                        },
                        HirEnumVariant {
                            name: "AcqRel".to_string(),
                            fields: Vec::new(),
                            span: Span::default(),
                        },
                        HirEnumVariant {
                            name: "SeqCst".to_string(),
                            fields: Vec::new(),
                            span: Span::default(),
                        },
                    ],
                    is_fieldless: true,
                    kind: Kind::Copy,
                    span: Span::default(),
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Enum(def);
            }
            TypeTemplateKind::Struct { attrs, item, span } => {
                let mut repr_c = false;
                let mut packed = false;
                let mut align = None;
                let mut is_scoped_guard = false;
                for attr in attrs {
                    match attr.name.name.as_str() {
                        "repr" => {
                            if matches!(attr.args.first(), Some(AttrArg::Ident(id)) if id.name == "C")
                            {
                                repr_c = true;
                            }
                        }
                        "packed" => packed = true,
                        "align" => {
                            if let Some(AttrArg::Int(n, _)) = attr.args.first() {
                                align = Some(*n as u32);
                            }
                        }
                        "not_send" => {
                            self.type_meta.entry(type_id).or_default().not_send = true;
                        }
                        "not_sync" => {
                            self.type_meta.entry(type_id).or_default().not_sync = true;
                        }
                        "cpu_local" => {
                            let m = self.type_meta.entry(type_id).or_default();
                            m.cpu_local = true;
                            m.not_send = true;
                            m.not_sync = true;
                        }
                        "trusted_send" => {
                            self.type_meta.entry(type_id).or_default().trusted_send = true;
                        }
                        "trusted_sync" => {
                            self.type_meta.entry(type_id).or_default().trusted_sync = true;
                        }
                        "trusted_sync_shared" => {
                            self.type_meta.entry(type_id).or_default().trusted_sync_shared = true;
                        }
                        "scoped_guard" => {
                            if !item.is_linear {
                                self.diags.error(
                                    "DL2005",
                                    attr.span,
                                    "`@scoped_guard` can only be applied to a `linear struct`",
                                );
                            }
                            is_scoped_guard = true;
                            self.type_meta.entry(type_id).or_default().scoped_guard = true;
                        }
                        "proof_cap" => {
                            if let Some(AttrArg::Ident(id)) = attr.args.first() {
                                match Cap::from_name(&id.name) {
                                    Some(cap @ (Cap::IrqMasked | Cap::PinnedCpu)) => {
                                        self.type_meta.entry(type_id).or_default().proof_cap = Some(cap);
                                    }
                                    Some(cap) => {
                                        self.diags.error(
                                            "DL4002",
                                            id.span,
                                            format!(
                                                "`@proof_cap({})` is forbidden: only `IrqMasked` and `PinnedCpu` are allowed as proof capabilities",
                                                cap.name()
                                            ),
                                        );
                                    }
                                    None => {
                                        self.diags.error(
                                            "DL2001",
                                            id.span,
                                            format!("unknown capability `{}` in `@proof_cap`", id.name),
                                        );
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
                let mut fields = Vec::with_capacity(item.fields.len());
                let mut kind = if item.is_linear {
                    Kind::Linear
                } else {
                    Kind::Copy
                };
                let mut cur_offset: usize = 0;
                for f in &item.fields {
                    let fty = self.resolve_type_expr(tmpl.mod_id, &f.ty, &env);
                    if self.program.contains_second_class_view(&fty) {
                        self.diags.error(
                            "DL2005",
                            f.ty.span,
                            format!(
                                "second-class view or `@scoped_guard` cannot be stored in struct field `{}`",
                                f.name.name
                            ),
                        );
                    }
                    let mut field_offset: Option<usize> = None;
                    for fattr in &f.attrs {
                        if fattr.name.name == "offset" {
                            if !repr_c {
                                self.diags.error(
                                    "DL2007",
                                    fattr.span,
                                    format!(
                                        "`@offset` on field `{}` requires `@repr(C)` on struct `{}`",
                                        f.name.name, item.name.name
                                    ),
                                );
                            }
                            if let Some(AttrArg::Int(n, _)) = fattr.args.first() {
                                field_offset = Some(*n as usize);
                            } else {
                                self.diags.error(
                                    "DL2007",
                                    fattr.span,
                                    "`@offset` expects a non-negative integer byte offset",
                                );
                            }
                        }
                    }
                    if let Some((fsize, falign)) = self.ty_size_align(&fty) {
                        let eff_align = if packed { 1 } else { falign.max(1) };
                        if let Some(req_off) = field_offset {
                            if req_off < cur_offset {
                                self.diags.error(
                                    "DL2007",
                                    f.span,
                                    format!(
                                        "`@offset({})` on field `{}` overlaps previous fields (current offset is {})",
                                        req_off, f.name.name, cur_offset
                                    ),
                                );
                            } else if req_off % eff_align != 0 {
                                self.diags.error(
                                    "DL2007",
                                    f.span,
                                    format!(
                                        "`@offset({})` on field `{}` is not aligned to {} bytes",
                                        req_off, f.name.name, eff_align
                                    ),
                                );
                            }
                            cur_offset = req_off.saturating_add(fsize);
                        } else {
                            let aligned = (cur_offset + eff_align - 1) & !(eff_align - 1);
                            cur_offset = aligned.saturating_add(fsize);
                        }
                    }
                    kind = kind.join(self.program.type_kind(&fty));
                    if self.program.is_opaque_ty(&fty) {
                        self.diags.error(
                            "DL2002",
                            f.span,
                            "opaque type cannot be used by value in struct field",
                        );
                    }
                    fields.push(HirStructField {
                        name: f.name.name.clone(),
                        ty: fty,
                        is_pub: f.is_pub,
                        offset: field_offset,
                        span: f.span,
                    });
                }
                let def = HirStructDef {
                    id: type_id,
                    module_name: mod_path,
                    name: item.name.name.clone(),
                    c_name,
                    is_linear: item.is_linear || kind.is_linear(),
                    is_scoped_guard,
                    is_dyn_interface: false,
                    is_opaque: false,
                    repr_c,
                    packed,
                    align,
                    fields,
                    kind,
                    span,
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Struct(def);
            }
            TypeTemplateKind::Opaque { .. } => {
                // Placeholder already populated with is_opaque: true, repr_c: true, fields: [].
            }
            TypeTemplateKind::Enum { item, span } => {
                let mut variants = Vec::with_capacity(item.variants.len());
                let mut is_fieldless = true;
                let mut kind = if item.is_linear {
                    Kind::Linear
                } else {
                    Kind::Copy
                };
                for v in &item.variants {
                    let mut vfields = Vec::with_capacity(v.fields.len());
                    if !v.fields.is_empty() {
                        is_fieldless = false;
                    }
                    for fty_expr in &v.fields {
                        let fty = self.resolve_type_expr(tmpl.mod_id, fty_expr, &env);
                        if self.program.contains_second_class_view(&fty) {
                            self.diags.error(
                                "DL2005",
                                fty_expr.span,
                                format!(
                                    "second-class view or `@scoped_guard` cannot be stored in enum variant `{}`",
                                    v.name.name
                                ),
                            );
                        }
                        kind = kind.join(self.program.type_kind(&fty));
                        vfields.push(fty);
                    }
                    variants.push(HirEnumVariant {
                        name: v.name.name.clone(),
                        fields: vfields,
                        span: v.span,
                    });
                }
                let def = HirEnumDef {
                    id: type_id,
                    name: item.name.name.clone(),
                    c_name,
                    is_linear: item.is_linear || kind.is_linear(),
                    is_option: false,
                    is_result: false,
                    variants,
                    is_fieldless,
                    kind,
                    span,
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Enum(def);
            }
            TypeTemplateKind::Distinct { item, span } => {
                let underlying = self.resolve_type_expr(tmpl.mod_id, &item.underlying, &env);
                if self.program.contains_second_class_view(&underlying) {
                    self.diags.error(
                        "DL2005",
                        item.underlying.span,
                        format!(
                            "second-class view or `@scoped_guard` cannot be wrapped in distinct type `{}`",
                            item.name.name
                        ),
                    );
                }
                let kind = self.program.type_kind(&underlying);
                let def = HirDistinctDef {
                    id: type_id,
                    name: item.name.name.clone(),
                    c_name,
                    underlying,
                    kind,
                    span,
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Distinct(def);
            }
            TypeTemplateKind::Bitfield { item, span } => {
                let repr_ty = self.resolve_type_expr(tmpl.mod_id, &item.repr, &env);
                let repr = match repr_ty {
                    Ty::Prim(p @ (PrimType::U8 | PrimType::U16 | PrimType::U32 | PrimType::U64)) => {
                        p
                    }
                    _ => {
                        self.diags.error(
                            "DL2007",
                            item.repr.span,
                            format!(
                                "bitfield `{}` representation must be `u8`, `u16`, `u32`, or `u64`",
                                item.name.name
                            ),
                        );
                        PrimType::U64
                    }
                };
                let max_bits = repr.bit_width().unwrap_or(64);
                let mut used_mask: u64 = 0;
                let mut fields = Vec::with_capacity(item.fields.len());
                for f in &item.fields {
                    if f.lo >= f.hi || f.hi > max_bits || (f.is_bool && f.hi != f.lo + 1) {
                        self.diags.error(
                            "DL2007",
                            f.span,
                            format!(
                                "invalid bitfield range {}..{} for field `{}` (repr width is {} bits)",
                                f.lo, f.hi, f.name.name, max_bits
                            ),
                        );
                    } else {
                        let width = f.hi - f.lo;
                        let mask = if width == 64 {
                            u64::MAX
                        } else {
                            ((1u64 << width) - 1) << f.lo
                        };
                        if (used_mask & mask) != 0 {
                            self.diags.error(
                                "DL2007",
                                f.span,
                                format!(
                                    "bitfield field `{}` ({}..{}) overlaps with another field",
                                    f.name.name, f.lo, f.hi
                                ),
                            );
                        }
                        used_mask |= mask;
                    }
                    fields.push(HirBitfieldField {
                        name: f.name.name.clone(),
                        lo: f.lo,
                        hi: f.hi,
                        is_bool: f.is_bool,
                        span: f.span,
                    });
                }
                let def = HirBitfieldDef {
                    id: type_id,
                    name: item.name.name.clone(),
                    c_name,
                    repr,
                    fields,
                    span,
                };
                self.program.types[type_id.0 as usize] = HirTypeDef::Bitfield(def);
            }
        }

        type_id
    }

    pub fn build_fn_generic_env(
        &mut self,
        tmpl: &FnTemplate<'a>,
        mono_args: &[MonoArg],
    ) -> GenericEnv {
        let mut env = GenericEnv::default();
        let impl_len = tmpl.impl_generics.len();
        for (param, arg) in tmpl.impl_generics.iter().zip(mono_args.iter()) {
            bind_generic_param(&mut env, param, arg);
        }
        for (param, arg) in tmpl
            .item
            .generics
            .iter()
            .zip(mono_args.iter().skip(impl_len))
        {
            bind_generic_param(&mut env, param, arg);
        }
        if let Some(target_tid) = tmpl.impl_target {
            let target_args = mono_args[..impl_len.min(mono_args.len())].to_vec();
            let target_type_id = self.monomorphize_type(target_tid, target_args, tmpl.span);
            env.self_ty = Some(self.type_id_to_ty(target_type_id));
        }
        env
    }

    pub fn monomorphize_fn(
        &mut self,
        fid: FnTemplateId,
        mono_args: Vec<MonoArg>,
        _use_span: Span,
    ) -> FnId {
        let key = (fid, mono_args.clone());
        if let Some(&existing) = self.fn_mono_cache.get(&key) {
            return existing;
        }

        let tmpl = self.fn_templates[fid.0].clone();
        let env = self.build_fn_generic_env(&tmpl, &mono_args);

        let mut is_extern = false;
        let mut is_export = false;
        let mut is_test = false;
        let mut is_irq_handler = false;
        let mut abi: Option<String> = None;
        let mut no_red_zone = false;
        for attr in tmpl.attrs {
            match attr.name.name.as_str() {
                "extern" => is_extern = true,
                "export" => is_export = true,
                "test" => is_test = true,
                "irq_handler" => is_irq_handler = true,
                "no_red_zone" => no_red_zone = true,
                "abi" => {
                    if let Some(AttrArg::Str(val, sp)) = attr.args.first() {
                        match val.as_str() {
                            "c" | "sysv64" | "win64" | "naked" | "interrupt" => {
                                abi = Some(val.clone());
                            }
                            other => {
                                self.diags.error(
                                    "DL2002",
                                    *sp,
                                    format!(
                                        "unsupported `@abi(\"{}\")`; expected one of \"c\", \"sysv64\", \"win64\", \"naked\", \"interrupt\"",
                                        other
                                    ),
                                );
                            }
                        }
                    } else {
                        self.diags.error(
                            "DL2002",
                            attr.span,
                            "`@abi` attribute expects a string literal argument",
                        );
                    }
                }
                _ => {}
            }
        }
        let section = extract_section_attr(tmpl.attrs, &mut self.diags);
        let is_variadic = tmpl.item.is_variadic;
        if is_variadic && !is_extern {
            self.diags.error(
                "DL2002",
                tmpl.span,
                "variadic parameters `...` are only supported on `@extern(\"C\")` functions",
            );
        }

        let fn_id = FnId(self.program.functions.len() as u32);
        let mod_path = self.modules[tmpl.mod_id.0].path.clone();
        let target_name: Option<String> = tmpl
            .impl_target
            .map(|tid| self.type_templates[tid.0].name.clone());
        let c_name = if is_extern || is_export {
            tmpl.item.name.name.clone()
        } else {
            mangle_fn_name(
                &mod_path,
                target_name.as_deref(),
                &tmpl.item.name.name,
                fn_id,
                !mono_args.is_empty(),
            )
        };

        let mut locals = Vec::new();
        let mut params = Vec::with_capacity(tmpl.item.params.len());
        for p in &tmpl.item.params {
            let pty = match &p.ty {
                Some(t) => self.resolve_type_expr(tmpl.mod_id, t, &env),
                None => {
                    // `self` / `inout self` / `own self`
                    env.self_ty.clone().unwrap_or_else(|| {
                        self.diags.error(
                            "DL2001",
                            p.span,
                            "`self` parameter is only valid in an impl method",
                        );
                        Ty::UNIT
                    })
                }
            };
            let local_id = LocalId(locals.len() as u32);
            if self.program.is_opaque_ty(&pty) {
                self.diags.error(
                    "DL2002",
                    p.span,
                    "opaque type cannot be passed by value; use a pointer",
                );
            }
            let is_inout_ptr = p.mode == ParamMode::Inout;
            locals.push(HirLocal {
                id: local_id,
                name: p.name.name.clone(),
                ty: pty.clone(),
                is_mut: is_inout_ptr || p.mode == ParamMode::Own,
                is_inout_ptr,
                span: p.span,
            });
            params.push(HirParam {
                local: local_id,
                name: p.name.name.clone(),
                mode: p.mode,
                ty: pty,
                span: p.span,
            });
        }

        let ret = match &tmpl.item.ret {
            Some(r) => {
                let rt = self.resolve_type_expr(tmpl.mod_id, r, &env);
                if self.program.is_opaque_ty(&rt) {
                    self.diags.error(
                        "DL2002",
                        r.span,
                        "opaque type cannot be returned by value; use a pointer",
                    );
                }
                self.check_return_view_for_fn(&rt, &params, r.span);
                rt
            }
            None => Ty::UNIT,
        };

        let caps = self.resolve_cap_spec(&tmpl.item.caps, &env);
        if let Some(level) = Self::extract_lock_level(&tmpl.item.caps) {
            self.fn_lock_levels.insert(fn_id, level);
        }

        let full_name = match target_name {
            Some(t) => format!("{}.{}", t, tmpl.item.name.name),
            None => tmpl.item.name.name.clone(),
        };

        self.program.functions.push(HirFnDef {
            id: fn_id,
            module_name: mod_path,
            name: full_name,
            c_name,
            is_extern,
            is_export,
            is_test,
            is_irq_handler,
            is_variadic,
            abi,
            no_red_zone,
            section,
            params,
            ret,
            caps,
            trusted_caps: CapSet::EMPTY,
            locals,
            body: None,
            span: tmpl.span,
        });

        self.fn_mono_cache.insert(key, fn_id);
        if tmpl.item.body.is_some() {
            self.pending_fn_bodies.push_back((fn_id, fid, mono_args));
        }

        fn_id
    }

    pub fn ty_size_align(&self, ty: &Ty) -> Option<(usize, usize)> {
        match ty {
            Ty::Prim(p) => match p {
                PrimType::Unit => Some((0, 1)),
                PrimType::Bool | PrimType::I8 | PrimType::U8 => Some((1, 1)),
                PrimType::I16 | PrimType::U16 => Some((2, 2)),
                PrimType::I32 | PrimType::U32 | PrimType::F32 => Some((4, 4)),
                PrimType::I64 | PrimType::U64 | PrimType::Isize | PrimType::Usize | PrimType::F64 => {
                    Some((8, 8))
                }
            },
            Ty::Atomic(a) => self.ty_size_align(&Ty::Prim(a.inner_prim())),
            Ty::UnsafeCell(inner) => self.ty_size_align(inner),
            Ty::Ptr { .. } | Ty::FnPtr { .. } => Some((8, 8)),
            Ty::Slice(_) | Ty::MutSlice(_) => Some((16, 8)),
            Ty::Array { elem, len } => {
                let (es, ea) = self.ty_size_align(elem)?;
                Some((es.saturating_mul(*len), ea))
            }
            Ty::Tuple(elems) => {
                let mut cur = 0usize;
                let mut max_a = 1usize;
                for e in elems {
                    let (es, ea) = self.ty_size_align(e)?;
                    max_a = max_a.max(ea);
                    cur = ((cur + ea - 1) & !(ea - 1)).saturating_add(es);
                }
                let total = (cur + max_a - 1) & !(max_a - 1);
                Some((total, max_a))
            }
            Ty::Struct(id) => match self.program.get_type(*id) {
                HirTypeDef::Struct(s) => {
                    let mut cur = 0usize;
                    let mut max_a = s.align.map(|a| a as usize).unwrap_or(1);
                    for f in &s.fields {
                        let (fs, fa) = self.ty_size_align(&f.ty)?;
                        let ea = if s.packed { 1 } else { fa.max(1) };
                        max_a = max_a.max(ea);
                        if let Some(off) = f.offset {
                            cur = off.saturating_add(fs);
                        } else {
                            cur = ((cur + ea - 1) & !(ea - 1)).saturating_add(fs);
                        }
                    }
                    let total = (cur + max_a - 1) & !(max_a - 1);
                    Some((total, max_a))
                }
                _ => None,
            },
            Ty::Distinct(id) => match self.program.get_type(*id) {
                HirTypeDef::Distinct(d) => self.ty_size_align(&d.underlying),
                _ => None,
            },
            Ty::Bitfield(id) => match self.program.get_type(*id) {
                HirTypeDef::Bitfield(b) => self.ty_size_align(&Ty::Prim(b.repr)),
                _ => None,
            },
            Ty::Enum(id) => match self.program.get_type(*id) {
                HirTypeDef::Enum(e) if e.is_fieldless => Some((4, 4)),
                _ => None,
            },
            Ty::Never => Some((0, 1)),
        }
    }
}

pub fn lock_level_le(src: Option<u32>, dst: Option<u32>) -> bool {
    match (src, dst) {
        (None, _) => true,
        (Some(_), None) => false,
        (Some(a), Some(b)) => a <= b,
    }
}

fn bind_generic_param(env: &mut GenericEnv, param: &GenericParam, arg: &MonoArg) {
    match (param, arg) {
        (GenericParam::Type { name, .. }, MonoArg::Type(ty)) => {
            env.types.insert(name.name.clone(), ty.clone());
        }
        (GenericParam::Const { name, .. }, MonoArg::Const(val)) => {
            env.consts.insert(name.name.clone(), *val);
        }
        (GenericParam::Cap { name, .. }, MonoArg::Cap(caps)) => {
            env.caps.insert(name.name.clone(), *caps);
        }
        _ => {}
    }
}

fn sanitize_c_ident(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    out
}

pub fn mangle_type_name(mod_path: &str, name: &str, id: TypeId, is_generic: bool) -> String {
    let m = sanitize_c_ident(mod_path);
    let n = sanitize_c_ident(name);
    if mod_path == "<prelude>" || mod_path.is_empty() || mod_path == "main" {
        if is_generic {
            format!("dl_ty_{}_{}", n, id.0)
        } else {
            format!("dl_ty_{}", n)
        }
    } else if is_generic {
        format!("dl_ty_{}_{}_{}", m, n, id.0)
    } else {
        format!("dl_ty_{}_{}", m, n)
    }
}

pub fn mangle_fn_name(
    mod_path: &str,
    impl_target: Option<&str>,
    name: &str,
    id: FnId,
    is_generic: bool,
) -> String {
    let m = sanitize_c_ident(mod_path);
    let n = sanitize_c_ident(name);
    let prefix = if mod_path.is_empty() || mod_path == "main" {
        "dl_fn".to_string()
    } else {
        format!("dl_fn_{}", m)
    };
    let stem = match impl_target {
        Some(t) => format!("{}_{}_{}", prefix, sanitize_c_ident(t), n),
        None => format!("{}_{}", prefix, n),
    };
    if is_generic {
        format!("{}_{}", stem, id.0)
    } else {
        stem
    }
}

pub fn mangle_const_name(mod_path: &str, name: &str, id: ConstId) -> String {
    let m = sanitize_c_ident(mod_path);
    let n = sanitize_c_ident(name);
    if mod_path.is_empty() || mod_path == "main" {
        format!("dl_const_{}_{}", n, id.0)
    } else {
        format!("dl_const_{}_{}_{}", m, n, id.0)
    }
}

pub fn mangle_static_name(mod_path: &str, name: &str, id: StaticId) -> String {
    let m = sanitize_c_ident(mod_path);
    let n = sanitize_c_ident(name);
    if mod_path.is_empty() || mod_path == "main" {
        format!("dl_static_{}_{}", n, id.0)
    } else {
        format!("dl_static_{}_{}_{}", m, n, id.0)
    }
}

fn substitute_static_param(expr: &Expr, map: &HashMap<String, &Expr>) -> Expr {
    match &expr.kind {
        ExprKind::Ident(id) => {
            if let Some(rep) = map.get(&id.name) {
                (*rep).clone()
            } else {
                expr.clone()
            }
        }
        ExprKind::Call { callee, args } => Expr {
            kind: ExprKind::Call {
                callee: Box::new(substitute_static_param(callee, map)),
                args: args
                    .iter()
                    .map(|a| CallArg {
                        mode: a.mode,
                        expr: substitute_static_param(&a.expr, map),
                        span: a.span,
                    })
                    .collect(),
            },
            span: expr.span,
        },
        ExprKind::StructLit {
            path,
            generic_args,
            fields,
        } => Expr {
            kind: ExprKind::StructLit {
                path: path.clone(),
                generic_args: generic_args.clone(),
                fields: fields
                    .iter()
                    .map(|(k, v)| (k.clone(), substitute_static_param(v, map)))
                    .collect(),
            },
            span: expr.span,
        },
        ExprKind::TupleLit(es) => Expr {
            kind: ExprKind::TupleLit(es.iter().map(|e| substitute_static_param(e, map)).collect()),
            span: expr.span,
        },
        ExprKind::ArrayLit(es) => Expr {
            kind: ExprKind::ArrayLit(es.iter().map(|e| substitute_static_param(e, map)).collect()),
            span: expr.span,
        },
        ExprKind::ArrayRepeat { value, count } => Expr {
            kind: ExprKind::ArrayRepeat {
                value: Box::new(substitute_static_param(value, map)),
                count: count.clone(),
            },
            span: expr.span,
        },
        _ => expr.clone(),
    }
}

pub fn same_package(mod_a: &str, mod_b: &str) -> bool {
    if mod_a == mod_b {
        return true;
    }
    let a_is_std = mod_a == "std" || mod_a.starts_with("std.");
    let b_is_std = mod_b == "std" || mod_b.starts_with("std.");
    if a_is_std != b_is_std {
        return false;
    }
    let pkg_a = mod_a.split('.').next().unwrap_or("");
    let pkg_b = mod_b.split('.').next().unwrap_or("");
    pkg_a == pkg_b || (!mod_a.contains('.') && !mod_b.contains('.'))
}

fn extract_section_attr(attrs: &[Attr], diags: &mut DiagBag) -> Option<String> {
    for attr in attrs {
        if attr.name.name == "section" {
            if let Some(AttrArg::Str(s, _)) = attr.args.first() {
                return Some(s.clone());
            } else {
                diags.error(
                    "DL1003",
                    attr.span,
                    "`@section` attribute expects a string literal argument",
                );
            }
        }
    }
    None
}
