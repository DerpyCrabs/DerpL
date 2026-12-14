# DerpL Language Specification (v0.26)

DerpL is a statically typed, zero-GC systems language targeting ISO C23 (`-ffreestanding` and hosted environments). It is designed for OS kernels, drivers, and AI-assisted systems engineering: one unambiguous grammar, zero hidden control flow, zero trait solver, and compile-time enforcement of memory, linearity, and architectural capabilities.

---

## 1. Core Principles

1. **No traits, no proc-macros, no `'a` lifetimes, no implicit `Drop`, no unwinding.**
2. **Explicit local reasoning**: mutations (`inout x`), ownership transfers (`move x`), early exits (`try`, `return`), and privilege boundaries (`trust(...)`) are visible at the call site.
3. **Checked effects**. Direct operations require the corresponding capabilities. A signature with an empty effect set still permits calls to trusted adapters and implicit runtime checks. It does not imply determinism, freedom from I/O or absence of traps.
4. **Deterministic hardware representation**: integer widths are explicit, narrowing casts are explicit, bitfields lower to shift/mask operations on fixed-width integers (never C bitfields).

---

## 2. Lexical Structure & Types

### 2.1 Primitives
- Signed integers: `i8`, `i16`, `i32`, `i64`, `isize`
- Unsigned integers: `u8`, `u16`, `u32`, `u64`, `usize`
- Floating point: `f32`, `f64`
- Other scalars: `bool`, `()` (unit)
- Tuples: `(A, B)` / `(A, B, C)` with `.0`/`.1` indexing, `let (a, b) = expr;` destructuring (supports linear elements), and structural `==`. Flat tuple patterns match copyable tuples without views. Each position accepts a binding, wildcard, or integer or boolean literal alternatives. A binding cannot be shared across alternatives. An unguarded arm covering every position is required for exhaustiveness. The scrutinee is evaluated once. Use `let` destructuring to move linear components.
- Raw pointers (dereferencing requires `can(RawPtr)`): `*T` (const pointer), `*mut T` (mutable pointer)
- Fixed-size owned arrays: `[T; N]` where `N` is a compile-time `usize` constant
- Second-class views (storage rules in §3.3): `Slice[T]`, `MutSlice[T]`, `dyn Interface`, and `@scoped_guard` linear structs
- Function pointers: `fn(Params...) -> Ret` or `fn(Params...) -> Ret can(Caps...)` (including `LockLevel <= N`)
- Built-in generic sum types (in core prelude):
  - `Option[linear T]`: `Some(T) | None`
  - `Result[linear T, E]`: `Ok(T) | Err(E)`

### 2.2 Literals & Identifiers
- Decimal (`42`, `1_000_000`), hex (`0x1000`), binary (`0b1010_0101`), optional type suffix (`4096u64`, `0usize`).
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

In an expression, introduce explicit type and constant arguments with `::[...]`. This applies to functions and function values (`read::[u32]`), methods (`x.map::[u8](f)`), generic receivers (`Ring::[u8, 8].new()`), literals (`Pair::[u32] { left: a, right: b }`) and intrinsics (`size_of::[T]()`). A plain bracket following a value is always an index, slice or subscript. Capitalization is irrelevant. Effect parameters are inferred from the callback. Type positions, declarations and destructuring patterns use `Pair[T]`. Generic type and const parameters work uniformly across `struct`, `enum`, `interface`, and `distinct type` declarations (e.g., `enum Boxed[T]`, `interface Queue[T]`, `distinct type Id[Tag] = u64;`). Enum variants accept arbitrary payload arity (`0..N`). See [specialization examples](tests/pass/specialize.derp).

Untagged C unions are declared with `@repr(C) union Name { field: T, ... }` over Copy, C-ABI-compatible fields (linear fields are rejected with `DL2002`). Writing a field is safe; reading a union member requires `can(Transmute)`. Struct fields may declare compile-time defaults (`pad: f32 = 4.0f32`, `tag: Option[Slice[u8]] = None`); struct literals omit defaulted fields only when explicitly opting in with trailing `..default`.

Each module has separate namespaces for types, functions and values declared with `const` or `static`. A method belongs to its receiver type. Subscripts distinguish shared and writable access. Repeating a name within one namespace is an error (`DL2014`), including when one declaration is external. Diagnostics identify both declarations.

Type and integer arguments are distinct. A type in a const slot (or an integer in a type slot) produces `DL2006`. Function and method calls can infer type and const arguments from known argument types. For example, a parameter `items: [T; N]` matched against `[u8; 3]` supplies both `u8` and `3`. A parameter `live: Registry[N]` matched against `Registry[2]` supplies `2`. When the compiler cannot recover the shape before specialization, use explicit arguments.

Attributes use `@name` or `@name(args)`:
- `@repr(C)`, `@repr(transparent)` (nominal wrapper with identical C ABI to its sole storage field or distinct underlying type), `@packed`, `@align(N)`, and per-field `@offset(N)` (on `@repr(C)` structs; non-overlapping and aligned, `DL2007`)
- `@extern("C")` (foreign C function, variadic `...` function, `static`, or `opaque type`; accessing/calling requires `can(Ffi)`)
- `@export("C")` (export symbol with unmangled C ABI)
- `@abi("c" | "sysv64" | "win64" | "interrupt")` (function calling convention; `"interrupt"` is supported on freestanding `x86_64` interrupt entry points)
- `@naked` (suppresses compiler prologue/epilogue for freestanding assembly entry points)
- `@max_stack(N)` (enforces a compile-time maximum static stack frame of `N` bytes via LLVM `.stack_sizes` during `derp build`, failing with `DL5004` if exceeded)
- `@derive(std.core.default.Default, std.core.bytes.Pod, std.codec.json.Json, std.codec.schema.Schema, std.core.fmt.Debug)` (compile-time AST derives; `@json(rename = "...")` customizes serialized JSON field keys)
- `@test` (host unit test function: `fn name() -> Result[(), TestErr]` or `fn name()`)
- `@irq_handler` (entry point forbidding `Alloc`, `Block`, `IrqUnsafe`)
- `@scoped_guard` (on `linear struct`: marks a lock guard as a second-class view tied to its borrowed lock; cannot escape local scope or be stored in structs/arrays, `DL2005`)
- `@trusted_sync_shared` (on generic containers like `RwLock[T]`: `Sync` only when `T: Send + Sync`, unlike `@trusted_sync` which requires `T: Send`)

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
  - `Json` generates `fn to_json(self, inout out: StrBuf) -> Result[(), MemErr] can(Alloc)` and `fn from_json(input: Slice[u8]) -> Result[T, JsonErr] can(Alloc)`. Field names support `@json(rename = "...")`. Decoding rolls back partially initialized owned buffers on error.
  - A `pub comptime impl[T] Name` declares a generator. Its functions are specialized on each type requesting `@derive(Name)`. Within a generator, `comptime for f in fields_of::[T]()` visits fields in declaration order. Expansion can use field type, name, offset and attributes to produce typed expressions and initializers. Unsupported shapes may issue `comptime compile_error("message")`. See [MMIO](std/kernel/mmio.derp), [JSON](std/codec/json.derp) and [reflection tests](tests/pass/attribute_reflection.derp).
- **Subscripts** implement projections such as `v.at[i]`. A read accessor declares `subscript at(self, i: usize) -> T` and uses `yield place`. A mutable accessor declares `subscript at(inout self, i: usize) -> inout T` and uses `yield inout place`. A lexical binding such as `let slot = inout v.at[i];` holds the access until scope exit, when the remainder of the accessor runs. Moving a linear payload requires restoring the slot. See [subscript tests](tests/pass/subscripts.derp).
- `bitfield Name(U)` automatically provides:
  - `Name.zero() -> Name`, `Name.from_raw(raw: U) -> Name`, `val.raw() -> U`
  - For each field `f`: `val.f() -> bool | U` and `val.set_f(v)` (on `inout self`) / `val.with_f(v) -> Name` (pure copy-update).

---

## 3. Ownership, Kind Lattice & Second-Class Borrows

### 3.1 Copy and consumption

| Kind | Implicit copy | Must consume | Examples |
|---|---|---|---|
| Copy | yes | no | Scalar integers, function and raw pointers, shared slices, records of copyable fields |
| Affine | no | no | Atomics, UnsafeCell with a non-linear payload, MutSlice, exclusive view records and mutable scoped callbacks |
| Linear | no | yes | Explicit linear resources, once-callable closures and aggregates owning linear resources |

Structs, enums, tuples, arrays, distinct types, Option and Result inherit the most restrictive kind of their payloads. The compiler propagates the obligation to consume through named types regardless of declaration order. Use `linear struct` to impose that obligation even when no field carries it. The two properties describe owned transfers. Access through a borrow remains subject to its mode. In particular, a MutSlice carries exclusive access for the duration of a reborrow. Storing that access in a nominal view makes the view affine. Copying an independent scalar out of a view carries no borrow.

Matching a non-copy place reads its tag by borrowing the place. Copyable payloads can be bound by value. A mutable slice payload yields a shared slice. A linear, atomic or interior-mutable payload without views remains a read-only projection of the original storage. Atomic operations on that projection affect the original. The projection cannot be moved out and keeps the owner borrowed through its last use. Write `match inout place` (or `if let Pat = inout place`, `while let Pat = inout place`, `let Pat = inout place else { ... };`) to borrow a mutable place exclusively and bind every payload (including copyable, linear, and `MutSlice[T]` payloads) as a mutable NLL projection of the original storage; guard expressions observe pattern bindings read-only, linear payloads moved out of a mutable projection must be replaced before scope exit (`DL3101`), and the enclosing place remains locked through each bound projection's last use (`DL3002`). Write `match move value` to take ownership of the payload. Matching a fresh return value consumes it directly. Owned non-copy matches cannot move payloads out inside guards. Patterns support arbitrary nesting across enums, tuples, integer/boolean literals, wildcards, and OR-patterns whose alternatives bind the same set of names with compatible types. Exhaustiveness uses constructor-matrix checking and reports concrete missing-case witnesses (`DL2004`). A variant pattern must name the correct enum and account for each payload. An owned linear payload always needs a binding, including on an error path. Conditional patterns must account for the values discarded by an unmatched alternative.

A struct literal must initialize every non-defaulted field exactly once (omitting fields with declared defaults requires explicit trailing `..default`). Missing or repeated fields and literals naming an enum are rejected with DL2002. A private field cannot be omitted to bypass its constructor. Struct destructuring requires the declared nominal type of the initializer. Each field can occur at most once. A linear struct pattern must list every field. Tuple destructuring requires the same arity as its initializer. A wildcard can discard a non-linear field.

Constructor inputs are evaluated in source order. Once a linear input has been materialized, a subsequent input cannot leave the constructor or call unfinished through a return, propagation, break or continue (DL3101). Bind resources and register an explicit `errdefer` before subsequent fallible operations. A named argument passed by move to an owned parameter transfers at the call. A linear temporary cannot be used just as a read argument, method receiver or projection base and then abandoned. The C backend can construct aggregate inputs directly in the unpublished return place within one basic block. The language makes no promise of a fixed frame size or a stable address during construction.

A reflected initializer may use `comptime for f in fields_of::[T]() { f: expression, errdefer release(move f.value); }` as the entire field list. This expands to named, typed initializers followed by ordinary error-only cleanups. Each cleanup becomes active after its field succeeds. Errors run active cleanups in reverse order. Successful completion moves the staged bindings into the record. Normal exits still require consumption. In a statement, `comptime for f in fields_of::[T](move record)` expands to destructuring followed by one body per field in declaration order. `comptime for v in variants_of::[T](move choice)` expands to an exhaustive match with one active body, exposing `v.arity`, `v.payload_type[i]`, and `v.value[i]` (with `0 <= i < v.arity`) for arbitrary-arity enum variants. These forms preserve visibility, effect and ownership checks. See [rollback tests](tests/pass/partial_inputs.derp) and [nested decoding](tests/pass/json_owned_fields.derp).

Array repetition evaluates the initializer once. For counts other than one it accepts copyable elements, empty `None`, and fresh affine storage from a constructor or call containing no views or linear resources. Repeating an existing atomic, exclusive view or live linear resource is an error (DL3003).

Linear values have additional obligations.

   - **Must be moved/consumed exactly once on every control-flow path.**
   - Cannot be silently overwritten (`x = new_val` on a live linear `var x` is an error) or dropped at scope exit.
   - **Elimination (destructuring)**: a `linear struct` is consumed by unpacking all of its fields: `let PhysFrame { addr } = move frame;` (or `let PhysFrame { addr: a } = move frame;`, or `let Marker {} = move g;` for a visible empty type). Each unpacked field becomes a new local binding; `Copy` fields may be discarded (or bound to `_`), while any nested `Linear` field remains linear and must itself be consumed.
   - Generic parameter `[T]` defaults to non-linear (`Copy | Affine`). Generic parameter `[linear T]` accepts *any* kind (`Copy | Affine | Linear`) and enforces that the generic body never silently drops or copies `T`.

