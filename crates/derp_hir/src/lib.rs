use derp_ast::{AssignOp, BinaryOp, ParamMode, UnaryOp};
use derp_diag::Span;

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct TypeId(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct FnId(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct LocalId(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct ConstId(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub struct StaticId(pub u32);

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum AtomicPrim {
    U32,
    U64,
    Usize,
    Bool,
}

impl AtomicPrim {
    pub fn from_type_name(name: &str) -> Option<Self> {
        match name {
            "AtomicU32" => Some(Self::U32),
            "AtomicU64" => Some(Self::U64),
            "AtomicUsize" => Some(Self::Usize),
            "AtomicBool" => Some(Self::Bool),
            _ => None,
        }
    }

    pub const fn inner_prim(self) -> PrimType {
        match self {
            Self::U32 => PrimType::U32,
            Self::U64 => PrimType::U64,
            Self::Usize => PrimType::Usize,
            Self::Bool => PrimType::Bool,
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::U32 => "AtomicU32",
            Self::U64 => "AtomicU64",
            Self::Usize => "AtomicUsize",
            Self::Bool => "AtomicBool",
        }
    }
}

/// Three-level ownership kind lattice: Copy < Affine < Linear.
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Kind {
    Copy = 0,
    Affine = 1,
    Linear = 2,
}

impl Kind {
    pub const fn join(self, other: Kind) -> Kind {
        if (self as u8) >= (other as u8) {
            self
        } else {
            other
        }
    }

    pub const fn is_linear(self) -> bool {
        matches!(self, Kind::Linear)
    }

    pub const fn is_copy(self) -> bool {
        matches!(self, Kind::Copy)
    }
}

/// Built-in static capabilities.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
#[repr(u16)]
pub enum Cap {
    // Architectural / effect capabilities (cannot be discharged by `trust`)
    Alloc = 1 << 0,
    Block = 1 << 1,
    IrqUnsafe = 1 << 2,
    Mmio = 1 << 3,
    Panic = 1 << 4,
    // Privilege / unsafe capabilities (can be discharged by `trust(...)`)
    RawPtr = 1 << 5,
    Asm = 1 << 6,
    Transmute = 1 << 7,
    Ffi = 1 << 8,
    // Proof / kernel context capabilities (cannot be discharged by `trust(...)`; proven by linear proof tokens)
    IrqMasked = 1 << 9,
    PinnedCpu = 1 << 10,
}

impl Cap {
    pub const ALL: &'static [Cap] = &[
        Cap::Alloc,
        Cap::Block,
        Cap::IrqUnsafe,
        Cap::Mmio,
        Cap::Panic,
        Cap::RawPtr,
        Cap::Asm,
        Cap::Transmute,
        Cap::Ffi,
        Cap::IrqMasked,
        Cap::PinnedCpu,
    ];

    pub fn from_name(name: &str) -> Option<Cap> {
        match name {
            "Alloc" => Some(Cap::Alloc),
            "Block" => Some(Cap::Block),
            "IrqUnsafe" => Some(Cap::IrqUnsafe),
            "Mmio" => Some(Cap::Mmio),
            "Panic" => Some(Cap::Panic),
            "RawPtr" => Some(Cap::RawPtr),
            "Asm" => Some(Cap::Asm),
            "Transmute" => Some(Cap::Transmute),
            "Ffi" => Some(Cap::Ffi),
            "IrqMasked" => Some(Cap::IrqMasked),
            "PinnedCpu" => Some(Cap::PinnedCpu),
            _ => None,
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Cap::Alloc => "Alloc",
            Cap::Block => "Block",
            Cap::IrqUnsafe => "IrqUnsafe",
            Cap::Mmio => "Mmio",
            Cap::Panic => "Panic",
            Cap::RawPtr => "RawPtr",
            Cap::Asm => "Asm",
            Cap::Transmute => "Transmute",
            Cap::Ffi => "Ffi",
            Cap::IrqMasked => "IrqMasked",
            Cap::PinnedCpu => "PinnedCpu",
        }
    }

    pub const fn is_trustable(self) -> bool {
        matches!(self, Cap::RawPtr | Cap::Asm | Cap::Transmute | Cap::Ffi)
    }
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct CapSet(pub u16);

impl CapSet {
    pub const EMPTY: CapSet = CapSet(0);
    pub const IRQ_FORBIDDEN: CapSet = CapSet(
        (Cap::Alloc as u16) | (Cap::Block as u16) | (Cap::IrqUnsafe as u16),
    );
    pub const TRUSTABLE: CapSet = CapSet(
        (Cap::RawPtr as u16) | (Cap::Asm as u16) | (Cap::Transmute as u16) | (Cap::Ffi as u16),
    );

    pub const fn single(cap: Cap) -> Self {
        Self(cap as u16)
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn contains(self, cap: Cap) -> bool {
        (self.0 & (cap as u16)) != 0
    }

    pub const fn union(self, other: CapSet) -> CapSet {
        CapSet(self.0 | other.0)
    }

    pub const fn difference(self, other: CapSet) -> CapSet {
        CapSet(self.0 & !other.0)
    }

    pub const fn intersect(self, other: CapSet) -> CapSet {
        CapSet(self.0 & other.0)
    }

    pub const fn is_subset_of(self, superset: CapSet) -> bool {
        (self.0 & !superset.0) == 0
    }

    pub fn names(self) -> Vec<&'static str> {
        Cap::ALL
            .iter()
            .copied()
            .filter(|c| self.contains(*c))
            .map(Cap::name)
            .collect()
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum PrimType {
    I8,
    I16,
    I32,
    I64,
    Isize,
    U8,
    U16,
    U32,
    U64,
    Usize,
    F32,
    F64,
    Bool,
    Unit,
}

impl PrimType {
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "i8" => Some(Self::I8),
            "i16" => Some(Self::I16),
            "i32" => Some(Self::I32),
            "i64" => Some(Self::I64),
            "isize" => Some(Self::Isize),
            "u8" => Some(Self::U8),
            "u16" => Some(Self::U16),
            "u32" => Some(Self::U32),
            "u64" => Some(Self::U64),
            "usize" => Some(Self::Usize),
            "f32" => Some(Self::F32),
            "f64" => Some(Self::F64),
            "bool" => Some(Self::Bool),
            _ => None,
        }
    }

    pub const fn is_int(self) -> bool {
        matches!(
            self,
            Self::I8
                | Self::I16
                | Self::I32
                | Self::I64
                | Self::Isize
                | Self::U8
                | Self::U16
                | Self::U32
                | Self::U64
                | Self::Usize
        )
    }

    pub const fn is_unsigned(self) -> bool {
        matches!(self, Self::U8 | Self::U16 | Self::U32 | Self::U64 | Self::Usize)
    }

    pub const fn is_signed(self) -> bool {
        matches!(self, Self::I8 | Self::I16 | Self::I32 | Self::I64 | Self::Isize)
    }

    pub const fn is_float(self) -> bool {
        matches!(self, Self::F32 | Self::F64)
    }

    pub const fn bit_width(self) -> Option<u8> {
        match self {
            Self::I8 | Self::U8 => Some(8),
            Self::I16 | Self::U16 => Some(16),
            Self::I32 | Self::U32 | Self::F32 => Some(32),
            Self::I64 | Self::U64 | Self::Isize | Self::Usize | Self::F64 => Some(64),
            Self::Bool => Some(1),
            Self::Unit => Some(0),
        }
    }

    pub const fn name(self) -> &'static str {
        match self {
            Self::I8 => "i8",
            Self::I16 => "i16",
            Self::I32 => "i32",
            Self::I64 => "i64",
            Self::Isize => "isize",
            Self::U8 => "u8",
            Self::U16 => "u16",
            Self::U32 => "u32",
            Self::U64 => "u64",
            Self::Usize => "usize",
            Self::F32 => "f32",
            Self::F64 => "f64",
            Self::Bool => "bool",
            Self::Unit => "()",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Ty {
    Prim(PrimType),
    Atomic(AtomicPrim),
    UnsafeCell(Box<Ty>),
    Tuple(Vec<Ty>),
    Struct(TypeId),
    Enum(TypeId),
    Distinct(TypeId),
    Bitfield(TypeId),
    Array {
        elem: Box<Ty>,
        len: usize,
    },
    Slice(Box<Ty>),
    MutSlice(Box<Ty>),
    Ptr {
        is_mut: bool,
        elem: Box<Ty>,
    },
    FnPtr {
        params: Vec<(ParamMode, Ty)>,
        ret: Box<Ty>,
        caps: CapSet,
        lock_level: Option<u32>,
    },
    Never,
}

impl Ty {
    pub const UNIT: Ty = Ty::Prim(PrimType::Unit);
    pub const BOOL: Ty = Ty::Prim(PrimType::Bool);

    pub fn is_second_class_view(&self) -> bool {
        matches!(self, Ty::Slice(_) | Ty::MutSlice(_))
    }
}

#[derive(Clone, Debug)]
pub struct HirStructField {
    pub name: String,
    pub ty: Ty,
    pub is_pub: bool,
    pub offset: Option<usize>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirStructDef {
    pub id: TypeId,
    pub module_name: String,
    pub name: String,
    pub c_name: String,
    pub is_linear: bool,
    pub is_scoped_guard: bool,
    pub is_dyn_interface: bool,
    pub is_opaque: bool,
    pub repr_c: bool,
    pub packed: bool,
    pub align: Option<u32>,
    pub fields: Vec<HirStructField>,
    pub kind: Kind,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirEnumVariant {
    pub name: String,
    pub fields: Vec<Ty>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirEnumDef {
    pub id: TypeId,
    pub name: String,
    pub c_name: String,
    pub is_linear: bool,
    pub is_option: bool,
    pub is_result: bool,
    pub variants: Vec<HirEnumVariant>,
    pub is_fieldless: bool,
    pub kind: Kind,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirDistinctDef {
    pub id: TypeId,
    pub name: String,
    pub c_name: String,
    pub underlying: Ty,
    pub kind: Kind,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirBitfieldField {
    pub name: String,
    pub lo: u8,
    pub hi: u8,
    pub is_bool: bool,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirBitfieldDef {
    pub id: TypeId,
    pub name: String,
    pub c_name: String,
    pub repr: PrimType,
    pub fields: Vec<HirBitfieldField>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum HirTypeDef {
    Struct(HirStructDef),
    Enum(HirEnumDef),
    Distinct(HirDistinctDef),
    Bitfield(HirBitfieldDef),
}

impl HirTypeDef {
    pub fn id(&self) -> TypeId {
        match self {
            Self::Struct(s) => s.id,
            Self::Enum(e) => e.id,
            Self::Distinct(d) => d.id,
            Self::Bitfield(b) => b.id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Struct(s) => &s.name,
            Self::Enum(e) => &e.name,
            Self::Distinct(d) => &d.name,
            Self::Bitfield(b) => &b.name,
        }
    }

    pub fn c_name(&self) -> &str {
        match self {
            Self::Struct(s) => &s.c_name,
            Self::Enum(e) => &e.c_name,
            Self::Distinct(d) => &d.c_name,
            Self::Bitfield(b) => &b.c_name,
        }
    }

    pub fn kind(&self) -> Kind {
        match self {
            Self::Struct(s) => s.kind,
            Self::Enum(e) => e.kind,
            Self::Distinct(d) => d.kind,
            Self::Bitfield(_) => Kind::Copy,
        }
    }
}

#[derive(Clone, Debug)]
pub enum HirConstVal {
    Int(i128),
    Uint(u128),
    Float(f64),
    Bool(bool),
    Str(String),
    Array(Vec<HirConstVal>),
    Tuple(Vec<HirConstVal>),
    Struct(Vec<(usize, HirConstVal)>),
    Atomic(Box<HirConstVal>),
    UnsafeCell(Box<HirConstVal>),
    FnRef(FnId),
}

#[derive(Clone, Debug)]
pub struct HirConstDef {
    pub id: ConstId,
    pub module_name: String,
    pub name: String,
    pub c_name: String,
    pub ty: Ty,
    pub value: HirConstVal,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirStaticDef {
    pub id: StaticId,
    pub module_name: String,
    pub name: String,
    pub c_name: String,
    pub ty: Ty,
    pub init: Option<HirConstVal>,
    pub is_extern: bool,
    pub section: Option<String>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirParam {
    pub local: LocalId,
    pub name: String,
    pub mode: ParamMode,
    pub ty: Ty,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirLocal {
    pub id: LocalId,
    pub name: String,
    pub ty: Ty,
    pub is_mut: bool,
    /// True if this local is an `inout` param or `let x = inout place;` alias (C pointer under the hood).
    pub is_inout_ptr: bool,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirFnDef {
    pub id: FnId,
    pub module_name: String,
    pub name: String,
    pub c_name: String,
    pub is_extern: bool,
    pub is_export: bool,
    pub is_test: bool,
    pub is_irq_handler: bool,
    pub is_variadic: bool,
    pub abi: Option<String>,
    pub no_red_zone: bool,
    pub section: Option<String>,
    pub params: Vec<HirParam>,
    pub ret: Ty,
    pub caps: CapSet,
    pub trusted_caps: CapSet,
    pub locals: Vec<HirLocal>,
    pub body: Option<HirBlock>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirBlock {
    pub stmts: Vec<HirStmt>,
    /// Statically materialized `defer` cleanups for normal fallthrough exit of this block.
    pub exit_cleanup: Vec<HirStmt>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct HirPlace {
    pub base: LocalId,
    pub projections: Vec<HirProjection>,
    pub ty: Ty,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum HirProjection {
    Field { index: usize, name: String, ty: Ty },
    TupleField { index: usize, ty: Ty },
    DistinctInner { ty: Ty },
    Index { index: Box<HirExpr>, elem_ty: Ty },
    Deref { elem_ty: Ty },
}

#[derive(Clone, Debug)]
pub enum HirStmt {
    Let {
        local: LocalId,
        init: HirExpr,
        span: Span,
    },
    LetInout {
        local: LocalId,
        place: HirPlace,
        span: Span,
    },
    Assign {
        place: HirPlace,
        op: AssignOp,
        value: HirExpr,
        span: Span,
    },
    Expr(HirExpr),
    Return {
        value: Option<HirExpr>,
        /// Statically materialized cleanups (`errdefer` if returning `Err(...)` + active `defer`s).
        cleanup: Vec<HirStmt>,
        span: Span,
    },
    If {
        cond: HirExpr,
        then_block: HirBlock,
        else_block: Option<HirBlock>,
        span: Span,
    },
    While {
        cond: HirExpr,
        body: HirBlock,
        span: Span,
    },
    Loop {
        body: HirBlock,
        span: Span,
    },
    For {
        var: LocalId,
        start: HirExpr,
        end: HirExpr,
        inclusive: bool,
        body: HirBlock,
        span: Span,
    },
    ForEach {
        index_var: Option<LocalId>,
        var: LocalId,
        iterable: HirExpr,
        body: HirBlock,
        span: Span,
    },
    Break {
        cleanup: Vec<HirStmt>,
        span: Span,
    },
    Continue {
        cleanup: Vec<HirStmt>,
        span: Span,
    },
    Block(HirBlock),
    Asm {
        template: String,
        inputs: Vec<HirExpr>,
        outputs: Vec<HirPlace>,
        clobbers: Vec<String>,
        span: Span,
    },
    StaticAssert {
        cond: HirExpr,
        msg: String,
        span: Span,
    },
}

#[derive(Clone, Debug)]
pub struct HirExpr {
    pub kind: HirExprKind,
    pub ty: Ty,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum HirCallArg {
    /// Passed by value (copy or move).
    Value(HirExpr),
    /// Passed by exclusive mutable pointer (`inout`).
    Inout(HirPlace),
    /// Passed by read-only pointer (for non-Copy/Atomic places without copying).
    ReadPlace(HirPlace),
    /// Passed by pointer to a module `static` item (e.g. `static COUNTER: AtomicU64`).
    StaticRef(StaticId),
}

#[derive(Clone, Debug)]
pub enum HirIntrinsic {
    CheckedAdd,
    CheckedSub,
    CheckedMul,
    WrappingAdd,
    WrappingSub,
    WrappingMul,
    SaturatingAdd,
    SaturatingSub,
    SaturatingMul,
    Min,
    Max,
    Clamp,
    ArgCount,
    ArgCstr,
    VolatileRead,
    VolatileWrite,
    RawPtr,
    RawMut,
    PtrAdd,
    PtrNull,
    PtrIsNull,
    SliceLen,
    AsSlice,
    AsMutSlice,
    SubSlice,
    Assert,
    AssertEq,
    Panic,
    PrintU64,
    PrintI64,
    PrintStr,
    SizeOf(Ty),
    AlignOf(Ty),
    OffsetOf {
        ty: Ty,
        field_name: String,
    },
    Assume,
    Transmute(Ty),
    /// Interior mutability (`UnsafeCell[T]`) intrinsics.
    UnsafeCellNew(Ty),
    UnsafeCellGet(Ty),
    UnsafeCellIntoInner(Ty),
    /// Bit manipulation & endianness intrinsics.
    TrailingZeros,
    LeadingZeros,
    CountOnes,
    ByteSwap,
    RotateLeft,
    RotateRight,
    ReadU16Le,
    ReadU32Le,
    ReadU64Le,
    WriteU16Le,
    WriteU32Le,
    WriteU64Le,
    ReadU16Be,
    ReadU32Be,
    ReadU64Be,
    WriteU16Be,
    WriteU32Be,
    WriteU64Be,
    /// Atomic intrinsics (ISO C23 `<stdatomic.h>`).
    AtomicNew(AtomicPrim),
    AtomicLoad(AtomicPrim),
    AtomicStore(AtomicPrim),
    AtomicFetchAdd(AtomicPrim),
    AtomicFetchSub(AtomicPrim),
    AtomicSwap(AtomicPrim),
    AtomicCompareExchange {
        prim: AtomicPrim,
        result_enum_id: TypeId,
    },
    AtomicFence,
    /// Bitfield intrinsics lowered directly by C23 emitter.
    BitfieldZero(TypeId),
    BitfieldFromRaw(TypeId),
    BitfieldRaw(TypeId),
    BitfieldGet { type_id: TypeId, field_idx: usize },
    BitfieldSet { type_id: TypeId, field_idx: usize },
    BitfieldWith { type_id: TypeId, field_idx: usize },
}

#[derive(Clone, Debug)]
pub enum HirExprKind {
    Int(u128),
    Float(f64),
    Bool(bool),
    Char(u8),
    Str(String),
    Unit,
    TupleLit(Vec<HirExpr>),
    Local(LocalId),
    Const(ConstId),
    Static(StaticId),
    FnRef(FnId),
    PlaceRead(HirPlace),
    Unary {
        op: UnaryOp,
        expr: Box<HirExpr>,
    },
    Binary {
        op: BinaryOp,
        lhs: Box<HirExpr>,
        rhs: Box<HirExpr>,
    },
    Call {
        callee: FnId,
        args: Vec<HirCallArg>,
    },
    CallIndirect {
        callee: Box<HirExpr>,
        args: Vec<HirCallArg>,
    },
    Intrinsic {
        op: HirIntrinsic,
        args: Vec<HirCallArg>,
    },
    StructLit {
        type_id: TypeId,
        fields: Vec<(usize, HirExpr)>,
    },
    DistinctWrap {
        type_id: TypeId,
        inner: Box<HirExpr>,
    },
    EnumLit {
        type_id: TypeId,
        variant_idx: usize,
        fields: Vec<HirExpr>,
    },
    ArrayLit(Vec<HirExpr>),
    ArrayRepeat {
        value: Box<HirExpr>,
        count: usize,
    },
    Cast {
        expr: Box<HirExpr>,
        target: Ty,
    },
    /// `try expr`: evaluates `expr` (Result/Option); on Err/None runs `err_cleanup` and returns.
    Try {
        expr: Box<HirExpr>,
        enum_id: TypeId,
        ok_variant: usize,
        err_variant: usize,
        ret_enum_id: TypeId,
        ret_err_variant: usize,
        err_cleanup: Vec<HirStmt>,
        /// Optional `else |err| handler_expr` (if present, runs instead of direct return Err(e)).
        else_handler: Option<(LocalId, Box<HirExpr>)>,
    },
    Match {
        scrutinee: Box<HirExpr>,
        arms: Vec<HirMatchArm>,
    },
    IfExpr {
        cond: Box<HirExpr>,
        then_expr: Box<HirExpr>,
        else_expr: Box<HirExpr>,
    },
    BlockExpr {
        block: HirBlock,
        tail: Option<Box<HirExpr>>,
    },
    ReturnExpr {
        value: Option<Box<HirExpr>>,
        cleanup: Vec<HirStmt>,
    },
    BreakExpr {
        cleanup: Vec<HirStmt>,
    },
    ContinueExpr {
        cleanup: Vec<HirStmt>,
    },
}

#[derive(Clone, Debug)]
pub struct HirMatchArm {
    pub pattern: HirPattern,
    pub guard: Option<Box<HirExpr>>,
    pub body: HirExpr,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum HirPattern {
    Wildcard,
    Int(u128),
    NegInt(u128),
    Bool(bool),
    Char(u8),
    Bind(LocalId),
    Tuple(Vec<HirPattern>),
    Or(Vec<HirPattern>),
    Variant {
        type_id: TypeId,
        variant_idx: usize,
        bindings: Vec<HirPattern>,
    },
}

#[derive(Clone, Debug, Default)]
pub struct HirProgram {
    pub types: Vec<HirTypeDef>,
    pub consts: Vec<HirConstDef>,
    pub statics: Vec<HirStaticDef>,
    pub functions: Vec<HirFnDef>,
}

impl HirProgram {
    pub fn get_type(&self, id: TypeId) -> &HirTypeDef {
        &self.types[id.0 as usize]
    }

    pub fn get_fn(&self, id: FnId) -> &HirFnDef {
        &self.functions[id.0 as usize]
    }

    pub fn get_const(&self, id: ConstId) -> &HirConstDef {
        &self.consts[id.0 as usize]
    }

    pub fn get_static(&self, id: StaticId) -> &HirStaticDef {
        &self.statics[id.0 as usize]
    }

    pub fn is_scoped_guard_ty(&self, ty: &Ty) -> bool {
        match ty {
            Ty::Struct(id) => matches!(self.get_type(*id), HirTypeDef::Struct(s) if s.is_scoped_guard),
            _ => false,
        }
    }

    pub fn is_dyn_interface_ty(&self, ty: &Ty) -> bool {
        match ty {
            Ty::Struct(id) => matches!(self.get_type(*id), HirTypeDef::Struct(s) if s.is_dyn_interface),
            _ => false,
        }
    }

    pub fn is_opaque_ty(&self, ty: &Ty) -> bool {
        match ty {
            Ty::Struct(id) => matches!(self.get_type(*id), HirTypeDef::Struct(s) if s.is_opaque),
            _ => false,
        }
    }

    pub fn contains_scoped_guard(&self, ty: &Ty) -> bool {
        match ty {
            Ty::Struct(id) => matches!(self.get_type(*id), HirTypeDef::Struct(s) if s.is_scoped_guard),
            Ty::Tuple(elems) => elems.iter().any(|e| self.contains_scoped_guard(e)),
            Ty::Array { elem, .. } => self.contains_scoped_guard(elem),
            Ty::Enum(id) => match self.get_type(*id) {
                HirTypeDef::Enum(e) if e.is_option || e.is_result => e
                    .variants
                    .iter()
                    .any(|v| v.fields.iter().any(|f| self.contains_scoped_guard(f))),
                _ => false,
            },
            _ => false,
        }
    }

    pub fn contains_second_class_view(&self, ty: &Ty) -> bool {
        match ty {
            Ty::Slice(_) | Ty::MutSlice(_) => true,
            Ty::Struct(id) => matches!(
                self.get_type(*id),
                HirTypeDef::Struct(s) if s.is_scoped_guard || s.is_dyn_interface
            ),
            Ty::Tuple(elems) => elems.iter().any(|e| self.contains_second_class_view(e)),
            Ty::Array { elem, .. } => self.contains_second_class_view(elem),
            Ty::Enum(id) => match self.get_type(*id) {
                HirTypeDef::Enum(e) if e.is_option || e.is_result => e
                    .variants
                    .iter()
                    .any(|v| v.fields.iter().any(|f| self.contains_second_class_view(f))),
                _ => false,
            },
            _ => false,
        }
    }

    pub fn type_kind(&self, ty: &Ty) -> Kind {
        match ty {
            Ty::Prim(_) | Ty::Ptr { .. } | Ty::FnPtr { .. } | Ty::Never => Kind::Copy,
            Ty::Atomic(_) => Kind::Affine,
            Ty::UnsafeCell(elem) => Kind::Affine.join(self.type_kind(elem)),
            Ty::Tuple(elems) => elems
                .iter()
                .fold(Kind::Copy, |acc, e| acc.join(self.type_kind(e))),
            Ty::Slice(_) | Ty::MutSlice(_) => Kind::Copy,
            Ty::Struct(id) | Ty::Enum(id) | Ty::Distinct(id) | Ty::Bitfield(id) => {
                self.get_type(*id).kind()
            }
            Ty::Array { elem, .. } => self.type_kind(elem),
        }
    }
}
