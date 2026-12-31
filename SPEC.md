# DerpL Language Specification (v0.26)

DerpL is a statically typed, zero-GC systems language targeting ISO C23 (`-ffreestanding` and hosted environments). It is designed for OS kernels, drivers, and AI-assisted systems engineering: one unambiguous grammar, zero hidden control flow, zero trait solver, and compile-time enforcement of memory, linearity, and architectural capabilities.

---

## 1. Core Principles

1. **No traits, no proc-macros, no `'a` lifetimes, no implicit default `Drop`, no unwinding.** Ordinary `linear struct` types require explicit consumption via `move`, `defer`, or `errdefer`; deterministic scope-exit cleanup is strictly opt-in via `@auto_dispose` on `linear struct` types providing an infallible `fn dispose(own self) -> ()` (§4.3).
2. **Explicit local reasoning**: mutations (`inout x`), ownership transfers (`move x`), early exits (`try`, `return`), and privilege boundaries (`trust(...)`) are visible at the call site.
3. **Checked effects**. Direct operations require the corresponding capabilities. A signature with an empty effect set still permits calls to trusted adapters and implicit runtime checks. It does not imply determinism, freedom from I/O or absence of traps.
4. **Deterministic hardware representation**: integer widths are explicit, narrowing casts are explicit, bitfields lower to shift/mask operations on fixed-width integers (never C bitfields).

---

## 2. Lexical Structure & Types

### 2.1 Primitives
- Signed integers: `i8`, `i16`, `i32`, `i64`, `isize`
- Unsigned integers: `u8`, `u16`, `u32`, `u64`, `usize`
- Floating point: `f32`, `f64`
- Other scalars: `bool`, `()` (unit). A [unit-valued expression](tests/pass/unit_value.derp) initializes its destination on every reachable success path. It can supply a local, a tuple element or the result of a [concurrent task](tests/pass/task_unit.derp).
- Tuples: `(A, B)` / `(A, B, C)` with `.0`/`.1` indexing, `let (a, b) = expr;` destructuring (supports linear elements), and structural `==`. Flat tuple patterns match copyable tuples without views. Each position accepts a binding, wildcard, or integer or boolean literal alternatives. A binding cannot be shared across alternatives. An unguarded arm covering every position is required for exhaustiveness. The scrutinee is evaluated once. Use `let` destructuring to move linear components.
- Raw pointers (dereferencing requires `can(RawPtr)`): `*T` (const pointer), `*mut T` (mutable pointer)
  Public functions with a declared pointer parameter require `can(RawPtr)`, including generic declarations and C imports. A local `trust(RawPtr)` cannot satisfy the public declaration. The compiler traces integer-to-pointer and integer-to-function casts back to public `usize` inputs through local copies, arithmetic, branches and loops in MIR. An opaque generic value does not acquire a pointer parameter contract solely because a caller instantiates it with a pointer. Use borrowed views or a linear owner for safe APIs. Run `python3 tools/rawptr_audit.py` for the additional SDK policy covering conventional handle names and C parameters. Address provenance across arbitrary external calls is outside the local analysis.
- Fixed-size owned arrays: `[T; N]` where `N` is a compile-time `usize` constant
- Second-class views (storage rules in §3.3): `Slice[T]`, `MutSlice[T]`, `dyn Interface`, and `@scoped_guard` linear structs
- Function pointers: `fn(Params...) -> Ret` or `fn(Params...) -> Ret can(Caps...)` (including `LockLevel <= N`)
- Built-in generic sum types (in core prelude):
  - `Option[linear T]`: `Some(T) | None`
  - `Result[linear T, E]`: `Ok(T) | Err(E)`

### 2.2 Literals & Identifiers
- Decimal (`42`, `1_000_000`), hex (`0x1000`), binary (`0b1010_0101`), optional type suffix (`4096u64`, `0usize`).
- Floating literals use decimal notation. Formatting preserves explicit floating-point suffixes, including those on integer-looking forms. Integer-looking forms such as `010f64` denote decimal ten. An `f32` literal rounds directly to binary32, with ties to even. The interpreter, `std.core.float.parse_f32` and typed JSON number decoding use the same precision. See [rounding cases](tests/pass/literal_precision.derp).
- A string literal has type `Slice[u8]`. The length excludes the trailing zero in static storage. `\0` consumes one digit and `\xHH` consumes exactly two hexadecimal digits.
- `c_literal("name")` yields a read-only `*u8` with static storage and one trailing zero. An unshadowed constant initialized directly by a string literal is also accepted. Interior NUL bytes and computed slices produce DL2002. A subrange of a literal carries no termination guarantee.
- Byte/char literals: `'a'` (type `u8`).
- Booleans: `true`, `false`.
- Line comments `// ...` and nested block comments `/* ... */`.

### 2.3 Composite & Hardware Type Declarations

```derp
// Ordinary struct (Copy if all fields are Copy; Affine/Linear if any field is)
@repr(C)
@align(4096)
struct PageTable {
    entries: [Pte; 512],
}

// Linear struct: MUST be consumed exactly once on every control-flow path
linear struct PhysFrame {
    addr: PhysAddr,
}

// Distinct zero-cost newtype (no implicit conversion to/from underlying type)
distinct type PhysAddr = u64;
distinct type VirtAddr = u64;

// Deterministic hardware bitfield over u8/u16/u32/u64
// Single bit `name: bit` -> bool; range `name: lo..hi` (half-open) -> underlying unsigned int
bitfield Pte(u64) {
    present:  0,
    writable: 1,
    user:     2,
    paddr:    12..52,
    nx:       63,
}

// Tagged union (enum)
enum MapErr {
    AlreadyMapped,
    Unaligned,
    OutOfMemory,
    PageFault(VirtAddr),
}

// Generic struct with type + const parameters
struct Ring[T, const N: usize] {
    buf: [T; N],
    head: usize,
    tail: usize,
}
```

A variable used as a method receiver refers to its lexical binding. When a nested pattern leaves its type unknown during specialization, a same-named function's return type cannot supply that type. Only a function invocation has that result type.

In an expression, introduce explicit type and constant arguments with `::[...]`. This applies to functions and function values (`read::[u32]`), methods (`x.map::[u8](f)`), generic receivers (`Ring::[u8, 8].new()`), literals (`Pair::[u32] { left: a, right: b }`) and intrinsics (`size_of::[T]()`). A plain bracket following a value is always an index, slice or subscript. Capitalization is irrelevant. Effect parameters are inferred from the callback. A declared binding type or the enclosing function’s return type can determine remaining type parameters by matching the result shape. For example, a function returning `Option[usize]` can directly return `row.with(0usize, |text| text.len())` for `row: LinearVec[StrBuf]`. With no determining context use `row.with::[usize](...)`. An unresolved method type parameter is DL2006. See [visitor inference](tests/pass/collection_composition.derp). Type positions, declarations and destructuring patterns use `Pair[T]`. Generic type and const parameters work uniformly across `struct`, `enum`, `interface`, and `distinct type` declarations (e.g., `enum Boxed[T]`, `interface Queue[T]`, `distinct type Id[Tag] = u64;`). Enum variants accept arbitrary payload arity (`0..N`). See [specialization examples](tests/pass/specialize.derp).

Untagged C unions are declared with `@repr(C) union Name { field: T, ... }` over Copy, C-ABI-compatible fields (linear fields are rejected with `DL2002`). Writing a field is safe; reading a union member requires `can(Transmute)`. Struct fields may declare compile-time defaults (`pad: f32 = 4.0f32`, `tag: Option[Slice[u8]] = None`); struct literals omit defaulted fields only when explicitly opting in with trailing `..default`, unless the struct is marked `@explicit_init` (which requires every field to be initialized explicitly at every struct literal site).

Each module has separate namespaces for types, functions and values declared with `const` or `static`. A method belongs to its receiver type. Subscripts distinguish shared and writable access. Repeating a name within one namespace is an error (`DL2014`), including when one declaration is external. Diagnostics identify both declarations.

Type and integer arguments are distinct. A type in a const slot (or an integer in a type slot) produces `DL2006`. Function and method calls can infer type and const arguments from known argument types. A static method's scoped callback can use a generic method on an inferred parameter. Inside `try expr else |error| ...`, method specialization uses the error type of the subject's `Result` and respects shadowing. See [specialization tests](tests/pass/effect_method_inference.derp). For example, a parameter `items: [T; N]` matched against `[u8; 3]` supplies both `u8` and `3`. A parameter `live: Registry[N]` matched against `Registry[2]` supplies `2`. When the compiler cannot recover the shape before specialization, use explicit arguments.

