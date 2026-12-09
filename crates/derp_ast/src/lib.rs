use derp_diag::Span;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ident {
    pub name: String,
    pub span: Span,
}

impl Ident {
    pub fn new(name: impl Into<String>, span: Span) -> Self {
        Self {
            name: name.into(),
            span,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Module {
    pub items: Vec<Item>,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Attr {
    pub name: Ident,
    pub args: Vec<AttrArg>,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AttrArg {
    Ident(Ident),
    Int(u64, Span),
    Str(String, Span),
    KeyValue {
        key: Ident,
        value: Box<AttrArg>,
        span: Span,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Item {
    pub attrs: Vec<Attr>,
    pub is_pub: bool,
    pub kind: ItemKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ItemKind {
    Import(ImportItem),
    Const(ConstItem),
    Static(StaticItem),
    StaticAssert(StaticAssertItem),
    Struct(StructItem),
    Enum(EnumItem),
    DistinctType(DistinctTypeItem),
    OpaqueType(OpaqueTypeItem),
    Bitfield(BitfieldItem),
    Interface(InterfaceItem),
    Fn(FnItem),
    Impl(ImplItem),
}

#[derive(Clone, Debug, PartialEq)]
pub struct StaticAssertItem {
    pub cond: Expr,
    pub msg: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct InterfaceItem {
    pub name: Ident,
    pub methods: Vec<FnItem>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct StaticItem {
    pub name: Ident,
    pub ty: TypeExpr,
    pub value: Option<Expr>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImportSymbol {
    pub name: Ident,
    pub alias: Option<Ident>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImportItem {
    pub path: Vec<Ident>,
    pub names: Option<Vec<ImportSymbol>>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ConstItem {
    pub name: Ident,
    pub ty: TypeExpr,
    pub value: Expr,
}

#[derive(Clone, Debug, PartialEq)]
pub enum GenericParam {
    Type {
        name: Ident,
        is_linear: bool,
        bounds: Vec<Ident>,
        span: Span,
    },
    Const {
        name: Ident,
        ty: TypeExpr,
        span: Span,
    },
    Cap {
        name: Ident,
        span: Span,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct StructField {
    pub attrs: Vec<Attr>,
    pub is_pub: bool,
    pub name: Ident,
    pub ty: TypeExpr,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct StructItem {
    pub is_linear: bool,
    pub name: Ident,
    pub generics: Vec<GenericParam>,
    pub fields: Vec<StructField>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EnumVariant {
    pub name: Ident,
    pub fields: Vec<TypeExpr>,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EnumItem {
    pub is_linear: bool,
    pub name: Ident,
    pub generics: Vec<GenericParam>,
    pub variants: Vec<EnumVariant>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DistinctTypeItem {
    pub name: Ident,
    pub underlying: TypeExpr,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OpaqueTypeItem {
    pub name: Ident,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BitfieldField {
    pub name: Ident,
    pub lo: u8,
    /// Exclusive upper bit; for single-bit fields `hi == lo + 1` and `is_bool == true`.
    pub hi: u8,
    pub is_bool: bool,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BitfieldItem {
    pub name: Ident,
    pub repr: TypeExpr,
    pub fields: Vec<BitfieldField>,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub enum ParamMode {
    Read,
    Inout,
    Own,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Param {
    pub mode: ParamMode,
    pub name: Ident,
    pub ty: Option<TypeExpr>, // None only for `self` / `inout self` / `own self`
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CapSpec {
    pub entries: Vec<CapEntry>,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum CapEntry {
    Name(Ident),
    Spread(Ident), // `..E`
    LockLevel(u16, Span), // `LockLevel <= N`
}

#[derive(Clone, Debug, PartialEq)]
pub struct FnItem {
    pub name: Ident,
    pub generics: Vec<GenericParam>,
    pub params: Vec<Param>,
    pub is_variadic: bool,
    pub ret: Option<TypeExpr>,
    pub caps: Option<CapSpec>,
    pub requires: Vec<Expr>,
    pub ensures: Vec<Expr>,
    /// `None` for `@extern("C")` declarations.
    pub body: Option<Block>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImplItem {
    pub interface_name: Option<Ident>,
    pub target: Ident,
    pub generics: Vec<GenericParam>,
    pub methods: Vec<Item>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TypeExpr {
    pub kind: TypeExprKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum TypeExprKind {
    Unit,
    Tuple(Vec<TypeExpr>),
    Named {
        path: Vec<Ident>,
        args: Vec<GenericArg>,
    },
    Array {
        elem: Box<TypeExpr>,
        len: Box<Expr>,
    },
    Ptr {
        is_mut: bool,
        elem: Box<TypeExpr>,
    },
    FnPtr {
        params: Vec<(ParamMode, TypeExpr)>,
        ret: Option<Box<TypeExpr>>,
        caps: Option<CapSpec>,
    },
    DynInterface(Ident),
}

#[derive(Clone, Debug, PartialEq)]
pub enum GenericArg {
    Type(TypeExpr),
    Const(Expr),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub stmts: Vec<Stmt>,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Stmt {
    pub kind: StmtKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum StmtKind {
    Let {
        name: Ident,
        ty: Option<TypeExpr>,
        value: Expr,
    },
    Var {
        name: Ident,
        ty: Option<TypeExpr>,
        value: Expr,
    },
    /// Lexical exclusive borrow: `let slot = inout place;`
    LetInout {
        name: Ident,
        place: Expr,
    },
    /// Struct destructuring (eliminates linear structs): `let PhysFrame { addr } = move frame;`
    Unpack {
        path: Vec<Ident>,
        fields: Vec<(Ident, Ident)>,
        value: Expr,
    },
    /// Tuple destructuring: `let (a, b) = expr;`
    LetTuple {
        names: Vec<Ident>,
        value: Expr,
    },
    Assign {
        target: Expr,
        op: AssignOp,
        value: Expr,
    },
    Expr(Expr),
    Return(Option<Expr>),
    Defer(Box<Stmt>),
    ErrDefer(Box<Stmt>),
    If {
        cond: Expr,
        then_block: Block,
        else_branch: Option<ElseBranch>,
    },
    While {
        cond: Expr,
        body: Block,
    },
    Loop {
        body: Block,
    },
    For {
        var: Ident,
        start: Expr,
        end: Expr,
        inclusive: bool,
        body: Block,
    },
    ForEach {
        index_var: Option<Ident>,
        var: Ident,
        iterable: Expr,
        body: Block,
    },
    Break,
    Continue,
    Block(Block),
    Trust {
        caps: Vec<Ident>,
        body: Block,
    },
    /// Inline assembly statement gated by `can(Asm)`:
    /// `asm("invlpg (%0)", in(va), out(res), clobber("memory"));`
    Asm {
        template: String,
        operands: Vec<AsmOperand>,
        clobbers: Vec<String>,
    },
    /// Compile-time assertion: `static_assert(cond)` or `static_assert(cond, "msg");`
    StaticAssert {
        cond: Expr,
        msg: Option<String>,
    },
    /// Static lock-ordering scope: `lock_scope(N) { ... }` lowers active max LockLevel to `N - 1`.
    LockScope {
        level: u16,
        body: Block,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub enum AsmOperand {
    In { expr: Expr, span: Span },
    Out { place: Expr, span: Span },
}

#[derive(Clone, Debug, PartialEq)]
pub enum ElseBranch {
    Block(Block),
    If(Box<Stmt>),
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum AssignOp {
    Assign,
    AddAssign,
    SubAssign,
    MulAssign,
    DivAssign,
    RemAssign,
    BitAndAssign,
    BitOrAssign,
    BitXorAssign,
    ShlAssign,
    ShrAssign,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Expr {
    pub kind: ExprKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ExprKind {
    Int {
        value: u128,
        suffix: Option<String>,
    },
    Float {
        value: f64,
        suffix: Option<String>,
    },
    Bool(bool),
    Char(u8),
    Str(String),
    Unit,
    TupleLit(Vec<Expr>),
    Ident(Ident),
    Unary {
        op: UnaryOp,
        expr: Box<Expr>,
    },
    Binary {
        op: BinaryOp,
        lhs: Box<Expr>,
        rhs: Box<Expr>,
    },
    Call {
        callee: Box<Expr>,
        args: Vec<CallArg>,
    },
    /// `lhs[args...]` — indexing or explicit generic instantiation, disambiguated in HIR.
    Bracket {
        lhs: Box<Expr>,
        args: Vec<Expr>,
    },
    /// `base[start..end]`, `base[start..]`, `base[..end]`, `base[..]`
    SliceRange {
        base: Box<Expr>,
        start: Option<Box<Expr>>,
        end: Option<Box<Expr>>,
    },
    Field {
        base: Box<Expr>,
        field: Ident,
    },
    TupleIndex {
        base: Box<Expr>,
        index: u32,
    },
    StructLit {
        path: Vec<Ident>,
        generic_args: Vec<GenericArg>,
        fields: Vec<(Ident, Expr)>,
    },
    ArrayLit(Vec<Expr>),
    ArrayRepeat {
        value: Box<Expr>,
        count: Box<Expr>,
    },
    Cast {
        expr: Box<Expr>,
        ty: TypeExpr,
    },
    /// `try expr` or `try expr else |err| stmt_or_expr`
    Try {
        expr: Box<Expr>,
        else_handler: Option<(Ident, Box<Expr>)>,
    },
    /// `move expr`
    Move(Box<Expr>),
    /// `deref ptr` or `*ptr`
    Deref(Box<Expr>),
    Match {
        scrutinee: Box<Expr>,
        arms: Vec<MatchArm>,
    },
    IfExpr {
        cond: Box<Expr>,
        then_expr: Box<Expr>,
        else_expr: Box<Expr>,
    },
    TrustBlock {
        caps: Vec<Ident>,
        body: Block,
    },
    Block(Block),
    ReturnExpr(Option<Box<Expr>>),
    BreakExpr,
    ContinueExpr,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CallArg {
    pub mode: CallArgMode,
    pub expr: Expr,
    pub span: Span,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum CallArgMode {
    Read,
    Inout,
    Move,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum UnaryOp {
    Neg,
    Not,
    BitNot,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum BinaryOp {
    Add,
    Sub,
    Mul,
    Div,
    Rem,
    WrapAdd,
    WrapSub,
    WrapMul,
    BitAnd,
    BitOr,
    BitXor,
    Shl,
    Shr,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    And,
    Or,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MatchArm {
    pub pattern: Pattern,
    pub guard: Option<Expr>,
    pub body: Expr,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pattern {
    pub kind: PatternKind,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PatternKind {
    Wildcard,
    Int(u128),
    NegInt(u128),
    Bool(bool),
    Char(u8),
    Ident(Ident),
    Tuple(Vec<Pattern>),
    Or(Vec<Pattern>),
    Variant {
        path: Vec<Ident>,
        bindings: Vec<Pattern>,
    },
}