### 3.2 Parameter Passing Modes
Functions declare one of four modes per parameter:

| Mode | Declaration | Call site | Semantics |
|---|---|---|---|
| Read-only borrow (default) | `x: T` | `f(x)` | Immutable view for the duration of the call |
| Exclusive mutable borrow | `inout x: T` | `f(inout x)` | Exclusive mutable place for the duration of the call |
| Owned transfer | `own x: T` | `f(move x)` (required for linear variables, implicit for affine transfers and optional for Copy) | Transfers ownership into callee |
| Destination initialization | `out dst: T` | `f(out x)` | Callee receives uninitialized `T*`, must initialize `dst` (including nested field/index projections) on every normal exit and clean up any initialized linear pieces on `Result.Err`, lowering directly in-place in C23 (with placement-return optimization for large aggregates and `Result[T, E]`) without stack-allocating an output-sized temporary |

### 3.3 Second-Class Lexical Borrows & Aliasing Rules
- Borrows are **modes, not first-class storable types**. `struct Bad { p: inout u64 }` is a syntax error.
- `Slice[T]`, `MutSlice[T]`, `dyn Interface`, and `@scoped_guard` linear structs are **second-class views**: permitted as function parameters and local bindings, restricted in stored fields and return values (`DL2005`).
- A struct or enum marked `@view` may group shared slices, nested read views and copyable metadata. It is local to the borrow, cannot be sent to a task, stored in a global or embedded in an ordinary record. A non-FFI function may return a read view directly or via Option, Result, tuple or array when at most one borrowed source is possible. Literal text needs no input. The compiler can infer one source for shared slice results of direct functions and methods, including projections of records and arrays. It also infers sources of nominal read views returned from shared slice inputs. A view of a resource can depend on its owner even when it stores only a numeric handle. Other slices need only survive the call. The analysis follows direct calls, including recursion, and propagates through read views, Option, Result, tuples and arrays. A result independent of the inputs imposes no continuing borrow. Branches returning views of different parameters are rejected (DL2005), even when a particular caller passes the same slice twice. Use an owned result, a range, or a scoped callback for this case. An indirect function pointer conservatively retains all potential sources.
- An exclusive `@view` struct may contain multiple `MutSlice[T]` or mixed `MutSlice[T]`/`Slice[T]` fields, with pairwise compile-time disjointness checking at construction (`DL3002`) and per-field borrow tracking. An enum may have separate shared and exclusive variants. A mutable view result (`MutSlice[T]`, `Option[MutSlice[T]]`, `Result[MutSlice[T], E]`) can be returned whenever the function has a unique `inout` (mutable-borrowed) parameter (even alongside read-only `Slice[T]` or scalar parameters). Locals and globals cannot back such a returned borrow. Replacing a view through borrowed storage, capturing an exclusive view or copying one after transfer is rejected. View structs and enums satisfy neither Send nor Sync.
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
- A scoped callback can borrow lexical locals. For example, `|x: i32| -> i32 { x + offset }` and `|x| x + offset` both capture `offset` by shared borrow. Callback parameter types supply omitted argument and result types.
- `scoped fn(T) -> R` permits shared captures. `inout scoped fn(T) -> R` also permits exclusive captures of locals the callback modifies. `sync scoped fn(T) -> R` is a first-class thread-safe scoped callback type whose shared captures and captured contextual handlers must satisfy `Sync` (used by `std.linux.thread.scoped`, `ThreadPool.scoped`, and user-defined parallel combinators in any module). A callback argument created at the call site releases its captures at the end of the enclosing expression. A local callback keeps its captures for its lexical scope.
- `move |x| ...` takes ownership of its captures. Moving a linear value into a closure makes it once-callable. A parameter of type `linear scoped fn(T) -> R` must be consumed by calling it or transferring ownership.
- Scoped callbacks cannot be returned or stored in aggregates or globals. A named function or capture-free closure can initialize a plain `fn(T) -> R` directly. A [global initializer](tests/pass/global_fn_pointers.derp) can also store a named function in a struct field or array element. A dynamic scoped callback is a pair consisting of a stack environment pointer and a typed call pointer.
- In `fn visit(f: scoped fn() -> () can(E)) can(E)`, the call site supplies the callback's effects. A pure callback therefore needs no caller capability. Passing an allocating callback requires `Alloc`.

  - Functions/methods taking a borrowed input parameter may return a `Slice[T]`, `MutSlice[T]`, or `@scoped_guard` projecting from that input; returning a view derived from a local variable or an `own` parameter is rejected (`DL2005`).
  - Creating a slice or guard from a local owner `b` (e.g. `let s = b.as_slice();`) lexically borrow-locks `b` until the view is no longer live; mutating or moving `b` while `s` is live is rejected (`DL3002`).
- **Safe sub-slicing**: `s[lo..hi]`, `s[lo..]`, `s[..hi]`, and `s[..]` produce bounds-checked sub-slices on `Slice[T]`, `MutSlice[T]`, and `[T; N]` with zero `trust(RawPtr)`.
- **Local lexical borrow binding**: `let slot = inout pt.entries[i];` binds an exclusive borrow for the enclosing block. Access through the original place, any overlapping projection or a parent such as `pt` is forbidden. Disjoint fields remain available. Dynamic indices can overlap. A moved linear element must be replaced through its alias before every exit.
- **Call-site aliasing check**: In a single call `f(arg1, arg2, ...)`:
  - Two `inout` arguments MUST refer to disjoint roots (or provably disjoint struct fields `inout s.a, inout s.b`).
  - An `inout` argument MUST NOT overlap any other read-only or `move` argument in the same call.
  - Overlapping places like `copy_buf(inout buf, buf)` or `swap(inout a, inout a)` are rejected with `DL3002`.

---

## 4. Linear Typestate, `try`, `defer`, and `errdefer`

DerpL has **no implicit `Drop`** and **no exceptions/unwinding**.

### 4.1 Control Flow & Explicit `return`
- Functions returning non-`()` MUST terminate all reachable paths with explicit `return expr;`.
- `let x = expr;` binds an immutable local; `var x = expr;` binds a mutable local.
- `if cond { ... } else { ... }`, `while cond { ... }`, `loop { ... }`, `for i in lo..hi { ... }`, `for x in slice_or_arr { ... }`, `for i, x in slice_or_arr { ... }` (borrows the collection during the loop), `break`, `continue`.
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

A `while` condition may be followed by boolean `invariant(...)` clauses and then one optional `decreases(...)`. The measure is a live unsigned local or by-value parameter, or a subtraction of two such names of the same type. Calls, constants, signed values, mutable aliases and `inout` parameters are invalid operands. Outside this header position `decreases` remains an ordinary identifier.

`derp verify` checks that the measure is defined on entry, even if the first condition is false. It compares the value before the condition with the value after cleanup on each reachable fallthrough or `continue` back to that header. The latter must be defined and strictly smaller. A zero measure permits exit. A `break`, a `return` or error propagation by `try` leaves no obligation to decrease on that exit. Each nested loop has its own measure. These obligations generate no runtime instructions. They establish progress between header visits and do not establish termination of calls in the loop.

### 4.2 Prefix `try`, explicit conversion, and `ensure`
- `try expr` evaluates `expr: Result[T, E]` (or `Option[T]` inside an `Option`-returning function):
  - On `Ok(v)`: yields `v`.
  - On `Err(e)`: runs active `errdefer` and `defer` statements in reverse declaration order, then returns `Err(e)`.
- Plain propagation requires the same error type. Use `let n = try read() else |e| return Err(MapErr.FromSub(e));` to map the error before cleanup, or an expression-valued fallback `let n = try read() else |e| default_for(e);` yielding the `Ok` payload type. The binding is local to the failure path. For multi-arm recovery use `match`. The suffix `?` is a lexical error. `??` takes only an Option. An error binding introduced by `try ... else` has the same ownership obligations as an `Err` payload in a consuming match.
- `ensure(cond, err_expr);` requires a boolean condition and a function returning `Result`. Only the failing path evaluates the error and returns `Err(err_expr)`, including ordinary error cleanup.
- Discarding a copyable `Result` triggers DL2011 in an expression statement, including a deferred expression in `defer` or `errdefer`. Use `try`, `match` or a deliberate `let _ = expr;`. Linear obligations remain in force. See [cleanup tests](tests/pass/ffi_policy.derp) and [negative tests](tests/fail/try_error_type.derp).

### 4.3 `defer` and Typestate-Disarmed `errdefer`
- **`defer stmt;`**: executes `stmt` on *every* exit from the enclosing block (normal fallthrough, `return`, `try` error, `break`, `continue`).
  - If `defer` moves a linear variable `x`, `x` is reserved for that `defer` (`LiveDeferred`): `x` may still be borrowed (`in` / `inout`) inside the block, **cannot** be moved again on normal paths, and is guaranteed consumed on every block exit.
  - A deferred block sees the outer bindings visible at registration and its own local bindings, including pattern variables. In `if let Some(x) = move opt` and `match move opt`, the `Some` arm must consume a linear `x` on every path. The `None` arm has no payload to consume. See [cleanup tests](tests/pass/linear_option_defer.derp).
- **`errdefer stmt;`**: executes `stmt` **only** when exiting the function via an error path (`try` failure or `return Err(...)`).
  - A call with a single direct linear move operand (including a moved receiver) registers that live local as its guard. A second such cleanup on the same local is an error. On each error exit, the compiler skips the call if the local has already been moved. This includes a failing consuming operation such as `try (move tx).commit()`. Replacing the local with a new owner makes it live again. This is decided statically, without a runtime flag.
  - Blocks and calls with multiple move operands run as a unit. They must be valid on each error exit. Use separate actions for independent resources. See [cleanup ordering and disarming](tests/pass/partial_inputs.derp).
  - **Soundness restrictions**:
    1. An `errdefer` inside a loop CANNOT consume a linear variable declared outside the loop (`DL3104`).
    2. Moving a linear variable on only one branch of an `if`/`match` while an `errdefer` is attached is rejected (`DL3103`).
    3. Every linear variable must be `Moved` (or `LiveDeferred`) on every exit path (`DL3101`).
- **Deterministic opt-in RAII (`@auto_dispose`)**: A `linear struct` with an infallible `fn dispose(own self) -> ()` may be annotated `@auto_dispose` (`DL2007` if non-linear or missing infallible `dispose`). Local bindings of an `@auto_dispose` type automatically invoke `(move x).dispose()` on scope exit (normal fallthrough, `return`, `break`, `continue`, `try`) unless already moved, returned, or explicitly guarded by `defer`; the effect set of `dispose` propagates statically at the binding site and pending cleanups are visible in `derp inspect --state`. Ordinary `linear struct` types without `@auto_dispose` continue to require explicit consumption or `defer`/`errdefer`.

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
- Function pointer subtyping: a pure `fn(T) -> U` coerces to `fn(T) -> U can(Alloc)` at value/argument positions (top-level only; invariant inside pointers/structs).

### 5.3 Contextual effects

An object-safe interface is a contextual key. A declaration such as `pub effect IngestQueue = Queue[Job];` introduces a distinct key for a closed interface type. The right side must name the interface directly. Built-in capability names are reserved. Two tags for the same specialization require separate bindings. Functions, function pointers and closures preserve this distinction. In `can(IngestQueue, AuditQueue)`, the expression `IngestQueue.push(move job)` selects only the first handler. See [cross-module dispatch](tests/pass/w2c_effect_keys.derp).

The expression `with Clock = clock { read_time() }` evaluates to its body value. The statement `with Clock = clock, Rng = inout rng;` binds the remainder of the enclosing block, including its tail expression. Each source is evaluated once in order. Later sources and handlers can use earlier bindings. A group cannot repeat a key. An inner binding shadows the outer one until scope exit. An interface with an exclusive receiver requires an exclusive binding. Loans last through cleanup. Each deferred action sees the bindings at registration, including on early exits through `try`, `return`, `break` and `continue`.

The caller supplies the interface method's declared capabilities. At binding, the provider supplies any extra contextual dependencies, ordered lock budget and private `Alloc`, `Ffi`, `Block`, `IrqUnsafe` or `Panic` requirements of its implementations. Bare `dyn` conversions cannot erase these requirements. CPU proofs, `Assume`, `RawPtr`, `Asm` and `Transmute` cannot be private. The checker follows contextual uses through calls and callbacks. An explicit tighter lock bound, IRQ restrictions, live CPU proofs, package policy and allocation profile still apply. A client with no ordered acquisition can forward a contextual operation whose lock budget is supplied by its provider.

