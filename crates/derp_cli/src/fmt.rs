use derp_ast::*;

/// Canonical AST formatter for DerpLang source files.
pub fn format_module(module: &Module) -> String {
    let mut f = Formatter::new();
    for (idx, item) in module.items.iter().enumerate() {
        if idx > 0 {
            f.out.push('\n');
        }
        f.fmt_item(item);
    }
    f.out
}

struct Formatter {
    out: String,
    indent: usize,
}

impl Formatter {
    fn new() -> Self {
        Self {
            out: String::new(),
            indent: 0,
        }
    }

    fn pad(&mut self) {
        for _ in 0..self.indent {
            self.out.push_str("    ");
        }
    }

    fn fmt_attrs(&mut self, attrs: &[Attr]) {
        for attr in attrs {
            self.pad();
            self.out.push('@');
            self.out.push_str(&attr.name.name);
            if !attr.args.is_empty() {
                self.out.push('(');
                for (i, arg) in attr.args.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    match arg {
                        AttrArg::Ident(id) => self.out.push_str(&id.name),
                        AttrArg::Int(v, _) => self.out.push_str(&v.to_string()),
                        AttrArg::Str(s, _) => {
                            self.out.push('"');
                            self.out.push_str(&escape_str(s));
                            self.out.push('"');
                        }
                        AttrArg::KeyValue { key, value, .. } => {
                            self.out.push_str(&key.name);
                            self.out.push_str(" = ");
                            match value.as_ref() {
                                AttrArg::Ident(id) => self.out.push_str(&id.name),
                                AttrArg::Int(v, _) => self.out.push_str(&v.to_string()),
                                AttrArg::Str(s, _) => {
                                    self.out.push('"');
                                    self.out.push_str(&escape_str(s));
                                    self.out.push('"');
                                }
                                AttrArg::KeyValue { .. } => {}
                            }
                        }
                    }
                }
                self.out.push(')');
            }
            self.out.push('\n');
        }
    }

    fn fmt_generics(&mut self, generics: &[GenericParam]) {
        if generics.is_empty() {
            return;
        }
        self.out.push('[');
        for (i, gp) in generics.iter().enumerate() {
            if i > 0 {
                self.out.push_str(", ");
            }
            match gp {
                GenericParam::Type {
                    name, is_linear, ..
                } => {
                    if *is_linear {
                        self.out.push_str("linear ");
                    }
                    self.out.push_str(&name.name);
                }
                GenericParam::Const { name, ty, .. } => {
                    self.out.push_str("const ");
                    self.out.push_str(&name.name);
                    self.out.push_str(": ");
                    self.fmt_type(ty);
                }
                GenericParam::Cap { name, .. } => {
                    self.out.push_str("cap ");
                    self.out.push_str(&name.name);
                }
            }
        }
        self.out.push(']');
    }

    fn fmt_item(&mut self, item: &Item) {
        self.fmt_attrs(&item.attrs);
        self.pad();
        if item.is_pub {
            self.out.push_str("pub ");
        }
        match &item.kind {
            ItemKind::Import(imp) => {
                self.out.push_str("import ");
                for (i, seg) in imp.path.iter().enumerate() {
                    if i > 0 {
                        self.out.push('.');
                    }
                    self.out.push_str(&seg.name);
                }
                if let Some(names) = &imp.names {
                    self.out.push_str(".{");
                    for (i, n) in names.iter().enumerate() {
                        if i > 0 {
                            self.out.push_str(", ");
                        }
                        self.out.push_str(&n.name.name);
                        if let Some(alias) = &n.alias {
                            self.out.push_str(" as ");
                            self.out.push_str(&alias.name);
                        }
                    }
                    self.out.push('}');
                }
                self.out.push_str(";\n");
            }
            ItemKind::Const(c) => {
                self.out.push_str("const ");
                self.out.push_str(&c.name.name);
                self.out.push_str(": ");
                self.fmt_type(&c.ty);
                self.out.push_str(" = ");
                self.fmt_expr(&c.value);
                self.out.push_str(";\n");
            }
            ItemKind::Static(s) => {
                self.out.push_str("static ");
                self.out.push_str(&s.name.name);
                self.out.push_str(": ");
                self.fmt_type(&s.ty);
                if let Some(ref val) = s.value {
                    self.out.push_str(" = ");
                    self.fmt_expr(val);
                }
                self.out.push_str(";\n");
            }
            ItemKind::Struct(s) => {
                if s.is_linear {
                    self.out.push_str("linear ");
                }
                self.out.push_str("struct ");
                self.out.push_str(&s.name.name);
                self.fmt_generics(&s.generics);
                self.out.push_str(" {\n");
                self.indent += 1;
                for field in &s.fields {
                    self.pad();
                    if field.is_pub {
                        self.out.push_str("pub ");
                    }
                    self.out.push_str(&field.name.name);
                    self.out.push_str(": ");
                    self.fmt_type(&field.ty);
                    self.out.push_str(",\n");
                }
                self.indent -= 1;
                self.pad();
                self.out.push_str("}\n");
            }
            ItemKind::Enum(e) => {
                if e.is_linear {
                    self.out.push_str("linear ");
                }
                self.out.push_str("enum ");
                self.out.push_str(&e.name.name);
                self.fmt_generics(&e.generics);
                self.out.push_str(" {\n");
                self.indent += 1;
                for v in &e.variants {
                    self.pad();
                    self.out.push_str(&v.name.name);
                    if !v.fields.is_empty() {
                        self.out.push('(');
                        for (i, ty) in v.fields.iter().enumerate() {
                            if i > 0 {
                                self.out.push_str(", ");
                            }
                            self.fmt_type(ty);
                        }
                        self.out.push(')');
                    }
                    self.out.push_str(",\n");
                }
                self.indent -= 1;
                self.pad();
                self.out.push_str("}\n");
            }
            ItemKind::DistinctType(d) => {
                self.out.push_str("distinct type ");
                self.out.push_str(&d.name.name);
                self.out.push_str(" = ");
                self.fmt_type(&d.underlying);
                self.out.push_str(";\n");
            }
            ItemKind::OpaqueType(o) => {
                self.out.push_str("opaque type ");
                self.out.push_str(&o.name.name);
                self.out.push_str(";\n");
            }
            ItemKind::Bitfield(b) => {
                self.out.push_str("bitfield ");
                self.out.push_str(&b.name.name);
                self.out.push('(');
                self.fmt_type(&b.repr);
                self.out.push_str(") {\n");
                self.indent += 1;
                for field in &b.fields {
                    self.pad();
                    self.out.push_str(&field.name.name);
                    self.out.push_str(": ");
                    if field.is_bool {
                        self.out.push_str(&field.lo.to_string());
                    } else {
                        self.out.push_str(&format!("{}..{}", field.lo, field.hi));
                    }
                    self.out.push_str(",\n");
                }
                self.indent -= 1;
                self.pad();
                self.out.push_str("}\n");
            }
            ItemKind::Fn(f) => {
                self.out.push_str("fn ");
                self.out.push_str(&f.name.name);
                self.fmt_generics(&f.generics);
                self.out.push('(');
                for (i, p) in f.params.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    match p.mode {
                        ParamMode::Read => {}
                        ParamMode::Inout => self.out.push_str("inout "),
                        ParamMode::Own => self.out.push_str("own "),
                    }
                    self.out.push_str(&p.name.name);
                    if let Some(ty) = &p.ty {
                        self.out.push_str(": ");
                        self.fmt_type(ty);
                    }
                }
                self.out.push(')');
                if let Some(ret) = &f.ret {
                    self.out.push_str(" -> ");
                    self.fmt_type(ret);
                }
                if let Some(caps) = &f.caps {
                    self.out.push(' ');
                    self.fmt_caps(caps);
                }
                if let Some(body) = &f.body {
                    self.out.push(' ');
                    self.fmt_block(body);
                    self.out.push('\n');
                } else {
                    self.out.push_str(";\n");
                }
            }
            ItemKind::StaticAssert(sa) => {
                self.out.push_str("static_assert(");
                self.fmt_expr(&sa.cond);
                if let Some(m) = &sa.msg {
                    self.out.push_str(", \"");
                    self.out.push_str(&escape_str(m));
                    self.out.push('"');
                }
                self.out.push_str(");\n");
            }
            ItemKind::Interface(iface) => {
                self.out.push_str("interface ");
                self.out.push_str(&iface.name.name);
                self.out.push_str(" {\n");
                self.indent += 1;
                for m in &iface.methods {
                    self.pad();
                    self.out.push_str("fn ");
                    self.out.push_str(&m.name.name);
                    self.out.push_str("(...);\n");
                }
                self.indent -= 1;
                self.pad();
                self.out.push_str("}\n");
            }
            ItemKind::Impl(imp) => {
                self.out.push_str("impl");
                self.fmt_generics(&imp.generics);
                self.out.push(' ');
                if let Some(iface) = &imp.interface_name {
                    self.out.push_str(&iface.name);
                    self.out.push_str(" for ");
                }
                self.out.push_str(&imp.target.name);
                self.out.push_str(" {\n");
                self.indent += 1;
                for (i, m) in imp.methods.iter().enumerate() {
                    if i > 0 {
                        self.out.push('\n');
                    }
                    self.fmt_item(m);
                }
                self.indent -= 1;
                self.pad();
                self.out.push_str("}\n");
            }
        }
    }

    fn fmt_caps(&mut self, caps: &CapSpec) {
        self.out.push_str("can(");
        for (i, entry) in caps.entries.iter().enumerate() {
            if i > 0 {
                self.out.push_str(", ");
            }
            match entry {
                CapEntry::Name(id) => self.out.push_str(&id.name),
                CapEntry::Spread(id) => {
                    self.out.push_str("..");
                    self.out.push_str(&id.name);
                }
                CapEntry::LockLevel(n, _) => {
                    self.out.push_str(&format!("LockLevel <= {n}"));
                }
            }
        }
        self.out.push(')');
    }

    fn fmt_type(&mut self, ty: &TypeExpr) {
        match &ty.kind {
            TypeExprKind::Unit => self.out.push_str("()"),
            TypeExprKind::Tuple(elems) => {
                self.out.push('(');
                for (i, e) in elems.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.fmt_type(e);
                }
                self.out.push(')');
            }
            TypeExprKind::Named { path, args } => {
                for (i, seg) in path.iter().enumerate() {
                    if i > 0 {
                        self.out.push('.');
                    }
                    self.out.push_str(&seg.name);
                }
                self.fmt_generic_args(args);
            }
            TypeExprKind::Array { elem, len } => {
                self.out.push('[');
                self.fmt_type(elem);
                self.out.push_str("; ");
                self.fmt_expr(len);
                self.out.push(']');
            }
            TypeExprKind::Ptr { is_mut, elem } => {
                self.out.push('*');
                if *is_mut {
                    self.out.push_str("mut ");
                }
                self.fmt_type(elem);
            }
            TypeExprKind::FnPtr { params, ret, caps } => {
                self.out.push_str("fn(");
                for (i, (mode, pty)) in params.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    match mode {
                        ParamMode::Read => {}
                        ParamMode::Inout => self.out.push_str("inout "),
                        ParamMode::Own => self.out.push_str("own "),
                    }
                    self.fmt_type(pty);
                }
                self.out.push(')');
                if let Some(r) = ret {
                    self.out.push_str(" -> ");
                    self.fmt_type(r);
                }
                if let Some(c) = caps {
                    self.out.push(' ');
                    self.fmt_caps(c);
                }
            }
            TypeExprKind::DynInterface(iface) => {
                self.out.push_str("dyn ");
                self.out.push_str(&iface.name);
            }
        }
    }

    fn fmt_generic_args(&mut self, args: &[GenericArg]) {
        if args.is_empty() {
            return;
        }
        self.out.push('[');
        for (i, arg) in args.iter().enumerate() {
            if i > 0 {
                self.out.push_str(", ");
            }
            match arg {
                GenericArg::Type(t) => self.fmt_type(t),
                GenericArg::Const(e) => self.fmt_expr(e),
            }
        }
        self.out.push(']');
    }

    fn fmt_block(&mut self, block: &Block) {
        self.out.push_str("{\n");
        self.indent += 1;
        for stmt in &block.stmts {
            self.pad();
            self.fmt_stmt(stmt);
            self.out.push('\n');
        }
        self.indent -= 1;
        self.pad();
        self.out.push('}');
    }

    fn fmt_stmt(&mut self, stmt: &Stmt) {
        match &stmt.kind {
            StmtKind::Let { name, ty, value } => {
                self.out.push_str("let ");
                self.out.push_str(&name.name);
                if let Some(t) = ty {
                    self.out.push_str(": ");
                    self.fmt_type(t);
                }
                self.out.push_str(" = ");
                self.fmt_expr(value);
                self.out.push(';');
            }
            StmtKind::Var { name, ty, value } => {
                self.out.push_str("var ");
                self.out.push_str(&name.name);
                if let Some(t) = ty {
                    self.out.push_str(": ");
                    self.fmt_type(t);
                }
                self.out.push_str(" = ");
                self.fmt_expr(value);
                self.out.push(';');
            }
            StmtKind::LetInout { name, place } => {
                self.out.push_str("let ");
                self.out.push_str(&name.name);
                self.out.push_str(" = inout ");
                self.fmt_expr(place);
                self.out.push(';');
            }
            StmtKind::Unpack {
                path,
                fields,
                value,
            } => {
                self.out.push_str("let ");
                for (i, seg) in path.iter().enumerate() {
                    if i > 0 {
                        self.out.push('.');
                    }
                    self.out.push_str(&seg.name);
                }
                self.out.push_str(" { ");
                for (i, (f, b)) in fields.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.out.push_str(&f.name);
                    if b.name != f.name {
                        self.out.push_str(": ");
                        self.out.push_str(&b.name);
                    }
                }
                self.out.push_str(" } = ");
                self.fmt_expr(value);
                self.out.push(';');
            }
            StmtKind::LetTuple { names, value } => {
                self.out.push_str("let (");
                for (i, n) in names.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.out.push_str(&n.name);
                }
                self.out.push_str(") = ");
                self.fmt_expr(value);
                self.out.push(';');
            }
            StmtKind::Assign { target, op, value } => {
                self.fmt_expr(target);
                let sym = match op {
                    AssignOp::Assign => " = ",
                    AssignOp::AddAssign => " += ",
                    AssignOp::SubAssign => " -= ",
                    AssignOp::MulAssign => " *= ",
                    AssignOp::DivAssign => " /= ",
                    AssignOp::RemAssign => " %= ",
                    AssignOp::BitAndAssign => " &= ",
                    AssignOp::BitOrAssign => " |= ",
                    AssignOp::BitXorAssign => " ^= ",
                    AssignOp::ShlAssign => " <<= ",
                    AssignOp::ShrAssign => " >>= ",
                };
                self.out.push_str(sym);
                self.fmt_expr(value);
                self.out.push(';');
            }
            StmtKind::Expr(e) => {
                self.fmt_expr(e);
                if !matches!(
                    e.kind,
                    ExprKind::Match { .. }
                        | ExprKind::IfExpr { .. }
                        | ExprKind::Block(_)
                        | ExprKind::TrustBlock { .. }
                ) {
                    self.out.push(';');
                }
            }
            StmtKind::Return(opt) => {
                self.out.push_str("return");
                if let Some(e) = opt {
                    self.out.push(' ');
                    self.fmt_expr(e);
                }
                self.out.push(';');
            }
            StmtKind::Defer(inner) => {
                self.out.push_str("defer ");
                self.fmt_stmt(inner);
            }
            StmtKind::ErrDefer(inner) => {
                self.out.push_str("errdefer ");
                self.fmt_stmt(inner);
            }
            StmtKind::If {
                cond,
                then_block,
                else_branch,
            } => {
                self.out.push_str("if ");
                self.fmt_expr(cond);
                self.out.push(' ');
                self.fmt_block(then_block);
                if let Some(eb) = else_branch {
                    self.out.push_str(" else ");
                    match eb {
                        ElseBranch::Block(b) => self.fmt_block(b),
                        ElseBranch::If(elif) => self.fmt_stmt(elif),
                    }
                }
            }
            StmtKind::While { cond, body } => {
                self.out.push_str("while ");
                self.fmt_expr(cond);
                self.out.push(' ');
                self.fmt_block(body);
            }
            StmtKind::Loop { body } => {
                self.out.push_str("loop ");
                self.fmt_block(body);
            }
            StmtKind::For {
                var,
                start,
                end,
                inclusive,
                body,
            } => {
                self.out.push_str("for ");
                self.out.push_str(&var.name);
                self.out.push_str(" in ");
                self.fmt_expr(start);
                self.out.push_str(if *inclusive { "..=" } else { ".." });
                self.fmt_expr(end);
                self.out.push(' ');
                self.fmt_block(body);
            }
            StmtKind::ForEach {
                index_var,
                var,
                iterable,
                body,
            } => {
                self.out.push_str("for ");
                if let Some(iv) = index_var {
                    self.out.push_str(&iv.name);
                    self.out.push_str(", ");
                }
                self.out.push_str(&var.name);
                self.out.push_str(" in ");
                self.fmt_expr(iterable);
                self.out.push(' ');
                self.fmt_block(body);
            }
            StmtKind::Break => self.out.push_str("break;"),
            StmtKind::Continue => self.out.push_str("continue;"),
            StmtKind::Block(b) => self.fmt_block(b),
            StmtKind::Trust { caps, body } => {
                self.out.push_str("trust(");
                for (i, c) in caps.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.out.push_str(&c.name);
                }
                self.out.push_str(") ");
                self.fmt_block(body);
            }
            StmtKind::Asm {
                template,
                operands,
                clobbers,
            } => {
                self.out.push_str("asm(\"");
                self.out.push_str(&escape_str(template));
                self.out.push('"');
                for op in operands {
                    self.out.push_str(", ");
                    match op {
                        AsmOperand::In { expr, .. } => {
                            self.out.push_str("in(");
                            self.fmt_expr(expr);
                            self.out.push(')');
                        }
                        AsmOperand::Out { place, .. } => {
                            self.out.push_str("out(");
                            self.fmt_expr(place);
                            self.out.push(')');
                        }
                    }
                }
                for c in clobbers {
                    self.out.push_str(", clobber(\"");
                    self.out.push_str(&escape_str(c));
                    self.out.push_str("\")");
                }
                self.out.push_str(");");
            }
            StmtKind::StaticAssert { cond, msg } => {
                self.out.push_str("static_assert(");
                self.fmt_expr(cond);
                if let Some(m) = msg {
                    self.out.push_str(", \"");
                    self.out.push_str(&escape_str(m));
                    self.out.push('"');
                }
                self.out.push_str(");");
            }
            StmtKind::LockScope { level, body } => {
                self.out.push_str(&format!("lock_scope({level}) "));
                self.fmt_block(body);
            }
        }
    }

    fn fmt_expr(&mut self, expr: &Expr) {
        match &expr.kind {
            ExprKind::Int { value, suffix } => {
                self.out.push_str(&value.to_string());
                if let Some(s) = suffix {
                    self.out.push_str(s);
                }
            }
            ExprKind::Float { value, suffix } => {
                self.out.push_str(&value.to_string());
                if let Some(s) = suffix {
                    self.out.push_str(s);
                }
            }
            ExprKind::Bool(b) => self.out.push_str(if *b { "true" } else { "false" }),
            ExprKind::Char(c) => {
                self.out.push('\'');
                self.out.push(*c as char);
                self.out.push('\'');
            }
            ExprKind::Str(s) => {
                self.out.push('"');
                self.out.push_str(&escape_str(s));
                self.out.push('"');
            }
            ExprKind::Unit => self.out.push_str("()"),
            ExprKind::TupleLit(elems) => {
                self.out.push('(');
                for (i, e) in elems.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.fmt_expr(e);
                }
                self.out.push(')');
            }
            ExprKind::Ident(id) => self.out.push_str(&id.name),
            ExprKind::Unary { op, expr } => {
                match op {
                    UnaryOp::Neg => self.out.push('-'),
                    UnaryOp::Not => self.out.push('!'),
                    UnaryOp::BitNot => self.out.push('~'),
                }
                self.fmt_expr(expr);
            }
            ExprKind::Binary { op, lhs, rhs } => {
                let need_paren = |e: &Expr| matches!(e.kind, ExprKind::Binary { .. });
                if need_paren(lhs) {
                    self.out.push('(');
                    self.fmt_expr(lhs);
                    self.out.push(')');
                } else {
                    self.fmt_expr(lhs);
                }
                let sym = match op {
                    BinaryOp::Add => " + ",
                    BinaryOp::Sub => " - ",
                    BinaryOp::Mul => " * ",
                    BinaryOp::Div => " / ",
                    BinaryOp::Rem => " % ",
                    BinaryOp::WrapAdd => " +% ",
                    BinaryOp::WrapSub => " -% ",
                    BinaryOp::WrapMul => " *% ",
                    BinaryOp::BitAnd => " & ",
                    BinaryOp::BitOr => " | ",
                    BinaryOp::BitXor => " ^ ",
                    BinaryOp::Shl => " << ",
                    BinaryOp::Shr => " >> ",
                    BinaryOp::Eq => " == ",
                    BinaryOp::Ne => " != ",
                    BinaryOp::Lt => " < ",
                    BinaryOp::Le => " <= ",
                    BinaryOp::Gt => " > ",
                    BinaryOp::Ge => " >= ",
                    BinaryOp::And => " && ",
                    BinaryOp::Or => " || ",
                };
                self.out.push_str(sym);
                if need_paren(rhs) {
                    self.out.push('(');
                    self.fmt_expr(rhs);
                    self.out.push(')');
                } else {
                    self.fmt_expr(rhs);
                }
            }
            ExprKind::Call { callee, args } => {
                self.fmt_expr(callee);
                self.out.push('(');
                for (i, a) in args.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    match a.mode {
                        CallArgMode::Read => {}
                        CallArgMode::Inout => self.out.push_str("inout "),
                        CallArgMode::Move => self.out.push_str("move "),
                    }
                    self.fmt_expr(&a.expr);
                }
                self.out.push(')');
            }
            ExprKind::Bracket { lhs, args } => {
                self.fmt_expr(lhs);
                self.out.push('[');
                for (i, a) in args.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.fmt_expr(a);
                }
                self.out.push(']');
            }
            ExprKind::SliceRange { base, start, end } => {
                self.fmt_expr(base);
                self.out.push('[');
                if let Some(s) = start {
                    self.fmt_expr(s);
                }
                self.out.push_str("..");
                if let Some(e) = end {
                    self.fmt_expr(e);
                }
                self.out.push(']');
            }
            ExprKind::Field { base, field } => {
                self.fmt_expr(base);
                self.out.push('.');
                self.out.push_str(&field.name);
            }
            ExprKind::TupleIndex { base, index } => {
                self.fmt_expr(base);
                self.out.push('.');
                self.out.push_str(&index.to_string());
            }
            ExprKind::StructLit {
                path,
                generic_args,
                fields,
            } => {
                for (i, seg) in path.iter().enumerate() {
                    if i > 0 {
                        self.out.push('.');
                    }
                    self.out.push_str(&seg.name);
                }
                self.fmt_generic_args(generic_args);
                self.out.push_str(" { ");
                for (i, (k, v)) in fields.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.out.push_str(&k.name);
                    self.out.push_str(": ");
                    self.fmt_expr(v);
                }
                self.out.push_str(" }");
            }
            ExprKind::ArrayLit(elems) => {
                self.out.push('[');
                for (i, e) in elems.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.fmt_expr(e);
                }
                self.out.push(']');
            }
            ExprKind::ArrayRepeat { value, count } => {
                self.out.push('[');
                self.fmt_expr(value);
                self.out.push_str("; ");
                self.fmt_expr(count);
                self.out.push(']');
            }
            ExprKind::Cast { expr, ty } => {
                self.out.push('(');
                self.fmt_expr(expr);
                self.out.push_str(" as ");
                self.fmt_type(ty);
                self.out.push(')');
            }
            ExprKind::Try { expr, else_handler } => {
                self.out.push_str("try ");
                self.fmt_expr(expr);
                if let Some((err_id, body)) = else_handler {
                    self.out.push_str(" else |");
                    self.out.push_str(&err_id.name);
                    self.out.push_str("| ");
                    self.fmt_expr(body);
                }
            }
            ExprKind::Move(e) => {
                self.out.push_str("move ");
                self.fmt_expr(e);
            }
            ExprKind::Deref(e) => {
                self.out.push('*');
                self.fmt_expr(e);
            }
            ExprKind::Match { scrutinee, arms } => {
                self.out.push_str("match ");
                self.fmt_expr(scrutinee);
                self.out.push_str(" {\n");
                self.indent += 1;
                for arm in arms {
                    self.pad();
                    self.fmt_pattern(&arm.pattern);
                    if let Some(g) = &arm.guard {
                        self.out.push_str(" if ");
                        self.fmt_expr(g);
                    }
                    self.out.push_str(" => ");
                    self.fmt_expr(&arm.body);
                    self.out.push_str(",\n");
                }
                self.indent -= 1;
                self.pad();
                self.out.push('}');
            }
            ExprKind::IfExpr {
                cond,
                then_expr,
                else_expr,
            } => {
                self.out.push_str("if ");
                self.fmt_expr(cond);
                self.out.push(' ');
                self.fmt_expr(then_expr);
                self.out.push_str(" else ");
                self.fmt_expr(else_expr);
            }
            ExprKind::TrustBlock { caps, body } => {
                self.out.push_str("trust(");
                for (i, c) in caps.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.out.push_str(&c.name);
                }
                self.out.push_str(") ");
                self.fmt_block(body);
            }
            ExprKind::Block(b) => self.fmt_block(b),
            ExprKind::ReturnExpr(opt) => {
                self.out.push_str("return");
                if let Some(e) = opt {
                    self.out.push(' ');
                    self.fmt_expr(e);
                }
            }
            ExprKind::BreakExpr => self.out.push_str("break"),
            ExprKind::ContinueExpr => self.out.push_str("continue"),
        }
    }

    fn fmt_pattern(&mut self, pat: &Pattern) {
        match &pat.kind {
            PatternKind::Wildcard => self.out.push('_'),
            PatternKind::Int(v) => self.out.push_str(&v.to_string()),
            PatternKind::NegInt(v) => {
                self.out.push('-');
                self.out.push_str(&v.to_string());
            }
            PatternKind::Bool(b) => self.out.push_str(if *b { "true" } else { "false" }),
            PatternKind::Char(c) => {
                self.out.push('\'');
                self.out.push(*c as char);
                self.out.push('\'');
            }
            PatternKind::Ident(id) => self.out.push_str(&id.name),
            PatternKind::Tuple(pats) => {
                self.out.push('(');
                for (i, p) in pats.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(", ");
                    }
                    self.fmt_pattern(p);
                }
                self.out.push(')');
            }
            PatternKind::Or(alts) => {
                for (i, p) in alts.iter().enumerate() {
                    if i > 0 {
                        self.out.push_str(" | ");
                    }
                    self.fmt_pattern(p);
                }
            }
            PatternKind::Variant { path, bindings } => {
                for (i, seg) in path.iter().enumerate() {
                    if i > 0 {
                        self.out.push('.');
                    }
                    self.out.push_str(&seg.name);
                }
                if !bindings.is_empty() {
                    self.out.push('(');
                    for (i, b) in bindings.iter().enumerate() {
                        if i > 0 {
                            self.out.push_str(", ");
                        }
                        self.fmt_pattern(b);
                    }
                    self.out.push(')');
                }
            }
        }
    }
}

fn escape_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\0' => out.push_str("\\0"),
            other => out.push(other),
        }
    }
    out
}
