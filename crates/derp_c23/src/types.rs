use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt::Write;

use derp_ast::ParamMode;
use derp_hir::{
    AtomicPrim, HirBitfieldDef, HirBlock, HirCallArg, HirEnumDef, HirExpr, HirExprKind,
    HirIntrinsic, HirPlace, HirProgram, HirProjection, HirStmt, HirTypeDef, PrimType, Ty, TypeId,
};

/// C23 keywords that must be escaped if used as a struct field or identifier.
pub fn sanitize_c_ident(name: &str) -> String {
    match name {
        "alignas" | "alignof" | "auto" | "bool" | "break" | "case" | "char" | "const"
        | "constexpr" | "continue" | "default" | "do" | "double" | "else" | "enum" | "extern"
        | "false" | "float" | "for" | "goto" | "if" | "inline" | "int" | "long" | "nullptr"
        | "register" | "restrict" | "return" | "short" | "signed" | "sizeof" | "static"
        | "static_assert" | "struct" | "switch" | "thread_local" | "true" | "typedef"
        | "typeof" | "typeof_unqual" | "union" | "unsigned" | "void" | "volatile" | "while"
        | "_Alignas" | "_Alignof" | "_Atomic" | "_BitInt" | "_Bool" | "_Complex"
        | "_Decimal128" | "_Decimal32" | "_Decimal64" | "_Generic" | "_Imaginary"
        | "_Noreturn" | "_Static_assert" | "_Thread_local" => format!("dl_kw_{name}"),
        _ => name.to_string(),
    }
}

pub fn prim_c_type(p: PrimType) -> &'static str {
    match p {
        PrimType::I8 => "int8_t",
        PrimType::I16 => "int16_t",
        PrimType::I32 => "int32_t",
        PrimType::I64 => "int64_t",
        PrimType::Isize => "ptrdiff_t",
        PrimType::U8 => "uint8_t",
        PrimType::U16 => "uint16_t",
        PrimType::U32 => "uint32_t",
        PrimType::U64 => "uint64_t",
        PrimType::Usize => "size_t",
        PrimType::F32 => "float",
        PrimType::F64 => "double",
        PrimType::Bool => "bool",
        PrimType::Unit => "dl_unit",
    }
}

pub fn prim_unsigned_c_type(p: PrimType) -> &'static str {
    match p {
        PrimType::I8 | PrimType::U8 => "uint8_t",
        PrimType::I16 | PrimType::U16 => "uint16_t",
        PrimType::I32 | PrimType::U32 => "uint32_t",
        PrimType::I64 | PrimType::U64 => "uint64_t",
        PrimType::Isize | PrimType::Usize => "size_t",
        _ => "uint64_t",
    }
}

/// Unsigned promotion type wide enough to avoid C integer promotion to signed `int`
/// for 8-bit and 16-bit wrapping/shift arithmetic.
pub fn prim_arith_unsigned_c_type(p: PrimType) -> &'static str {
    match p {
        PrimType::I8 | PrimType::U8 | PrimType::I16 | PrimType::U16 | PrimType::I32 | PrimType::U32 => {
            "uint32_t"
        }
        PrimType::I64 | PrimType::U64 => "uint64_t",
        PrimType::Isize | PrimType::Usize => "size_t",
        _ => "uint64_t",
    }
}

pub fn prim_mangle(p: PrimType) -> &'static str {
    match p {
        PrimType::I8 => "i8",
        PrimType::I16 => "i16",
        PrimType::I32 => "i32",
        PrimType::I64 => "i64",
        PrimType::Isize => "isize",
        PrimType::U8 => "u8",
        PrimType::U16 => "u16",
        PrimType::U32 => "u32",
        PrimType::U64 => "u64",
        PrimType::Usize => "usize",
        PrimType::F32 => "f32",
        PrimType::F64 => "f64",
        PrimType::Bool => "bool",
        PrimType::Unit => "unit",
    }
}

pub fn atomic_c_type(p: AtomicPrim) -> &'static str {
    match p {
        AtomicPrim::U32 => "dl_atomic_u32",
        AtomicPrim::U64 => "dl_atomic_u64",
        AtomicPrim::Usize => "dl_atomic_usize",
        AtomicPrim::Bool => "dl_atomic_bool",
    }
}

pub fn atomic_mangle(p: AtomicPrim) -> &'static str {
    match p {
        AtomicPrim::U32 => "atomic_u32",
        AtomicPrim::U64 => "atomic_u64",
        AtomicPrim::Usize => "atomic_usize",
        AtomicPrim::Bool => "atomic_bool",
    }
}