`std.core.effect` supplies fallible `Clock` (`monotonic_ns() -> Result[u64, i32]`, `wall_time() -> Result[WallTime, i32]`), shared `Logger`, fallible exclusive `Rng` (`fill_bytes -> Result[(), i32]`) and `Queue[T]`. A failed push returns the item. A pop with no available item returns `None`. The fixed-capacity `RingQueue[T, N]` uses a spin lock, requires `Send` payloads and disposes remaining items when consumed. `NullLogger.count` is atomic. The Linux handlers include `BoundedChannel`, `StderrLogger` with an atomic first error, `SystemClock` and `SystemRng`; OS errors propagate explicitly through `Result` without aborting.

### 5.4 Scoped transactions and workers

A transaction method can accept an `inout scoped fn(inout Tx) -> Result[(), DbError]` through a vtable. The callback may update caller-owned output and must leave the transaction borrowed. It cannot retain the guard or re-enter the exclusively borrowed key. `SqliteDb.transaction` and `PgConn.transaction` allow `Alloc`, `Ffi` and `Block` in the callback. After begin succeeds, the method calls the body once, commits on success and rolls back on error or a failed commit that leaves the transaction active. `SqliteErr.Finish` and `PgErr.RecoveryFailed` preserve both error codes when recovery fails.

`std.linux.thread.scoped(entry, body)` starts a worker and runs the body on the caller. `ThreadPool::[T, N].scoped(initial, limit, handler, body)` lends the body an exclusive submit-only `PoolView[T, N]`. Both bodies return `Result[(), i32]`. Workers may use shared inline closures with read-only, `Sync` handlers and recursively shareable dependencies. Worker entry has an independent lock budget through level 65535 and allows `Block`, `Alloc` and `Ffi`. Parent CPU proofs stay on the parent. Submitted jobs must be `Send`. Rejection returns ownership. The pool drains accepted jobs and waits for workers even on body error or partial startup. The pool view and borrowed worker environment cannot escape the scope. See [worker tests](tests/pass/w2c_workers.derp).

---

## 6. Operators, Arithmetic & Safety

### 6.1 Integer operations

The `as` operator accepts conversions among scalar numeric types and bool, a payload-free enum to an integer, and a raw pointer to another raw pointer or integer. An integer to pointer conversion requires `RawPtr`. Use `fn_addr(f) -> usize` for safe one-way code-address extraction of a concrete function without `RawPtr`; converting an integer or pointer back into a callable native function still requires `RawPtr`, and the caller must establish the address, signature, effects and ABI. Direct function signature changes, aggregate casts and casting a `Result` to its payload type are errors. An interface conversion requires a concrete implementing struct. Static-backed shared `Slice[T]` values of any element type `T` may be returned without borrowed parameters, and empty array literals `[]` infer their element type from expected `Slice[T]` contexts.

Use one integer type for both operands and an explicit `as` cast for conversions. A shift count may have any integer type. An unsuffixed integer literal takes its type from context and otherwise defaults to `i32`. The magnitude of a literal must fit in 64 bits and its value must fit its type. The minus in `-128i8` is part of the signed value. Negating a variable is an operation. Integer constant parameters retain their declared type after specialization.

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
  - `std.core.sync.AtomicCounter.checked_inc()` returns the previous value on a successful atomic increment. At the maximum it returns `None` and leaves storage unchanged. See [the boundary check](tests/std_tests.derp).
  - Atomics have affine storage. `AtomicU8`, `AtomicU16`, `AtomicU32`, `AtomicU64`, `AtomicUsize`, `AtomicBool`, and `AtomicPtr[T]` support `.new(value)`, `.load(order)`, `.store(value, order)`, `.swap(value, order)`, strong `.compare_exchange(expected, desired, success, failure)`, and weak `.compare_exchange_weak(expected, desired, success, failure)`. A successful exchange returns `Ok(previous)`. A failed comparison returns `Err(observed)` without modifying storage. Integer atomics also have `fetch_add`, `fetch_sub`, `fetch_or`, `fetch_and` and `fetch_xor`. Each takes an operand and order, returns the old value and computes the update modulo the width. `spin_loop_hint()` emits an architecture spin-wait hint (`pause` on x86_64, `yield` on AArch64). Structural equality and `assert_eq` cannot read atomics or `UnsafeCell` even inside aggregates or slices.
  - Orders must be named variants of `Ordering` or constants resolving to them. Loads accept Relaxed, Acquire and SeqCst. Stores accept Relaxed, Release and SeqCst. Read-modify-write operations accept all five orders. Failure accepts Relaxed for any success order, Acquire for Acquire, AcqRel or SeqCst success, and SeqCst for SeqCst success. `atomic_fence(order)` accepts all except Relaxed. Miri checks single-thread execution and storage accesses. It does not explore interleavings.
  - Concurrent memory follows the C23 atomic model. Each atomic location has its own modification order. Relaxed access supplies atomicity alone. An acquire reading from a release or its release sequence synchronizes with that release. AcqRel combines the two directions. SeqCst participates in the single total order of sequentially consistent operations and fences. Conflicting accesses to the same storage, at least one a write and at least one non-atomic, must be ordered by happens-before. This applies across interrupt handlers, CPU cores, raw pointers and foreign calls. Initialize or relocate an atomic only with exclusive access. A CPU atomic fence alone supplies no device completion or cache maintenance guarantee. MMIO and DMA require the target's device barriers and cache protocol.
  - Top-level `static NAME: Type = init;` supports composite structs, atomics, and `UnsafeCell` (`@section(".name")` supported on functions and statics).
- Hardware Layout, Contracts & Lightweight Interfaces:
  - Compile-time layout assertions: `offset_of::[Struct, field]() -> usize` and `static_assert(cond [, "msg"]);` (item and statement, emitting C23 `_Static_assert`, `DL2008`).
  - Lightweight contracts & optimizer hints: `requires(cond)`, `ensures(cond)` (with `result` in scope), and `assume(cond)`.
  - Lightweight `interface Name[Args] { fn ...; }` with `impl Name[Args] for Type { ... }` (exact method signature verification, `DL2009`), static monomorphization `[T: Name[Args]]`, second-class `dyn Name[Args]` vtable fat-pointer views created via `x as dyn Name[Args]` uniformly for `struct`, `enum`, `distinct type`, and `bitfield` receivers (cannot be stored in structs/arrays or returned, `DL2005`), and owned linear heap trait objects `Box[dyn Name[Args]]` constructed via `box_dyn::[Name[Args]](val) -> Result[Box[dyn Name[Args]], MemErr] can(Alloc)` (storable in structs, `LinearVec`, `Option`, `Result`; consumed via `(move b).dispose() can(Alloc)`).
  - Const-generic arithmetic expressions: type-level array lengths and const-generic arguments evaluate compile-time integer expressions (`+`, `-`, `*`, `/`, `%`, `<<`, `>>`, `&`, `|`, `^`, parenthesized subexpressions, and module-level scalar `const` items) during monomorphization (e.g. `[T; N + 1]`, `Ring[T, N * 2]`).
  - Scoped return projections: functions/methods with a borrowed input parameter may return `Slice[T]`, `MutSlice[T]`, or `@scoped_guard` borrowing that input; local stack-backed or `own`-parameter-backed views remain rejected (`DL2005`).
  - Internal pointers may carry `restrict` when the access mode, other parameters and transitive effects permit it. Pointers to storage containing atomics or `UnsafeCell` omit that qualifier.
- Inline assembly (gated by `can(Asm)`):
  - `asm("template");` emits one volatile extended-assembly statement with memory and condition-code clobbers. Extended operands are supported via `asm("template", out("=r") dst, in("r") src, inout("+r") acc, clobber("memory"))` with `{0}`, `{1}` placeholders and optional register-width modifiers (`{0:w}`, `{0:x}`, `{0:b}`, `{0:h}`, `{0:k}`, `{0:q}`) remapped to GNU extended `__asm__ volatile`. Implicit fixed x86 register constraints (`a`, `b`, `c`, `d`, `S`, `D`, `A`) and named fixed-register constraints (`in("{reg}")`, `out("={reg}")`, `out("=&{reg}")`, `inout("+{reg}")`, lowered to C23 GNU local register variables for target ABIs such as AArch64 `hvc #0`/`smc #0` or x86_64 fixed-reg instructions) need not be referenced in the template; duplicate named registers in one `asm` statement are rejected (`DL2002`). `in("i")` accepts integer literals and compile-time integer `const` identifiers. Top-level `global_asm("...");` emits file-scope GNU `__asm__("...");` (for boot stubs, interrupt vector tables, and linker symbols). Use `@naked` for prologue-free entry points and `@abi("interrupt")` for freestanding x86_64 interrupt handlers. Miri rejects inline assembly and verification records it as unknown. See [extended asm tests](tests/pass/asm_extended.derp).
- **Structural equality**: `==` and `!=` work on primitives, pointers, `distinct` types, `bitfield`s, enums, and POD structs without traits. No operator overloading.
- **No truthiness**: `if` and `while` conditions must have type `bool`.

---

## 7. Modules, C23 Interop, Package Policy & Standard Library

### 7.1 Modules & C23 Interop
- File-based modules: `import mem.paging;` or `import mem.paging.{PageTable, Pte};`.
- `pub` marks public items and struct fields; items and struct fields are module-private by default.
- `@extern("C") fn c_func(x: u32) -> u32;` and C variadics `@extern("C") fn snprintf(buf: *mut u8, n: usize, fmt: *u8, ...) -> i32;` declare foreign C symbols (calling requires `can(Ffi)`; variadic arguments must be C-ABI-compatible, `DL2002`).
- `@extern("C") opaque type WlDisplay;` declares a nominally distinct incomplete C type usable only behind pointers (`*WlDisplay`, `*mut WlDisplay`); taking `size_of`, instantiating by value, or dereferencing is rejected (`DL2002`).
- `@extern("C") static sym: T;` binds an external C global symbol (access requires `can(Ffi)`).
- `@export("C") fn my_entry(x: u32) -> u32 { ... }` and `@export("C") static SYM: T = ...;` emit unmangled C ABI symbols with external linkage (also emitted as `extern` declarations by `derp emit-h`).
- `@used` emits `__attribute__((used))` (preserving linker-section entries such as boot headers or test tables) and `@weak` emits `__attribute__((weak))` with non-static linkage.
- `@repr(u8)`, `@repr(u16)`, `@repr(i32)`, `@repr(u32)`, and `@repr(u64)` on `enum` declarations control the exact integer representation and discriminant size (both in C23 and `emit-rust-ffi`), defaulting to `u32` when omitted.
- `@abi("c")` selects the native C calling convention. `@abi("sysv64")` and `@abi("win64")` require an explicit x86_64 target. Invalid or repeated conventions are errors (DL1003).
- A concrete function value retains its parameter modes, result type and effects until an explicit cast. On x86_64 and AArch64 its code address fits in a pointer and can be obtained with a RawPtr cast. Variadic functions, explicit x86 conventions and C functions returning void cannot be bound to a native function pointer.
- Native callbacks pass read-mode structures, tuples, arrays, linear values and storage with interior mutability by constant pointer. They return unit as a one-byte record. Foreign exports and imports pass read-mode values by value except for interior-mutable storage, and return unit as C void. An incompatible foreign function cannot be used directly as a native callback. A callback pointer must designate executable code of the specified signature for every invocation. Borrowed parameters and scoped callback environments expire at return. A foreign API retaining addresses across a call needs an explicit owner and must finish all accesses before release.
- Both profiles use declaration order, natural field alignment, and trailing padding to the enclosing alignment. Empty structs occupy one byte. `@align(N)` requires a power of two up to 2²⁹ and raises the minimum alignment, including for generic instances. `@packed` forces byte placement and excludes explicit alignment and inline atomic or UnsafeCell storage. `@offset(N)` on a C representation must meet field alignment and start at or beyond the preceding field's end. Atomic size and alignment both equal the scalar width in bytes. Booleans admit 0 and 1. Tagged unions use a 32-bit discriminant followed by a naturally aligned union. Only declared discriminants and initialized fields of the selected variant may be read. Padding carries no value.
- Freestanding compilation disables the red zone for the whole translation unit, including generated helpers. AArch64 uses only general registers and requires strict alignment. External code linked into the image must respect the same stack contract.
- The three named freestanding profiles use little-endian LP64 ELF, 64-bit code pointers, a 16-byte aligned stack at call boundaries and lock-free atomic bool, 32-bit and 64-bit integers. `x86_64-unknown-none-elf` uses the kernel code model and baseline x86-64 SSE2 with MMX/AVX disabled (`--no-sse` or `[build].no_sse = true` adds `-mno-sse -mno-sse2 -msoft-float` for early-boot / kernel-mode code). `aarch64-unknown-none-elf` uses ARMv8-A, small code model, strict alignment and inline atomics. `riscv64-unknown-none-elf` uses RV64GC (`-march=rv64gc -mabi=lp64d -mcmodel=medany`). An unsupported explicit freestanding triple fails with DL1003. An omitted target uses native compilation. `[build]` also supports `cflags`, `ldflags`, `linker_script`, and `asm_sources` (`.S` assembly sources compiled and linked/archived alongside DerpL modules).
- The freestanding runtime supplies `memcpy`, `memmove`, `memset` as required and `void derp_trap(const uint8_t *message, size_t length)`. Trap bytes have static storage. Length excludes the trailing zero and includes any embedded zeros. The handler must terminate. If it returns, execution stops at a hardware trap. No stack unwinding or deferred cleanup occurs.

