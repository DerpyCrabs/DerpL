use derp_ast::{AssignOp, BinaryOp, CallArgMode, ParamMode, UnaryOp};
use derp_diag::Span;
use derp_hir::{ConstId, FnId, HirIntrinsic, HirPattern, LocalId, StaticId, Ty, TypeId};

#[derive(Clone, Debug)]
pub struct TypedBlock {
    pub stmts: Vec<TypedStmt>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct TypedPlace {
    pub base: LocalId,
    pub projections: Vec<TypedProjection>,
    pub ty: Ty,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum TypedProjection {
    Field {
        index: usize,
        name: String,
        ty: Ty,
    },
    TupleField {
        index: usize,
        ty: Ty,
    },
    DistinctInner {
        ty: Ty,
    },
    Index {
        index: Box<TypedExpr>,
        elem_ty: Ty,
    },
    Deref {
        elem_ty: Ty,
        is_mut_ptr: bool,
    },
}

#[derive(Clone, Debug)]
pub enum TypedStmt {
    Let {
        local: LocalId,
        init: TypedExpr,
        span: Span,
    },
    LetInout {
        local: LocalId,
        place: TypedPlace,
        span: Span,
    },
    Unpack {
        temp_local: LocalId,
        bindings: Vec<(usize, String, Option<LocalId>, Ty, Span)>,
        value: TypedExpr,
        span: Span,
    },
    LetTuple {
        temp_local: LocalId,
        bindings: Vec<(usize, Option<LocalId>, Ty, Span)>,
        value: TypedExpr,
        span: Span,
    },
    Assign {
        place: TypedPlace,
        op: AssignOp,
        value: TypedExpr,
        span: Span,
    },
    Expr(TypedExpr),
    Return {
        value: Option<TypedExpr>,
        is_err_return: bool,
        span: Span,
    },
    Defer(Box<TypedStmt>, Span),
    ErrDefer(Box<TypedStmt>, Span),
    If {
        cond: TypedExpr,
        then_block: TypedBlock,
        else_block: Option<TypedBlock>,
        span: Span,
    },
    While {
        cond: TypedExpr,
        body: TypedBlock,
        span: Span,
    },
    Loop {
        body: TypedBlock,
        span: Span,
    },
    For {
        var: LocalId,
        start: TypedExpr,
        end: TypedExpr,
        inclusive: bool,
        body: TypedBlock,
        span: Span,
    },
    ForEach {
        index_var: Option<LocalId>,
        var: LocalId,
        iterable: TypedExpr,
        iterable_place: Option<TypedPlace>,
        body: TypedBlock,
        span: Span,
    },
    Break(Span),
    Continue(Span),
    Block(TypedBlock),
    Trust {
        caps: Vec<(String, Span)>,
        body: TypedBlock,
    },
    Asm {
        template: String,
        inputs: Vec<TypedExpr>,
        outputs: Vec<TypedPlace>,
        clobbers: Vec<String>,
        span: Span,
    },
    StaticAssert {
        cond: TypedExpr,
        msg: String,
        span: Span,
    },
    LockScope {
        level: u16,
        body: TypedBlock,
        span: Span,
    },
}

#[derive(Clone, Debug)]
pub struct TypedCallArg {
    pub mode: CallArgMode,
    pub param_mode: ParamMode,
    pub is_receiver: bool,
    pub expr: TypedExpr,
    pub place: Option<TypedPlace>,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub struct TypedExpr {
    pub kind: TypedExprKind,
    pub ty: Ty,
    pub span: Span,
}

#[derive(Clone, Debug)]
pub enum TypedExprKind {
    Int(u128),
    Float(f64),
    Bool(bool),
    Char(u8),
    Str(String),
    Unit,
    TupleLit(Vec<TypedExpr>),
    Local(LocalId),
    Const(ConstId),
    Static(StaticId),
    FnRef(FnId),
    PlaceRead(TypedPlace),
    Move(Box<TypedExpr>),
    Unary {
        op: UnaryOp,
        expr: Box<TypedExpr>,
    },
    Binary {
        op: BinaryOp,
        lhs: Box<TypedExpr>,
        rhs: Box<TypedExpr>,
    },
    Call {
        callee: FnId,
        args: Vec<TypedCallArg>,
    },
    CallIndirect {
        callee: Box<TypedExpr>,
        args: Vec<TypedCallArg>,
    },
    Intrinsic {
        op: HirIntrinsic,
        args: Vec<TypedCallArg>,
    },
    StructLit {
        type_id: TypeId,
        fields: Vec<(usize, TypedExpr)>,
    },
    DistinctWrap {
        type_id: TypeId,
        inner: Box<TypedExpr>,
    },
    EnumLit {
        type_id: TypeId,
        variant_idx: usize,
        fields: Vec<TypedExpr>,
    },
    ArrayLit(Vec<TypedExpr>),
    ArrayRepeat {
        value: Box<TypedExpr>,
        count: usize,
    },
    Cast {
        expr: Box<TypedExpr>,
        target: Ty,
        requires_raw_ptr: bool,
    },
    Try {
        expr: Box<TypedExpr>,
        enum_id: TypeId,
        ok_variant: usize,
        err_variant: usize,
        ret_enum_id: TypeId,
        ret_err_variant: usize,
        else_handler: Option<(LocalId, Box<TypedExpr>)>,
    },
    Match {
        scrutinee: Box<TypedExpr>,
        arms: Vec<TypedMatchArm>,
    },
    IfExpr {
        cond: Box<TypedExpr>,
        then_expr: Box<TypedExpr>,
        else_expr: Box<TypedExpr>,
    },
    TrustBlock {
        caps: Vec<(String, Span)>,
        body: TypedBlock,
        tail: Option<Box<TypedExpr>>,
    },
    BlockExpr {
        block: TypedBlock,
        tail: Option<Box<TypedExpr>>,
    },
    ReturnExpr {
        value: Option<Box<TypedExpr>>,
        is_err_return: bool,
    },
    BreakExpr,
    ContinueExpr,
}

#[derive(Clone, Debug)]
pub struct TypedMatchArm {
    pub pattern: HirPattern,
    pub bound_locals: Vec<LocalId>,
    pub guard: Option<Box<TypedExpr>>,
    pub body: TypedExpr,
    pub span: Span,
}