pub fn enum_has_payload(e: &HirEnumDef) -> bool {
    !e.is_fieldless && e.variants.iter().any(|v| !v.fields.is_empty())
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum TypeNode {
    Named(u32),
    Tuple(String),
    Array(String),
    Slice(String),
    MutSlice(String),
    Cell(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct FnPtrKey {
    params: Vec<(ParamMode, Ty)>,
    ret: Ty,
}

pub struct TypeRegistry<'a> {
    program: &'a HirProgram,
    tuples: BTreeMap<String, Vec<Ty>>,
    arrays: BTreeMap<String, (Ty, usize)>,
    slices: BTreeMap<String, Ty>,
    mut_slices: BTreeMap<String, Ty>,
    cells: BTreeMap<String, Ty>,
    fn_ptrs: HashMap<FnPtrKey, String>,
    fn_ptr_list: Vec<(String, FnPtrKey)>,
    /// When `Some`, only these named type IDs are emitted (used for C header generation).
    included_named: Option<BTreeSet<u32>>,
    pub uses_unit: bool,
    pub uses_atomics: bool,
}

impl<'a> TypeRegistry<'a> {
    pub fn collect(program: &'a HirProgram) -> Self {
        let mut reg = Self {
            program,
            tuples: BTreeMap::new(),
            arrays: BTreeMap::new(),
            slices: BTreeMap::new(),
            mut_slices: BTreeMap::new(),
            cells: BTreeMap::new(),
            fn_ptrs: HashMap::new(),
            fn_ptr_list: Vec::new(),
            included_named: None,
            uses_unit: false,
            uses_atomics: false,
        };

        // Always collect from all type definitions.
        for td in &program.types {
            match td {
                HirTypeDef::Struct(s) => {
                    for f in &s.fields {
                        reg.visit_ty(&f.ty);
                    }
                }
                HirTypeDef::Enum(e) => {
                    for v in &e.variants {
                        for fty in &v.fields {
                            reg.visit_ty(fty);
                        }
                    }
                }
                HirTypeDef::Distinct(d) => {
                    reg.visit_ty(&d.underlying);
                }
                HirTypeDef::Bitfield(_) => {}
            }
        }

        for c in &program.consts {
            reg.visit_ty(&c.ty);
        }

        for s in &program.statics {
            reg.visit_ty(&s.ty);
        }

        for f in &program.functions {
            for p in &f.params {
                reg.visit_ty(&p.ty);
            }
            reg.visit_ty(&f.ret);
            for l in &f.locals {
                reg.visit_ty(&l.ty);
            }
            if let Some(body) = &f.body {
                reg.visit_block(body);
            }
        }

        reg
    }

    /// Collect only types transitively referenced by `@export("C")` function signatures.
    pub fn collect_for_header(program: &'a HirProgram) -> Self {
        let mut reg = Self {
            program,
            tuples: BTreeMap::new(),
            arrays: BTreeMap::new(),
            slices: BTreeMap::new(),
            mut_slices: BTreeMap::new(),
            cells: BTreeMap::new(),
            fn_ptrs: HashMap::new(),
            fn_ptr_list: Vec::new(),
            included_named: Some(BTreeSet::new()),
            uses_unit: false,
            uses_atomics: false,
        };

        for f in &program.functions {
            if !f.is_export {
                continue;
            }
            for p in &f.params {
                reg.visit_ty_transitive(&p.ty);
            }
            if f.ret != Ty::Prim(PrimType::Unit) {
                reg.visit_ty_transitive(&f.ret);
            }
        }

        reg
    }

    fn visit_ty_transitive(&mut self, ty: &Ty) {
        match ty {
            Ty::Prim(PrimType::Unit) | Ty::Never => {
                self.uses_unit = true;
            }
            Ty::Prim(_) => {}
            Ty::Atomic(_) => {
                self.uses_atomics = true;
            }
            Ty::UnsafeCell(elem) => {
                self.visit_ty_transitive(elem);
                let name = self.cell_c_name(elem);
                self.cells.entry(name).or_insert_with(|| (**elem).clone());
            }
            Ty::Tuple(elems) => {
                for e in elems {
                    self.visit_ty_transitive(e);
                }
                let name = self.tuple_c_name(elems);
                self.tuples.entry(name).or_insert_with(|| elems.clone());
            }
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                let inserted = self
                    .included_named
                    .as_mut()
                    .map(|set| set.insert(id.0))
                    .unwrap_or(false);
                if inserted {
                    match self.program.get_type(*id) {
                        HirTypeDef::Struct(s) => {
                            let field_tys: Vec<Ty> = s.fields.iter().map(|f| f.ty.clone()).collect();
                            for fty in &field_tys {
                                self.visit_ty_transitive(fty);
                            }
                        }
                        HirTypeDef::Enum(e) => {
                            let variant_tys: Vec<Ty> = e
                                .variants
                                .iter()
                                .flat_map(|v| v.fields.iter().cloned())
                                .collect();
                            for fty in &variant_tys {
                                self.visit_ty_transitive(fty);
                            }
                        }
                        HirTypeDef::Distinct(d) => {
                            let uty = d.underlying.clone();
                            self.visit_ty_transitive(&uty);
                        }
                        HirTypeDef::Bitfield(_) => {}
                    }
                }
            }
            Ty::Array { elem, len } => {
                self.visit_ty_transitive(elem);
                let name = self.array_c_name(elem, *len);
                self.arrays
                    .entry(name)
                    .or_insert_with(|| ((**elem).clone(), *len));
            }
            Ty::Slice(elem) => {
                self.visit_ty_transitive(elem);
                let name = self.slice_c_name(elem, false);
                self.slices.entry(name).or_insert_with(|| (**elem).clone());
            }
            Ty::MutSlice(elem) => {
                self.visit_ty_transitive(elem);
                let name = self.slice_c_name(elem, true);
                self.mut_slices
                    .entry(name)
                    .or_insert_with(|| (**elem).clone());
            }
            Ty::Ptr { elem, .. } => {
                self.visit_ty_transitive(elem);
            }
            Ty::FnPtr { params, ret, .. } => {
                for (_, pt) in params {
                    self.visit_ty_transitive(pt);
                }
                self.visit_ty_transitive(ret);
                let key = FnPtrKey {
                    params: params.clone(),
                    ret: (**ret).clone(),
                };
                if !self.fn_ptrs.contains_key(&key) {
                    let name = format!("dl_fn_{}", self.fn_ptr_list.len());
                    self.fn_ptrs.insert(key.clone(), name.clone());
                    self.fn_ptr_list.push((name, key));
                }
            }
        }
    }

    pub fn pass_read_by_ptr(&self, ty: &Ty) -> bool {
        matches!(ty, Ty::Struct(_) | Ty::Tuple(_) | Ty::Array { .. }) || self.ty_contains_atomic(ty)
    }

    pub fn ty_contains_atomic(&self, ty: &Ty) -> bool {
        let mut visited = HashSet::new();
        self.ty_contains_atomic_rec(ty, &mut visited)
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

    fn ty_contains_atomic_rec(&self, ty: &Ty, visited: &mut HashSet<TypeId>) -> bool {
        match ty {
            Ty::Atomic(_) | Ty::UnsafeCell(_) => true,
            Ty::Prim(_)
            | Ty::Never
            | Ty::Ptr { .. }
            | Ty::FnPtr { .. }
            | Ty::Slice(_)
            | Ty::MutSlice(_)
            | Ty::Bitfield(_) => false,
            Ty::Tuple(elems) => elems.iter().any(|e| self.ty_contains_atomic_rec(e, visited)),
            Ty::Array { elem, .. } => self.ty_contains_atomic_rec(elem, visited),
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) => {
                if !visited.insert(*id) {
                    return false;
                }
                match self.program.get_type(*id) {
                    HirTypeDef::Struct(s) => s
                        .fields
                        .iter()
                        .any(|f| self.ty_contains_atomic_rec(&f.ty, visited)),
                    HirTypeDef::Enum(e) => e.variants.iter().any(|v| {
                        v.fields
                            .iter()
                            .any(|fty| self.ty_contains_atomic_rec(fty, visited))
                    }),
                    HirTypeDef::Distinct(d) => self.ty_contains_atomic_rec(&d.underlying, visited),
                    HirTypeDef::Bitfield(_) => false,
                }
            }
        }
    }

    fn node_contains_atomic(&self, node: &TypeNode) -> bool {
        match node {
            TypeNode::Named(id) => match self.program.get_type(TypeId(*id)) {
                HirTypeDef::Struct(_) => self.ty_contains_atomic(&Ty::Struct(TypeId(*id))),
                HirTypeDef::Enum(_) => self.ty_contains_atomic(&Ty::Enum(TypeId(*id))),
                HirTypeDef::Distinct(_) => self.ty_contains_atomic(&Ty::Distinct(TypeId(*id))),
                HirTypeDef::Bitfield(_) => false,
            },
            TypeNode::Tuple(name) => self
                .tuples
                .get(name)
                .map(|elems| elems.iter().any(|e| self.ty_contains_atomic(e)))
                .unwrap_or(false),
            TypeNode::Array(name) => self
                .arrays
                .get(name)
                .map(|(elem, _)| self.ty_contains_atomic(elem))
                .unwrap_or(false),
            TypeNode::Slice(name) => self
                .slices
                .get(name)
                .map(|elem| self.ty_contains_atomic(elem))
                .unwrap_or(false),
            TypeNode::MutSlice(name) => self
                .mut_slices
                .get(name)
                .map(|elem| self.ty_contains_atomic(elem))
                .unwrap_or(false),
            TypeNode::Cell(_) => true,
        }
    }

    fn visit_ty(&mut self, ty: &Ty) {
        match ty {
            Ty::Prim(PrimType::Unit) | Ty::Never => {
                self.uses_unit = true;
            }
            Ty::Prim(_) => {}
            Ty::Atomic(_) => {
                self.uses_atomics = true;
            }
            Ty::UnsafeCell(elem) => {
                self.visit_ty(elem);
                let name = self.cell_c_name(elem);
                self.cells.entry(name).or_insert_with(|| (**elem).clone());
            }
            Ty::Tuple(elems) => {
                for e in elems {
                    self.visit_ty(e);
                }
                let name = self.tuple_c_name(elems);
                self.tuples.entry(name).or_insert_with(|| elems.clone());
            }
            Ty::Struct(_) | Ty::Enum(_) | Ty::Distinct(_) | Ty::Bitfield(_) => {}
            Ty::Array { elem, len } => {
                self.visit_ty(elem);
                let name = self.array_c_name(elem, *len);
                self.arrays.entry(name).or_insert_with(|| ((**elem).clone(), *len));
            }
            Ty::Slice(elem) => {
                self.visit_ty(elem);
                let name = self.slice_c_name(elem, false);
                self.slices.entry(name).or_insert_with(|| (**elem).clone());
            }
            Ty::MutSlice(elem) => {
                self.visit_ty(elem);
                let name = self.slice_c_name(elem, true);
                self.mut_slices.entry(name).or_insert_with(|| (**elem).clone());
            }
            Ty::Ptr { elem, .. } => {
                self.visit_ty(elem);
            }
            Ty::FnPtr { params, ret, .. } => {
                for (_, pt) in params {
                    self.visit_ty(pt);
                }
                self.visit_ty(ret);
                let key = FnPtrKey {
                    params: params.clone(),
                    ret: (**ret).clone(),
                };
                if !self.fn_ptrs.contains_key(&key) {
                    let name = format!("dl_fn_{}", self.fn_ptr_list.len());
                    self.fn_ptrs.insert(key.clone(), name.clone());
                    self.fn_ptr_list.push((name, key));
                }
            }
        }
    }

    fn visit_block(&mut self, block: &HirBlock) {
        for s in &block.stmts {
            self.visit_stmt(s);
        }
        for s in &block.exit_cleanup {
            self.visit_stmt(s);
        }
    }

    fn visit_stmt(&mut self, stmt: &HirStmt) {
        match stmt {
            HirStmt::Let { init, .. } => self.visit_expr(init),
            HirStmt::LetInout { place, .. } => self.visit_place(place),
            HirStmt::Assign { place, value, .. } => {
                self.visit_place(place);
                self.visit_expr(value);
            }
            HirStmt::Expr(e) => self.visit_expr(e),
            HirStmt::Return { value, cleanup, .. } => {
                if let Some(v) = value {
                    self.visit_expr(v);
                }
                for s in cleanup {
                    self.visit_stmt(s);
                }
            }
            HirStmt::If {
                cond,
                then_block,
                else_block,
                ..
            } => {
                self.visit_expr(cond);
                self.visit_block(then_block);
                if let Some(eb) = else_block {
                    self.visit_block(eb);
                }
            }
            HirStmt::While { cond, body, .. } => {
                self.visit_expr(cond);
                self.visit_block(body);
            }
            HirStmt::Loop { body, .. } => self.visit_block(body),
            HirStmt::For {
                start, end, body, ..
            } => {
                self.visit_expr(start);
                self.visit_expr(end);
                self.visit_block(body);
            }
            HirStmt::ForEach { iterable, body, .. } => {
                self.visit_expr(iterable);
                self.visit_block(body);
            }
            HirStmt::Break { cleanup, .. } | HirStmt::Continue { cleanup, .. } => {
                for s in cleanup {
                    self.visit_stmt(s);
                }
            }
            HirStmt::Block(b) => self.visit_block(b),
            HirStmt::Asm {
                inputs, outputs, ..
            } => {
                for inp in inputs {
                    self.visit_expr(inp);
                }
                for outp in outputs {
                    self.visit_place(outp);
                }
            }
            HirStmt::StaticAssert { cond, .. } => {
                self.visit_expr(cond);
            }
        }
    }

    fn visit_place(&mut self, place: &HirPlace) {
        self.visit_ty(&place.ty);
        for proj in &place.projections {
            match proj {
                HirProjection::Field { ty, .. }
                | HirProjection::TupleField { ty, .. }
                | HirProjection::DistinctInner { ty } => {
                    self.visit_ty(ty);
                }
                HirProjection::Index { index, elem_ty } => {
                    self.visit_expr(index);
                    self.visit_ty(elem_ty);
                }
                HirProjection::Deref { elem_ty } => {
                    self.visit_ty(elem_ty);
                }
            }
        }
    }

    fn visit_expr(&mut self, expr: &HirExpr) {
        self.visit_ty(&expr.ty);
        match &expr.kind {
            HirExprKind::Int(_)
            | HirExprKind::Float(_)
            | HirExprKind::Bool(_)
            | HirExprKind::Char(_)
            | HirExprKind::Unit
            | HirExprKind::Local(_)
            | HirExprKind::Const(_)
            | HirExprKind::Static(_)
            | HirExprKind::FnRef(_) => {}
            HirExprKind::Str(_) => {
                let u8_ty = Ty::Prim(PrimType::U8);
                let name = self.slice_c_name(&u8_ty, false);
                self.slices.entry(name).or_insert(u8_ty);
            }
            HirExprKind::TupleLit(elems) => {
                for e in elems {
                    self.visit_expr(e);
                }
            }
            HirExprKind::PlaceRead(p) => self.visit_place(p),
            HirExprKind::Unary { expr, .. } => self.visit_expr(expr),
            HirExprKind::Binary { lhs, rhs, .. } => {
                self.visit_expr(lhs);
                self.visit_expr(rhs);
            }
            HirExprKind::Call { args, .. } => {
                for a in args {
                    self.visit_call_arg(a);
                }
            }
            HirExprKind::CallIndirect { callee, args } => {
                self.visit_expr(callee);
                for a in args {
                    self.visit_call_arg(a);
                }
            }
            HirExprKind::Intrinsic { op, args } => {
                match op {
                    HirIntrinsic::SizeOf(t)
                    | HirIntrinsic::AlignOf(t)
                    | HirIntrinsic::OffsetOf { ty: t, .. }
                    | HirIntrinsic::Transmute(t)
                    | HirIntrinsic::UnsafeCellNew(t)
                    | HirIntrinsic::UnsafeCellGet(t)
                    | HirIntrinsic::UnsafeCellIntoInner(t) => self.visit_ty(t),
                    HirIntrinsic::PrintStr => {
                        let u8_ty = Ty::Prim(PrimType::U8);
                        let name = self.slice_c_name(&u8_ty, false);
                        self.slices.entry(name).or_insert(u8_ty);
                    }
                    _ => {}
                }
                for a in args {
                    self.visit_call_arg(a);
                }
            }
            HirExprKind::StructLit { fields, .. } => {
                for (_, e) in fields {
                    self.visit_expr(e);
                }
            }
            HirExprKind::DistinctWrap { inner, .. } => self.visit_expr(inner),
            HirExprKind::EnumLit { fields, .. } => {
                for e in fields {
                    self.visit_expr(e);
                }
            }
            HirExprKind::ArrayLit(elems) => {
                for e in elems {
                    self.visit_expr(e);
                }
            }
            HirExprKind::ArrayRepeat { value, .. } => self.visit_expr(value),
            HirExprKind::Cast { expr, target } => {
                self.visit_expr(expr);
                self.visit_ty(target);
            }
            HirExprKind::Try {
                expr,
                err_cleanup,
                else_handler,
                ..
            } => {
                self.visit_expr(expr);
                for s in err_cleanup {
                    self.visit_stmt(s);
                }
                if let Some((_, h)) = else_handler {
                    self.visit_expr(h);
                }
            }
            HirExprKind::Match { scrutinee, arms } => {
                self.visit_expr(scrutinee);
                for arm in arms {
                    if let Some(g) = &arm.guard {
                        self.visit_expr(g);
                    }
                    self.visit_expr(&arm.body);
                }
            }
            HirExprKind::IfExpr {
                cond,
                then_expr,
                else_expr,
            } => {
                self.visit_expr(cond);
                self.visit_expr(then_expr);
                self.visit_expr(else_expr);
            }
            HirExprKind::BlockExpr { block, tail } => {
                self.visit_block(block);
                if let Some(t) = tail {
                    self.visit_expr(t);
                }
            }
            HirExprKind::ReturnExpr { value, cleanup } => {
                if let Some(v) = value {
                    self.visit_expr(v);
                }
                for s in cleanup {
                    self.visit_stmt(s);
                }
            }
            HirExprKind::BreakExpr { cleanup } | HirExprKind::ContinueExpr { cleanup } => {
                for s in cleanup {
                    self.visit_stmt(s);
                }
            }
        }
    }

    fn visit_call_arg(&mut self, arg: &HirCallArg) {
        match arg {
            HirCallArg::Value(e) => self.visit_expr(e),
            HirCallArg::Inout(p) | HirCallArg::ReadPlace(p) => self.visit_place(p),
            HirCallArg::StaticRef(_) => {}
        }
    }

    pub fn mangle_ty(&self, ty: &Ty) -> String {
        match ty {
            Ty::Prim(p) => prim_mangle(*p).to_string(),
            Ty::Atomic(p) => atomic_mangle(*p).to_string(),
            Ty::UnsafeCell(elem) => format!("cell_{}", self.mangle_ty(elem)),
            Ty::Never => "unit".to_string(),
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                self.program.get_type(*id).c_name().to_string()
            }
            Ty::Tuple(elems) => {
                if elems.is_empty() {
                    "tup_0".to_string()
                } else {
                    let parts: Vec<String> = elems.iter().map(|e| self.mangle_ty(e)).collect();
                    format!("tup_{}_{}", elems.len(), parts.join("_"))
                }
            }
            Ty::Array { elem, len } => format!("arr_{}_{}", self.mangle_ty(elem), len),
            Ty::Slice(elem) => format!("slice_{}", self.mangle_ty(elem)),
            Ty::MutSlice(elem) => format!("mut_slice_{}", self.mangle_ty(elem)),
            Ty::Ptr { is_mut, elem } => {
                if *is_mut {
                    format!("pmut_{}", self.mangle_ty(elem))
                } else {
                    format!("ptr_{}", self.mangle_ty(elem))
                }
            }
            Ty::FnPtr { params, ret, .. } => {
                let key = FnPtrKey {
                    params: params.clone(),
                    ret: (**ret).clone(),
                };
                self.fn_ptrs
                    .get(&key)
                    .cloned()
                    .unwrap_or_else(|| "fnptr".to_string())
            }
        }
    }

    pub fn tuple_c_name(&self, elems: &[Ty]) -> String {
        if elems.is_empty() {
            "dl_tup_0".to_string()
        } else {
            let parts: Vec<String> = elems.iter().map(|e| self.mangle_ty(e)).collect();
            format!("dl_tup_{}_{}", elems.len(), parts.join("_"))
        }
    }

    pub fn array_c_name(&self, elem: &Ty, len: usize) -> String {
        format!("dl_arr_{}_{}", self.mangle_ty(elem), len)
    }

    pub fn slice_c_name(&self, elem: &Ty, is_mut: bool) -> String {
        if is_mut {
            format!("dl_mut_slice_{}", self.mangle_ty(elem))
        } else {
            format!("dl_slice_{}", self.mangle_ty(elem))
        }
    }

    pub fn cell_c_name(&self, elem: &Ty) -> String {
        format!("dl_cell_{}", self.mangle_ty(elem))
    }

    pub fn c_type(&self, ty: &Ty) -> String {
        match ty {
            Ty::Prim(p) => prim_c_type(*p).to_string(),
            Ty::Atomic(p) => atomic_c_type(*p).to_string(),
            Ty::UnsafeCell(elem) => self.cell_c_name(elem),
            Ty::Never => "dl_unit".to_string(),
            Ty::Tuple(elems) => self.tuple_c_name(elems),
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                self.program.get_type(*id).c_name().to_string()
            }
            Ty::Array { elem, len } => self.array_c_name(elem, *len),
            Ty::Slice(elem) => self.slice_c_name(elem, false),
            Ty::MutSlice(elem) => self.slice_c_name(elem, true),
            Ty::Ptr { is_mut, elem } => {
                let inner = self.c_type(elem);
                if *is_mut {
                    format!("{inner}*")
                } else {
                    format!("{inner} const*")
                }
            }
            Ty::FnPtr { params, ret, .. } => {
                let key = FnPtrKey {
                    params: params.clone(),
                    ret: (**ret).clone(),
                };
                self.fn_ptrs
                    .get(&key)
                    .cloned()
                    .expect("FnPtr type was not collected")
            }
        }
    }

    pub fn eq_fn_name(&self, ty: &Ty) -> String {
        format!("dl_eq_{}", self.c_type(ty))
    }

    fn is_named_included(&self, id: u32) -> bool {
        match &self.included_named {
            Some(set) => set.contains(&id),
            None => true,
        }
    }

    /// Emit forward declarations, topologically sorted typedefs, bitfield helpers,
    /// and structural equality helpers.
    pub fn emit_all_type_decls(&self, out: &mut String) {
        self.emit_type_decls_inner(out, true);
    }

    /// Emit only the type declarations needed for a C23 header (no bitfield/eq helpers).
    pub fn emit_header_type_decls(&self, out: &mut String) {
        self.emit_type_decls_inner(out, false);
    }

    fn emit_type_decls_inner(&self, out: &mut String, emit_helpers: bool) {
        // 1. Fieldless enums (plain uint32_t typedefs, zero dependencies).
        let mut has_fieldless_enums = false;
        for td in &self.program.types {
            if !self.is_named_included(td.id().0) {
                continue;
            }
            if let HirTypeDef::Enum(e) = td {
                if !enum_has_payload(e) {
                    if !has_fieldless_enums {
                        out.push_str("/* Fieldless enums */\n");
                        has_fieldless_enums = true;
                    }
                    let _ = writeln!(out, "typedef uint32_t {};", e.c_name);
                }
            }
        }
        if has_fieldless_enums {
            out.push('\n');
        }

        // 2. Forward struct declarations for all aggregate types so pointer cycles and
        //    function pointer typedefs always compile cleanly.
        let mut has_fwd = false;
        for td in &self.program.types {
            if !self.is_named_included(td.id().0) {
                continue;
            }
            match td {
                HirTypeDef::Struct(s) => {
                    has_fwd = true;
                    let _ = writeln!(out, "typedef struct {} {};", s.c_name, s.c_name);
                }
                HirTypeDef::Enum(e) if enum_has_payload(e) => {
                    has_fwd = true;
                    let _ = writeln!(out, "typedef struct {} {};", e.c_name, e.c_name);
                }
                HirTypeDef::Distinct(d) => {
                    has_fwd = true;
                    let _ = writeln!(out, "typedef struct {} {};", d.c_name, d.c_name);
                }
                HirTypeDef::Bitfield(b) => {
                    has_fwd = true;
                    let _ = writeln!(out, "typedef struct {} {};", b.c_name, b.c_name);
                }
                HirTypeDef::Enum(_) => {}
            }
        }
        for name in self.tuples.keys() {
            has_fwd = true;
            let _ = writeln!(out, "typedef struct {name} {name};");
        }
        for name in self.arrays.keys() {
            has_fwd = true;
            let _ = writeln!(out, "typedef struct {name} {name};");
        }
        for name in self.slices.keys() {
            has_fwd = true;
            let _ = writeln!(out, "typedef struct {name} {name};");
        }
        for name in self.mut_slices.keys() {
            has_fwd = true;
            let _ = writeln!(out, "typedef struct {name} {name};");
        }
        for name in self.cells.keys() {
            has_fwd = true;
            let _ = writeln!(out, "typedef struct {name} {name};");
        }
        if has_fwd {
            out.push('\n');
        }

        // 3. Function pointer typedefs (all referenced struct/enum/slice/array names are
        //    already declared above).
        if !self.fn_ptr_list.is_empty() {
            out.push_str("/* Function pointer types */\n");
            for (name, key) in &self.fn_ptr_list {
                let ret_c = if key.ret == Ty::Prim(PrimType::Unit) {
                    "void".to_string()
                } else {
                    self.c_type(&key.ret)
                };
                let params_c = if key.params.is_empty() {
                    "void".to_string()
                } else {
                    key.params
                        .iter()
                        .map(|(mode, ty)| {
                            let ct = self.c_type(ty);
                            if *mode == ParamMode::Inout {
                                format!("{ct}*")
                            } else if *mode == ParamMode::Read && self.pass_read_by_ptr(ty) {
                                format!("const {ct}*")
                            } else {
                                ct
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(", ")
                };
                let _ = writeln!(out, "typedef {ret_c} (*{name})({params_c});");
            }
            out.push('\n');
        }

        // 4. Topological sort of full struct definitions (named types + arrays + slices).
        let ordered = self.topo_sort_nodes();
        if !ordered.is_empty() {
            out.push_str("/* Type definitions */\n");
            for node in &ordered {
                self.emit_type_node_def(node, out);
            }
        }

        if !emit_helpers {
            return;
        }

        // 5. Bitfield inline helper functions.
        let mut has_bf = false;
        for td in &self.program.types {
            if !self.is_named_included(td.id().0) {
                continue;
            }
            if let HirTypeDef::Bitfield(b) = td {
                if !has_bf {
                    out.push_str("/* Bitfield helpers */\n");
                    has_bf = true;
                }
                self.emit_bitfield_helpers(b, out);
            }
        }

        // 6. Structural equality helpers in topological order (skipping types containing Atomics).
        if !ordered.is_empty() {
            let mut has_eq = false;
            for node in &ordered {
                if self.node_contains_atomic(node) {
                    continue;
                }
                if !has_eq {
                    out.push_str("/* Structural equality helpers */\n");
                    has_eq = true;
                }
                self.emit_eq_helper_for_node(node, out);
            }
        }
    }

    fn collect_value_deps(&self, ty: &Ty, deps: &mut Vec<TypeNode>) {
        match ty {
            Ty::Prim(_) | Ty::Atomic(_) | Ty::Never | Ty::Ptr { .. } | Ty::FnPtr { .. } => {}
            Ty::Struct(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                deps.push(TypeNode::Named(id.0));
            }
            Ty::Enum(id) => {
                if let HirTypeDef::Enum(e) = self.program.get_type(*id) {
                    if enum_has_payload(e) {
                        deps.push(TypeNode::Named(id.0));
                    }
                }
            }
            Ty::Tuple(elems) => {
                deps.push(TypeNode::Tuple(self.tuple_c_name(elems)));
            }
            Ty::Array { elem, len } => {
                deps.push(TypeNode::Array(self.array_c_name(elem, *len)));
            }
            Ty::Slice(elem) => {
                deps.push(TypeNode::Slice(self.slice_c_name(elem, false)));
            }
            Ty::MutSlice(elem) => {
                deps.push(TypeNode::MutSlice(self.slice_c_name(elem, true)));
            }
            Ty::UnsafeCell(elem) => {
                deps.push(TypeNode::Cell(self.cell_c_name(elem)));
            }
        }
    }

    fn node_deps(&self, node: &TypeNode) -> Vec<TypeNode> {
        let mut deps = Vec::new();
        match node {
            TypeNode::Named(id) => match self.program.get_type(TypeId(*id)) {
                HirTypeDef::Struct(s) => {
                    for f in &s.fields {
                        self.collect_value_deps(&f.ty, &mut deps);
                    }
                }
                HirTypeDef::Enum(e) => {
                    for v in &e.variants {
                        for fty in &v.fields {
                            self.collect_value_deps(fty, &mut deps);
                        }
                    }
                }
                HirTypeDef::Distinct(d) => {
                    self.collect_value_deps(&d.underlying, &mut deps);
                }
                HirTypeDef::Bitfield(_) => {}
            },
            TypeNode::Tuple(name) => {
                if let Some(elems) = self.tuples.get(name) {
                    for e in elems {
                        self.collect_value_deps(e, &mut deps);
                    }
                }
            }
            TypeNode::Array(name) => {
                if let Some((elem, _)) = self.arrays.get(name) {
                    self.collect_value_deps(elem, &mut deps);
                }
            }
            // Slices only hold `T*` so they have no by-value struct dependency on `T`
            // (and `T` is already forward-declared). However, for `dl_eq_slice_*`, we want
            // `dl_eq_T` to be defined before `dl_eq_slice_T`, so ordering slices after `T`
            // when acyclic is helpful — we add it as a dependency and DFS handles cycles cleanly.
            TypeNode::Slice(name) => {
                if let Some(elem) = self.slices.get(name) {
                    self.collect_value_deps(elem, &mut deps);
                }
            }
            TypeNode::MutSlice(name) => {
                if let Some(elem) = self.mut_slices.get(name) {
                    self.collect_value_deps(elem, &mut deps);
                }
            }
            TypeNode::Cell(name) => {
                if let Some(elem) = self.cells.get(name) {
                    self.collect_value_deps(elem, &mut deps);
                }
            }
        }
        deps
    }

    fn topo_sort_nodes(&self) -> Vec<TypeNode> {
        let mut all_nodes = Vec::new();
        for td in &self.program.types {
            if !self.is_named_included(td.id().0) {
                continue;
            }
            match td {
                HirTypeDef::Enum(e) if !enum_has_payload(e) => {}
                HirTypeDef::Struct(s) if s.is_opaque => {}
                _ => all_nodes.push(TypeNode::Named(td.id().0)),
            }
        }
        for name in self.tuples.keys() {
            all_nodes.push(TypeNode::Tuple(name.clone()));
        }
        for name in self.arrays.keys() {
            all_nodes.push(TypeNode::Array(name.clone()));
        }
        for name in self.slices.keys() {
            all_nodes.push(TypeNode::Slice(name.clone()));
        }
        for name in self.mut_slices.keys() {
            all_nodes.push(TypeNode::MutSlice(name.clone()));
        }
        for name in self.cells.keys() {
            all_nodes.push(TypeNode::Cell(name.clone()));
        }

        let mut visited = BTreeSet::new();
        let mut visiting = HashSet::new();
        let mut result = Vec::with_capacity(all_nodes.len());

        for node in all_nodes {
            self.topo_dfs(&node, &mut visited, &mut visiting, &mut result);
        }

        result
    }

    fn topo_dfs(
        &self,
        node: &TypeNode,
        visited: &mut BTreeSet<TypeNode>,
        visiting: &mut HashSet<TypeNode>,
        result: &mut Vec<TypeNode>,
    ) {
        if visited.contains(node) || visiting.contains(node) {
            return;
        }
        visiting.insert(node.clone());
        for dep in self.node_deps(node) {
            self.topo_dfs(&dep, visited, visiting, result);
        }
        visiting.remove(node);
        visited.insert(node.clone());
        result.push(node.clone());
    }

    fn emit_type_node_def(&self, node: &TypeNode, out: &mut String) {
        match node {
            TypeNode::Named(id) => match self.program.get_type(TypeId(*id)) {
                HirTypeDef::Struct(s) => {
                    let packed_attr = if s.packed {
                        " __attribute__((packed))"
                    } else {
                        ""
                    };
                    let _ = writeln!(out, "struct{packed_attr} {} {{", s.c_name);
                    if s.fields.is_empty() {
                        if let Some(align) = s.align {
                            let _ = writeln!(out, "    _Alignas({align}) uint8_t _zst;");
                        } else {
                            out.push_str("    uint8_t _zst;\n");
                        }
                    } else {
                        let has_explicit_offsets = s.fields.iter().any(|f| f.offset.is_some());
                        let mut cur_offset: usize = 0;
                        for (idx, f) in s.fields.iter().enumerate() {
                            let fty = self.c_type(&f.ty);
                            let fname = sanitize_c_ident(&f.name);
                            if has_explicit_offsets {
                                let (fsize, falign) = self.ty_size_align(&f.ty).unwrap_or((1, 1));
                                let eff_align = if s.packed { 1 } else { falign.max(1) };
                                if let Some(req_off) = f.offset {
                                    if req_off > cur_offset {
                                        let pad = req_off - cur_offset;
                                        let _ = writeln!(out, "    uint8_t _dl_pad_{idx}[{pad}];");
                                    }
                                    cur_offset = req_off.saturating_add(fsize);
                                } else {
                                    let aligned = (cur_offset + eff_align - 1) & !(eff_align - 1);
                                    cur_offset = aligned.saturating_add(fsize);
                                }
                            }
                            if idx == 0 {
                                if let Some(align) = s.align {
                                    let _ = writeln!(out, "    _Alignas({align}) {fty} {fname};");
                                    continue;
                                }
                            }
                            let _ = writeln!(out, "    {fty} {fname};");
                        }
                    }
                    out.push_str("};\n");
                    for f in &s.fields {
                        if let Some(req_off) = f.offset {
                            let fname = sanitize_c_ident(&f.name);
                            let _ = writeln!(
                                out,
                                "_Static_assert(offsetof(struct {}, {}) == {}, \"@offset({}) mismatch for {}.{}\");",
                                s.c_name, fname, req_off, req_off, s.name, f.name
                            );
                        }
                    }
                    out.push('\n');
                }
                HirTypeDef::Enum(e) => {
                    if !enum_has_payload(e) {
                        return;
                    }
                    let _ = writeln!(out, "struct {} {{", e.c_name);
                    out.push_str("    uint32_t tag;\n");
                    out.push_str("    union {\n");
                    for (vidx, v) in e.variants.iter().enumerate() {
                        if v.fields.is_empty() {
                            continue;
                        }
                        let _ = write!(out, "        struct {{ ");
                        for (fidx, fty) in v.fields.iter().enumerate() {
                            let cty = self.c_type(fty);
                            let _ = write!(out, "{cty} f{fidx}; ");
                        }
                        let _ = writeln!(out, "}} v{vidx};");
                    }
                    out.push_str("    } payload;\n");
                    out.push_str("};\n\n");
                }
                HirTypeDef::Distinct(d) => {
                    let uty = self.c_type(&d.underlying);
                    let _ = writeln!(out, "struct {} {{\n    {uty} v0;\n}};\n", d.c_name);
                }
                HirTypeDef::Bitfield(b) => {
                    let rty = prim_c_type(b.repr);
                    let _ = writeln!(out, "struct {} {{\n    {rty} raw;\n}};\n", b.c_name);
                }
            },
            TypeNode::Tuple(name) => {
                let elems = &self.tuples[name];
                let _ = writeln!(out, "struct {name} {{");
                if elems.is_empty() {
                    out.push_str("    uint8_t _zst;\n");
                } else {
                    for (idx, ety) in elems.iter().enumerate() {
                        let cty = self.c_type(ety);
                        let _ = writeln!(out, "    {cty} f{idx};");
                    }
                }
                out.push_str("};\n\n");
            }
            TypeNode::Array(name) => {
                let (elem, len) = &self.arrays[name];
                if *len == 0 {
                    let _ = writeln!(out, "struct {name} {{\n    uint8_t _zst;\n}};\n");
                } else {
                    let ety = self.c_type(elem);
                    let _ = writeln!(out, "struct {name} {{\n    {ety} data[{len}];\n}};\n");
                }
            }
            TypeNode::Slice(name) => {
                let elem = &self.slices[name];
                let ety = self.c_type(elem);
                let _ = writeln!(
                    out,
                    "struct {name} {{\n    const {ety}* ptr;\n    size_t len;\n}};\n"
                );
            }
            TypeNode::MutSlice(name) => {
                let elem = &self.mut_slices[name];
                let ety = self.c_type(elem);
                let _ = writeln!(
                    out,
                    "struct {name} {{\n    {ety}* ptr;\n    size_t len;\n}};\n"
                );
            }
            TypeNode::Cell(name) => {
                let elem = &self.cells[name];
                let ety = self.c_type(elem);
                let _ = writeln!(out, "struct {name} {{\n    {ety} v;\n}};\n");
            }
        }
    }

    fn emit_bitfield_helpers(&self, b: &HirBitfieldDef, out: &mut String) {
        let name = &b.c_name;
        let rty = prim_c_type(b.repr);
        let arith_u = prim_arith_unsigned_c_type(b.repr);
        let repr_bits = b.repr.bit_width().unwrap_or(64);

        let _ = writeln!(
            out,
            "static inline {name} {name}_zero(void) {{ return ({name}){{ .raw = 0 }}; }}"
        );
        let _ = writeln!(
            out,
            "static inline {name} {name}_from_raw({rty} r) {{ return ({name}){{ .raw = r }}; }}"
        );
        let _ = writeln!(
            out,
            "static inline {rty} {name}_raw({name} self) {{ return self.raw; }}"
        );

        for f in &b.fields {
            let fname = sanitize_c_ident(&f.name);
            let lo = f.lo;
            let width = f.hi.saturating_sub(f.lo);

            if f.is_bool {
                let _ = writeln!(
                    out,
                    "static inline bool {name}_get_{fname}({name} self) {{ return (((({arith_u})self.raw) >> {lo}U) & ({arith_u})1U) != 0; }}"
                );
                let _ = writeln!(
                    out,
                    "static inline {name} {name}_with_{fname}({name} self, bool val) {{\n    {rty} mask = ({rty})((({arith_u})1U) << {lo}U);\n    {rty} raw = val ? ({rty})(self.raw | mask) : ({rty})(self.raw & ({rty})(~mask));\n    return ({name}){{ .raw = raw }};\n}}"
                );
                let _ = writeln!(
                    out,
                    "static inline void {name}_set_{fname}({name}* self, bool val) {{ *self = {name}_with_{fname}(*self, val); }}"
                );
            } else {
                // Full-width mask without shifting by bitwidth (avoids 1ULL << 64 UB!).
                let mask_expr = if width >= repr_bits {
                    format!("({rty})(~(({rty})0U))")
                } else {
                    format!("({rty})(((({arith_u})1U) << {width}U) - ({arith_u})1U)")
                };
                let _ = writeln!(
                    out,
                    "static inline {rty} {name}_get_{fname}({name} self) {{\n    {rty} fmask = {mask_expr};\n    return ({rty})(((({arith_u})self.raw) >> {lo}U) & ({arith_u})fmask);\n}}"
                );
                let _ = writeln!(
                    out,
                    "static inline {name} {name}_with_{fname}({name} self, {rty} val) {{\n    {rty} fmask = {mask_expr};\n    {rty} smask = ({rty})((({arith_u})fmask) << {lo}U);\n    {rty} cleared = ({rty})(self.raw & ({rty})(~smask));\n    {rty} inserted = ({rty})((({arith_u})(val & fmask)) << {lo}U);\n    return ({name}){{ .raw = ({rty})(cleared | inserted) }};\n}}"
                );
                let _ = writeln!(
                    out,
                    "static inline void {name}_set_{fname}({name}* self, {rty} val) {{ *self = {name}_with_{fname}(*self, val); }}"
                );
            }
        }
        out.push('\n');
    }

    pub fn emit_eq_expr(&self, ty: &Ty, lhs: &str, rhs: &str) -> String {
        match ty {
            Ty::Prim(PrimType::Unit) | Ty::Never => "true".to_string(),
            Ty::Atomic(_) | Ty::UnsafeCell(_) => "false".to_string(),
            Ty::Prim(_) | Ty::Ptr { .. } | Ty::FnPtr { .. } => format!("(({lhs}) == ({rhs}))"),
            Ty::Enum(id) => {
                if let HirTypeDef::Enum(e) = self.program.get_type(*id) {
                    if !enum_has_payload(e) {
                        return format!("(({lhs}) == ({rhs}))");
                    }
                }
                format!("{}({lhs}, {rhs})", self.eq_fn_name(ty))
            }
            Ty::Struct(_)
            | Ty::Tuple(_)
            | Ty::Distinct(_)
            | Ty::Bitfield(_)
            | Ty::Array { .. }
            | Ty::Slice(_)
            | Ty::MutSlice(_) => format!("{}({lhs}, {rhs})", self.eq_fn_name(ty)),
        }
    }

    fn emit_eq_helper_for_node(&self, node: &TypeNode, out: &mut String) {
        match node {
            TypeNode::Named(id) => match self.program.get_type(TypeId(*id)) {
                HirTypeDef::Struct(s) => {
                    let name = &s.c_name;
                    let _ = writeln!(
                        out,
                        "static inline bool dl_eq_{name}({name} a, {name} b) {{"
                    );
                    if s.fields.is_empty() {
                        out.push_str("    (void)a; (void)b;\n    return true;\n");
                    } else {
                        for f in &s.fields {
                            let fname = sanitize_c_ident(&f.name);
                            let cond = self.emit_eq_expr(
                                &f.ty,
                                &format!("a.{fname}"),
                                &format!("b.{fname}"),
                            );
                            let _ = writeln!(out, "    if (!{cond}) return false;");
                        }
                        out.push_str("    return true;\n");
                    }
                    out.push_str("}\n");
                }
                HirTypeDef::Enum(e) => {
                    if !enum_has_payload(e) {
                        return;
                    }
                    let name = &e.c_name;
                    let _ = writeln!(
                        out,
                        "static inline bool dl_eq_{name}({name} a, {name} b) {{"
                    );
                    out.push_str("    if (a.tag != b.tag) return false;\n");
                    out.push_str("    switch (a.tag) {\n");
                    for (vidx, v) in e.variants.iter().enumerate() {
                        let _ = writeln!(out, "        case {vidx}U:");
                        for (fidx, fty) in v.fields.iter().enumerate() {
                            let cond = self.emit_eq_expr(
                                fty,
                                &format!("a.payload.v{vidx}.f{fidx}"),
                                &format!("b.payload.v{vidx}.f{fidx}"),
                            );
                            let _ = writeln!(out, "            if (!{cond}) return false;");
                        }
                        out.push_str("            return true;\n");
                    }
                    out.push_str("        default: return true;\n");
                    out.push_str("    }\n}\n");
                }
                HirTypeDef::Distinct(d) => {
                    let name = &d.c_name;
                    let cond = self.emit_eq_expr(&d.underlying, "a.v0", "b.v0");
                    let _ = writeln!(
                        out,
                        "static inline bool dl_eq_{name}({name} a, {name} b) {{\n    return {cond};\n}}"
                    );
                }
                HirTypeDef::Bitfield(b) => {
                    let name = &b.c_name;
                    let _ = writeln!(
                        out,
                        "static inline bool dl_eq_{name}({name} a, {name} b) {{\n    return a.raw == b.raw;\n}}"
                    );
                }
            },
            TypeNode::Tuple(name) => {
                let elems = &self.tuples[name];
                let _ = writeln!(
                    out,
                    "static inline bool dl_eq_{name}({name} a, {name} b) {{"
                );
                if elems.is_empty() {
                    out.push_str("    (void)a; (void)b;\n    return true;\n");
                } else {
                    for (idx, ety) in elems.iter().enumerate() {
                        let cond = self.emit_eq_expr(
                            ety,
                            &format!("a.f{idx}"),
                            &format!("b.f{idx}"),
                        );
                        let _ = writeln!(out, "    if (!{cond}) return false;");
                    }
                    out.push_str("    return true;\n");
                }
                out.push_str("}\n");
            }
            TypeNode::Array(name) => {
                let (elem, len) = &self.arrays[name];
                let _ = writeln!(
                    out,
                    "static inline bool dl_eq_{name}({name} a, {name} b) {{"
                );
                if *len == 0 {
                    out.push_str("    (void)a; (void)b;\n    return true;\n");
                } else {
                    let cond = self.emit_eq_expr(elem, "a.data[i]", "b.data[i]");
                    let _ = writeln!(out, "    for (size_t i = 0; i < {len}U; i++) {{");
                    let _ = writeln!(out, "        if (!{cond}) return false;");
                    out.push_str("    }\n    return true;\n");
                }
                out.push_str("}\n");
            }
            TypeNode::Slice(name) => {
                let elem = &self.slices[name];
                let cond = self.emit_eq_expr(elem, "a.ptr[i]", "b.ptr[i]");
                let _ = writeln!(
                    out,
                    "static inline bool dl_eq_{name}({name} a, {name} b) {{\n    if (a.len != b.len) return false;\n    for (size_t i = 0; i < a.len; i++) {{\n        if (!{cond}) return false;\n    }}\n    return true;\n}}"
                );
            }
            TypeNode::MutSlice(name) => {
                let elem = &self.mut_slices[name];
                let cond = self.emit_eq_expr(elem, "a.ptr[i]", "b.ptr[i]");
                let _ = writeln!(
                    out,
                    "static inline bool dl_eq_{name}({name} a, {name} b) {{\n    if (a.len != b.len) return false;\n    for (size_t i = 0; i < a.len; i++) {{\n        if (!{cond}) return false;\n    }}\n    return true;\n}}"
                );
            }
            TypeNode::Cell(_) => {}
        }
    }
}