For `emit-rust-ffi`, an unannotated `i32` remains a number. `inout` remains initialized mutable input regardless of its name. Use one of the following declarations on a concrete C export.

- `@ffi_status(0)` maps zero to success and other status codes to `Err(code)`.
- `@ffi_out(0)` additionally promises that the final `inout` parameter is fully initialized on success. The caller supplies zeroed storage. The callee must accept it and must not retain its address. This is a trusted ABI contract. Atomic and opaque outputs do not get an owned result wrapper.
- `@ffi_bytes(i)` identifies a zero-based consecutive byte pointer and usize pair, borrowed synchronously for this call. Mutability follows the pointer. Raw pairs without this annotation remain raw. There is no inferred callback lifetime.

Run [the ABI checks](tests/ffi/check.sh) for Rust 2024 consumer tests and freestanding builds on both LP64 targets.

Compile-time target queries (`target_arch()`, `target_os()`, `is_freestanding()`) resolve from the compiler's active `TargetInfo` inside `comptime if`, pruning dead platform branches before type checking and keying build caches and lockfiles by target.

### 7.2 Workspaces & Package Policy (`derp.toml`)
Multi-package repositories may declare a `[workspace]` table with `members = [...]` and optional `default_member`. Member manifests may inherit shared dependencies with `{ workspace = true }`. Package loading traverses dependencies via cycle-checked DFS with no fixed dependency count limit.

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
- `warn_large_copy_bytes`: emits a `DL5003` warning for MIR copies exceeding the configured LP64 byte threshold. Zero disables it.

With `check --modular --target-dir DIR --stats`, a graph miss reports signature slots, validated candidate hits and local type lookup hits separately from MIR bodies and hits. A signature hit avoids an interner search. A body hit skips dataflow analysis after lowering. Neither changes the required checks or the JSON diagnostic stream. Stats go to stderr.

### 7.3 Standard Library Modules
The [layer manifest](std/core/layers.derp) defines allowed imports. The compiler checks canonical module paths across the loaded graph before reusing cached analysis. The CLI and LSP find the SDK through `DERP_STD_DIR` or the compiler installation prefix.

| Namespace | Purpose | May also import |
|---|---|---|
| `std.core` | Portable code with fixed storage | none |
| `std.kernel` | Low-level device and address contracts | core |
| `std.alloc` | Allocation, dynamic storage and formatting | core |
| `std.codec` | Encoders, decoders and document models | core, alloc |
| `std.protocol` | Transport-independent request and URL logic | core, alloc, codec |
| `std.linux` | Linux descriptors, sockets, processes, threads and time | core, alloc |

`--freestanding` excludes the entire Linux tree. `--no-alloc` excludes the allocation tree and all explicit Alloc effect sites in the graph including generic declarations and trust blocks. The latter rule always applies inside core and kernel. Native code and foreign calls require a separate check of the final linked image. Both AluminOS kernels and their subsystem objects use both flags. The [early boot test](tests/pass/early_boot.derp) exercises parsing, fixed storage, a default generator and formatted output under this profile.

### Storage contracts

`std.core.storage.replace::[T](inout slot, move next)` installs a new owner and returns the previous one, including for a mutable field. The operation has no failure path and preserves the obligation to consume either linear value.

`std.core.storage.Layout.checked(size, align)` validates a nonzero power of two and the padded extent against `isize.MAX`. `Layout.array::[T](count)` also checks the product and derives the natural alignment. Both are allocation-free. `std.alloc.mem` uses one provider per linked image. It supplies C `realloc`, `aligned_alloc` and `free`, with ordinary alignment of at least 16 bytes and a common deallocator. Zero bytes need no storage. A zero-size resize releases storage. Failure preserves the original pointer and contents. Resizing across a stricter alignment allocates before copying the common prefix and freeing the old storage.

`std.alloc.allocator` defines the `Allocator` interface, contextual `effect AllocProvider = Allocator`, `SystemAllocator`, `ctx_alloc`/`ctx_realloc`/`ctx_dealloc`, `AllocVec[T]`, and `Heap` (which also implements `Allocator` and associates blocks with an owner and a logical byte limit). Growth zeroes new bytes. A different owner cannot resize or release a block. Failed release returns the original block and failed close returns the live heap. `Box.new`, `LinearVec.push`, `LinearStrMap.insert` and `std.alloc.arc.Arc.new` return `Unstored[T]` on failure with both a `MemErr` and the input item. A reference count at its maximum prevents cloning an Arc. The last strong owner disposes the payload exactly once; `Arc.downgrade` creates a non-owning `Weak[T]` whose `upgrade()` returns `Option[Arc[T]]` and frees the control block once the last weak handle is disposed. `Arc.into_last` transfers the payload to the caller for custom or fallible cleanup and returns `None` if another owner remains.

`std.core.ring.RingBuf[T, N]` uses fixed storage. Pushing at either end returns the original item on capacity failure. `with_front` lends the first element to a scoped visitor. `clear` and `dispose` drain occupied slots in FIFO order. `into_each` consumes the ring for custom traversal in physical slot order. Linux bounded channels dispose pending elements outside the lock and attempt both descriptor closes. `finish` reports the first error. A Rune inbox sends live updates to its visitor, disposes stale payloads, and closes its cancellation token even if channel shutdown fails.

### Explicit destruction

An infallible owner implements `fn dispose(own self) can(...)` returning unit. Call `(move owner).dispose()` explicitly or schedule the call with `defer`. Scope exit never inserts a destructor. A Copy value without a hook is trivially consumed. A linear value requires an accessible hook at a disposal site. Fallible operations such as `close` and `finish` return a result that the caller must handle. An owning policy type can define how to handle failures.

A generic declaration can name a method requirement in its effect list. For example, `can(Alloc, T.dispose)` requires allocation and the effects of the concrete payload's destructor. Specialization resolves the method and propagates capability masks, contextual interfaces and lock limits through dependent calls before checking callers. Ordinary functions must declare their own requirements. `LinearVec` removes elements from the end, maps release occupied entries and owned keys, and failed insertions preserve the rejected value.

### Ordered collections and localized messages

`std.alloc.ordered.OrderedMap[K, V]` is a degree-8 B-tree storing copyable entries in sorted order with subtree ranks and node reuse. The pure comparator supplied at construction must define a strict weak ordering. Equivalent keys keep their first representative. Insert returns the old value or None and preserves the map on allocation failure. Lookup, lower bound, rank indexing (`at_index`), insertion and removal run in logarithmic time. A map with unit values is an ordered set.

`std.codec.messages.message(doc, locale, fallback, key)` borrows UTF-8 bytes from a TOML document. Locale tables use lowercase labels. The locale subset accepts up to 63 ASCII bytes with a 2–8 letter primary subtag and additional 2–8 character alphanumeric subtags joined by hyphens. Lookup tries increasingly general tags, then the fallback chain. An absent key gives None. An invalid table or a non-string value reports an error. This API has no global locale state.

### Byte streams and completion

`std.core.io` defines the transfer contract for files, TCP, Unix streams and the TLS package. A read borrows a `MutSlice[u8]` and a write borrows a `Slice[u8]`. Both return `Result[usize, IoError]`. Zero on a nonempty read means EOF. `read_exact` reports a short read and `write_all` rejects a stalled sink. A callback may report partial progress on error. The cumulative count in `completed` never exceeds the length offered. `std.alloc.io.read_into` reserves each chunk before reading, appends up to its limit and counts only newly retained bytes. The Linux layer translates errno, retries interrupted transfers and consumes the owner on the first close attempt.

In `std.linux.fd`, `OwnedFd.adopt(fd)` takes sole ownership and `BorrowedFd.from_raw(fd)` borrows a descriptor the caller must keep open for the entire borrow. Both return `None` for negative numbers and otherwise assume a valid descriptor. `OwnedFd.into_raw()` consumes the owner and transfers the open descriptor to the caller without closing it. All three require `Ffi`.

`set_nonblocking(fd, enabled)` and `BorrowedFd.set_nonblocking(enabled)` toggle `O_NONBLOCK` on the open file description shared by duplicates. `set_cloexec(fd, enabled)` changes only that descriptor's `FD_CLOEXEC`. Both setters preserve unrelated flags. `dup_cloexec(fd)` returns a new close-on-exec `OwnedFd` using the lowest free number from 0. `BorrowedFd.duplicate()` starts at 3. These operations require `Ffi` and report errno on failure.

`PollFd.new(fd, events)` stores the descriptor number and an `i16` mask of `POLLIN`, `POLLPRI` or `POLLOUT` in a C-layout record with zeroed `revents`. Keep the owner alive through each wait. `PollFd.ignored()` sets `fd` to -1. `poll_fds(fds, timeout_ms)` fills `revents` in place on a `MutSlice[PollFd]` and returns the number of entries with nonzero results. `POLLERR`, `POLLHUP` and `POLLNVAL` can appear without being requested. `poll_fd(fd, events, timeout_ms)` returns the single result mask. Both require `Ffi, Block`, return zero on timeout, retry `EINTR` with the original timeout and report other errno values as errors. Zero milliseconds checks immediately and a negative timeout waits indefinitely. An empty slice waits for the timeout.

Epoll registration, modification and deletion take borrowed descriptors. Keep the owner alive through removal.

`std.core.log.Level.enabled(rules, target)` evaluates comma-separated level and target-prefix directives without allocation. The longest prefix wins, with later directives breaking ties. An invalid explicit level returns the byte offset. `std.linux.log.write_log` reports clock, allocation and output failures. `std.linux.fd.Output.Stdout` and `Stderr` implement the same fallible `write_all` contract as files.

`File.open(path, flags, mode)` accepts Linux path bytes, rejects embedded NUL and sets close-on-exec. Handle `close` errors explicitly. During rollback a secondary failure may be discarded in a cleanup block while the primary error is propagated. `atomic_write` creates an exclusive temporary file in the same directory and renames it only after successful write, sync and close. It opens the parent once, uses directory-relative operations and synchronizes the directory after rename. On `AtomicWriteError.Unpublished(errno)` publication failed and cleanup attempts to remove any temporary file it created. On `Published(errno)` the replacement is visible but the directory sync or final close failed. Do not retry unconditionally. The guarantee depends on the filesystem and device honoring sync.

`std.core.text` exposes checked borrowed `Utf8`, `PathBytes` and `CStr` views. A path can contain arbitrary nonzero bytes. A C string must include exactly one final zero. Check `StrBuf.completed()` before publishing output assembled by the deferred-error writer methods. `clear` and `release_storage` begin a new output. Cloning a failed buffer propagates its first error.

### Socket addresses and datagrams

`std.core.net.SocketAddr` has an IPv4 or IPv6 address and a host-order port. IP octets use network order. IPv6 scope IDs use host order. `IpAddr.parse` accepts numeric literals without brackets or zone suffix. `std.linux.net` reuses `std.core.net.{IpAddr, SocketAddr}` directly across `TcpListener.bind`, `TcpStream.connect`, and `UdpSocket.bind`. TCP listener reuse is explicit. `Reuse.Port` requires SO_REUSEPORT to succeed. Hostname resolution through `bind_host` or `connect_host` may block. Embedded NUL is invalid.

`UnixStream.set_nonblocking(enabled)` and `TcpStream.set_nonblocking(enabled)` borrow the stream to toggle `O_NONBLOCK`. Both require `Ffi` and report `NetErr.IoFailed` on failure. `UnixStream.into_fd()` and `TcpStream.into_fd()` consume the stream and return its original `OwnedFd` without closing or duplicating it. The descriptor retains its blocking mode.

UDP is nonblocking. Each successful `send_to` submits one complete datagram. `recv_from` consumes one datagram and returns its peer, original length and copied length even for a zero-byte destination. Zero-length datagrams are data. A short buffer discards the suffix. Wait for readiness through a borrowed descriptor and the shared selector. `UnixStream` additionally supports `send_fd`/`recv_fd`/`try_recv_fd` (`SCM_RIGHTS`) and `peer_cred()` (`SO_PEERCRED`), `UnixDatagram` provides Unix-domain datagrams, and `TcpStream` supports `peer_addr()` and socket options.