Attributes use `@name` or `@name(args)` on items, struct fields, and enum variants; see [§2.6 Built-in Attributes Reference](#26-built-in-attributes-reference) for the complete table.

A value of `Option[T]` or `Result[T, E]` can receive its type from a binding, argument, return type or another branch of an `if` or `match`. The constructors `Some`, `Ok` and `Err` take one payload each. `None` needs an option context. For `Ok` and `Err`, supply a result annotation if no branch gives the complete type. See [branch tests](tests/pass/branch_context.derp).

### 2.4 Inherent Methods, Field Visibility & Built-in Derives
Types (`struct`, `linear struct`, `enum`, `distinct type`, `bitfield`) may have inherent `impl` blocks:

```derp
impl PhysAddr {
    fn new(raw: u64) -> PhysAddr {
        return PhysAddr(raw);
    }
    fn raw(self) -> u64 {
        return self.0;
    }
}
```
- `self` is a read-only borrow; `inout self` is an exclusive mutable borrow; `own self` consumes the receiver.
- Method and subscript lookup uses the receiver declaration and its defining module. An additional implementation must resolve to that same declaration. Within a generic body, names written in the template resolve in its lexical module, even when the caller declares a type with the same spelling. Call arity includes a receiver supplied explicitly by a type-qualified call.
- Static methods are called as `Type.method(args)` (or `Type::[Args].method(args)`).
- Instance methods are called as `val.method(args)`. Calling an `inout self` method requires `val` to be a mutable place (`var` or `inout`). Calling an `own self` method on a linear value requires `(move val).method(args)` or `Type.method(move val)`.
- **Field visibility**: struct fields are module-private by default (`pub field: T` makes a field publicly accessible). External modules cannot read, mutate, destructure, or construct struct literals with private fields (`DL2001`), preserving type invariants (e.g. `NonZeroU64`, `AlignedU64[N]`).
- **Cross-file package `impl` blocks**: additional inherent `impl Type { ... }` blocks may live in sibling files of the same package and access `Type`'s private fields.
- **Derives** use a visible `comptime impl` template or its qualified module path. Structural equality uses `==`. A copyable value can be bound directly.
  - `Default` -> `fn default() -> Self`
  - [`std.core.dispose.Dispose`](std/core/dispose.derp) generates `pub fn dispose(own self)` for a record. The generated body consumes the record and calls each field's infallible disposal hook in declaration order. Copyable fields with hooks participate. Trivial fields require no read or call. A linear field with only `close` or `finish` requires an explicit policy for handling its result. Implement disposal by hand when ordering or recovery depends on another field.
  - `Json` generates `fn to_json(self, inout out: StrBuf) -> Result[(), JsonWriteError] can(Alloc)` and `fn from_json(input: Slice[u8]) -> Result[T, JsonErr] can(Alloc)`. Field names support `@json(rename = "...")`. Decoding rolls back partially initialized owned buffers on error. A repeated external field name after renaming is a compile-time error (`DL2008`). The Json and Schema decoders share recursive support for fixed arrays, `Vec[T]` and `LinearVec[T]`. Missing `@json(default)` strings and vectors start empty. Use `json_emit_value`, `json_read_value` and `json_dispose_value` for the same representation and recursive ownership policy. See [collection tests](tests/pass/json_vectors.derp).
  - A single `Option[T]` encodes absence as `null` and presence as the encoded payload. When the immediate payload is itself optional, wrap a present payload in a one-element array at that level. For `Option[Option[u32]]`, the three cases are `null`, `[null]` and `[42]`. The decoder, JSON Schema and TypeScript output use this rule recursively. Typed serialization of a non-finite float returns `JsonWriteError.InvalidNumber`. The low-level numeric writer and DOM builders emit `null` for non-finite values. Recursive disposal needs access to the fields it visits.
  - `@derive(std.core.wire.Wire)` uses element wire sizes as strides in nested fixed arrays, including nested record padding. A zero-length dimension takes no bytes. The field byte order applies to every element. An out-of-bounds `encode_at` returns false and `decode_at` returns None. See [wire layouts](tests/pass/wire_2d_array.derp).
  - A `pub comptime impl[T] Name` declares a generator. Its functions are specialized on each type requesting `@derive(Name)`. Within a generator, `comptime for f in fields_of::[T]()` visits fields in declaration order. Expansion can use field type, name, offset and attributes to produce typed expressions and initializers. A generic helper used by a derive retains access to the private fields of its own implementation types. Unsupported shapes may issue `comptime compile_error("message")`. See [MMIO](std/kernel/mmio.derp), [JSON](std/codec/json.derp) and [reflection tests](tests/pass/attribute_reflection.derp).
- **Subscripts** implement projections such as `v.at[i]`. A read accessor declares `subscript at(self, i: usize) -> T` and uses `yield place`. A mutable accessor declares `subscript at(inout self, i: usize) -> inout T` and uses `yield inout place`. A lexical binding such as `let slot = inout v.at[i];` holds the access until scope exit, when the remainder of the accessor runs. Moving a linear payload requires restoring the slot. See [subscript tests](tests/pass/subscripts.derp).
  A temporary subscript access ends after the initializer is evaluated, including in tuple and record destructuring. A local view into receiver storage retains its borrow of the receiver through its last use. Storage local to the accessor expires when the accessor finishes. Neither the projection nor a derived view may escape its backing storage. For `match`, `if let`, `while let` and `let … else`, copying a value containing no views ends its temporary subscript accesses before pattern tests, guards and arm bodies. A `while let` evaluates the expression again on each iteration. Explicit `inout` patterns retain their exclusive access.
- `bitfield Name(U)` automatically provides:
  - `Name.zero() -> Name`, `Name.from_raw(raw: U) -> Name`, `val.raw() -> U`
  - For each field `f`: `val.f() -> bool | U` and `val.set_f(v)` (on `inout self`) / `val.with_f(v) -> Name` (pure copy-update).

### 2.5 Grammar & Operator Precedence Summary

**Reserved keywords** (`36`): `fn`, `pub`, `let`, `var`, `const`, `struct`, `linear`, `enum`, `impl`, `import`, `if`, `else`, `while`, `for`, `in`, `loop`, `break`, `continue`, `return`, `match`, `defer`, `errdefer`, `try`, `trust`, `can`, `inout`, `own`, `move`, `as`, `true`, `false`, `mut`, `self`, `distinct`, `type`, `bitfield`.

**Contextual keywords** (ordinary identifiers outside their syntactic slots): `union`, `interface`, `effect`, `opaque`, `static`, `out`, `comptime`, `scoped`, `sync`, `dyn`, `requires`, `ensures`, `invariant`, `decreases`, `forall`, `exists`, `with`, `ensure`, `yield`, `subscript`, `static_assert`, `global_asm`, `cap`.

```ebnf
Module      ::= Item*
Item        ::= Attr* 'pub'? ( ImportDecl | ConstDecl | StaticDecl | StructDecl
                             | UnionDecl | EnumDecl | DistinctDecl | BitfieldDecl
                             | InterfaceDecl | EffectDecl | OpaqueDecl | ImplDecl
                             | FnDecl | StaticAssert | GlobalAsm )
Attr        ::= '@' Ident ( '(' AttrArg ( ',' AttrArg )* ','? ')' )?
AttrArg     ::= ( Ident '=' )? Expr
GenParams   ::= '[' GenParam ( ',' GenParam )* ','? ']'
GenParam    ::= 'linear'? Ident ( ':' Type )? | 'const' Ident ':' Type | 'cap' Ident
StructDecl  ::= 'linear'? 'struct' Ident GenParams? ( 'invariant' '(' Expr ')' )? '{' Field* '}'
Field       ::= Attr* 'pub'? Ident ':' Type ( '=' Expr )? ','?
FnDecl      ::= 'comptime'? 'fn' Ident GenParams? '(' ParamList? ')' ( '->' Type )?
                CanClause? Contract* ( Block | ';' )
Param       ::= ( 'inout' | 'own' | 'out' )? Ident ':' Type ( '=' 'caller_location' '(' Ident ')' )?
CanClause   ::= 'can' '(' CapItem ( ',' CapItem )* ','? ')'
Contract    ::= ( 'requires' | 'ensures' ) '(' Expr ')'
Type        ::= Prim | '()' | '(' Type ( ',' Type )+ ')' | '[' Type ';' Expr ']'
              | '*' 'mut'? Type | 'dyn' Path TypeArgs? | Path TypeArgs?
              | ( 'inout' | 'sync' | 'linear' )? 'scoped'? 'fn' '(' FnParamTypes? ')' ( '->' Type )? CanClause?
Stmt        ::= 'let' ( Pat '=' Expr 'else' Block ';' | TuplePat | StructPat | Ident ( ':' Type )? '=' Expr ';' )
              | 'var' Ident ( ':' Type )? ( '=' Expr )? ';'
              | 'if' ( 'let' Pat '=' )? Expr Block ( 'else' ( IfStmt | Block ) )?
              | 'while' ( 'let' Pat '=' )? Expr ( 'invariant' '(' Expr ')' )* ( 'decreases' '(' Expr ')' )? Block
              | 'for' ( Ident ',' )? Ident 'in' Expr ( ( '..' | '..=' ) Expr )? ( 'invariant' '(' Expr ')' )* Block
              | 'loop' ( 'invariant' '(' Expr ')' )* Block
              | 'return' Expr? ';' | 'break' ';' | 'continue' ';'
              | ( 'defer' | 'errdefer' ) ( Block ';'? | Expr ';' )
              | 'trust' '(' CapList ')' Block | 'with' WithBind ( ',' WithBind )* ';'
              | 'ensure' '(' Expr ',' Expr ')' ';' | 'yield' 'inout'? Expr ';'
              | 'static_assert' '(' Expr ( ',' StrLit )? ')' ';' | 'invariant' '(' Expr ')' ';'
              | 'comptime' ( 'if' Expr Block ( 'else' Block )? | 'for' Ident 'in' Expr Block )
              | Expr ';'?
```

**Operator Precedence & Associativity** (highest to lowest, verified against `compiler/frontend/parser.derp`):

| Level | Category | Operators / Forms | Associativity |
|---:|---|---|---|
| 13 | Postfix | `e(args)`, `e.field`, `e.0`, `e.method::[T](args)`, `e[i]`, `e[lo..hi]`, `e.sub[a, b]` | Left |
| 12 | Prefix / Unary | `-x`, `!x`, `~x`, `*ptr`, `try x`, `try x else \|e\| fallback`, `move x`, `inout x` | Right |
| 11 | Cast | `expr as Type` | Left |
| 10 | Multiplicative | `*`, `/`, `%`, `*%` | Left |
| 9 | Additive | `+`, `-`, `+%`, `-%` | Left |
| 8 | Shift | `<<`, `>>` | Left |
| 7 | Bitwise AND | `&` | Left |
| 6 | Bitwise XOR | `^` | Left |
| 5 | Bitwise OR | `\|` | Left |
| 4 | Comparison | `==`, `!=`, `<`, `<=`, `>`, `>=` | Left |
| 3 | Logical AND | `&&` | Left |
| 2 | Logical OR / Coalesce | `\|\|` (left), `??` (right) | Left (`\|\|`) / Right (`??`) |
| 1 | Assignment | `=`, `+=`, `-=`, `*=`, `/=`, `%=`, `&=`, `\|=`, `^=` | Right |

### 2.6 Built-in Attributes Reference

| Attribute | Valid Target(s) | Arguments | Semantics |
|---|---|---|---|
| `@repr(C)` | `struct`, `linear struct`, `union` | `C` | C-compatible layout and declaration-order fields; required on `union` and for `@offset` |
| `@repr(transparent)` | single-field `struct`, `distinct type` | `transparent` | Nominal wrapper with identical C ABI to its sole field / underlying type (`DL2002` if != 1 field) |
| `@repr(Int)` | `enum` | `u8`, `u16`, `i32`, `u32`, `u64` | Explicit integer discriminant size in C23 and `emit-rust-ffi` (default `u32`) |
| `@packed` | `struct`, `linear struct` | none | 1-byte field alignment; incompatible with `@align(N)`, atomics, and `UnsafeCell` (`DL2007`) |
| `@align(N)` | `struct`, `linear struct`, `static` | power-of-two `N <= 2^29` | Raises minimum alignment to `N` bytes (incompatible with `@packed`) |
| `@offset(N)` | field of `@repr(C)` struct | byte offset `N: u32` | Explicit field byte offset; must be non-overlapping and naturally aligned (`DL2007`) |
| `@extern("C")` | `fn`, `static`, `opaque type` | `"C"` | Foreign C symbol (supports variadic `...` functions); use requires `can(Ffi)` |
| `@export("C")` | `fn`, `static`, scalar `const` | `"C"` | Unmangled external C ABI symbol (also emitted by `derp emit-h`) |
| `@abi("...")` | `fn` | `"c"`, `"sysv64"`, `"win64"`, `"stdcall"`, `"interrupt"` | Calling convention (`sysv64`/`win64` require x86_64 target; `interrupt` requires freestanding x86_64 and implies `@irq_handler`; `DL1003`) |
| `@naked` | `fn` | none | Suppresses prologue and epilogue. The body must be a single literal `asm(...)` statement (`DL1003`). It owns the return instruction and must place a declared integer result in the target ABI's return register. |
| `@section("...")` | `fn`, `static` | non-empty section name | Emits `__attribute__((section(...)))` into custom object/linker section (`DL1003` if empty) |
| `@used` | `fn`, `static` | none | Emits `__attribute__((used))` to retain symbol across linker GC |
| `@weak` | `fn`, `static` | none | Emits `__attribute__((weak))` with non-static linkage |
| `@max_stack(N)` | `fn` | positive `usize` constant `N` | Enforces static stack frame budget `<= N` bytes via LLVM `.stack_sizes` (`DL5004`) |
| `@ffi_status(0)` | `@export("C") fn` | `0` | Rust FFI contract: `i32` return `0` maps to `Ok(())`, nonzero to `Err(code)` (`DL5002`) |
| `@ffi_out(0)` | `@export("C") fn` | `0` | Rust FFI contract: status `0` guarantees trailing `inout` param initialized (mutually exclusive with `@ffi_status`; `DL5002`) |
| `@ffi_bytes(i)` | `@export("C") fn` | 0-based parameter index `i` | Rust FFI contract: adjacent byte pointer + `usize` starting at `i` form a synchronously borrowed slice (`DL5002`) |
| `@auto_dispose` | `linear struct` | none | Opt-in deterministic scope-exit cleanup invoking infallible `fn dispose(own self) -> ()` (§4.3; `DL2007`) |
| `@explicit_init` | `struct`, `linear struct` | none | Forbids `..default` field omission; every field must be explicitly supplied at struct literal construction sites |
| `@view` | `struct`, `enum` | none | Second-class borrowed view grouping slices/views/copyable metadata; implies `@not_send` and `@not_sync` (`DL2005`) |
| `@scoped_guard` | `linear struct` | none | Second-class lexical guard tied to its borrowed owner; cannot escape local scope or be stored in aggregates (`DL2005`) |
| `@no_eq` | `struct`, `linear struct`, `enum` | none | Forbids structural `==` and `!=`, including through enclosing aggregates, slices, and distinct types |
| `@not_send` | type | none | Opts type out of structural `Send` |
| `@not_sync` | type | none | Opts type out of structural `Sync` |
| `@cpu_local` | type, `static` | none | CPU-local storage; implies `@not_send` and `@not_sync`, access requires `PinnedCpu` |
| `@trusted_send` | type | none | Asserts `Send` for raw-pointer-containing owner (all type arguments must still satisfy `Send`) |
| `@trusted_sync` | type | none | Asserts `Sync` for synchronized interior-mutable container (requires `T: Send`) |
| `@trusted_sync_shared` | type | none | Asserts `Sync` for shared-read container such as `RwLock[T]` (requires `T: Send + Sync`) |
| `@proof_cap(...)` | `linear struct` | `IrqMasked` or `PinnedCpu` | Linear proof token granting `!AcrossYield` capability while live (`DL4001`, `DL4002`, `DL4003`) |
| `@irq_handler` | `fn` | none | Interrupt entry point forbidding `Alloc`, `Block`, and `IrqUnsafe` (`DL4003`) |
| `@derive(...)` | `struct`, `linear struct`, `enum` | generator path(s) | Invokes `comptime impl` derive generators (`Default`, `Dispose`, `Pod`, `Json`, `Schema`, `Debug`, `Wire`, `Command`, `Config`, custom) |
| `@test` | standalone `fn` | none | Registers test entry returning `()` or `Result[(), E]` with non-linear `E` |
| `@case(...)` | `@test fn` | `"label"`, literal args... | Expands parameterized `@test` into independent `fn__label` test entry (`DL1003`) |
| `@expect_trap` | `@test fn` | optional `"substring"` | Asserts the test aborts via a DerpL runtime trap, optionally matching a message substring (`DL2002` without `@test`, `DL1003` invalid/duplicate arg) |
| Custom metadata | item, field, variant | positional / `key = expr` | Generic attributes inspected at comptime via `has_attr` / `attr_str` / `attr_int` / `attr_bool` (e.g., `@json(...)`, `@arg(...)`, `@config(...)`, `@wire(...)`, `@endian(...)`) |

Legacy attributes `@borrow_from` (rejected with `DL2005`; return borrow origins are inferred) and `@no_red_zone` (rejected with `DL1003`; use `--freestanding`) are disallowed.

### 2.7 Comptime Reflection Builtins Reference

All compile-time reflection builtins are evaluated during monomorphization (`compiler/sema/evaluate.derp`) and erase completely at runtime:

| Builtin / Form | Result Type | Semantics |
|---|---|---|
| `target_arch()` | `Slice[u8]` | Active target architecture (`"x86_64"`, `"aarch64"`, `"riscv64"`, `"thumbv7em"`, `"i686"`) |
| `target_os()` | `Slice[u8]` | Active target OS (`"linux"`, `"none"`) |
| `is_freestanding()` | `bool` | `true` when compiling with `--freestanding` |
| `compile_error("msg")` | diverging | Aborts comptime expansion with diagnostic `DL2008` |
| `static_assert(cond [, "msg"]);` | item / stmt | Compile-time assertion (emits C23 `_Static_assert`, fails with `DL2008`) |
| `size_of::[T]()` / `align_of::[T]()` | `usize` | Byte size / alignment of `T` on the active target (`DL2007` on oversized layout) |
| `offset_of::[T, field]()` | `usize` | Byte offset of `field` in struct `T` |
| `type_name::[T]()` | `Slice[u8]` | Canonical formatted name of resolved type `T` |
| `field_count::[T]()` / `variant_count::[E]()` | `usize` | Field count of struct `T` / variant count of enum `E` (`0` otherwise) |
| `array_len::[A]()` / `fn_arity::[F]()` | `usize` | Length `N` of `[T; N]` / declared parameter count of `fn` or `scoped fn` (`0` otherwise) |
| `is_struct::[T]()`, `is_enum::[T]()`, `is_bitfield::[T]()`, `is_distinct::[T]()` | `bool` | Nominal declaration kind predicates |
| `is_int::[T]()`, `is_signed::[T]()`, `is_unsigned::[T]()`, `is_float::[T]()`, `is_bool::[T]()` | `bool` | Scalar primitive kind predicates |
| `is_array::[T]()`, `is_slice::[T]()`, `is_ptr::[T]()`, `is_option::[T]()` | `bool` | Structural container / pointer / `Option` predicates |
| `is_pod::[T]()` / `is_linear::[T]()` | `bool` | Whether `T` is padding-free `@repr(C)` POD / carries a linear consumption obligation |
| `is_same_type::[A, B]()` | `bool` | Exact resolved type equality (including `dyn Interface` aliases) |
| `is_instance_of::[T, Name]()` | `bool` | Whether `T` is a specialization of visible nominal declaration `Name` |
| `slice_eq(a, b)` | `bool` | Compile-time byte equality of constant strings / byte slices |
| `T.type_arg[i]` | type | `i`-th generic type argument of specialized nominal `T` (const args count in index) |
| `array_elem[A]`, `option_elem[O]`, `ptr_elem[P]`, `repr_type[T]` | type | Element type of `[T; N]`, payload of `Option[T]`, pointee of `*T`/`*mut T`, or underlying primitive of `distinct`/`bitfield` |
| `fields_of::[T]()` / `fields_of::[T](move rec)` | `comptime for` iter | Visits struct fields in declaration order (initializer form supports `errdefer`; value form destructures `rec`) |
| Field properties on `f` | varies | `f.name`, `f.type`, `f.type_name`, `f.index`, `f.offset`, `f.explicit_offset`, `f.has_offset`, `f.size`, `f.align`, `f.is_pub`, `f.value` |
| `field(obj, f)` | place | Projects `obj.<f.name>` for reflected field descriptor `f` |
| `variants_of::[E]()` / `variants_of::[E](move val)` | `comptime for` iter | Visits enum variants (value form expands to exhaustive `match`) |
| Variant properties on `v` | varies | `v.name`, `v.index` / `v.tag`, `v.has_payload`, `v.arity`, `v.payload_type[i]`, `v.value[i]` |
| `variant(v, args...)` / `variant_map(v, i, init, rollback)` | `E` | Constructs variant `v` in its defining module (`variant_map` stages each payload with `errdefer rollback`) |
| `x.has_attr(a [, k])`, `x.attr_str(a [, k])`, `x.attr_int(a [, k])`, `x.attr_bool(a [, k])` | `bool` / `Slice[u8]` / int | Inspects attributes on type parameter `T`, field `f`, or variant `v` (`DL2008` on missing arg or duplicate boolean key) |

---

## 3. Ownership, Kind Lattice & Second-Class Borrows

### 3.1 Copy and consumption

Initializing an immutable local from a copyable record evaluates the source once and captures its value at that point. Later changes to the source do not change the local. A shared slice field copies the descriptor and keeps its existing borrow. The implementation may omit fields that cannot be observed. See [record snapshots](tests/pass/record_snapshot.derp).

A named generic type in a signature requires its type and constant arguments (`DL2006`). An unknown type is diagnosed at its use (`DL2001`). The compiler checks type names, arities and parameter kinds in generic signatures, fields and variant payloads even without a specialization. Expressions depending on generic arguments are evaluated during specialization. If specialization or compile-time type resolution exhausts its limit, compilation stops with one `DL2008` and the instantiation path. Consecutive repetitions of a recursive source edge appear once. Fields in a view can use copyable metadata defined later in the module graph.

Generic expansion tracks actual specialization ancestry independently of the encoded name. The compiler rejects expansion beyond 128 nested specializations or an encoded key longer than 8192 bytes with `DL2008`. Repeated diagnostic frames can be collapsed after the check.

A temporary slice argument borrows the backing place for the call, including calls with a mutable receiver. An overlapping exclusive argument is invalid (`DL3002`). A copied scalar argument is read before the parameter loans start. Arguments are evaluated left to right. In `pair(x, bump(inout x))` the first parameter receives the old scalar value of `x`. This includes function pointers and payload-free enums. Slices and borrowed aggregates retain their backing storage. See [evaluation order](tests/pass/evaluation_order.derp). Disjoint fields and complementary slices split at one unchanged boundary can be used together. See [call loans](tests/pass/call_slice_loans.derp).

| Kind | Implicit copy | Must consume | Examples |
|---|---|---|---|
| Copy | yes | no | Scalar integers, function and raw pointers, shared slices, records of copyable fields |
| Affine | no | no | Atomics, UnsafeCell with a non-linear payload, MutSlice, exclusive view records and mutable scoped callbacks |
| Linear | no | yes | Explicit linear resources, once-callable closures and aggregates owning linear resources |

Structs, enums, tuples, arrays, distinct types, Option and Result inherit the most restrictive kind of their payloads. The compiler propagates the obligation to consume through named types regardless of declaration order. Use `linear struct` to impose that obligation even when no field carries it. The two properties describe owned transfers. Access through a borrow remains subject to its mode. In particular, a MutSlice carries exclusive access for the duration of a reborrow. Storing that access in a nominal view makes the view affine. Copying an independent scalar out of a view carries no borrow.

Matching a non-copy place reads its tag by borrowing the place. Copyable payloads can be bound by value. A mutable slice payload yields a shared slice. A linear, atomic or interior-mutable payload without views remains a read-only projection of the original storage. Atomic operations on that projection affect the original. The projection cannot be moved out and keeps the owner borrowed through its last use. Write `match inout place` (or `if let Pat = inout place`, `while let Pat = inout place`, `let Pat = inout place else { ... };`) to borrow a mutable place exclusively and bind every payload (including copyable, linear, and `MutSlice[T]` payloads) as a mutable NLL projection of the original storage; guard expressions observe pattern bindings read-only, linear payloads moved out of a mutable projection must be replaced before scope exit (`DL3101`), and the enclosing place remains locked through each bound projection's last use (`DL3002`). Write `match move value` to take ownership of the payload. Matching a fresh return value consumes it directly. Owned non-copy matches cannot move payloads out inside guards. Patterns support arbitrary nesting across enums, tuples, integer/boolean literals, wildcards, and OR-patterns whose alternatives bind the same set of names with compatible types. Exhaustiveness uses constructor-matrix checking and reports concrete missing-case witnesses (`DL2004`). A variant pattern must name the correct enum and account for each payload. An owned linear payload always needs a binding, including on an error path. Conditional patterns must account for the values discarded by an unmatched alternative.

A field default may name a nullary variant or construct a [variant with a payload](tests/pass/enum_defaults.derp) of a non-generic enum. Each argument must itself be a valid field default expression, including nested variants. The constructor follows the usual arity and type rules (DL2002). Unsuffixed floating-point literals take their precision from the corresponding payload type. Runtime calls remain invalid (DL2008). The receiver resolves in the declaring module even when a generic record is specialized elsewhere. A struct literal must initialize every non-defaulted field exactly once (omitting fields with declared defaults requires explicit trailing `..default`). Missing or repeated fields and literals naming an enum are rejected with DL2002. A private field cannot be omitted to bypass its constructor.

A [record literal](tests/pass/record_defaults.derp) in a field default may supply constant fields explicitly and use trailing `..default` for omitted fields. The compiler expands nested defaults in the declaring module regardless of declaration order. The usual field visibility, completeness, type and `@explicit_init` rules apply. Cyclic defaults and runtime calls are rejected (DL2008).

[Floating-point field defaults](tests/pass/literal_precision.derp) accept decimal literals, named `f32` or `f64` constants resolving to such literals, and unary negation of either. An unsuffixed literal takes its precision from the enclosing field or constant declaration. Negation reverses the sign even for zero. Binary floating-point arithmetic in field defaults remains unsupported (DL2008).

Struct destructuring requires the nominal type of the initializer. Each field can occur at most once. A linear record pattern must list every field unless it ends in `..`. The rest pattern discards the omitted fields by the same rules as `_`. Each must be non-linear after specialization. This permits discarding affine storage without copying it. The compiler rejects hidden linear owners with DL3101. Rest must come last, with an optional trailing comma. The normal privacy checks apply to the entire record. Tuple destructuring requires the same arity as its initializer.

An internal call may construct a record directly in caller-provided result storage. In [`x = advance(x)`](tests/pass/record_return.derp), the shared argument retains its old value throughout the call. The assignment publishes the result only after the call returns.

Constructor inputs are evaluated in source order. Once a linear input has been materialized, a subsequent input cannot leave the constructor or call unfinished through a return, propagation, break or continue (DL3101). Bind resources and register an explicit `errdefer` before subsequent fallible operations. A named argument passed by move to an owned parameter transfers at the call. A linear temporary cannot be used just as a read argument, method receiver or projection base and then abandoned. The C backend can construct aggregate inputs directly in the unpublished return place or a fresh struct temporary within one basic block. This includes [nested call arguments and UnsafeCell fields](tests/pass/w7a_max_stack.derp). The language makes no promise of a fixed frame size or a stable address during construction.

[Nominal reflection](tests/pass/nominal_reflection.derp) uses `is_instance_of::[T,Name]()`. The second operand is a visible nominal declaration without arguments. The compiler compares declaration identity before specialization, respecting the defining module and import aliases. Primitive and structural types do not match. In a generic function, `T.type_arg[i]` selects the type at zero-based argument position i. Constant positions count toward the index and cannot be selected as types. Invalid selections in active code are errors. A discarded `comptime if` branch can mention an argument absent from the current type. The operation retains the selected type's ownership rules. Consuming [reflected fields](tests/pass/consume_reflected.derp) preserves the exact declaration of the reflected type while enforcing ordinary field visibility. For dynamic interfaces, `is_same_type::[dyn Reader,dyn Alias]()` compares the declarations the names resolve to. Specializing a generic method preserves the [lexical module](tests/pass/generic_visibility.derp) of a static receiver, including private names shared by several modules.

[Effect families](tests/pass/effect_families.derp) use these operations without constructing or moving a value. `is_key` covers both services and references. `is_enqueue` and `is_dequeue` cover an owning queue and the corresponding restricted endpoint, as do the transactional predicates. A restricted endpoint exposes only its declared direction. The runtime `Semaphore.admission()` reports the configured admission policy.

[Runtime identifiers](tests/effect/effect_families.mjs) are metadata. `std.linux.effect_identity.declared[T]` selects identifiers shared by every value of a declaration. `identify(value)` borrows a value to resolve a semaphore policy, a runtime error or a pull result. Its copyable `EffectIds` survives owner disposal. `EffectId.name` and `parse` map the identifiers to their external names. `std.codec.effect_ids.read_ids` reads the own marker fields of a JSON object. `child.over(parent)` retains the nearest field, including false and null. `contains` checks property presence. `matches` additionally requires a truthy reference marker or an exact metric identifier for those guards. An external marker conveys no native ownership, service access or proof of a payload schema.

On a bound type parameter `T`, `T.has_attr(name)` and `T.has_attr(name,key)` inspect the declaration of T itself. Primitive and structural types have no declaration attributes. They return false and do not inherit attributes from their elements. Reading a missing attribute argument is a compile-time error.

`has_attr` tests presence, including a named argument set to `false`. Use `attr_bool` to read its value. A bare marker such as `@arg(path)` enables the flag. An explicit `@arg(path=false)` disables it. If a declaration supplies the same boolean key more than once, `attr_bool` reports DL2008.

[Compile-time iteration](tests/pass/comptime_iteration.derp) over a constant string yields decoded `u8` bytes in source order. The index of a two-binding loop inside a `comptime fn` counts decoded bytes from zero. Escapes contribute a single byte, including embedded zeroes.

Inside a scoped callback, `comptime for f in fields_of::[T]()` uses the enclosing specialization of T and visits the same fields as the enclosing function. See [scoped field reflection](tests/pass/comptime_scoped_fields.derp).

A reflected initializer may use `comptime for f in fields_of::[T]() { f: expression, errdefer release(move f.value); }` as the entire field list. This expands to named, typed initializers followed by ordinary error-only cleanups. Each cleanup becomes active after its field succeeds. Errors run active cleanups in reverse order. Successful completion moves the staged bindings into the record. Normal exits still require consumption. In a statement, `comptime for f in fields_of::[T](move record)` expands to destructuring followed by one body per field in declaration order. `comptime for v in variants_of::[T](move choice)` expands to an exhaustive match with one active body, exposing `v.arity`, `v.payload_type[i]`, and `v.value[i]` (with `0 <= i < v.arity`) for arbitrary-arity enum variants. `variant(v, ...)` and `variant_map` construct the [reflected enum](tests/pass/reflected_enum_owner.derp) in its defining module, even when the specializing module has a different enum with the same name. Static methods on a substituted type parameter resolve in the argument type's lexical scope. These forms preserve visibility, effect and ownership checks. See [rollback tests](tests/pass/partial_inputs.derp) and [nested decoding](tests/pass/json_owned_fields.derp).

Array repetition evaluates the initializer once. For counts other than one it accepts copyable elements, empty `None`, and fresh affine storage from a constructor or call containing no views or linear resources. Repeating an existing atomic, exclusive view or live linear resource is an error (DL3003).

Linear values have additional obligations.

   - **Must be moved/consumed exactly once on every control-flow path.**
   - Cannot be silently overwritten (`x = new_val` on a live linear `var x` is an error) or dropped at scope exit.
   - Destructuring consumes the outer record. For example, `let Packet { body: data, .. } = move packet;` transfers the body into `data` and discards the remaining non-linear fields. Every nested linear owner must be bound and consumed. Use `let Marker {} = move g;` for a visible empty type.
   - Generic parameter `[T]` defaults to non-linear (`Copy | Affine`). Generic parameter `[linear T]` accepts *any* kind (`Copy | Affine | Linear`) and enforces that the generic body never silently drops or copies `T`.

### 3.2 Parameter Passing Modes
Functions declare one of four modes per parameter:

| Mode | Declaration | Call site | Semantics |
|---|---|---|---|
| Read-only borrow (default) | `x: T` | `f(x)` | Read-only for the duration of the call. Scalars are copied at argument evaluation. |
| Exclusive mutable borrow | `inout x: T` | `f(inout x)` | Exclusive mutable place for the duration of the call |
| Owned transfer | `own x: T` | `f(move x)` (required for linear variables, implicit for affine transfers and optional for Copy) | Transfers ownership into callee |
| Destination initialization | `out dst: T` | `f(out x)` | Callee receives uninitialized `T*`, must initialize `dst` (including nested field/index projections) on every normal exit and clean up any initialized linear pieces on `Result.Err`, lowering directly in-place in C23 (with placement-return optimization for large aggregates and `Result[T, E]`) without stack-allocating an output-sized temporary |

### 3.3 Second-Class Lexical Borrows & Aliasing Rules
- Borrows are **modes, not first-class storable types**. `struct Bad { p: inout u64 }` is a syntax error.
- `Slice[T]`, `MutSlice[T]`, `dyn Interface`, and `@scoped_guard` linear structs are **second-class views**: permitted as function parameters and local bindings, restricted in stored fields and return values (`DL2005`).
- At a shared `Slice[T]` position an array of T can supply the backing storage, including inside the construction of a view, tuple, array, `Option` or `Result`. A named array remains borrowed. An inline array lives in local storage and the view cannot escape that storage. The conversion applies at construction. An existing `Option[[T; N]]` cannot be reinterpreted as `Option[Slice[T]]`. See [array views](tests/pass/inline_array_slice.derp).
- A struct or enum marked `@view` may group shared slices, nested read views and copyable metadata, including plain function pointers without a captured environment. Scoped callbacks remain ineligible. It is local to the borrow, cannot be sent to a task, stored in a global or embedded in an ordinary record. A non-FFI function may return a read view directly or via Option, Result, tuple or array when at most one borrowed source is possible. Literal text needs no input. The compiler can infer one source for shared slice results of direct functions and methods, including projections of records and arrays. It also infers sources of nominal read views returned from shared slice inputs. A view of a resource can depend on its owner even when it stores only a numeric handle. Other slices need only survive the call. The analysis follows direct calls, including recursion, and propagates through read views, Option, Result, tuples and arrays. A result independent of the inputs imposes no continuing borrow. Branches returning views of different parameters are rejected (DL2005), even when a particular caller passes the same slice twice. Use an owned result, a range, or a scoped callback for this case. An indirect function pointer conservatively retains all potential sources.
- An exclusive `@view` struct may contain multiple `MutSlice[T]` or mixed `MutSlice[T]`/`Slice[T]` fields, with pairwise compile-time disjointness checking at construction (`DL3002`) and per-field borrow tracking. An enum may have separate shared and exclusive variants. Constructing a shared variant from a read-only slice keeps that borrow shared, even when another variant requires exclusive access. A mutable view result (`MutSlice[T]`, `Option[MutSlice[T]]`, `Result[MutSlice[T], E]`) can be returned whenever the function has a unique `inout` (mutable-borrowed) parameter (even alongside read-only `Slice[T]` or scalar parameters). Locals and globals cannot back such a returned borrow. Replacing a view through borrowed storage, capturing an exclusive view or copying one after transfer is rejected. View structs and enums satisfy neither Send nor Sync.
- Matching an exclusive view in a named place borrows it for reading. A mutable slice payload then binds as a shared slice. Use `match inout data` on a mutable place to mutate a `MutSlice[T]` payload in place without moving the view, or `match move data` on an owned view to transfer the exclusive payload. A full-range slice such as `data[..]` reborrows the original storage. Moving the descriptor transfers its outstanding borrows. See [the transfer test](tests/pass/view_match.derp) and [the mutable match test](tests/pass/match_inout.derp).
- An unchecked raw conversion by itself cannot establish independence in inference. The trusted code remains responsible for the validity of raw storage.

```derp
fn after_marker(marker: Slice[u8], input: Slice[u8]) -> Option[Slice[u8]] {
    if marker.len() > input.len() { return None; }
    for i in 0usize..marker.len() {
        if input[i] != marker[i] { return None; }
    }
    return Some(input[marker.len()..]);
}
```

- `assert` and `assert_eq` accept an optional final string literal for the native trap message.
- A callable local binding, including a parameter or a captured pattern binding, takes precedence over implicit specialization of a same-named generic function. A non-callable parameter leaves the function available in call position. See [callback shadowing](tests/pass/generic_callback_shadow.derp).
- A scoped callback can borrow lexical locals. For example, `|x: i32| -> i32 { x + offset }` and `|x| x + offset` both capture `offset` by shared borrow. Callback parameter types supply omitted argument and result types.
- `scoped fn(T) -> R` permits shared captures. `inout scoped fn(T) -> R` also permits exclusive captures of locals the callback modifies. `sync scoped fn(T) -> R` is a first-class thread-safe scoped callback type whose shared captures and captured contextual handlers must satisfy `Sync` (used by `std.linux.thread.scoped`, `ThreadPool.scoped`, and user-defined parallel combinators in any module). A callback argument created at the call site releases its captures at the end of the enclosing expression. A local callback keeps its captures for its lexical scope.
- `move |x| ...` takes ownership of its captures. Moving a linear value into a closure makes it once-callable. A parameter of type `linear scoped fn(T) -> R` must be consumed by calling it or transferring ownership.
- Scoped callbacks cannot be returned or stored in aggregates or globals. A named function or capture-free closure can initialize a plain `fn(T) -> R` directly. A [global initializer](tests/pass/global_fn_pointers.derp) can also store a named function in a struct field or array element. A dynamic scoped callback is a pair consisting of a stack environment pointer and a typed call pointer.
- In `fn visit(f: scoped fn() -> () can(E)) can(E)`, the call site supplies the callback's effects. A pure callback therefore needs no caller capability. Passing an allocating callback requires `Alloc`.
- [Call-site defaults](tests/pass/caller_location.derp) are available on the final read-only parameter of a runtime function or method. With `site: fn() -> R = caller_location(factory)`, omitting the argument in a direct call supplies a capture-free function. Invoking it calls the declaration module’s non-generic factory with one read-only `Slice[u8]` literal containing the source path and one-based line as `file:line`. The factory returns `R`. Generic specialization preserves the lexical call site. Explicit arguments take precedence. Function values retain their full arity. No other function parameter defaults are supported.

- [Generic inference](tests/pass/generic_inference_scope.derp) uses the receiver’s nominal declaration for fields and method results, and the lexical module for free-function results. Imported aliases resolve to their defining modules. A substituted struct literal retains its type argument’s module. An explicit specialization in a compile-time expression resolves the generic declaration in the same scope as a runtime specialization. An unrelated concrete function with the same name cannot redirect it.
- A [repeated array](tests/pass/infer_shape.derp) supplies both the initializer type and the evaluated count for generic argument inference, including when the count is zero. An untyped empty literal `[]` supplies no element type.

  - Functions/methods taking a borrowed input parameter may return a `Slice[T]`, `MutSlice[T]`, or `@scoped_guard` projecting from that input; returning a view derived from a local variable or an `own` parameter is rejected (`DL2005`).
  - A [view returned through a subscript](tests/pass/subscript_return_view.derp) inherits the receiver's storage origin when every yield projects receiver-backed storage. An accessor can forward a nested projection such as `yield self.items.at[i]` when every yield at each level satisfies this rule. Computing the index from another input does not make that input a source of the view. A yield of accessor-local storage or a choice between elements of different borrowed inputs [prevents the return](tests/fail/subscript_return_view.derp) (`DL2005`).
  - Creating a slice or guard from a local owner `b` (e.g. `let s = b.as_slice();`) lexically borrow-locks `b` until the view is no longer live; mutating or moving `b` while `s` is live is rejected (`DL3002`).
- **Safe sub-slicing**: `s[lo..hi]`, `s[lo..]`, `s[..hi]`, and `s[..]` produce bounds-checked sub-slices on `Slice[T]`, `MutSlice[T]`, and `[T; N]` with zero `trust(RawPtr)`.
- **Local lexical borrow binding**: `let slot = inout pt.entries[i];` binds an exclusive borrow for the enclosing block. Access through the original place, any overlapping projection or a parent such as `pt` is forbidden. Disjoint fields remain available. Dynamic indices can overlap. A moved linear element must be replaced through its alias before every exit.
- A live shared borrow of a named field may span a direct private `inout` call when the compiler proves the call cannot mutate that field. For example, `let name = g.name[..]; advance(inout g); return name[0];` is valid when `advance` only updates `g.score`. The check follows direct private calls through named fields, including specialized methods and cleanup paths. A move, replacement or mutable alias charges the affected place. A borrow or write inside an array, tuple, union or enum payload covers its entire enclosing named field. A loan of `g.rows[0][..]` permits changes to `g.ticks` but excludes writes to every element of `g.rows`. A public or indirect callee, raw access, unresolved recursion or an exhausted analysis budget requires exclusive access to the passed place. Lexical loans, exclusive loans and argument overlap rules still apply. Miri keeps the shared loan active across a proven disjoint call and checks actual writes.
- **Call-site aliasing check**: In a single call `f(arg1, arg2, ...)`:
  - Two `inout` arguments MUST refer to disjoint roots (or provably disjoint struct fields `inout s.a, inout s.b`).
  - An `inout` argument MUST NOT overlap any other read-only or `move` argument in the same call.
  - Overlapping places like `copy_buf(inout buf, buf)` or `swap(inout a, inout a)` are rejected with `DL3002`.

---

## 4. Linear Typestate, `try`, `defer`, and `errdefer`

DerpL has **no implicit default `Drop`** and **no exceptions/unwinding**. Ordinary `linear struct` types must be consumed explicitly via `move`, `defer`, or `errdefer`; deterministic scope-exit cleanup is strictly opt-in via `@auto_dispose` (§4.3).

### 4.1 Control Flow & Explicit `return`
- A named function returning a value must use `return expr;` on all paths that return. A reachable end of its body is DL2003, even when the last expression has the declared type. Diverging paths need no return. A closure may yield its result from its tail expression.
- `let x = expr;` binds an immutable local; `var x = expr;` binds a mutable local.
- `if cond { ... } else { ... }`, `while cond { ... }`, `loop { ... }`, `for i in lo..hi { ... }`, `for x in slice_or_arr { ... }`, `for i, x in slice_or_arr { ... }` (borrows the collection during the loop), `break`, `continue`. Both control transfers require an enclosing loop within the same function or closure (`DL2002`). Range bounds have one integer type. `lo..hi` excludes the upper bound. `lo..=hi` includes it, even at the type maximum. A descending range is empty. See [endpoint tests](tests/pass/range_endpoints.derp).
- Non-copy elements require `for x in move array`. A slice cannot transfer its elements. For a linear array, each iteration must consume its item, including before `continue`. The tail remains owned by the iterator until exhaustion. An early `break`, `return` or error propagation that would abandon the tail is rejected. See [owned iteration](tests/pass/owned_array.derp).
- `if let Some(v) = expr { ... } else { ... }` evaluates the scrutinee once. `while let Event.Pair(a, b) = next() { ... }` evaluates it at each loop head. Bindings live in the matching branch and follow the usual linear ownership and cleanup rules.
- `let Ok(v) = expr else { return; };` binds the payload for the remainder of the enclosing block. A reachable exit from the fallback block is a type error (`DL2002`).
- `opt ?? fallback` unwraps `Some`. Only the `None` edge evaluates the fallback, which can produce a payload or exit via `return`, `break`, or `continue`. Chained operators associate to the right.
- `match expr { Pat => expr, ... }` is exhaustive (checked statically) and works as both expression and statement.

#### Progress of a `while` loop

```derp
fn advance_to_end(n: usize) -> usize {
    var lo = 0usize;
    let hi = n;
    while lo < hi invariant(lo <= hi && hi <= n) decreases(hi - lo) {
        let mid = lo + (hi - lo) / 2usize;
        lo = mid + 1usize;
    }
    return lo;
}
```

A struct may have one `invariant(predicate)` after its name and generic parameters.
For example, `struct Cursor invariant(self.pos <= self.end) { pos: usize, end: usize }`
relates two fields of each value. The predicate must be boolean. It can use
`self`, field projections, integer, character and boolean literals, casts,
boolean negation, binary operators and field lengths. A user-defined length
getter must be a pure read returning the field directly. Const parameters
are substituted before the predicate is checked.

A struct literal must establish its invariant. Direct writes to fields of a
local struct must preserve it. For direct struct parameters the predicate is
an implicit precondition, except for `out` storage. Direct struct results and
`inout` parameters must satisfy the predicate after cleanup on return.
These obligations use the normal MIR contract checks, including when a
literal initializes an `out` destination. This is a boundary check on the
record itself. It does not recursively validate arbitrary aggregates or
writes through foreign pointers. To validate a named record after extracting
it from a payload or external container, `invariant_holds(record)` evaluates
the declared predicate and returns a boolean. Neither branch is assumed.
A record without an invariant is rejected. For a result wrapped in `Option` or `Result`,
state the relation between the payload and the inputs with
`ensures(match result { ... })` to make it available to callers.

A range loop can use `for i in 0usize..n invariant(v.len() == i)`.
The initial state and each live back edge must satisfy the assertion.
An early error return has no back edge. For `Vec.push`, success increments
the old length by one and failure preserves it. A slice borrowed from the
vector has that length. Payload facts follow the selected tag through
`match` and `try`.

A `while` condition may be followed by boolean `invariant(...)` clauses and then one optional `decreases(...)`. The measure is a live unsigned local or by-value parameter, or a subtraction of two such names of the same type. Calls, constants, signed values, mutable aliases and `inout` parameters are invalid operands. Outside this header position `decreases` remains an ordinary identifier.

`derp verify` checks that the measure is defined on entry, even if the first condition is false. It compares the value before the condition with the value after cleanup on each reachable fallthrough or `continue` back to that header. The latter must be defined and strictly smaller. A zero measure permits exit. A `break`, a `return` or error propagation by `try` leaves no obligation to decrease on that exit. Each nested loop has its own measure. These obligations generate no runtime instructions. They establish progress between header visits and do not establish termination of calls in the loop.

### 4.2 Prefix `try`, explicit conversion, and `ensure`
- `try expr` evaluates `expr: Result[T, E]` (or `Option[T]` inside an `Option`-returning function):
  - `Ok(v)` and `Some(v)` yield `v`.
  - `Err(e)` and `None` propagate after running active cleanup in reverse declaration order.
- Plain propagation requires the same error type. Use `let n = try read() else |e| return Err(MapErr.FromSub(e));` to map the error before cleanup, or an expression-valued fallback `let n = try read() else |e| default_for(e);` yielding the `Ok` payload type. The binding is local to the failure path. For multi-arm recovery use `match`. The suffix `?` is a lexical error. `??` takes only an Option. An error binding introduced by `try ... else` has the same ownership obligations as an `Err` payload in a consuming match.
- `ensure(cond, err_expr);` requires a boolean condition and a function returning `Result`. Only the failing path evaluates the error and returns `Err(err_expr)`, including ordinary error cleanup.
- Discarding a copyable `Result` triggers DL2011 in a statement, a deferred expression, or a discarded tail in a unit body, branch, match arm or loop. In a discarded `if` or `match`, each branch is checked for an unhandled result at its producer. A trailing semicolon does not force the branches to share a type. An expression used as a value of type `()` must produce unit on every continuing branch. A discarded branch evaluates the selected expression once in its own type. Its value need not be stored in a unit destination. See [effect-only branches](tests/pass/return_cleanup.derp) and [discarded Result](tests/fail/discard_if_statement.derp). Use `match`, an explicit `let _ = expr;`, or `try` when the enclosing function can propagate the error. Linear obligations remain in force. See [cleanup tests](tests/pass/ffi_policy.derp) and [negative tests](tests/fail/try_error_type.derp).

### 4.3 `defer` and Typestate-Disarmed `errdefer`
- **`defer stmt;`**: executes `stmt` on *every* exit from the enclosing block (normal fallthrough, `return`, `try` error, `break`, `continue`).
  - If `defer` moves a linear variable `x`, `x` is reserved for that `defer` (`LiveDeferred`): `x` may still be borrowed (`in` / `inout`) inside the block, **cannot** be moved again on normal paths, and is guaranteed consumed on every block exit.
  - A deferred block sees the outer bindings visible at registration and its own local bindings, including pattern variables. In `if let Some(x) = move opt` and `match move opt`, the `Some` arm must consume a linear `x` on every path. The `None` arm has no payload to consume. See [cleanup tests](tests/pass/linear_option_defer.derp). A deferred block owns a lexical scope. Its nested cleanups run in reverse registration order before the next outer cleanup. Deferred expressions have the same consumption obligations as statements. See [nested cleanup](tests/pass/nested_defer.derp).
- **`errdefer stmt;`**: runs on a function or closure exit with `Err` or `None`. Evaluate the return value once. Its tag determines cleanup for a constructor, a local, a conditional, a forwarded call, a closure tail or a propagated failure. The presence of `out` does not change this rule. A recovered failure continues locally.
  - A call with a single direct linear move operand (including a moved receiver) registers that live local as its guard. A second such cleanup on the same local is an error. On each error exit, the compiler skips the call if the local has already been moved. This includes a failing consuming operation such as `try (move tx).commit()`. Replacing the local with a new owner makes it live again. This is decided statically, without a runtime flag.
  - Blocks and calls with multiple move operands run as a unit. They must be valid on each error exit. Use separate actions for independent resources. See [cleanup ordering and disarming](tests/pass/partial_inputs.derp).
  - **Soundness restrictions**:
    1. An `errdefer` inside a loop CANNOT consume a linear variable declared outside the loop (`DL3104`).
    2. Moving a linear variable on only one branch of an `if`/`match` while an `errdefer` is attached is rejected (`DL3103`).
    3. Every linear variable must be `Moved` (or `LiveDeferred`) on every exit path (`DL3101`).
- **Deterministic opt-in RAII (`@auto_dispose`)**: A `linear struct` with an infallible `fn dispose(own self) -> ()` may be annotated `@auto_dispose` (`DL2007` if non-linear or missing infallible `dispose`). Each new owner schedules cleanup, including an `own` parameter, a moved closure capture, a tuple or struct binding, a consuming pattern, a `try ... else` error binding or a moved array element. The destructor consumes its own receiver explicitly. It never schedules itself for that receiver. Owned parameters and captures join the body cleanup stack before local bindings. The destructor’s effects are required at entry and contribute to closure effect inference. Borrowed projections and guard probes never own cleanup. Owners of an `@auto_dispose` type automatically invoke `(move x).dispose()` on scope exit (normal fallthrough, `return`, `break`, `continue`, `try`) unless already moved, returned, or explicitly guarded by `defer`; the effect set of `dispose` propagates statically at the binding site and pending cleanups are visible in `derp inspect --state`. Ordinary `linear struct` types without `@auto_dispose` continue to require explicit consumption or `defer`/`errdefer`.

---

## 5. Static Capabilities (Effects & Scoped Privilege)

Capabilities are a compile-time bitset checked by subset inclusion (`callee_caps ⊆ caller_caps`). They have **zero runtime cost** and erase completely in C23.

### 5.1 Built-in Capability Set

**Architectural / Effect capabilities (CANNOT be discharged by `trust`):**
- `Alloc` — heap allocation / deallocation
- `Block` — sleeping, waiting, or context-switching I/O
- `IrqUnsafe` — operations forbidden inside interrupt handlers
- `Mmio` — hardware register / device memory access (`volatile_read` and `volatile_write` require both `can(Mmio)` and `can(RawPtr)`)
- `Panic` — explicit trap/abort (`panic(...)`). Absence of `Panic` does not exclude implicit traps such as failed bounds checks. Traps do not unwind. [no_trap](tools/no_trap.py) checks a conservative subset of freestanding leaf functions.
- `std.core.sync.IrqGuard.assume_masked` and `CpuPin.assume_pinned` require `Assume`. The platform must establish and preserve the hardware state before issuing the proof. Releasing a proof does not change hardware state.
- `IrqMasked` — interrupts are masked on the current CPU (satisfied by `can(IrqMasked)` or a live linear `@proof_cap(IrqMasked)` token such as `std.core.sync.IrqGuard`)
- `PinnedCpu` — execution is pinned to the current CPU (satisfied by `can(PinnedCpu)` or a live linear `@proof_cap(PinnedCpu)` token such as `std.core.sync.CpuPin`; required to access `@cpu_local` values)
- **`@proof_cap` & `!AcrossYield` rules**: `@proof_cap(...)` is permitted only on `linear struct` types and only for `IrqMasked` or `PinnedCpu` (`DL4002`). The capability is active only while the token is live (revoked immediately after `(move g).release()`, `DL4001`), and `IrqMasked` / `PinnedCpu` are `!AcrossYield`: calling any `can(Block)` function while holding either proof token or capability is rejected (`DL4003`).
- `LockLevel <= N` sets the highest ordered lock level a function may acquire, from 0 to 65535. Omitting the bound forbids ordered acquisition, including level zero. `N` may be a literal or a const parameter. A callback with `LockLevel < N` for a const parameter excludes the enclosing level and all higher levels. At zero this permits no ordered locks. The checker enforces the bound at direct, method and indirect calls and rejects conversions that erase a requirement (`DL4005`). Nested callback types are invariant. A bound cannot be supplied by `trust`.
- `std.core.sync.OrderedMutex[T, LEVEL]` keeps the inner spin mutex private. Its `with` and `try_with` take a scoped callback that borrows the payload with a strictly smaller budget. Each successful acquisition holds a linear guard until callback return, including error returns. A busy `try_with` returns `None` without invoking the callback. Each Linux thread entry starts with an independent budget through level 65535. Starting a thread does not increase the caller’s budget. Unranked primitives make no ordering guarantee. See [ordered acquisition tests](tests/pass/ordered_locks.derp).
- `OrderedMutex.try_leaf` performs one non-blocking attempt from any caller. Its scoped callback has no ordered acquisition budget. It cannot grant an unranked caller a nested blocking acquisition.
- `std.alloc.box.OrderedGlobalSlot[T, LEVEL]` owns one heap value behind an ordered mutex. Its `with` follows the same strict callback bound and `take` requires the slot level. `try_init` and `try_with` perform one non-blocking attempt with an unranked callback. The constructor runs only for an empty slot. `AccessError` distinguishes a busy lock, an empty slot, and allocation failure. See [ranked slot tests](tests/pass/ordered_slot.derp).

**Privilege / Unsafe capabilities (CAN be discharged by `trust(...)`):**
- `RawPtr` — dereferencing `*T`/`*mut T`, pointer arithmetic, casting integers to pointers
- `Asm` — inline assembly
- `Transmute` — bit-reinterpreting casts between types of equal size
- `Assume` — introducing a trusted logical premise via `assume(cond)`. A false assumption can make the generated code unreachable. `Transmute` does not grant this capability.
- `Ffi` — calling `@extern("C")` foreign functions

### 5.2 Syntax & Polymorphism
- Functions declare capabilities with trailing `can(...)`:
  ```derp
  fn write_reg(addr: usize, val: u32) can(Mmio) {
      trust(RawPtr) {
          volatile_write(addr as *mut u32, val);
      }
  }
  ```
- Attempting `trust(Alloc)` or `trust(Block)` is a compile error (`DL4002`): architectural effects can never be hidden.
- Single-row capability polymorphism for higher-order functions:
  ```derp
  fn apply[T, cap E](x: T, f: fn(T) -> T can(E)) -> T can(E) {
      return f(x);
  }
  ```
  `can(Mmio, E)` unions concrete capabilities with the row variable `E`.
- A method requirement such as `can(T.dispose)` projects the effects of the concrete method. `can(T.fields.dispose)` takes the union over the fields of the specialized struct. `is_linear::[T]()` reports whether the type carries a linear obligation. For an `Option[T]` that owns a linear value, the generated disposer consumes the payload of `Some`, and the projection includes its disposal effects. A missing infallible disposer remains a compile error. Nested projections propagate the required capabilities, contextual services and lock bounds. Projection describes the effects of ordinary checked calls. It grants no additional access to a private method. [Disposal tests](tests/pass/derive_dispose.derp) cover nested generic records and a contextual recorder.
- A pure `fn(T) -> U` can supply a `fn(T) -> U can(Alloc)` at a top-level value or argument position. Inside aggregates and pointers the full signature is invariant. Matching parameter modes, parameter and result types, capability set, contextual keys and lock level identify the same declared function pointer type across declarations. This also applies inside `Option`, `Result`, tuples and arrays.

### 5.3 Contextual effects

A [capture-free lambda](tests/pass/closure_context.derp) assigned to a plain `fn` receives the contextual handlers in the target signature's declaration order at each call. This includes handlers unused by the lambda. A `scoped fn` captures the handlers at creation.

An object-safe interface is a contextual key. A declaration such as `pub effect IngestQueue = Queue[Job];` introduces a distinct key for a closed interface type. The right side must name the interface directly. Built-in capability names are reserved. Two tags for the same specialization require separate bindings. Functions, function pointers and closures preserve this distinction. In `can(IngestQueue, AuditQueue)`, the expression `IngestQueue.push(move job)` selects only the first handler. See [cross-module dispatch](tests/pass/w2c_effect_keys.derp).

An interface or effect used as a receiver resolves in the lexical module of the call, including an import alias and calls in generic bodies. A nominal type outside that scope cannot replace a visible effect, even when it defines a static method with a matching signature. See [effect receiver scope](tests/pass/effect_static_collision.derp).

The expression `with Clock = clock { read_time() }` evaluates to its body value. A body may start with a generic call such as `RetryState::[1].new(policy)` even when the expression is the scrutinee of a match. The statement `with Clock = clock, Rng = inout rng;` binds the remainder of the enclosing block, including its tail expression. Each source is evaluated once in order. Later sources and handlers can use earlier bindings. A group cannot repeat a key. An inner binding shadows the outer one until scope exit. An interface with an exclusive receiver requires an exclusive binding. Loans last through cleanup. Each deferred action sees the bindings at registration, including on early exits through `try`, `return`, `break` and `continue`.

The caller supplies the interface method's declared capabilities. At binding, the provider supplies any extra contextual dependencies, ordered lock budget and private `Alloc`, `Ffi`, `Block`, `IrqUnsafe` or `Panic` requirements of its implementations. Bare `dyn` conversions cannot erase these requirements. CPU proofs, `Assume`, `RawPtr`, `Asm` and `Transmute` cannot be private. The checker follows contextual uses through calls and callbacks. An explicit tighter lock bound, IRQ restrictions, live CPU proofs, package policy and allocation profile still apply. A client with no ordered acquisition can forward a contextual operation whose lock budget is supplied by its provider.

`std.core.effect` supplies fallible `Clock` (`monotonic_ns() -> Result[u64, i32]`, `wall_time() -> Result[WallTime, i32]`), shared `Logger`, fallible exclusive `Rng` (`fill_bytes -> Result[(), i32]`) and `Queue[T]`. A failed push returns the item. A pop with no available item returns `None`. The fixed-capacity `RingQueue[T, N]` uses a spin lock, requires `Send` payloads and disposes remaining items when consumed. `NullLogger.count` is atomic. The Linux handlers include `BoundedChannel`, `StderrLogger` with an atomic first error, `SystemClock` and `SystemRng`; OS errors propagate explicitly through `Result` without aborting.

[`FixedClock.set_wall`](tests/pass/clock.derp) changes the wall reading independently of monotonic ticks. Advancing by a duration moves both readings. Suspending the wall clock or setting it back does not change monotonic deadlines.

### 5.4 Scoped transactions and workers

A transaction method can accept an `inout scoped fn(inout Tx) -> Result[(), DbError]` through a vtable. The callback may update caller-owned output and must leave the transaction borrowed. It cannot retain the guard or re-enter the exclusively borrowed key. `SqliteDb.transaction` and `PgConn.transaction` allow `Alloc`, `Ffi` and `Block` in the callback. After begin succeeds, the method calls the body once, commits on success and rolls back on error or a failed commit that leaves the transaction active. `SqliteErr.Finish` and `PgErr.RecoveryFailed` preserve both error codes when recovery fails.

`std.linux.thread.scoped(entry, body)` starts a worker and runs the body on the caller. `ThreadPool::[T, N].scoped(initial, limit, handler, body)` lends the body an exclusive `PoolView[T, N]`. Both bodies return `Result[(), i32]`. Workers may use shared inline closures with read-only, `Sync` handlers and recursively shareable dependencies. Worker entry has an independent lock budget through level 65535 and allows `Block`, `Alloc` and `Ffi`. Parent CPU proofs stay on the parent. Submitted jobs must be `Send`. Rejection returns ownership. The pool drains accepted jobs and waits for workers even on body error or partial startup. The pool view and borrowed worker environment cannot escape the scope. See [worker tests](tests/pass/w2c_workers.derp).

---

## 6. Operators, Arithmetic & Safety

### 6.1 Integer operations

The `as` operator accepts conversions among scalar numeric types and bool, a payload-free enum to an integer, and a raw pointer to another raw pointer or integer. An integer to pointer conversion requires `RawPtr`. Use `fn_addr(f) -> usize` for safe one-way code-address extraction of a concrete function without `RawPtr`; converting an integer or pointer back into a callable native function still requires `RawPtr`, and the caller must establish the address, signature, effects and ABI. Direct function signature changes, aggregate casts and casting a `Result` to its payload type are errors. An interface conversion requires a concrete implementing struct. Static-backed shared `Slice[T]` values of any element type `T` may be returned without borrowed parameters, and empty array literals `[]` infer their element type from expected `Slice[T]` contexts.

Use one integer type for both operands and an explicit `as` cast for conversions. A shift count may have any integer type. An unsuffixed integer literal takes its type from context and otherwise defaults to `i32`. The magnitude of a literal must fit in 64 bits and its value must fit its type. The minus in `-128i8` is part of the signed value. Negating a variable is an operation. Integer constant parameters retain their declared type after specialization. The same type and range checks apply to integer patterns in `match` and `if let`, including alternatives and nested payloads. An explicit suffix must match the scrutinee type.

Compile-time evaluation checks contextual integer literals before folding an operation, binding a local, assigning a value, passing an argument or returning a result. Reassignment preserves the integer type of a typed local. For example, on an ILP32 target `comptime { var x: usize = 0; x = 0xffffffff; x +% 1 }` evaluates to zero. Assigning `4294967296` to that local is an error. An explicit conversion such as `4294967296u64 as usize` takes the low 32 bits.

For a float-to-integer cast, verification checks that truncation toward
zero yields a value in the destination range. NaN and infinities fail this
obligation. Ordered comparisons and casts share the IEEE-754 bits of a
stored operand. Arithmetic intermediates that may depend on native
contraction remain unconstrained. Unsigned comparisons and overflow checks
can be proved from inclusive intervals and mandatory branch conditions.
For example, `x <= limit / y` establishes that `x * y` fits in the same
unsigned type. The division still requires a separate proof that `y != 0`.
If both operands fit in half the unsigned result width, their product
cannot wrap and is nonzero whenever both operands are nonzero.
After an array or slice access succeeds, its index is known to be in
bounds along that path for the same index and length values. The verifier
must prove the original check independently.
The verifier may discharge an obligation by proving its negation
unsatisfiable in a conservative integer abstraction. An inconclusive
abstraction falls back to exact bit-vector semantics, including wraparound.
Two sign-extended operands of widths m and n have a representable product
in a signed destination of at least m+n bits. This rule does not apply to
zero extension. Modular postconditions can project tuple elements and the
underlying value of a distinct type, and compare payload-free enum variants.

Execution in optimized native code, typed constants, and integer `comptime` expressions uses the low N bits of the result for an N-bit type (two's complement for signed values). Miri and `derp verify` enforce checked overflow on `a + b`, `a - b`, `a * b`, and signed `-a`, while `+%`, `-%`, and `*%` wrap modulo 2^N everywhere.

| Expression | Native / comptime overflow | Miri / Verification |
|---|---|---|
| `a + b`, `a - b`, `a * b`, signed `-a` | Reduced modulo 2^N | Trap in Miri / prove absence of overflow in `derp verify` |
| `a +% b`, `a -% b`, `a *% b` | Reduced modulo 2^N | Intentional wrap, no overflow obligation |
| `checked_add(a,b)`, `checked_sub(a,b)`, `checked_mul(a,b)` | `None` on overflow, otherwise `Some(value)` | Tag and payload |
| `saturating_add(a,b)`, `saturating_sub(a,b)`, `saturating_mul(a,b)` | Nearest endpoint of the type | Clamped value |

Integer division truncates toward zero. Remainder has the dividend's sign or is zero. Division and remainder trap for a zero divisor or signed MIN with divisor −1. A shift traps for a negative count or a count at least N, before narrowing the count. These failures reject a constant evaluation. Verification must prove their absence before eliding a runtime guard. Left shift discards high bits. Right shift sign-extends signed values and zero-fills unsigned values.

`wrapping_shl`, `wrapping_shr`, `rotate_left` and `rotate_right` take a `u32` count reduced modulo N. `trailing_zeros`, `leading_zeros` and `count_ones` return `u32`. The first two return N on zero. `bswap` reverses byte order at the operand width. Use `ptr_add(pointer, elements)` for a pointer offset in units of the pointee type. The resulting address must stay within the same allocation or one past its end.

### 6.2 System primitives

- Concurrency, Interior Mutability & Thread Safety:
  - Prelude `UnsafeCell[T]` (`.new(v)`, `.get() -> *mut T`, `.into_inner() -> T`) is the sole legal source of interior mutability; it is non-`Sync`, passed by `const T*` without `restrict`, and enables sound `in self` synchronization primitives (`std.core.sync.{SpinLock, Cell, SpinMutex, Mutex, IrqLock, RwLock}`).
  - Structural markers `Send`, `Sync`, `CpuLocal` with opt-out/proof attributes `@not_send`, `@not_sync`, `@cpu_local`, `@trusted_send`, `@trusted_sync` (a synchronized `UnsafeCell[T]` requires `T: Send`), `@trusted_sync_shared` (`Sync` only when `T: Send + Sync`, e.g. `RwLock[T]`), `@scoped_guard`, and `@proof_cap(IrqMasked|PinnedCpu)`. When a trusted owner contains raw pointers, all its type arguments must independently satisfy the requested marker. This applies even when the element is stored outside the owner, as in `LinearVec[T]`. All `static` items must be `Sync` (`DL4004`).
  - `std.core.sync64.AtomicCounter.checked_inc()` returns the previous value on a successful atomic increment. At the maximum it returns `None` and leaves storage unchanged. See [the boundary check](tests/std_tests.derp).
  - Atomics have affine storage. `AtomicU8`, `AtomicU16`, `AtomicU32`, `AtomicU64`, `AtomicUsize`, `AtomicBool`, and `AtomicPtr[T]` support `.new(value)`, `.load(order)`, `.store(value, order)`, `.swap(value, order)`, strong `.compare_exchange(expected, desired, success, failure)`, and weak `.compare_exchange_weak(expected, desired, success, failure)`. A successful exchange returns `Ok(previous)`. A failed comparison returns `Err(observed)` without modifying storage. Integer atomics also have `fetch_add`, `fetch_sub`, `fetch_or`, `fetch_and` and `fetch_xor`. Each takes an operand and order, returns the old value and computes the update modulo the width. `spin_loop_hint()` emits an architecture spin-wait hint (`pause` on x86_64, `yield` on AArch64). Structural equality and `assert_eq` cannot read atomics or `UnsafeCell` even inside aggregates or slices.
  - Orders must be named variants of `Ordering` or constants resolving to them. Loads accept Relaxed, Acquire and SeqCst. Stores accept Relaxed, Release and SeqCst. Read-modify-write operations accept all five orders. Failure accepts Relaxed for any success order, Acquire for Acquire, AcqRel or SeqCst success, and SeqCst for SeqCst success. `atomic_fence(order)` accepts all except Relaxed. Miri checks the observed schedule as described in [§6.3](#63-miri-execution).
  - Concurrent memory follows the C23 atomic model. Each atomic location has its own modification order. Relaxed access supplies atomicity alone. An acquire reading from a release or its release sequence synchronizes with that release. AcqRel combines the two directions. SeqCst participates in the single total order of sequentially consistent operations and fences. Conflicting accesses to the same storage, at least one a write and at least one non-atomic, must be ordered by happens-before. This applies across interrupt handlers, CPU cores, raw pointers and foreign calls. Initialize or relocate an atomic only with exclusive access. A CPU atomic fence alone supplies no device completion or cache maintenance guarantee. MMIO and DMA require the target's device barriers and cache protocol.
  - Top-level `static NAME: Type = init;` supports composite structs, atomics, and `UnsafeCell` (`@section(".name")` supported on functions and statics).
- Hardware Layout, Contracts & Lightweight Interfaces:
  - Compile-time layout assertions: `offset_of::[Struct, field]() -> usize` and `static_assert(cond [, "msg"]);` (item and statement, emitting C23 `_Static_assert`, `DL2008`). Calls in these assertions must reduce at compile time. [Nested assertions](tests/pass/comptime_nested_assert.derp) in a specialized `comptime fn` also evaluate predicates on its type arguments. A [static comptime method](tests/pass/comptime_static_method.derp) on a specialized receiver evaluates with that receiver’s type arguments. A [false result](tests/fail/static_assert_specialization.derp) fails during semantic checking. Calls to [runtime functions](tests/fail/static_assert_runtime_fn.derp), [ordinary methods](tests/fail/static_assert_runtime_call.derp) or [function values](tests/fail/static_assert_runtime_ptr.derp) are rejected with `DL2008`. Use `assert` for runtime checks.
  - `fn_arity::[F]()` returns the declared parameter count as `usize` for ordinary and scoped functions. Captured state and implicit capabilities occupy no argument slots. Other types return zero. Static assertions can use the length and emptiness of constant strings, arrays and reflected string attributes. Type lookup uses the lexical module of the declaration.
  - Contracts & verification: `requires(cond)`, `ensures(cond)` (with `result` and entry-snapshot `old(expr)` in scope; `old(...)` cannot reference `result`, quantifier variables, or snapshot a `MutSlice` directly), loop `invariant(cond)` / `decreases(measure)`, bounded quantifiers `forall i in lo..hi { body }` / `exists i in lo..hi { body }` (also supporting inclusive `..=`, where `lo` and `hi` share an integer type and `body` has type `bool`; `forall`/`exists` remain ordinary identifiers outside `<ident> in ...`), and `assume(cond)`. Contradictory `requires` clauses are rejected as `infeasible`, proofs relying on `assume` are reported as `conditional`, and `--verify-elide-checks` aborts elision if any condition fails, is infeasible, or is conditional on `assume`.
  - Bounded quantifiers are checked for runtime safety before their truth value can justify elision. The verifier checks the bounds first and checks the predicate for an arbitrary index in range, including the last index of an inclusive range. It repeats these checks at loop invariant entry and preservation. This supports nested pure predicates with acyclic control flow, scalar operations, indexing, `len` and `is_empty`. The verifier rejects predicates with unmodelled calls, writes to enclosing locals or non-local exits. Ordinary execution still evaluates quantifiers in order and short-circuits on the first decisive result.
  - Lightweight `interface Name[Args] { fn ...; }` with `impl Name[Args] for Type { ... }` (exact method signature verification, `DL2009`), static monomorphization `[T: Name[Args]]`, second-class `dyn Name[Args]` vtable fat-pointer views created via `x as dyn Name[Args]` uniformly for `struct`, `enum`, `distinct type`, and `bitfield` receivers (cannot be stored in structs/arrays or returned, `DL2005`), and owned linear heap trait objects `Box[dyn Name[Args]]` constructed via `box_dyn::[Name[Args]](val) -> Result[Box[dyn Name[Args]], MemErr] can(Alloc)` (storable in structs, `LinearVec`, `Option`, `Result`; consumed via `(move b).dispose() can(Alloc)`). The caller imports `std.core.storage` for the nominal error type. Context cannot replace `MemErr` with another error. A boxed linear value must have a unit-returning destructor requiring at most `Alloc`. Allocation failure consumes and disposes that value exactly once.
  - Const-generic arithmetic expressions: type-level array lengths and const-generic arguments evaluate compile-time integer expressions (`+`, `-`, `*`, `/`, `%`, `<<`, `>>`, `&`, `|`, `^`, parenthesized subexpressions, and module-level scalar `const` items) during monomorphization (e.g. `[T; N + 1]`, `Ring[T, N * 2]`). Bare integer constants in array lengths, repetition counts (`[value; COUNT]`) and constant argument slots resolve in their lexical module, including inside loops and [generic bodies specialized in another module](tests/pass/generic_visibility.derp). A caller's names cannot supply or override a template's repetition count. An unresolved or noninteger count is an error. An explicit zero count evaluates the seed once and creates an empty array. The C backend initializes its placeholder storage even when the element is a large aggregate. See [named dimensions](tests/pass/named_dimensions.derp).
  - Scoped return projections: functions/methods with a borrowed input parameter may return `Slice[T]`, `MutSlice[T]`, or `@scoped_guard` borrowing that input; local stack-backed or `own`-parameter-backed views remain rejected (`DL2005`).
  - Internal pointers may carry `restrict` when the access mode, other parameters and transitive effects permit it. Pointers to storage containing atomics or `UnsafeCell` omit that qualifier.
- Inline assembly (gated by `can(Asm)`):
  - `asm("template");` emits one volatile extended-assembly statement with memory and condition-code clobbers. Extended operands are supported via `asm("template", out("=r") dst, in("r") src, inout("+r") acc, clobber("memory"))` with `{0}`, `{1}` placeholders and optional register-width modifiers (`{0:w}`, `{0:x}`, `{0:b}`, `{0:h}`, `{0:k}`, `{0:q}`) remapped to GNU extended `__asm__ volatile`. Implicit fixed x86 register constraints (`a`, `b`, `c`, `d`, `S`, `D`, `A`) and named fixed-register constraints (`in("{reg}")`, `out("={reg}")`, `out("=&{reg}")`, `inout("+{reg}")`, lowered to C23 GNU local register variables for target ABIs such as AArch64 `hvc #0`/`smc #0` or x86_64 fixed-reg instructions) need not be referenced in the template; duplicate named registers in one `asm` statement are rejected (`DL2002`). `in("i")` accepts integer literals and compile-time integer `const` identifiers. Top-level `global_asm("...");` emits file-scope GNU `__asm__("...");` (for boot stubs, interrupt vector tables, and linker symbols). Use `@naked` for prologue-free entry points and `@abi("interrupt")` for freestanding x86_64 interrupt handlers. Miri models a subset of x86-64 instructions (§6.3). Verification records inline assembly as unknown. See [extended asm tests](tests/pass/asm_extended.derp).
- **Structural equality**: `==` and `!=` work on primitives, pointers, `distinct` types, `bitfield`s, enums, and POD structs without traits. No operator overloading. Mark a struct or enum with `@no_eq` to forbid both structural comparisons, including through enclosing aggregates, slices and distinct types. Pointer identity does not compare the pointee.
- **No truthiness**: `if` and `while` conditions must have type `bool`.

### 6.3 Miri execution

C string comparison stops at the first differing byte or NUL. For `strncmp`, the unsigned byte count is also an upper bound. On Linux LP64, aligned all-zero `PTHREAD_MUTEX_INITIALIZER` (40 bytes) and GLib `GMutex` (8 bytes) subobjects in static storage are recognized on first use. These object types are distinct even at the same address. A destroyed mutex requires explicit reinitialization.

Miri models `explicit_bzero(dst, n)` as a write of exactly `n` zero bytes to guest memory. It applies the same bounds, access and race checks as `memset` and marks the written bytes initialized. The call returns unit.

`derp miri` executes MIR. Each selected test starts with fresh interpreter state. Guest pointers carry a storage slot, a generation, a byte offset and read-only provenance. The interpreter checks lifetime, alignment, bounds, initialization, borrow conflicts and allocation ownership. Reusing the bytes of a dead allocation does not revive pointers to it. Published pointers prevent reuse of the same identity. The current representation has 20 slot bits, 11 generation bits and a 32-bit offset. Slots retire before generation wraparound. Exhaustion stops execution.

[SQLite progress callbacks](libs/sqlite/sqlite_tests.derp) run in the current guest thread during the SQLite VM operation. Each connection has one reusable callback slot. The callback receives the original guest address, cannot suspend and returns a nonzero integer to interrupt the operation. `SqliteDb.with_progress` removes the handler on return.

Guest threads share memory and have separate frames, error state and signal masks. A broken pipe returns `EPIPE` without delivering `SIGPIPE` to the interpreter. When the guest thread blocks `SIGPIPE`, it can consume the pending signal with a zero-timeout `sigtimedwait` and a null information pointer. By default the scheduler rotates through runnable threads at synchronization points, spin hints and blocking waits. A guest blocked in `poll` or `epoll_wait` yields at earlier timed condition waits and keeps its original I/O deadline on resumption. Vector clocks order creation, joins, locks, atomics and fences. Unordered conflicting accesses to shared storage report a race unless both are atomic accesses to the same complete object. A set of blocked guest threads with no possible wakeup reports deadlock. The scheduler has 64 thread slots including the initial thread. A new thread can reuse a joined slot once its parent has observed that join. Each reuse starts a new epoch. Each execution checks one schedule.

`derp miri --schedule-seed N` chooses among runnable threads and eligible waiters using a deterministic pseudorandom sequence. N is a decimal unsigned 64-bit integer, including zero. The sequence restarts for each test, so filtering other tests does not change it. Seeded runs also allow switches after lock acquisition and at MIR statement boundaries after accesses to published storage. A failed execution reports its seed. Reproduction requires the same build, input and external events. Different seeds may select the same schedule. Sampling does not exhaust possible interleavings or simulate weak hardware memory ordering. Native concurrency tests remain necessary.

Hosted execution uses real files, sockets, child processes and selected shared libraries. Descriptor and handle translation, guest buffers and callbacks are checked at the boundary. External effects can persist and depend on host time, randomness, services and devices. Only run trusted programs. The interpreter cannot check the internals of native libraries, the kernel, drivers or a process after successful `exec`. For example, `PwLoop.raw_ptr()` borrows the underlying PipeWire loop. Remove registered event sources before destroying the owning loop.

The x86-64 model supports selected register moves, additions, increments, spin hints, fences and CPU queries. It uses host CPUID data, logical ticks for timestamp reads, an aligned virtual stack pointer and user-mode flags for the supported flags read. Timing, privileged execution, DMA and driver behavior require separate native or guest tests. Unrecognized assembly, external calls and external statics fail execution.

### Test entries

An unparameterized `@test` declaration is a concrete standalone function with no arguments, no unbound services, and a return type of `()` or `Result[(), E]` with a non-linear error. Test entries may request ordinary capabilities. A test succeeds on normal unit return or `Ok(())`. A returned `Err` fails and reports the error type and scalar or variant details. The harness never follows pointers in diagnostic values. Inside an `@test`, `test_skip("requires DERP_TEST_PG"); return;` records a skipped test. Supply a string literal of 1–1024 bytes without NUL. The caller still returns normally, so deferred cleanup runs. An error, trap, leak or abnormal exit takes precedence over a requested skip.

Use `--exact NAME` to select one whole name or `--filter TEXT` for substring matching. Both output modes run each native test in a fresh child process with `DERP_TEST_NAME` set. Native test binaries accept `-j N` / `--jobs N` / `--case-jobs N` (up to 64 concurrent case workers), `--timeout-ms N` (per-case deadline killing the case's process group), and `-- <args...>` (forwarding arguments to `std.linux.args`). On Linux an unjoined direct child or a live descendant at teardown fails the test. The supervisor reaps already exited detached grandchildren without charging them to the test. Miri creates new guest memory for each test. A trap cannot suppress later results. The native and Miri JSON records use `status: "skip"` with the reason in `error` for skipped cases. A summary includes `skipped` only when nonzero. An all-skipped run has no passes and exits successfully. A selection containing no tests at all fails unless listing.

An `@test` (or parameterized `@case` test) may carry `@expect_trap` or `@expect_trap("substring")`. The test passes only if it aborts with a DerpL runtime trap whose diagnostic contains the optional substring (1–1024 non-NUL bytes), or skips cleanly via `test_skip` before trapping. Normal return, `Err` return without trapping, message mismatch, timeouts, leaked children, and non-trap signals such as `SIGSEGV` fail the case. `@expect_trap` without `@test` is rejected with `DL2002`; duplicate attributes or invalid arguments are rejected with `DL1003`. Both native execution and `derp miri --test` enforce this contract.

A parameterized function carries `@test` and one or more `@case` attributes. Each case becomes a private zero-argument entry with the usual test contract. The first argument is a nonempty label containing only ASCII letters, digits and underscores. Each parameter requires one positional scalar or string literal. The compiler checks the resulting call and rejects duplicate entry names.

Named entries use `function__label`. The compiler rejects duplicate runnable names across modules. Each generated entry runs independently with the same isolation, cleanup and reporting rules as an ordinary test.

A test plan in `tests.toml` selects named jobs and may declare `[artifacts.<name>]` prerequisites (`needs = [...]`) and `[fixtures.<name>]` managed background services (`fixtures = [...]`). A plan run emits schema 1 `job` records and one final `summary`. A passing test job requires successful process completion, a nonempty inventory, distinct names and an exact count of passing and skipped cases. A suite may declare two engines, in which case both must agree on case names, order and skip reasons. See [Testing DerpL projects](TESTING.md) for selection rules, artifacts, fixtures, event fields, hosted fixtures and replay.

Plan listings execute no jobs. `--list` follows normal suite selection. `--list-all` also admits manual suites. A JSON listing emits one `job` per selected suite, with `manual` and a nullable `test_entry`. Native and Miri entries carry their compiler `flags` and a `custom_context` bit for a prefix or environment override. A negative compilation job identifies its `compile_fail` input. Listings omit commands, prefixes and environment values.

`derp test` and `derp miri --test` fail if no tests are selected. Listing with `--list` may return an empty inventory. A diagnostic expected by a negative fixture must match the failing execution. A successful test, an unrelated failure or missing output cannot satisfy it.

---

## 7. Modules, C23 Interop, Package Policy & Standard Library

### 7.1 Modules & C23 Interop
- `derp bindgen` attaches `can(RawPtr)` to public C imports with a raw pointer parameter, including callbacks represented by raw addresses. A generated opaque-handle wrapper encapsulates the pointer inside its handle. Any separate raw pointer parameter still requires `RawPtr`. Byte-slice wrappers retain `Ffi` unless the C declaration explicitly promises `derp_borrowed_bytes`.
- A [local or explicitly imported function](tests/pass/generic_visibility.derp) takes precedence over an unrelated generic function of the same name. The expected return type does not change this binding.
- File-based modules: `import mem.paging;` or `import mem.paging.{PageTable, Pte};`.
- A [constant or static](tests/pass/constant_scope.derp) is available by its local name or the name introduced by an import. Importing a constant under an alias leaves its original name free for a local enum. Loading a module through another declaration does not bring its other public constants into scope.
- `pub` marks public items and struct fields; items and struct fields are module-private by default.
- `@extern("C") fn c_func(x: u32) -> u32;` and C variadics `@extern("C") fn snprintf(buf: *mut u8, n: usize, fmt: *u8, ...) -> i32;` declare foreign C symbols (calling requires `can(Ffi)`; variadic arguments must be C-ABI-compatible, `DL2002`).
- `@extern("C") opaque type WlDisplay;` declares a nominally distinct incomplete C type usable only behind pointers (`*WlDisplay`, `*mut WlDisplay`); taking `size_of`, instantiating by value, or dereferencing is rejected (`DL2002`).
- `@extern("C") static sym: T;` binds an external C global symbol (access requires `can(Ffi)`).
- `@export("C") fn my_entry(x: u32) -> u32 { ... }` and `@export("C") static SYM: T = ...;` emit unmangled C ABI symbols with external linkage (also emitted as `extern` declarations by `derp emit-h`).
- `@used` emits `__attribute__((used))` (preserving linker-section entries such as boot headers or test tables) and `@weak` emits `__attribute__((weak))` with non-static linkage.
- `@repr(u8)`, `@repr(u16)`, `@repr(i32)`, `@repr(u32)`, and `@repr(u64)` on `enum` declarations control the exact integer representation and discriminant size (both in C23 and `emit-rust-ffi`), defaulting to `u32` when omitted.
- `@abi("c")` selects the native C calling convention. On `i686-linux-gnu` this is cdecl. Use `@abi("stdcall")` for fixed-arity functions with callee stack cleanup. Other targets and variadic stdcall declarations are rejected with DL1003. C headers preserve stdcall. Native function pointers and `emit-rust-ffi` cannot represent stdcall exports. `@abi("sysv64")` and `@abi("win64")` require an explicit x86_64 target. Invalid or repeated conventions are errors (DL1003).
- [Callback signatures](tests/pass/callback_signature_cycle.derp) may refer to a record containing the callback. A prototype needs only the declared type name. A stored field requires the complete representation, including the underlying type of a transparent wrapper. The same ordering applies to [vtable methods](tests/pass/vtable_callbacks.derp). Callback and transparent typedefs precede any vtable that uses them.
- A concrete function value retains its parameter modes, result type and effects until an explicit cast. On x86_64 and AArch64 its code address fits in a pointer and can be obtained with a RawPtr cast. Variadic functions and explicit x86 conventions cannot be bound to a native function pointer. Binding a C void function requires a target with a native void return ABI and compatible parameter modes.
- Dynamic method calls and effect handlers preserve read-mode storage identity, including through captured outer handlers. The slot signature, each implementation and its caller use the same native argument layout. Array and mutable slice arguments adapt to the declared slice type before dispatch.
- Native callbacks pass read-mode structures, tuples, arrays, linear values and storage with interior mutability by constant pointer. On `i686-linux-gnu`, native functions and callbacks returning unit use C void, including both `fn(usize)` and `fn(usize) -> ()`. This avoids the hidden result pointer and stack cleanup of i386 record returns. Other targets return native unit as a one-byte record. Stored unit values and unit arguments occupy one byte on all targets. Foreign exports and imports pass read-mode values by value except for interior-mutable storage, and return unit as C void. An incompatible foreign function cannot be used directly as a native callback. A callback pointer must designate executable code of the specified signature for every invocation. Borrowed parameters and scoped callback environments expire at return. A foreign API retaining addresses across a call needs an explicit owner and must finish all accesses before release.
- All profiles use declaration order, natural field alignment, and trailing padding to the enclosing alignment. Empty structs occupy one byte. `@align(N)` requires a power of two up to 2²⁹ and raises the minimum alignment, including for generic instances. `@packed` forces byte placement and excludes explicit alignment and inline atomic or UnsafeCell storage. `@offset(N)` on a C representation must meet field alignment and start at or beyond the preceding field's end. Atomic size and alignment both equal the scalar width in bytes. Booleans admit 0 and 1. Tagged unions use a 32-bit discriminant followed by a naturally aligned union. Only declared discriminants and initialized fields of the selected variant may be read. Padding carries no value.
- For a [large optional return](tests/pass/large_option_return.derp), a direct internal call may write into caller-provided result storage. Only the discriminant needs initialization for `None`. The inactive payload has no readable value. Function pointers and foreign signatures keep their declared return ABI.
- Freestanding compilation disables the red zone for the whole translation unit, including generated helpers. AArch64 uses only general registers and requires strict alignment. External code linked into the image must respect the same stack contract.
- The x86-64, AArch64 and RV64 freestanding profiles use little-endian LP64 ELF, 64-bit code pointers, a 16-byte aligned stack at call boundaries and lock-free atomic bool, 32-bit and 64-bit integers. `x86_64-unknown-none-elf` uses the kernel code model and baseline x86-64 SSE2 with MMX/AVX disabled (`--no-sse` or `[build].no_sse = true` adds `-mno-sse -mno-sse2 -msoft-float` for early-boot / kernel-mode code). `aarch64-unknown-none-elf` uses ARMv8-A, small code model, strict alignment and inline atomics. `riscv64-unknown-none-elf` uses RV64GC (`-march=rv64gc -mabi=lp64d -mcmodel=medany`). An unsupported explicit freestanding triple fails with DL1003. An omitted target uses native compilation. `[build]` also supports `cflags`, `ldflags`, `linker_script`, and `asm_sources` (`.S` assembly sources compiled and linked/archived alongside DerpL modules).
- `thumbv7em-none-eabihf` requires `--freestanding` and selects little-endian ARMv7E-M, Thumb-2, Cortex-M4, FPv4-SP-D16 and the hard-float AAPCS32 calling convention. Data and code pointers, `usize`, `isize` and `AtomicUsize` occupy four bytes. A slice occupies eight. A 64-bit scalar has eight-byte alignment. The stack must be eight-byte aligned at public interfaces. Code addresses retain the Thumb bit. The board must enable the FPU before entering compiled code that uses it. Atomic operations on `AtomicU64` fail with DL2002. Boolean, 8-, 16- and 32-bit and pointer atomics are lock-free.
- `i686-linux-gnu` selects hosted little-endian ELF32 with four-byte pointers, `usize` and `isize`. Slices occupy eight bytes. Ordinary 64-bit integers and doubles have four-byte alignment. `AtomicU64` remains eight-byte aligned. See [the i686 ABI checks](TESTING.md#i686-linux).
- ILP32 uses the selected word size for literals, patterns, type limits, layout, constant evaluation, shifts and byte swapping. Object sizes must fit a positive `isize`. The current interpreter and verifier use 64-bit addresses. The driver rejects `miri`, `verify` and `--verify-elide-checks` on ILP32. It also rejects `run` and `test` on freestanding ILP32. See [the embedded checks](TESTING.md#cortex-m4f).
- The board or kernel linking the freestanding object supplies `memcpy`, `memmove`, `memset` as required and `void derp_trap(const uint8_t *message, size_t length)`. ARM objects may additionally use EABI memory helpers. Trap bytes have static storage. Length excludes the trailing zero and includes any embedded zeros. The handler must terminate. If it returns, execution stops at a hardware trap. No stack unwinding or deferred cleanup occurs.

For `emit-rust-ffi`, an unannotated `i32` remains a number. `inout` remains initialized mutable input regardless of its name. Use one of the following declarations on a concrete C export.

- `@ffi_status(0)` maps zero to success and other status codes to `Err(code)`.
- `@ffi_out(0)` additionally promises that the final `inout` parameter is fully initialized on success. The caller supplies zeroed storage. The callee must accept it and must not retain its address. This is a trusted ABI contract. Atomic and opaque outputs do not get an owned result wrapper.
- `@ffi_bytes(i)` identifies a zero-based consecutive byte pointer and usize pair, borrowed synchronously for this call. Mutability follows the pointer. Raw pairs without this annotation remain raw. There is no inferred callback lifetime.

The Rust binding for `Option[T]` is a `#[repr(C, u32)]` enum with `Some(T) = 0` and `None = 1`. Its tag and aligned payload match the C layout. A safe input requires a safe payload, including through arrays and nested structs. Zero-initialized storage denotes `Some`, so the payload must also accept zeroes for a safe `@ffi_out` wrapper.

Run [the ABI checks](tests/ffi/ffi_host_tests.derp) for Rust 2024 consumer tests and freestanding builds on both LP64 targets.

Compile-time target queries (`target_arch()`, `target_os()`, `is_freestanding()`) resolve from the compiler's active `TargetInfo` inside `comptime if`, pruning dead platform branches before type checking and keying build caches and lockfiles by target.

### 7.2 Workspaces & Package Policy (`derp.toml`)
Multi-package repositories may declare a `[workspace]` table with `members = [...]` and optional `default_member`. Member manifests may inherit shared dependencies with `{ workspace = true }`. Package loading traverses dependencies via cycle-checked DFS with no fixed dependency count limit.

A package manifest may declare a `[test]` table (`import_dirs`, `c_sources`, `cflags`, `ldflags`, `libs`, `lib_dirs`, `pkg_config`). Its settings apply in test mode, including `derp test`, explicit `--test` and test graph inspection. Ordinary builds and runs ignore these settings. Unknown or invalid keys in `[test]` fail with `DL1003`.

`import_dirs` is an ordered array of nonempty directory strings, empty by default. Relative paths resolve against the declaring manifest's directory. DerpL module lookup searches these roots like additional `-I` directories after all explicit `-I` arguments. They have no effect on C header lookup.

Policy applies to the entry file and loaded sources below the canonical package directory, excluding the standard library tree. It covers generic declarations before specialization.
```toml
[policy]
forbid_caps = ["RawPtr", "Asm"]
allow_caps = ["Alloc", "Mmio"]
allow_imports = ["std.*", "my_pkg.*"]
warn_large_copy_bytes = 128
```
- `forbid_caps` / `allow_caps`: rejects disallowed capabilities in `can(...)` or `trust(...)` (`DL4006`).
- `max_trust_per_file`, `max_extern_per_file` and `max_discarded_results_per_file` set per-file budgets. Zero forbids the construct. Omission leaves it unrestricted. Package policy checks include uninstantiated generic declarations.
- `allow_imports`: restricts module `import` targets to matching exact or `prefix.*` patterns (`DL2010`).
- `warn_large_copy_bytes`: emits a `DL5003` warning for MIR copies exceeding the configured byte threshold using the selected target layout. Zero disables it.

`check`, `build`, `run` and native `test` use `target/derp_cache` by default. `DERP_TARGET_DIR` replaces the `target` root. An explicit `--target-dir DIR` selects the exact cache directory and takes precedence. `clean` removes the selected cache. A native cache hit reuses the compiled artifact. Test selection and execution still happen on each invocation. The compiler rebuilds when it cannot identify all native inputs.

Native builds can reuse a successful binary after resolving the module graph and checking the target profile. Reuse depends on resolved source paths and contents, embedded data, compiler identity, code generation options and native dependencies. The cache resolves `-lname` and `-l:filename` from `[build].ldflags` through the same library search as `[build].libs`. Clang resolves transitive headers from the same include preamble used for compilation. Requests for policy checks, verification, trap inspection, header output or change-based test selection still perform the required analysis. With `--stats`, an early hit reports `native_cache` and skips specialization, type checking, MIR and C emission.

An unchanged `build --modular` can reuse the linked artifact. On a graph miss, the compiler still reuses matching objects and reports unit hits with `--stats`. Native `test` can split large cacheable hosted sanitizer builds into translation units automatically. `--single-unit` keeps a single translation unit and `--modular` requests splitting even for small suites. Both modes select tests at execution time.

When a modular release link automatically selects both ThinLTO and LLD on Linux, LLD can reuse backend results in `thinlto/` under the selected cache directory. It prunes on each link to a target of 1 GiB and 4096 files. Explicit linker, LTO or ThinLTO cache options suppress this automatic cache, as do embedded files whose contents are read by the assembler. `clean` removes this subdirectory with the rest of the selected cache. Unit hits in `--stats` count compiler objects only.

With `check --modular --stats`, a graph miss reports signature slots, validated candidate hits and local type lookup hits separately from MIR bodies and hits. A signature hit avoids an interner search. A body hit skips dataflow analysis after lowering. Neither changes the required checks or the JSON diagnostic stream. Stats go to stderr.

### 7.3 Standard Library Modules

`std.alloc.str.append_utf8_lossy` appends a complete byte sequence to a `StrBuf`. Valid UTF-8 bytes, including an initial BOM, are preserved. Each maximal ill-formed subpart, including a truncated final scalar, produces one U+FFFD as in [UTF-8 decode without BOM](https://encoding.spec.whatwg.org/#utf-8-decode-without-bom). Check `StrBuf.check_failed()` for allocation errors.

[`std.alloc.unicode_normalization`](docs/sdk/selected_modules.md#unicode-normalization) implements NFC, NFD, NFKC and NFKD over Unicode 17.0.0 code points. Each call appends an independently normalized sequence and preserves the existing prefix on allocation failure.
The [layer manifest](std/core/layers.derp) defines allowed imports. The compiler checks canonical module paths across the loaded graph before reusing cached analysis. The CLI and LSP find the SDK through `DERP_STD_DIR` or the compiler installation prefix. Direct native tests and project test plans export the resolved standard library path as `DERP_STD_DIR` to test processes. An explicit `--std-dir` takes precedence.

| Namespace | Purpose | May also import |
|---|---|---|
| `std.core` | Portable code with fixed storage | none |
| `std.kernel` | Low-level device and address contracts | core |
| `std.alloc` | Allocation, dynamic storage and formatting | core |
| `std.codec` | Encoders, decoders and document models | core, alloc |
| `std.protocol` | Transport-independent request and URL logic | core, alloc, codec |
| `std.linux` | Linux descriptors, sockets, processes, threads and time | core, alloc |

The web-platform decoder `std.codec.base64.forgiving_base64_decode` follows [WHATWG Infra](https://infra.spec.whatwg.org/#forgiving-base64-decode). It accepts omitted padding and nonzero discarded bits, skips ASCII whitespace, and appends the decoded bytes only on success. The RFC 4648 decoder `base64_decode` continues to require canonical padding and zero discarded bits.

`--freestanding` excludes the entire Linux tree. `--no-alloc` excludes the allocation tree and all explicit Alloc effect sites in the graph including generic declarations and trust blocks. The latter rule always applies inside core and kernel. Native code and foreign calls require a separate check of the final linked image. AluminOS builds subsystem objects with both flags. The full freestanding system images can use heap storage. `std.core.json.JsonScanner` scans borrowed input with a fixed stack. `JsonEvent.Number` lends the exact number token, including sign, fractional zeros and exponent. Convert it explicitly with `parse_i64`, `parse_u64` or `parse_f64` when needed. The scanner and DOM share the number grammar and validate Unicode escape pairs. The scanner checks UTF-8 and leaves escape sequences in borrowed strings. Call `validate_utf8()` to check the complete input once instead of checking each string. After `ObjectStart`, `next_key()` returns a borrowed key or consumes the closing brace and returns `None`. Read the corresponding value with `field_string()`, `field_u64()`, `next_event()` or `skip_value()`. The unsigned reader accepts only decimal integer tokens in range, with no sign, fraction, exponent or extra leading zero. Consume the enclosing container and check for `Eof` to validate the entire document. Keys and string values borrow the input without quotes. When `string_escaped()` is true, `std.codec.json_dom.json_unescape` decodes the token into a reusable `StrBuf`, clearing it on failure. Copy any text that must outlive its source. The [early boot test](tests/pass/early_boot.derp) exercises parsing, fixed storage, a default generator and formatted output under this profile.

After successful `validate_utf8()` and immediately after `ObjectStart`, `try_record::[T]()` can consume a complete object with fields in declaration order. Use a struct with public fields of type `u64`, `JsonSpan` (unescaped string, half-open byte offsets into the input excluding quotes), or `JsonIgnored` (any validated JSON value). A successful read consumes the closing brace. A miss returns `None` with the scanner unchanged. A miss alone says nothing about validity. Continue with `next_key()` to handle alternate field order, escaped names, escaped span values, other whitespace layouts, or additional fields. The [scanner tests](tests/pass/json_ergonomics.derp) exercise both paths.

For [ECMAScript strings](https://tc39.es/ecma262/#sec-ecmascript-language-types-string-type), `std.codec.json_dom.JsonDoc.parse_wtf8` and `NdjsonDecoder.new_wtf8` accept isolated UTF-16 escape sequences in keys and values ([RFC 8259 §8.2](https://www.rfc-editor.org/rfc/rfc8259#section-8.2)). The input must still be valid UTF-8. Within these documents, escaped pairs decode to a scalar and isolated units use WTF-8. Serialization escapes isolated units as `\uXXXX`. `JsonWriter.field_wtf8` accepts a WTF-8 key and string value, using the same escape rules as `elem_wtf8`. Ordinary JSON readers reject unpaired escapes.

#### Linux Credentials & Secret Handling (`std.linux.secret`)

The Linux credential API lives in `std.linux.secret` because erasure calls `explicit_bzero`. The linear `SecretBuf` owns its backing storage and provides no formatter or JSON encoder. Its sole consuming destructor clears the live bytes. `AuthToken` is a distinct wrapper around a private-field verifier, constructed only for nonempty input. `JsonDoc.with_sensitive` preallocates its decoded string arena, borrows the document for one callback, and invokes the supplied eraser on both success and parse failure. The input buffer remains the caller's responsibility.

#### Modular SDK & Subsystem Specifications

Detailed standard library and official package contracts live in modular documents under `docs/sdk/`:

| Document | Scope |
|---|---|
| [`docs/sdk/service_composition.md`](docs/sdk/service_composition.md) | Layers, scopes, fibers, supervision, concurrency primitives, schedules, retries, STM, caching, queues, and stream/sink composition |
| [`docs/sdk/ai_rpc_telemetry.md`](docs/sdk/ai_rpc_telemetry.md) | AI providers, tool execution, structured output, embeddings, RPC groups/transports, and OpenTelemetry export |
| [`docs/sdk/sql_and_workflows.md`](docs/sdk/sql_and_workflows.md) | Database resource lifetimes, composable SQL services, persistent queues, and durable workflows |
| [`docs/sdk/http_and_streaming.md`](docs/sdk/http_and_streaming.md) | Byte streams and completion, socket addresses/datagrams, HTTP/1.1 framing, streaming bodies, TLS, and WebSockets |
| [`docs/sdk/selected_modules.md`](docs/sdk/selected_modules.md) | Storage/allocator contracts, explicit destruction, ordered collections, declarative CLI commands, typed config, finite-state models/faults, time/events/processes, SDK package contracts, Rune/Unicode, and selected `std.*` modules |

### 7.4 CLI Driver & Compiler Flags

Core commands: `derp [check|fix|guide|inspect|verify|build|run|test|fmt|bindgen|lsp|clean|emit-c|emit-h|emit-rust-ffi|dump-mir|miri]`.

| Flag / Invocation | Scope | Semantics |
|---|---|---|
| `derp --help`, `derp -h`, `derp <cmd> --help` | All commands | Prints usage, subcommands, and flag summary (exits 0) |
| `--lto=thin` | `build`, `run`, `test` | Explicitly enables ThinLTO (`-flto=thin`); split ThinLTO is also enabled automatically on `--release` builds when `ld.lld` is available and no `-flto`/`-fno-lto` flag is passed |
| `--alloc-prefix <prefix>` | `build`, `emit-c`, `--obj`, `--lib` | Prefixes emitted/linked allocator C symbol names to prevent symbol collisions when embedding DerpL objects into foreign C, kernel, or firmware images |
| `--forbid-traps` | `build`, `check`, `verify` | Fails compilation if any reachable lowered function retains an unelided runtime trap (bounds, overflow, division, or explicit `panic`) |
| `--report-traps` | `build`, `check`, `verify` | Emits a per-function report of retained runtime trap sites after optimization and verification check elision |
| `--freestanding`, `--no-alloc`, `--no-sse` | `check`, `build`, `verify` | Freestanding profile (no Linux tree, disables red zone), allocation-free enforcement (`DL4007`), and x86_64 soft-float/no-SSE codegen |
| `--target <triple>` | `check`, `build`, `emit-c` | Selects target triple (`x86_64-unknown-none-elf`, `aarch64-unknown-none-elf`, `riscv64-unknown-none-elf`, `thumbv7em-none-eabihf`, `i686-linux-gnu`, or host) |
| `--release`, `--sanitize`, `-g` / `--debug` | `build`, `run`, `test` | Optimized release build, ASan/UBSan/LSan instrumentation, or DWARF debug info |
| `--obj`, `--lib`, `--emit-c`, `--emit-h` | `build` | Emit object file, static library archive, C23 source, or C header alongside build |
| `--verify-elide-checks`, `--no-verify-cache`, `--dump-smt <dir>` | `verify`, `build` | Strip proven bounds/overflow checks (aborted on any failed/infeasible/conditional proof), bypass the disk cache, or dump exact SMT-LIB queries for each condition |
| `--modular`, `--single-unit` | `check`, `build`, native `test` | Incremental modular checking or selection of split versus single-unit C23 compilation |
| `--locked`, `--write-lock` | `check`, `build` | Offline lockfile enforcement or generation |
| `--json`, `--target-dir <dir>`, `--std-dir <dir>` | All commands | Machine-readable schema 1 JSON output, explicit build cache root, and standard library path override |

---

## 8. Diagnostic Codes

`derp guide` lists built-in topics. `derp guide DL2001` explains visibility and import spelling. Private members have a declaration site when the requested spelling matches. For a private field, the diagnostic names the enclosing type and links to the field's declaration line, including for generic types. Suggestions for an absent symbol use public declarations and known module paths. Ambiguous close spellings produce no proposed import. Direct calls and function values obey the same visibility checks. A concrete generic function is keyed by its defining module as well as its arguments.

`DL2002` distinguishes required fields and defaults in incomplete literals. The diagnostic can show simple literal defaults of visible fields. Private field names and values are omitted. `DL2008` identifies the operation that prevents compile-time evaluation. For a live shared field borrow, `DL3002` can name the field and suggest reducing the `inout` argument. `DL4001` can suggest bounded storage or I/O into a caller-provided buffer when the caller has the required capabilities. Machine fixes never introduce `RawPtr`, `Asm`, `Transmute` or `Assume` to resolve these errors.

`derp guide api QUERY` searches checked public SDK declarations by qualified name, method or words. This includes types, constants, derive generators and callable operations. Qualify an ambiguous name with its module, for example `std.linux.cli.Command`. The `api` keyword disambiguates a query from a built-in topic. The filters are `--profile hosted|freestanding|no-alloc`, `--allow LIST`, `--resource TYPE`, `--mode in|inout|own`, `--result TYPE`, `--lock-level N` and `--limit N` (ten results by default). Filters on effects, resources, modes, results or locks select callable operations only. An empty capability list requires no effects. An explicit `--allow` budget excludes unresolved projections and propagated generic effects. With `--lock-level` alone, a declared lock bound can be matched independently of a propagated callback effect. `--json` returns the query and ranked results with imports, signatures, source versions and, for callable operations, effects and matching parameters. The cache is keyed by compiler, indexer, manifests and SDK sources under `DERP_TARGET_DIR` or the user's cache directory. Lookup checks declarations without running examples. The full SDK index additionally records checked uses.

`derp check --json <entry>` emits one JSON object per diagnostic on stdout. Uniform `--json` schema 1 output is supported across `check`, `verify`, `test`, `miri`, `build`, and `dump-mir`. Schema 1 diagnostic fields are `schema`, `severity`, `code`, `file`, `line`, `column`, `message` (with optional `state_hint` on `DL300x`/`DL310x` and `counterexample` on failed `verify` conditions). Source coordinates use one-based byte positions. Unknown positions are null. A successful check with no warnings emits no records. Tool invocation and dependency preparation can fail outside semantic analysis, so always check the exit code. The LSP advertises UTF-16 with zero-based positions and echoes the document version on open and change notifications when available.

Linux filenames and command arguments use a JSON string when valid UTF-8. Otherwise `file`, `caller_file`, related file entries and individual `recheck` arguments use an object containing `display` (lossy text) and `hex` (the complete lowercase hexadecimal byte sequence). Decode `hex` for filesystem operations and replay. The display text may identify more than one path. See [CLI replay tests](tests/cli_contract_tests.derp).

CLI diagnostics and inspection records label byte positions with `encoding` equal to `utf-8` and `base` equal to 1. A loaded source has a `source_version` of `sha256:` followed by the lowercase digest of the parsed bytes. An optional `edits` array refers to that file and that version (emitted for machine-applicable fixes including `DL4001`, `DL3004`, `DL2011`, and `DL3101`). Each suggested replacement carries a half-open range, `original` and `replacement`. Reject stale versions or different original bytes. Use `derp fix [--dry-run] [--json]` to apply verified edits atomically and run the `recheck` argument vector from the same directory and SDK environment without shell interpolation. Suggestions never introduce trust, Assume or a discarded Result. `derp fmt` supports `--stdin`, `--check`, `--write`, and multi-file/directory formatting.

`derp inspect <entry> --line 3 --column 5` uses one-based lines and UTF-16 columns. It follows the selected token through specialization and MIR lowering. Function calls and methods report the resolved signature and declaration file, effects, parameter modes, result properties and any recorded expansion origins. The returned signature may contain a specialized name. A request at a plain binding or local use can return `kind` equal to `local` or `parameter`, with `type`, `mode`, `linear`, `non_copy`, `mutable`, `contains_view` and `must_consume`. A borrowed linear parameter is non-copyable and does not transfer cleanup to the callee. For an owned binding, `must_consume` describes its obligation at initialization. This is not a statement about whether it has already been moved at the cursor.

`derp inspect <entry> --public` emits one JSON record per public source declaration in the entry and its loaded dependencies. Use `file`, `owner`, `name`, `line` and the signature to distinguish declarations and subscript modes. The `result_type` names the declared result and `error_type` identifies the error payload of Result. `--calls` follows resolved edges from every test in the loaded module graph and other entry module functions. It follows references to closures, concrete function values and method addresses carried by concrete interface tables. A referenced callback may never execute. An indirect dispatch alone cannot identify its receiver. A static method identifies its declared receiver type. Named bindings record the referenced type through pointer, slice, array and Option wrappers. Each record identifies a public use by `operation` (call, dispatch, subscript, construct, constant, function_value, binding, type_argument, derive, effect, layout, comptime, interface, receiver, vtable or vtable_drop). The selected root and its line appear in `entry` and `entry_line`. Imported roots also carry their declaration path and digest in `entry_file` and `entry_version`. A test root takes priority. The `test` field indicates static reachability from a test and `direct` means the root contains this use. The caller file and `caller_version` follow inlined subscript bodies back to their own declarations. The record's file, version and declaration line identify the callee template. The caller file and line identify the use.

`derp inspect <entry> --state --line N --column M` takes the same UTF-16 input coordinates at the first token of a statement. Each reachable lowered instance produces one point before that statement, including its half-open byte range and function. Empty points mean no reachable match. Bindings include shadowed names marked invisible, local IDs, modes, types, current dataflow state and outstanding obligations. A live owned linear value remains an obligation until consumed, including by pending cleanup. Cleanups appear in execution order with error-only actions marked. A single-owner rollback identifies the local in `owner` and disappears from the pending list once the owner transfers. Loans identify aliases, places, owners where local, exclusivity, lexical scope, origin and a reachable last use where applicable. Effects include live proof capabilities. The query is error-tolerant: when MIR dataflow reports errors, the response sets `"has_errors": true` and `"error_count": N` while still emitting the lowered state points.

Use `python3 tools/sdk_index.py --query target/sdk-index.json --find "slice prefix" --profile no-alloc` to find operations by words in their module, signature and documentation. Use `--suggest draft.derp` in place of `--find` to see SDK candidates sharing a free function name with a local declaration, even before its body is complete. Compare the returned signature, effects and examples before replacing a helper. Run `python3 tools/sdk_index.py --compare-installed ~/.derp/packages` to compare each current package version with the checkout. It compares Derp sources and resolved manifests, prints per-package differences and exits nonzero on any mismatch.

Run `python3 tools/sdk_index.py` to generate schema 7 at `target/sdk-index.json`. The index records module hashes, checked profiles, package manifests, dependencies, declared effects, owned parameter transfers and up to five distinct checked use sites per symbol. All indexed file names, including effect paths and instantiation origins, are relative to the SDK root. Examples identify the use in `file`, the declaration of the root in `entry_file` and the executable suite in `suite_file`. Query results include `example_versions` for all three files. The index groups `linkage` counts by callables and other declarations. Each example names a release suite in `matrix_check`. The matrix requires a passing test entry for each public declaration. A type argument can be inferred and a binding can arise from a pattern. These links do not establish runtime branch coverage. Index generation executes the specification samples under sanitizers. Query with `--query INDEX`, `--resource TYPE`, `--mode in|inout|own`, `--result TYPE`, `--profile hosted|freestanding|no-alloc` and `--allow EFFECTS`. Use `--lock-level N` to enforce an ordered lock budget. Unknown generic levels are excluded when filtering. An explicit effect list without a lock level permits no ordered acquisition. Inspection publishes `lock_bound` as null, a concrete maximum, or a const parameter and strictness. Repeated generic arguments must agree between the resource and result. A parameter whose entire type is a generic variable matches a resource only when the requested result also binds that variable. An explicit effect list excludes unresolved projections and propagated effects, including when a lock level is supplied. With only a lock level, a function that propagates generic effects must have a matching declared lock bound. An empty list requires no declared effects. A candidate still requires checking generic bounds, lifetimes and remaining arguments at the call site. A transferred item may return inside an error such as `Unstored[T]`.

`generic_parameters` preserves type bounds, permission to accept linear types, constant types and erased effect parameters. `member_uses` lists direct accesses on a type parameter or a formal parameter of that type, including conditional paths before expansion. It describes source expressions and may include shadowed names. It does not infer a complete interface through local variables or reflected fields. `specializations` lists concrete argument lists checked in this invocation. An empty list supplies no evidence for a particular substitution. Generic declarations omit unresolved ownership facts.

For a view, `borrows` lists direct MIR borrow operations on named locals and `local_origins` lists possible named local storage sources across reachable assignments. Neither list includes every static or external source. For nominal types, `methods` lists visible concrete methods, including static functions. Field names, builtins and uninstantiated parameters may return null. A token in a template that resolves to different locals or callees in multiple specializations returns null. The LSP uses the same lookup for hover and definition. Definition navigation targets the declaration line.

For functions with MIR, `direct_calls` lists individual direct calls. `effect_paths` is a breadth-first tree through direct calls to functions with declared effects, including implicit FFI at extern declarations. Parent 0 denotes the inspected function. Other parent IDs are one-based indices in the array. Each edge reports a call line in its parent, a declaration file and line, a signature and effects. Each callee occurs once. The limit is 64 entries, with an explicit `effect_paths_truncated` flag. These edges indicate possible routes, not guaranteed runtime execution or effect propagation through trust blocks.

Each entry in `related` can identify a declaration, an active borrow, a reflected field, a derive site or a specialization request (`role` equal to `declaration`, `borrow`, `field`, `derive` or `instantiation`). The first request for a shared specialization is retained. The LSP presents these sites in `relatedInformation`. For imported templates, it can anchor the error at the requesting document and link to the definition. The `inspect` output can include `origins` for generated functions and their call paths.

Source ranges are half-open. Semantic diagnostics can include `end_line` and `end_column` in the same one-based byte coordinates as the start. In particular a type compatibility error reports the mismatched `expected` and `actual` types as strings, including for a nested payload or tuple element. The LSP reports these types under `data` and translates both endpoints to UTF-16, including an imported template's definition in related locations. For a conflict with a live borrow, the primary range identifies the access. The related roles `borrow` and `last_use` identify the origin and a use keeping that loan live on a reachable path. A loop may put the use before the conflict in source order. A lexical lock is governed by scope and can omit the use. Diagnostics for proof obligations identify the missing capability or the active proof restricting a blocking call. Synthetic nodes and some MIR errors have only a line. Diagnostics can include related declarations and suggestions. Check for field presence before applying edits. `verify --json` emits separate condition and coverage records. An assumption is a premise. For a verified body with `requires`, an `entry` record checks joint feasibility at body entry before any body assumptions. Only `satisfiable` permits verification to proceed. An `infeasible` or `unknown` entry fails verification and prevents check elision. A satisfiable entry witnesses a model of the encoded preconditions and does not count as a proved condition. When a proof uses a context containing explicit `assume`, verification also checks the condition without enforcing those assumptions. If the second query cannot prove it, the condition is `conditional`. Conditional verification can succeed, but these results do not count as proved and disable check elision for the compilation. An unknown or skipped body has no complete proof.

Identify a concrete declaration by `file`, `owner` (empty for free functions), `function` and `declaration_line`. The owner includes the specialization, for example `Pair__64`. A `call` record with `status = direct` gives the callee file, owner and name (`label`). A direct edge alone provides no proof of its target. The verifier reports indirect calls even in skipped modules. Modular postconditions can transfer facts from exhaustive two-arm matches over Option and Result, including nested boolean matches. Unsupported expressions supply no assumption to the caller.

`tools/proof_coverage.py MANIFEST --out REPORT` enforces freestanding, allocation-free proof sets. Each TOML `[[proof]]` names an entry relative to the manifest, a module relative to that entry, and an owner. Each `require.METHOD.conditions` maps operation labels to minimum proved counts. The gate rejects a missing specialization, empty coverage, failed conditions, unknown calls, assumptions other than budgeted runtime preconditions, unbudgeted raw writes and calls outside the group unless listed explicitly under `boundary`. It includes the coverage of those boundary calls for review. Additional repository tooling includes `tools/coverage.py` (LLVM source-mapped line/region coverage), `tools/query_project.py` (project symbol index and impacted-test selection), `bench/run_ab.py` (A/B benchmark runner), and `tests/matrix.py --sdk-only` (standalone SDK verification matrix).


| Range | Subsystem | Emitted Codes |
|---|---|---|
| `DL1000–DL1999` | Lexer, Parser & Driver | `DL1001` unexpected character/token or invalid literal/suffix, `DL1002` unterminated string/char/block-comment literal, `DL1003` invalid attribute / `@case` / `@expect_trap` / ABI / target triple / `[build]` or `[test]` key, `DL1005` compiler internal storage or inspection allocation failure, `DL1006` failed to read input source file |
| `DL2000–DL2999` | Resolution & Types | `DL2001` undefined symbol / private field access, `DL2002` type mismatch / opaque by-value / invalid union or literal / invalid `@test` signature, `DL2003` missing explicit return, `DL2004` non-exhaustive match, `DL2005` second-class view (`Slice`, `dyn Interface`, `@view`, `@scoped_guard`) escape or forbidden `@borrow_from`, `DL2006` invalid generic or const-generic argument, `DL2007` invalid layout / bitfield range / `@auto_dispose` / overlapping or misaligned `@offset`, `DL2008` failed `static_assert` / `compile_error` / comptime evaluation or specialization limit, `DL2009` unsatisfied interface / signature mismatch / non-scalar `@export("C") const`, `DL2010` import disallowed by `[policy].allow_imports`, `DL2011` discarded `Result`, `DL2012` read-only pointer supplied for writable storage, `DL2013` incompatible pointer element types, `DL2014` duplicate declaration |
| `DL3000–DL3999` | Borrow & Linear | `DL3001` use after move, `DL3002` aliasing violation (`inout` overlap / lexical borrow lock), `DL3003` mutating immutable binding / invalid non-copy array repeat, `DL3004` missing call-site `inout`/`move`, `DL3005` view analysis exceeds memory limit (split function), `DL3101` unconsumed linear value, `DL3102` double-move / overwrite live linear value, `DL3103` inconsistent branch linearity, `DL3104` loop-crossing `errdefer` linear capture, `DL3105` linear type passed to non-linear `[T]` |
| `DL4000–DL4999` | Capabilities & Concurrency | `DL4001` missing capability in caller / released proof token, `DL4002` cannot `trust(...)` or `@proof_cap(...)` architectural capability / invalid struct invariant, `DL4003` forbidden capability in `@irq_handler` or `!AcrossYield` (`Block` under `IrqMasked`/`PinnedCpu`), `DL4004` non-`Sync` type in `static` / `Send` or `Sync` bound violation, `DL4005` lock-ordering (`LockLevel`) violation, `DL4006` capability or budget disallowed by `[policy]`, `DL4007` SDK layer or `--no-alloc` / `--freestanding` profile violation |
| `DL5000–DL5999` | Verification, ABI & Budgets | `DL5001` Z3 formal verification failed (with counterexample when available), `DL5002` invalid C ABI export / `@ffi_status` / `@ffi_out` / `@ffi_bytes` contract / contextual effect on extern or export C function, `DL5003` large value copy warning exceeding `[policy].warn_large_copy_bytes`, `DL5004` static stack frame exceeds `@max_stack(N)` budget |