### Time, events and processes

`std.core.time` separates `Duration`, a monotonic `Instant` and a calendar `WallTime`. Converting larger units to nanoseconds, adding a delay, computing elapsed time and converting an epoch to milliseconds are checked. `std.linux.time.monotonic()` and `wall_clock()` return a result with an OS error code. Invalid clock fields and arithmetic overflow fail. `sleep` resumes an interrupted wait for its remaining duration.

`std.linux.reactor.Selector[N]` borrows interests and a `Cancellation` view for one wait. Use `token.watch()` for sticky event cancellation, `Cancellation.shutdown()` for process signals, or `Cancellation.none()` to wait without cancellation. `Cancellation.downstream(fd)` observes process shutdown and peer hangup, including a peer that has shut down just its write side. The capacity includes the cancellation descriptor. A deadline is `Option[Instant]`, with `None` meaning no timeout. Cancellation precedes expiry, then simultaneously ready sources rotate across calls. A poll timeout is rounded up to milliseconds and clamped to a signed 32-bit value. An interrupted or short wait recomputes the remaining time from the original deadline. `std.linux.fd.Event` owns its descriptor and coalesces notifications until cleared.

`std.linux.time.TimerFd` owns a nonblocking, close-on-exec Linux timer. `TimerFd.new()` selects `CLOCK_MONOTONIC`. `arm(Some(at))` schedules one wake at an absolute monotonic time, including an immediate wake at epoch zero. `arm(None)` disarms the timer. `arm_after(delay)` schedules a relative one-shot wake, `arm_periodic(initial, interval)` schedules a repeating interval timer, `read_expirations()` performs a nonblocking read returning `Ok(None)` on `EAGAIN` or the expiration count, and `take()` consumes a pending expiration and returns false for a stale wake. Each operation reports failure. A readiness notification alone does not grant permission to dispatch an expired registration.

`TimerFd.new_realtime()` selects `CLOCK_REALTIME`. Its `arm_wall(deadline: Option[WallTime], cancel_on_set: bool)` schedules one absolute wake. Deadlines at or before the Unix epoch are immediately due. `None` disarms the timer. With cancellation enabled, a discontinuous clock change can report `ECANCELED` on read or rearm. Recompute the wall deadline after a clock change. Using either absolute arm method on the wrong clock returns `EINVAL`. Relative and periodic arms work on both clocks.

`std.linux.time.local_time(epoch_secs: i64)` converts Unix seconds using the process time zone. `local_now()` samples the wall clock and applies the same conversion. Both return `Result[LocalTime, i32]` with the full year, month (1–12), day (1–31), hour, minute, second, weekday (Sunday = 0), and `gmtoff_secs` in seconds east of UTC. Unrepresentable years return `EOVERFLOW`.

`std.linux.signal.Shutdown.install()` installs the process's SIGINT and SIGTERM handlers before worker startup. A second owner is rejected. Include `signals.borrow()` in a blocking poll or epoll set and check `shutdown_requested()` in callbacks. The signal sets a flag and wakes all waiters with a level-triggered event. Leave that event readable. After joining the workers, close the owner to restore the previous signal dispositions and release the event. Blocking selectors without this descriptor check the signal flag at intervals of at most 100 ms when their cancellation view includes process signals. See the [signal and timer tests](tests/pass/timers.derp).

`std.core.registration` assigns a fresh identity per registration. Embedded owners keep the current `Target` with their slot. Detached owners carry a linear registration issued by a `Registry`. The fixed `std.core.timers.TimerHeap[N]` returns due identities in deadline and then registration order. Resolve a popped identity against the live registry before dispatch. Linux epoll encodes a 16-bit slot and 48-bit identity, rejecting larger values. Call `event.matches(current)` before using a batched event. Closing and reusing a descriptor or slot does not invalidate events already copied into a batch.

`std.linux.proc.Command.spawn(group, directory)` accepts `ProcessGroup.Inherit` or `ProcessGroup.New` and an optional working directory. A close-on-exec pipe reports startup failures separately from a program that exits with status 127. Consume the returned child with `wait() -> Result[ExitStatus, ProcErr]` or transfer responsibility for reaping it to a supervisor with `into_pid()`. `ExitStatus` distinguishes `Exited(code)` from `Signaled(sig, core_dumped)` via `.code()`, `.signal()`, `.core_dumped()`, `.success()`, and `signal_name(sig)`.

`std.linux.proc.Command.stream()` returns a linear reader for a private child process group with empty stdin. `next` borrows a writable buffer, deadline and cancellation token. Each successful call yields a stdout or stderr byte count, or the exit status after both pipes reach EOF. The caller controls backpressure by deciding when to read again. Expiry and cancellation leave the owner available for retry or cleanup. Early `close` kills the group, reaps the direct child and closes all three descriptors. Completed readers also require close. `Command.output(limit)` collects both streams into owned buffers under one combined byte limit. Exceeding it returns `ProcErr.OutputLimit` after cleanup. The Linux backend uses `pipe2` and `pidfd_open`. See [process tests](tests/pass/process_stream.derp).

### HTTP and streaming

`std.protocol.http1` runs under `--freestanding --no-alloc`. Feed each fragment once to `HeadDecoder.scan` and retain exactly the consumed prefix. Pass the contiguous complete prefix to `parse_head` with a role matching the request or expected response. Only `Role.UpgradeResponse` accepts a 101 switch. It requires HTTP/1.1, the Connection upgrade token, a nonempty Upgrade header and no close directive or body framing. A successful switch disables HTTP reuse and leaves subsequent bytes for the selected protocol. The caller validates the negotiated protocol and handshake. A refusal with a final status uses regular response framing. A `Head` contains offsets into those original bytes. Use the same bytes to obtain its fields and walk headers. A connection close directive takes precedence over keep-alive. Conflicting lengths and ambiguous transfer framing fail.

`BodyDecoder.new(framing, limit)` bounds decoded bytes. `next(input, eof)` returns progress, consumed wire length and a borrowed payload. Advance by the consumed length even on a metadata-only step. Preserve unused bytes for the next message. Set EOF only on the final input. A partial length or chunk then fails. A view keeps its source borrowed through its last use, including after tuple or record destructuring. Discard a failed decoder. The allocating layer `std.protocol.http` supplies `feed_head`, `feed_body` and the linear `Message.parse(input, role, limit)`. Its `consumed` length includes framing and excludes pipelined input. See [boundary tests](tests/pass/http_stream.derp).

Match raw path segments or tails with `std.protocol.url.capture_path` before decoding. `query_value` decodes form keys and values, applies an explicit first-match or duplicate-rejection rule and appends only on success. A present empty parameter differs from an absent key.

On Linux, `send_stream` borrows a vector of slices and handles interrupted and partial writes. A nonempty write that makes no progress fails. The idle deadline renews after progress. Errors report total bytes sent. `TcpStream.connect_host` checks a single deadline and cancellation across address attempts and returns a blocking stream. The synchronous system resolver can only be checked before and after the call. The TLS package uses OpenSSL on a nonblocking socket and waits in the direction requested by the handshake or transfer. Clients verify the certificate chain and peer identity. DNS hosts use SNI and hostname checks. IP literals use the certificate IP address check without SNI. Both socket and callback clients use certificate subjectAltName entries. DNS reference names must use ASCII labels (A-labels for internationalized names). Empty labels, embedded NULs, common-name fallback and partial-label wildcards are rejected.

`tls.bio.with_client` borrows a synchronous `tls.transport.Transport` for one TLS 1.2 or newer connection. The caller implements full writes, partial reads and timeouts, retains ownership of the socket and keeps callback contexts alive. `Trust.System` uses hosted OpenSSL roots and system time with an empty PEM argument. `Trust.Bundle(utc)` requires PEM anchors and a positive Unix timestamp in seconds. The application callback runs only after peer authentication. Its plaintext transport is valid only for the duration of the call. A true return indicates callback dispatch. The application records its own I/O result. EOF without TLS close_notify is a read error.

The `crypto` package uses OpenSSL 3.5+ EVP. `verify` accepts a DER SubjectPublicKeyInfo (up to 2048 bytes), message and signature. It supports RSA keys of at least 2048 bits with PKCS#1 v1.5 or PSS (SHA-256/384/512, matching MGF1 and digest-length salt), ECDSA P-256/SHA-256 and P-384/SHA-384 with DER signatures, and Ed25519. The caller establishes trust in the public key. `MlKem768.generate` returns a linear key released by `dispose`. Encapsulation uses a 1184-byte public key, a 1088-byte ciphertext and a 32-byte shared secret. Implicit rejection can yield a different secret for corrupt ciphertext. The enclosing protocol must authenticate the exchange.

The `http_client` package handles HTTP/1 over TCP or TLS, bounded streaming/cancellable HTTP/2 via libcurl, multiplexed concurrent streams with per-stream pause/resume backpressure and shared connection/TLS cache via `MultiClient` / `MultiStream[T]`, owned background transfer orchestration via `MultiDriver[T]`, plus `CookieJar`, automatic gzip/deflate decompression, `MultipartBody`, and exponential-backoff `RetryPolicy`. `Request` provides typed defaults (`Request { method: "GET", url: u, ..default }`), custom headers, and redirect budgets. Borrow a `Request` with `HttpPool.stream`, then call `read_chunk` with cancellation and an idle timeout. Consume the `chunk()` view before the next read. Close or recycle the response. The pool retains at most 64 fully consumed, persistent connections for 60 seconds. `collect` additionally enforces an aggregate body limit. Official `libs/*` packages (17 packages, 0% Rust) also include `http_server` (epoll-backed HTTP/1.1 + HTTPS/TLS server inheriting contextual effects, parametric radix `Router` + CORS/auth/`RateLimiter` middleware, incremental `BodyStream`, WebSocket 101 upgrade, zero-copy `sendfile` Range/ETag/gzip static files, and non-blocking `SseHub`), linear-time PikeVM/Thompson NFA `regex` (capture groups, `(?i)` flags, lazy quantifiers, explicit `Result[Option[Match], RegexErr]`), `tls` (client + server, mTLS, dynamic `ex_data` ALPN, in-memory PEM loading, `TlsVersion` bounds), `websocket` (RFC 6455 HTTP Upgrade handshake, framing/masking, and freestanding `WsSession` state machine), `postgres` and `sqlite` (thread-safe `Condvar`-backed pools with checkout timeouts, `PgParam` binary/NULL parameters, prepared statements, `LISTEN`/`NOTIFY`, SQLite `apply_migrations`, and scoped `transaction`), `compress` (streaming gzip/deflate/zlib/zstd with configurable levels), `archive` (USTAR TAR + ZIP32), `image` (PNG/JPEG/WebP encode+decode, `ImageView`, Lanczos3 `resize_rgba`), `input` (XKB keymaps + `libinput`/`libudev` event stream), `drm` (mode calculations + Linux DRM/KMS ioctl `kms` module), `wayland` (socket watches + zero-alloc `wire` protocol codec), `dbus` (session & system bus, name ownership, match rules, and safe `RawPtr`-free `Iter` / `a{sv}` builder), `pipewire` (one-time `pw_init`, `PwLoop`, `PwProperties`, `PwCore`, `PwStream`), `unicode` (graphemes, NFC, UAX #14 line breaks, UAX #9 BiDi visual reordering, UAX #29 word/sentence breaks), and pure DerpL `rune` (reactive `Signal`/`Memo`, persistent text shaping cache, Flexbox/CSS Grid, spring/Bézier motion, anti-aliased `PathBuilder`, FreeType/HarfBuzz/Fontconfig text, CPU/Pixman & Vulkan-first 2D renderers, Wayland `xdg-shell` + `wp_fractional_scale_v1` + `zwp_text_input_v3` IME, AT-SPI2 D-Bus accessibility, rich widgets/events, and `UiStyle { ..default }`).

The DRM package's `kms.probe_connectors::[N](path, inout outputs, modes)` opens a card read-only with close-on-exec and issues only resource and connector queries. Supply an array of `N` entries initialized with `Connector.empty()` and a nonempty mutable `DrmModeInfo` scratch slice large enough for one connector's cached modes. On success the returned count identifies the valid prefix. Insufficient capacity returns `DrmError.BufferTooSmall`. `Connector.from_info(info, modes)` applies the same selection to an existing query. Each entry exposes the sysfs suffix through `name()` (for example `HDMI-A-1`), `connected`, `mm_width`, `mm_height`, and the first preferred mode's `width`, `height` and `refresh_mhz`. Without a preferred mode the first mode wins. Missing modes yield zeros. Refresh uses rounded timing data when available and otherwise the reported whole Hz converted to mHz.

The image package borrows tightly packed straight-alpha RGBA8 `Image` values. `resize_rgba_cover` maps destination pixel centers into a centered crop at a uniform scale, clamps edge samples and filters in premultiplied alpha. It returns an exact-size straight-alpha surface with transparent black for zero output alpha. Both surfaces must have nonzero dimensions and fit the 256 MiB limit. `rgba_to_rgb` copies RGB888 in row order, including hidden colors, without compositing. `blend_rgb` accepts equal-length byte slices (including empty slices) and writes each channel as `(a * (den - num) + b * num + den / 2) / den` with integer division. Invalid weights (`den == 0` or `num > den`) return `Invalid`, and unequal lengths return `ShortBuffer`. Validation precedes all writes.

In `dbus`, `Iter.open_array` takes one element signature. It validates the complete array type, so dict entries such as `{sv}` and `{sa{sv}}` are valid elements. An invalid signature, embedded NUL or element longer than 254 bytes marks both iterators as failed.

Call `Iter.open_dict` and use the child iterator’s `append_dict_*` methods for strings, string arrays (`Slice[Slice[u8]]`), booleans, i32, u32, i64, u64, f64 and object paths. Each writes one `{sv}` entry. Close the array with `end` and check the parent’s `failed` flag. On input, position the iterator on the `a{sv}` array itself. Each lookup scans from the first entry without advancing the caller. `dict_get_bool` and `dict_get_u32` return `None` for absent keys or mismatched types. `dict_get_i32`, `dict_get_i64`, `dict_get_u64`, `dict_get_f64` and `dict_get_byte` write the matching scalar to an `inout` argument and return true, leaving it unchanged on failure. `dict_get_str_into` copies a string into a `StrBuf`. A single object path does not match a string. `dict_get_str_array` clears the supplied `LinearVec[StrBuf]` and copies strings (`as`) or object paths (`ao`) in order. Empty arrays of either type succeed. A miss, type mismatch or allocation failure returns false and leaves the vector empty.

`DbusConnection.server_id` returns the SASL server GUID as an owned `Ok(Some(StrBuf))`. Dispose the buffer after use. A null result from libdbus yields `Ok(None)` and a failed copy yields `Err(DbusErr.MessageAllocFailed)`. The GUID can differ from the bus ID returned by `org.freedesktop.DBus.GetId`.

`DbusConnection.list_names` returns an owned `LinearVec[StrBuf]` of bus names. `get_name_owner` copies the owner into the supplied buffer. An unowned name yields `DbusErr.ReplyFailed`. `get_property`, `get_all_properties` and `get_managed_objects` return owned replies with signatures `v`, `a{sv}` and `a{oa{sa{sv}}}` respectively. Keep the reply alive while reading with `Iter`, then dispose it. `set_property_bool` and `set_property_f64` call Properties.Set with a boolean or double variant and dispose the reply. These blocking calls take a timeout in milliseconds (-1 selects the bus default).

In `input`, `Keymap.build` requires `Alloc`, `Ffi` and `Block`. It stores the XKB text in a rewound, sealed memfd using `std.linux.ipc.memfd_create_sealed`. The reported size includes the terminating NUL. Snapshot failures return `KeymapError.System(errno)`. The keymap owns the descriptor until `close`.

### SDK package contracts

Each package declares an entry module, a test module and an `[sdk]` table in its manifest. The `level` describes the tested scope. `abi` covers data layouts and calculations, `resource` covers owned handles and their lifecycle, `protocol` covers a codec or protocol operation, and `service` covers a running application or client. A level describes only the scenario in that package. For example, the DRM package provides mode calculations and the PipeWire package manages a main loop and negotiates stream parameters. Display modesetting and audio routing require additional application code.

For PipeWire audio and video, `PwStream.connect` sends zero parameters. `connect_with_params` and `update_params` borrow a slice of pointers to eight-byte aligned SPA pods for the call. `SpaPodBuilder.begin` borrows mutable byte storage for one object. Add properties, then call `finish` to patch the body size and get the total byte count. `build_video_raw_format_pod` and `build_video_buffers_pod` return owned byte vectors. The latter requests one block per buffer, prefers the minimum buffer count and takes a bit mask such as `1u32 << SPA_DATA_MemFd`.

For PipeWire graph discovery, attach `PwCoreEvents` with `pw_core_add_listener_raw(core.raw_ptr(), ...)`. The core pointer is borrowed. `PwCore.get_registry` returns a registry proxy or `PipeWireErr.RegistryFailed`. Register `PwRegistryEvents` with `pw_registry_add_listener_raw`, call `sync` and iterate the loop until the matching core `done` sequence. During a global callback, `spa_dict_lookup_slice` borrows a value from the supplied `SpaDict`. Copy any value needed after the callback. Bind a global with `pw_registry_bind_raw` using its interface name and a version supported by both ends. The `PW_TYPE_INTERFACE_Node()`, `PW_TYPE_INTERFACE_Device()` and `PW_TYPE_INTERFACE_Metadata()` helpers return static C strings.

Use `pw_proxy_add_object_listener_raw` with `PwNodeEvents`, `PwDeviceEvents` or `PwMetadataEvents` for the matching proxy. Use a separate hook with `pw_proxy_add_listener_raw` and `PwProxyEvents` for proxy lifecycle events. Keep hooks, event tables and callback data at stable addresses until destruction. Raw calls require live objects of the matching interface and valid arguments. A null bind result or negative method result indicates failure. Destroy bound proxies and the registry once with `pw_proxy_destroy_raw` before disposing the core.

Subscribe to or enumerate `SPA_PARAM_Props` on a node. In its param callback, `parse_spa_props_pod` requires a complete eight-byte aligned pod readable through its declared size. For an independently sized buffer use `parse_spa_props_bytes`, which also checks the available length. Both replace a `SpaPropsSnapshot.new()` value only on success, skip unknown properties, distinguish absent mute flags from false and retain the first 16 linear channel and monitor volumes. To change only selected properties, start a `SPA_TYPE_OBJECT_Props` object with id `SPA_PARAM_Props`, add `bool_prop` or `float_array_prop`, call `finish` and pass the aligned pod to `pw_node_set_param_raw`. Device parameter methods also expose route enumeration and updates. Metadata changes use `pw_metadata_set_property_raw`.

Keep the `SpaHook`, `PwStreamEvents` and listener data at stable addresses until stream destruction. Use `fn_addr` on C exports with the matching PipeWire callback signatures. Leave unused slots zero. With `PW_STREAM_FLAG_RT_PROCESS`, process callbacks must be realtime safe. A null `dequeue_buffer` result means no buffer is available. Return each dequeued buffer once with `queue_buffer`. Its planes and mapped bytes expire on return. `SpaData.mapped_span` exposes only the first contiguous part of a wrapped chunk and returns a null pointer and zero length for unmapped storage.

The `profile` is `no-alloc`, `freestanding` or `linux`. The index checks each module using the corresponding compiler flags. `errors` describes failure and cleanup, `scenario` identifies coverage, and an optional `prepare` path names a native build step. Query results include the contract, version, native linkage, dependencies and test path. The matrix installs each package in dependency order, writes its lock and runs its tests again from the isolated installation.

### Rune and Unicode packages

On Linux, `rune.run::[T]` borrows the model exclusively on the UI thread until the native loop returns. The callback receives a borrowed, non-transferable `Frame` and an `Event`. Input bytes are valid only for the callback. Copy text into owned storage to retain it. On Start supply one complete root, with balanced containers at depth at most 64. On later callbacks an empty update retains the previous tree. Each button or input needs a unique nonzero `Target` identity. A callback can return `UiError` to stop the loop. `Frame.arm` requests a wake at a monotonic deadline. The caller checks due timers and rearms the next deadline.

A worker owns a `Wake` and must close it. `tasks.Inbox[T, N]` transfers a message on successful post and returns it on failure. Each drain handles up to N entries and checks the registry at delivery. The caller supplies both a live visitor and a disposal function. Revoke registrations, cancel blocked producers, join workers and consume the inbox to dispose remaining payloads. See the [complete lifecycle](tests/fixtures/rune/client.derp).

The independent `unicode` package uses utf8proc for grapheme boundaries, NFC and case-folded NFC. It accepts validated UTF-8 by length, including embedded zero bytes.

### Database resource lifetimes

SQLite `Transaction` and PostgreSQL `PgTx` are linear, thread-local scoped guards. A successful `begin_tx` borrows the connection through `commit` or `rollback`. A move or close during that borrow is DL3002. The borrow allows statements through the connection. SQL issued while holding a token must leave transaction control to the token.

SQLite reports the original commit error, the recovery result and whether the transaction remains active. A failed reset still clears bindings. Closing the connection and finalizing a statement consume their owner and return a result. During error cleanup the first operation error takes precedence. PostgreSQL rejects nested transactions and embedded NUL in text arguments. A server response of ROLLBACK to COMMIT yields `PgErr.RolledBack`.

### Selected modules
- `std.core.units` — phantom-typed `Addr[Space]`, `Offset[Space]`, `Point2[Space]`, `Size2[Space]`, `Rect2[Space]`, `Scale[From, To]`, `ScaledUnits[Domain, STRIDE]`, `SeqNum16`, `SeqNum32`. Rectangle endpoints use `i64` to fit signed origins plus unsigned dimensions. Scaled counts require a nonzero stride and a representable byte size. The constructors and rounding conversions return `None` on failure.
- `std.core.measure` defines `Measurement[Unit, Stage]`. Each measurement holds an optional offset and a `MeasurementRun` identifying the run, binary, device and input. Only equal units and stages type-check. `checked_sum` rejects mismatched identities or overflow. A missing observation propagates as a missing value, distinct from a measured zero.
- `std.core.path` & `std.alloc.path` — freestanding pure slice path helpers (`path_is_abs`, `path_file_name`, `path_extension`, `path_parent`, `path_has_traversal`) and allocating `path_join`.
- `std.core.hash`, `std.core.crypto`, `std.core.aead`, `std.core.digest`, `std.core.x25519`, `std.core.ed25519`, `std.core.argon2`, `std.core.uuid`, `std.core.jwt` — freestanding `Hash`/`KeyHashEq`, FNV-1a, SipHash-2-4, constant-time `ct_eq`, CRC32, SHA-1/256/512 (`sha256_hex`), HMAC, BLAKE3, HKDF-SHA256, PBKDF2-HMAC-SHA256, ChaCha20-Poly1305, AES-128-GCM and AES-256-GCM, RFC 7748 X25519, RFC 8032 Ed25519, RFC 9106 Argon2id, hex/base64url, UUIDv4/v7, and strict HS256 JWT (`alg`/`exp`/`nbf` validation). Allocating Base64/Base64url helpers live in `std.codec.base64`.
- `std.core.datetime`, `std.core.net`, `std.core.elf`, `std.core.tar`, `std.core.test`, `std.core.math`, `std.core.intrusive` — freestanding UTC calendar + ISO-8601/HTTP-date formatting (`std.linux.time.{format_iso8601, format_http_date}` for `StrBuf`), IPv4/IPv6 `IpAddr`/`SocketAddr`, ELF64 validation + symbol/dynamic/relocation tables, POSIX ustar initrd reader, zero-`Panic` assertion helpers, IEEE-754 math, and intrusive red-black tree.
- `std.kernel.{hw, dma, mmio, paging, arch, trap, sync, alloc, bus, virtio, elf, acpi, fdt}` — complete freestanding `--no-alloc` OS foundation for x86_64 and AArch64: target-gated CPU/MSR/GDT/IDT/CR0-4/CPUID/FS-GS/EL1 sysreg/GICv3 ICC/PSCI HVC+SMC/TLB/cache/barrier/IRQ (`irq_save`/`irq_restore`/`irqs_enabled`) primitives (`arch`), `@repr(C)`/`@packed` trap & syscall frames (`X64TrapFrame`, `X64SyscallFrame`, `X64DescriptorTablePtr`, `X64IdtGate`, `X64Tss64`, `A64TrapFrame`, `X64PageFaultErr`, `A64EsrEl1`, portable `SyscallArgs`) + hardware-backed `@proof_cap(IrqMasked)` linear `IrqSaveToken` (`trap`), IRQ-safe `IrqSpinMutex[T]`/`LinearIrqSpinMutex[linear T]` + `PreemptCounter` (`sync`), x86_64/AArch64/Sv48 PTE bitfields + `PageTable512` 4-level walkers + `is_canonical_x86` + `flush_tlb` + `PagePerm` + callback-based 4K mappers/unmappers `map_4k_{x86,arm64}`/`unmap_4k_{x86,arm64}` (`paging`), `FrameBitmapAllocator`/`DynamicFrameBitmap`/`BuddyAllocator` (`mark_reserved_range`)/`SlabPool`/`LinearSlabPool`/`BumpHeap`/`FreeListHeap` (`alloc`), PCIe ECAM + BAR + capability walker (`bus`), VirtIO 1.2 `SplitQueue` (including volatile DMA-safe `dma_push_avail`/`dma_has_used`/`dma_pop_used`) + `VirtioMmio` transport driver + PCI cap constants (`virtio`), freestanding ELF64 kernel loader/W^X validator (`ElfLoadPlan`, `plan_load`, `load_segments`, `apply_relative_relocs`, `AuxvEntry`) (`elf`), ACPI RSDP/RSDT/XSDT/MADT (including AArch64 `GICC`/`GICD`/`GICR`/`GIC_ITS`)/FADT/MCFG (`acpi`), and big-endian Flattened Device Tree (DTB) parser (`fdt`).
- `std.alloc.io` — buffered readers and writers (`BufReader`, `BufWriter`) with partial-error recovery.
- `std.protocol.{http1, http, url, sse, mime, multipart}` — streaming HTTP/1.1, chunk encoder, response builder, route matching, Server-Sent Events parser/writer (`sse_frame`), MIME registry, and multipart streaming parser/writer (`Part`, `next_part`, `MultipartWriter` with CRLF/NUL protection).
- `std.core.bytes` — freestanding `@derive(std.core.bytes.Pod)` (compile-time no-padding/no-bool/no-pointer validation), `ByteReader`, `ByteWriter`, `slice_as_pod_bytes`, and `copy_pod_from_bytes` for zero-`RawPtr` binary parsing/serialization.
- `std.core.{retry, telemetry, layer}` & `std.linux.{telemetry, config, io_uring}` — Effect-TS-style freestanding `Schedule`/`retry`/`retry_if` (built on fallible `Clock` + `Rng`), contextual `Tracer`, `ActiveSpan` (`SpanContext`), `Metrics`, W3C `Traceparent`, `FixedHistogram`, thread-safe `PromRegistry` (Prometheus exposition format), `LayeredConfig` (`Default < File < Env < Cli`), raw-syscall Linux `IoUring`, and LIFO `Scope`/`bracket`/`bracket_mut` resource composition.
- `std.codec.{json_dom, json, schema}` & `std.alloc.json` — `JsonWriter` (compact or 2-space `pretty()`, non-finite `f64` guarded to `"null"`, typed `field_*`/`elem_*`/`field_opt_*` and imperative `begin_*`/`end_*` builders), mutable arena `JsonDoc` (`parse`, `parse_prefix`, `new`, `add_*`, `array_push`, `obj_set`, `obj_remove`), streaming `NdjsonReader`, O(N) `@derive(std.codec.json.Json)` with absent `Option[T]` defaulting to `None`, `json_stringify`/`json_parse`/`json_write_value`/`json_write_field`, freestanding zero-allocation pull-scanner `std.alloc.json.JsonScanner`, and `@derive(std.codec.schema.Schema)` declarative validation accumulating all JSONPath errors (`$.a.b[0]`), linear array traversal, `LinearVec` rollback decoding, custom `decode_refined`, arbitrary-arity enum support, JSON Schema (draft 2020-12), OpenAPI 3.1 `OpenApiBuilder`, and TypeScript type generation.
- `std.core.sync.SpinOnce[T]` & `std.linux.mutex.{OnceLock[T], LazyLock[T]}` — safe thread-safe one-time initialization usable in `static` items with zero `RawPtr` at call sites.
- `std.linux.{ffi, cli, effect, signal.SignalFd, fs, inotify, proc, net, fd, ipc, epoll}` — `CString` FFI helpers, typed `CliParser`, `SystemClock`/`SystemRng`/`StderrLogger`, epoll-compatible `SignalFd` (signals `1..=64` excluding `SIGKILL`/`SIGSTOP`, plus `try_read_info` decoding `SignalInfo`), `Epoll` (`add`/`modify`/`add_token`/`modify_token`/`wait_ms` and `EpollEvent` predicates), `Inotify` non-blocking filesystem watcher, portable `std.linux.ipc` (`UnixSeqpacket`/`UnixSeqpacketListener`/`UnixSeqpacketPair`, multi-FD `SCM_RIGHTS` + `SCM_CREDENTIALS`/`SO_PASSCRED` via `send_fds`/`recv_fds`/`ScmFds`/`RecvPacket`, `PidFd`, and sealable `MemFd`), `File.metadata`/`stat_fd`/`metadata_at` (with portable `statx` `btime`/`ctime`/`dev_major`/`dev_minor`)/`rename_noreplace`/`set_file_times`/`create_temp_file`/`ReadDir`/`realpath_into`/`MappedMem`/`memfd_create`/`memfd_create_flags`/`fd_add_seals`/`fd_get_seals`/`sendfile`/`copy_file_range`/`ftruncate`/`chmod_path`/`symlink_path`/`readlink_path`/`flock_fd`/`File.pread`/`pwrite`/`getcwd`/`chdir`/`Stdin`, `ExitStatus` (`Exited`/`Signaled(sig, dumped)`)/`signal_name`/`Command.env`/`kill_pid`/`waitpid_*`/`page_size`/`setenv_slice`/`unsetenv_slice`, `BorrowedFd.try_send`/`try_recv`, and `UnixDatagram.{from_owned_fd, duplicate_from, send_fd_payload, recv_fd_payload}` (`SCM_RIGHTS`).
  - `std.linux.fs.statvfs(path: Slice[u8]) -> Result[FsStat, FsErr] can(Alloc, Ffi, Block)` reports the containing filesystem’s block and fragment sizes, total, free and unprivileged-available block and inode counts, mount flags and maximum filename length. Embedded NULs yield `EINVAL`. The call retries `EINTR` and preserves errno in `FsErr.code`. `FsStat.total_bytes()`, `free_bytes()` and `available_bytes()` multiply the corresponding block counts by `fragment_size`, saturating at `u64.MAX`. `used_bytes()` subtracts free blocks from total blocks with a floor of zero before the same conversion.
  - `std.linux.ipc.sd_notify(state)` reads `NOTIFY_SOCKET` and returns `Ok(false)` when unset or empty, or `Ok(true)` after sending. `sd_notify_socket(socket_path, state)` uses the supplied destination independently of the environment and returns `Ok(())` on success. Both send the state bytes verbatim as one Unix datagram and report errors as errno. Destinations must be absolute filesystem paths (up to 107 bytes) or Linux abstract names (up to 108 bytes including the leading `@`, encoded as NUL without trailing padding). Invalid prefixes and embedded NULs return `EINVAL`, oversized paths return `ENAMETOOLONG`.
  - `std.linux.ipc.memfd_create_sealed` writes all bytes, rewinds and seals against writes, growth, shrinkage and further seal changes before returning a close-on-exec `OwnedFd`. Empty snapshots are valid. Failure closes the temporary descriptor and returns errno.
  - `UnixSeqpacket.into_fd` transfers endpoint ownership without duplicating the descriptor. `send_fds` borrows up to 16 descriptors. `recv_packet` installs them close-on-exec. Check `truncated` before using a packet and dispose it to close untaken descriptors.
  - Apply `std.linux.net.set_socket_read_timeout_ms` and `set_socket_write_timeout_ms` to a borrowed socket. Zero disables the corresponding timeout. Blocking packet calls report expiry as `WouldBlock` (`EAGAIN`), while `recv_packet(dst, true)` returns `Ok(None)` on an empty queue. Use `BorrowedFd.set_nonblocking` for persistent nonblocking I/O.
- `std.core.fmt` defines `FormatSpec` with `kind`, `width` and `zero_pad`, and `FmtError` with variants `Full` and `Alloc`. A writer implements `write_slice(inout self, bytes: Slice[u8]) -> Result[(), FmtError]`. `FixedWriter::[N].new()` uses fixed storage and retains the prefix in `bytes[..len]` on overflow. `StrBuf` can allocate.
- `try fmt_into(inout writer, "id={:08X} {:?}", id, value)` borrows the writer once, evaluates inputs left to right once before writing, and propagates the first error. The format must be a literal. Specialization decodes escapes and expands calls before checking. Unmatched braces, unsupported specifiers, invalid argument counts, and width overflow are errors.
- `{}` displays numbers, booleans and byte strings. `{:x}`, `{:X}` and `{:b}` render same-width unsigned integer bits. Width is a minimum including sign and prefix. Padding follows the sign or prefix, with spaces for `{:8x}` and zeros for `{:04x}`. `{:p}` prints `0x` followed by target-width hexadecimal digits without dereferencing. Use `{{` and `}}` for literal braces.
- `{:?}` supports nested values with `@derive(std.core.fmt.Debug)` or a manual `debug[linear W](self, inout writer: W) -> Result[(), FmtError] can(W.write_slice)`. Derived methods access fields in their defining module and visit all payloads of the active enum variant. Concrete writer and debug effects apply at each formatting call.
- `std.core.text` — stack-allocated `SmallStr[N]`, UTF-8 validation, integer parsing, ASCII folding, comparison and slice search.
- `std.alloc.str` — `StrBuf` and allocating text operations.
- `std.alloc.vec` — `Vec[T]`, `Box[linear T]`, and `LinearVec[linear T]` for heap-owning linear values.
- `std.core.arena` — fixed `Arena[T, N]`.
- `std.alloc.slot_map` — generational `SlotMap[T]` with `TypedHandle[T]` and ownership-preserving `LinearSlotMap[linear T]`.
- `std.alloc.map` — `U64Map`, keyed SipHash-2-4 `StrMap[V]`/`LinearStrMap[linear V]`/`StrSet` (`.with_seed`), and generic `HashMap[K, V]`/`HashSet[K]`.
- `std.core.units.Addr[Space]` and `Offset[Space]` use checked arithmetic. Rounding accepts nonzero power-of-two alignments. Invalid alignment and overflow yield `None`. `covers(base, length, offset, count)` validates a nonempty subrange of a nonempty extent. The last byte may be at `u64.MAX`.
- `std.kernel.hw` defines `Physical`, `Virtual`, `Device` and `User` domains. Numeric addresses confer no access rights. `identity_dma` requires `Assume`. The two virtual pointer conversions require `RawPtr`. `UserSpan.checked` checks the numerical extent and alignment. Each read or write delegates translation, permissions and fault recovery to a scoped platform callback. The callback reports partial progress through `std.core.io.IoError`. Decode and validate the representation before constructing a typed value.
- `std.kernel.dma.Mapping[T]` holds the backing owner for an admitted device extent. A transfer keeps the backing inaccessible until completion for the matching device and submission or an attested quiescent reset. Unmapping returns the backing. Rejected transitions return the original owner. The platform supplies cache maintenance and barriers. See [lifetime tests](tests/pass/dma.derp).
- `std.kernel.mmio` — `MmioRegion` (including bounds/alignment-checked dynamic `{read,write}_u{8,16,32,64}`), `StridedRegArray`, `RoReg`, `WoReg`, `RwReg` (with `.modify`), `W1cReg`, `W1sReg`, `MaskedHi16Reg`, and `OrderedBarrier`.
- `std.core.refined` — `NonZeroU*`, `BoundedU*[MAX]`, `AlignedU*[N]`/`AlignedUsize[N]`, `Index[N]` (`self < N`), `Capacity[N]` (`self <= N`), and `NonEmptyArray[T, N]` (`static_assert(N > 0)`). Constructors return `Option` with `ensures` contracts, so `derp verify` can use the refinement at call sites and `--verify-elide-checks` can drop bounds checks proven redundant (e.g. `Index[N]` used as a slice index).
- `std.linux.rand.fill_bytes` borrows a mutable slice. Entropy acquisition requires `Block` and `Ffi`. `uuid_v4` appends a compact or hyphenated UUID only after all random bytes are available.
- `std.linux.posix` defines Linux error codes and `Rejected[T]`, which always contains the original item and the failure code. Allocation failure returns `ENOMEM`. pthread creation and initialization errors retain the exact code returned by the OS.
- `std.linux.mutex` provides fallible `RawMutex.new()`, `Condvar.new()` and `Mutex::[T].new(move item)`. The last returns `Rejected[T]` on failure. `Mutex.with` gives its scoped callback exclusive access until the callback returns.
- `std.linux.thread` transfers any owned `T: Send` through `spawn`, `ThreadGroup.start` or `ThreadPool.submit`. Each returns `Rejected[T]` if the item was never transferred. Consume a standalone handle by joining or detaching it. Consume a group by joining all its workers. A pool has one submitter, an initial worker count, a maximum count and a bounded FIFO of capacity `N`. A full FIFO returns `EAGAIN`. Temporary workers exit when the FIFO empties. Their handles are joined before reuse or at shutdown. Shutdown drains accepted jobs and joins all workers before releasing the queue.
- `std.linux.concurrency` — `BoundedChannel[T, N]` with explicit capacity, cancellation and deadlines. A failed send returns the original item and a typed `WaitError` in `Unsent`. `send_until` and `recv_until` use the selector priority rules even for an immediately ready channel. Closing wakes readers and writers and leaves queued items available to readers. `drain_batch` takes a `std.linux.measure.BatchProbe` with a run identity, removes at most four items per lock acquisition, invokes the visitor in FIFO order after unlocking and reports wait and hold times separately in nanoseconds.
- `std.linux.buffered` — Construct `Lines` with a byte limit and a `std.linux.measure.LineProbe`. Passing `None` to `LineProbe.new` disables measurement. Otherwise `lines.probe.observation()` reports bytes scanned and copied by the latest `next` call with the original run identity. The newline is scanned but excluded from the copy. Both values are absent before the first call.
- `std.core.sync` — `SpinLock`, `Cell[T]`/`LinearCell[linear T]`, `SpinMutex[T]`/`LinearSpinMutex[linear T]`, `IrqLock[T]`/`LinearIrqLock[linear T]`, `RwLock[T]`/`LinearRwLock[linear T]`, `OrderedMutex[T, LEVEL]`/`LinearOrderedMutex[linear T, LEVEL]`, `SpinOnce[T]`/`LinearSpinOnce[linear T]`, `TicketLock`, `SeqLock[T]`, `CacheAligned[T]`/`PerCpuSlot[T, MAX_CPUS]`, `WaitQueue[N]`, `IrqGuard`, `CpuPin`, `AtomicCounter`, `SpscRing[T, N]`, `WaitSignal`, and `poll_until_attempts`.

---

## 8. Diagnostic Codes

`derp check --json <entry>` emits one JSON object per diagnostic on stdout. Uniform `--json` schema 1 output is supported across `check`, `verify`, `test`, `miri`, `build`, `dump-mir`, and `bin/derp-test`. Schema 1 diagnostic fields are `schema`, `severity`, `code`, `file`, `line`, `column`, `message` (with optional `state_hint` on `DL300x`/`DL310x` and `counterexample` on failed `verify` conditions). Source coordinates use one-based byte positions. Unknown positions are null. A successful check with no warnings emits no records. Tool invocation and dependency preparation can fail outside semantic analysis, so always check the exit code. The LSP advertises UTF-16 with zero-based positions and echoes the document version on open and change notifications when available.

CLI diagnostics and inspection records label byte positions with `encoding` equal to `utf-8` and `base` equal to 1. A loaded source has a `source_version` of `sha256:` followed by the lowercase digest of the parsed bytes. An optional `edits` array refers to that file and that version (emitted for machine-applicable fixes including `DL4001`, `DL3004`, `DL2011`, and `DL3101`). Each suggested replacement carries a half-open range, `original` and `replacement`. Reject stale versions or different original bytes. Use `derp fix [--dry-run] [--json]` to apply verified edits atomically and run the `recheck` argument vector from the same directory and SDK environment without shell interpolation. Suggestions never introduce trust, Assume or a discarded Result. `derp fmt` supports `--stdin`, `--check`, `--write`, and multi-file/directory formatting.

`derp inspect <entry> --line 3 --column 5` uses one-based lines and UTF-16 columns. It follows the selected token through specialization and MIR lowering. Function calls and methods report the resolved signature and declaration file, effects, parameter modes, result properties and any recorded expansion origins. The returned signature may contain a specialized name. A request at a plain binding or local use can return `kind` equal to `local` or `parameter`, with `type`, `mode`, `linear`, `non_copy`, `mutable`, `contains_view` and `must_consume`. A borrowed linear parameter is non-copyable and does not transfer cleanup to the callee. For an owned binding, `must_consume` describes its obligation at initialization. This is not a statement about whether it has already been moved at the cursor.

`derp inspect <entry> --public` emits one JSON record per public source declaration in the entry and its loaded dependencies. Use `file`, `owner`, `name`, `line` and the signature to distinguish declarations and subscript modes. The `result_type` names the declared result and `error_type` identifies the error payload of Result. `--calls` follows resolved edges from tests and other entry module functions. Each record identifies a public use by `operation` (call, subscript, construct, constant, function_value, binding, type_argument or derive). The selected root and its line appear in `entry` and `entry_line`. A test root takes priority. The `test` field indicates static reachability from a test and `direct` means the root contains this use. The caller file and `caller_version` follow inlined subscript bodies back to their own declarations. The record's file, version and declaration line identify the callee template. The caller file and line identify the use.

`derp inspect <entry> --state --line N --column M` takes the same UTF-16 input coordinates at the first token of a statement. Each reachable lowered instance produces one point before that statement, including its half-open byte range and function. Empty points mean no reachable match. Bindings include shadowed names marked invisible, local IDs, modes, types, current dataflow state and outstanding obligations. A live owned linear value remains an obligation until consumed, including by pending cleanup. Cleanups appear in execution order with error-only actions marked. A single-owner rollback identifies the local in `owner` and disappears from the pending list once the owner transfers. Loans identify aliases, places, owners where local, exclusivity, lexical scope, origin and a reachable last use where applicable. Effects include live proof capabilities. The query is error-tolerant: when MIR dataflow reports errors, the response sets `"has_errors": true` and `"error_count": N` while still emitting the lowered state points.

Run `python3 tools/sdk_index.py` to generate schema 6 at `target/sdk-index.json`. The index records module hashes, checked profiles, package manifests, dependencies, declared effects, owned parameter transfers and up to five distinct checked use sites per symbol. All indexed file names, including effect paths and instantiation origins, are relative to the SDK root. Query results include `example_versions` for both use and entry files. The index groups `linkage` counts by callables and other declarations. Each example names a release suite in `matrix_check`. The matrix verifies that every named suite passed. A type argument can be inferred and a binding can arise from a pattern. These links do not establish runtime branch coverage. Index generation executes the specification samples under sanitizers. Query with `--query INDEX`, `--resource TYPE`, `--mode in|inout|own`, `--result TYPE`, `--profile hosted|freestanding|no-alloc` and `--allow EFFECTS`. Use `--lock-level N` to enforce an ordered lock budget. Unknown generic levels are excluded when filtering. An explicit effect list without a lock level permits no ordered acquisition. Inspection publishes `lock_bound` as null, a concrete maximum, or a const parameter and strictness. Repeated generic arguments must agree between the resource and result. An explicit effect list excludes functions with unresolved propagated effects. An empty list requires no declared effects. A candidate still requires checking generic bounds, lifetimes and remaining arguments at the call site. A transferred item may return inside an error such as `Unstored[T]`.

`generic_parameters` preserves type bounds, permission to accept linear types, constant types and erased effect parameters. `member_uses` lists direct accesses on a type parameter or a formal parameter of that type, including conditional paths before expansion. It describes source expressions and may include shadowed names. It does not infer a complete interface through local variables or reflected fields. `specializations` lists concrete argument lists checked in this invocation. An empty list supplies no evidence for a particular substitution. Generic declarations omit unresolved ownership facts.

For a view, `borrows` lists direct MIR borrow operations on named locals and `local_origins` lists possible named local storage sources across reachable assignments. Neither list includes every static or external source. For nominal types, `methods` lists visible concrete methods, including static functions. Field names, builtins and uninstantiated parameters may return null. A token in a template that resolves to different locals or callees in multiple specializations returns null. The LSP uses the same lookup for hover and definition. Definition navigation targets the declaration line.

For functions with MIR, `direct_calls` lists individual direct calls. `effect_paths` is a breadth-first tree through direct calls to functions with declared effects, including implicit FFI at extern declarations. Parent 0 denotes the inspected function. Other parent IDs are one-based indices in the array. Each edge reports a call line in its parent, a declaration file and line, a signature and effects. Each callee occurs once. The limit is 64 entries, with an explicit `effect_paths_truncated` flag. These edges indicate possible routes, not guaranteed runtime execution or effect propagation through trust blocks.

Each entry in `related` can identify a declaration, an active borrow, a reflected field, a derive site or a specialization request (`role` equal to `declaration`, `borrow`, `field`, `derive` or `instantiation`). The first request for a shared specialization is retained. The LSP presents these sites in `relatedInformation`. For imported templates, it can anchor the error at the requesting document and link to the definition. The `inspect` output can include `origins` for generated functions and their call paths.

Source ranges are half-open. Semantic diagnostics can include `end_line` and `end_column` in the same one-based byte coordinates as the start. In particular a type compatibility error reports the mismatched `expected` and `actual` types as strings, including for a nested payload or tuple element. The LSP reports these types under `data` and translates both endpoints to UTF-16, including an imported template's definition in related locations. For a conflict with a live borrow, the primary range identifies the access. The related roles `borrow` and `last_use` identify the origin and a use keeping that loan live on a reachable path. A loop may put the use before the conflict in source order. A lexical lock is governed by scope and can omit the use. Diagnostics for proof obligations identify the missing capability or the active proof restricting a blocking call. Synthetic nodes and some MIR errors have only a line. Diagnostics can include related declarations and suggestions. Check for field presence before applying edits. `verify --json` emits separate condition and coverage records. An assumption is a premise. An unknown or skipped body has no complete proof.

Identify a concrete declaration by `file`, `owner` (empty for free functions), `function` and `declaration_line`. The owner includes the specialization, for example `Pair__64`. A `call` record with `status = direct` gives the callee file, owner and name (`label`). A direct edge alone provides no proof of its target. The verifier reports indirect calls even in skipped modules. Modular postconditions can transfer facts from exhaustive two-arm matches over Option and Result, including nested boolean matches. Unsupported expressions supply no assumption to the caller.

`tools/proof_coverage.py MANIFEST --out REPORT` enforces freestanding, allocation-free proof sets. Each TOML `[[proof]]` names an entry relative to the manifest, a module relative to that entry, and an owner. Each `require.METHOD.conditions` maps operation labels to minimum proved counts. The gate rejects a missing specialization, empty coverage, failed conditions, unknown calls, assumptions other than budgeted runtime preconditions, unbudgeted raw writes and calls outside the group unless listed explicitly under `boundary`. It includes the coverage of those boundary calls for review. Additional repository tooling includes `tools/coverage.py` (LLVM source-mapped line/region coverage), `tools/query_project.py` (project symbol index and impacted-test selection), `bench/run_ab.py` (A/B benchmark runner), and `tests/matrix.py --sdk-only` (standalone SDK verification matrix).


| Range | Subsystem | Key Codes |
|---|---|---|
| `DL1000–DL1999` | Lexer & Parser | `DL1001` unexpected token, `DL1002` unterminated literal, `DL1003` invalid attribute, `DL1004` invalid borrow mode in type |
| `DL2000–DL2999` | Resolution & Types | `DL2001` undefined symbol / private field access, `DL2002` type mismatch / opaque by-value / invalid derive or ABI, `DL2003` missing explicit return, `DL2004` non-exhaustive match, `DL2005` second-class view (`Slice`, `dyn Interface`, `@scoped_guard`) escape, `DL2006` invalid const generic, `DL2007` invalid bitfield range / overlapping or misaligned `@offset`, `DL2008` failed `static_assert`, `DL2009` unsatisfied interface / signature mismatch, `DL2010` import disallowed by `[policy].allow_imports`, `DL2011` discarded Result, `DL2012` read-only pointer supplied for writable storage, `DL2013` incompatible pointer element types, `DL2014` duplicate declaration |
| `DL3000–DL3999` | Borrow & Linear | `DL3001` use after move, `DL3002` aliasing violation (`inout` overlap / lexical borrow lock), `DL3003` mutating immutable binding, `DL3004` missing call-site `inout`/`move`, `DL3101` unconsumed linear value, `DL3102` double-move / overwrite live linear value, `DL3103` inconsistent branch linearity, `DL3104` loop-crossing `errdefer` linear capture, `DL3105` linear type passed to non-linear `[T]` |
| `DL4000–DL4999` | Capabilities & Concurrency | `DL4001` missing capability in caller / released proof token, `DL4002` cannot `trust(...)` or `@proof_cap(...)` architectural capability, `DL4003` forbidden capability in `@irq_handler` or `!AcrossYield` (`Block` under `IrqMasked`/`PinnedCpu`), `DL4004` non-`Sync` type in `static` / `Send`/`Sync` bound violation, `DL4005` lock-ordering (`LockLevel`) violation, `DL4006` capability disallowed by `[policy]`, `DL4007` SDK layer or allocation profile violation |
| `DL5000–DL5999` | Codegen / CLI / Warnings | `DL5001` verification failed, `DL5002` invalid C ABI export, `DL5003` large copy warning, `DL5004` static stack frame exceeds `@max_stack(N)` budget |
