# DerpLang Language Specification (v0.4)

DerpLang is a statically typed, zero-GC systems language targeting ISO C23 (`-ffreestanding` and hosted environments). It is designed for OS kernels, drivers, and AI-assisted systems engineering: one unambiguous grammar, zero hidden control flow, zero trait solver, and compile-time enforcement of memory, linearity, and architectural capabilities.

---

## 1. Core Principles

1. **No traits, no proc-macros, no `'a` lifetimes, no implicit `Drop`, no unwinding.**
2. **Explicit local reasoning**: mutations (`inout x`), ownership transfers (`move x`), early exits (`try`, `return`), and privilege boundaries (`trust(...)`) are visible at the call site.
3. **Pure by default**: functions without `can(...)` cannot allocate, block, touch MMIO, dereference raw pointers, execute inline assembly, call foreign C code, or panic.
4. **Deterministic hardware representation**: integer widths are explicit, narrowing casts are explicit, bitfields lower to shift/mask operations on fixed-width integers (never C bitfields).

---

## 2. Lexical Structure & Types

### 2.1 Primitives
- Signed integers: `i8`, `i16`, `i32`, `i64`, `isize`
- Unsigned integers: `u8`, `u16`, `u32`, `u64`, `usize`
- Floating point: `f32`, `f64`
- Other scalars: `bool`, `()` (unit)
- Tuples: `(A, B)` / `(A, B, C)` with `.0`/`.1` indexing, `let (a, b) = expr;` destructuring (supports linear elements), tuple patterns in `match`, and structural `==`.
- Raw pointers (dereferencing requires `can(RawPtr)`): `*T` (const pointer), `*mut T` (mutable pointer)
- Fixed-size owned arrays: `[T; N]` where `N` is a compile-time `usize` constant
- Second-class views (cannot be stored in structs, enums, or arrays): `Slice[T]`, `MutSlice[T]`, `dyn Interface`, and `@scoped_guard` linear structs
- Function pointers: `fn(Params...) -> Ret` or `fn(Params...) -> Ret can(Caps...)` (including `LockLevel <= N`)
- Built-in generic sum types (in core prelude):
  - `Option[linear T]`: `Some(T) | None`
  - `Result[linear T, E]`: `Ok(T) | Err(E)`

### 2.2 Literals & Identifiers
- Decimal (`42`, `1_000_000`), hex (`0x1000`), binary (`0b1010_0101`), optional type suffix (`4096u64`, `0usize`).
- Strings: `"..."` (type `Slice[u8]`, NUL-terminated in rodata for C interop).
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

Use `name::[T]` for explicit function specialization in a call or as a function value. See [specialization examples](tests/pass/specialize.derp).

Type and integer arguments are distinct. A type in a const slot (or an integer in a type slot) produces `DL2006`. Function and method calls can infer type and const arguments from known argument types. For example, a parameter `items: [T; N]` matched against `[u8; 3]` supplies both `u8` and `3`. A parameter `live: Registry[N]` matched against `Registry[2]` supplies `2`. When the compiler cannot recover the shape before specialization, use explicit arguments.

Generic type application in expression position (`Type[args].method()`) is recognized when the type name is PascalCase or the first argument is type-like (a primitive, a generic parameter, or a PascalCase type). An all-caps type name with only const arguments is indistinguishable from `CONST[index].method()`; it is rejected with `DL2001` instead of being silently parsed as an index, so such types should use an UpperCamelCase name.

Attributes use `@name` or `@name(args)`:
- `@repr(C)`, `@packed`, `@align(N)`, and per-field `@offset(N)` (on `@repr(C)` structs; non-overlapping and aligned, `DL2007`)
- `@extern("C")` (foreign C function, variadic `...` function, `static`, or `opaque type`; accessing/calling requires `can(Ffi)`)
- `@export("C")` (export symbol with unmangled C ABI)
- `@abi("c" | "sysv64" | "win64" | "naked" | "interrupt")` and `@no_red_zone` (low-level calling convention / ABI attributes)
- `@derive(Eq, Default, Clone, Json, Debug)` (compile-time AST derives; `@json(rename = "...")` customizes serialized JSON field keys)
- `@test` (host unit test function: `fn name() -> Result[(), TestErr]` or `fn name()`)
- `@irq_handler` (entry point forbidding `Alloc`, `Block`, `IrqUnsafe`)
- `@scoped_guard` (on `linear struct`: marks a lock guard as a second-class view tied to its borrowed lock; cannot escape local scope or be stored in structs/arrays, `DL2005`)
- `@trusted_sync_shared` (on generic containers like `RwLock[T]`: `Sync` only when `T: Send + Sync`, unlike `@trusted_sync` which requires `T: Send`)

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
- Static methods are called as `Type.method(args)` (or `Type[Args].method(args)`).
- Instance methods are called as `val.method(args)`. Calling an `inout self` method requires `val` to be a mutable place (`var` or `inout`). Calling an `own self` method on a linear value requires `(move val).method(args)` or `Type.method(move val)`.
- **Field visibility**: struct fields are module-private by default (`pub field: T` makes a field publicly accessible). External modules cannot read, mutate, destructure, or construct struct literals with private fields (`DL2001`), preserving type invariants (e.g. `NonZeroU64`, `AlignedU64[N]`).
- **Cross-file package `impl` blocks**: additional inherent `impl Type { ... }` blocks may live in sibling files of the same package and access `Type`'s private fields.
- **Built-in derives (`@derive(...)`)**: expands directly in the compiler without proc-macros:
  - `Eq` -> `fn eq(self, other: Self) -> bool`
  - `Default` -> `fn default() -> Self`
  - `Clone` -> `fn clone(self) -> Self`
  - `Json` -> `fn to_json(self, inout out: StrBuf) -> Result[(), MemErr] can(Alloc)` with RFC 8259 string escaping and per-field `@json(rename = "...")` support.
- `bitfield Name(U)` automatically provides:
  - `Name.zero() -> Name`, `Name.from_raw(raw: U) -> Name`, `val.raw() -> U`
  - For each field `f`: `val.f() -> bool | U` and `val.set_f(v)` (on `inout self`) / `val.with_f(v) -> Name` (pure copy-update).

---

## 3. Ownership, Kind Lattice & Second-Class Borrows

### 3.1 Three-Level Kind Lattice
Every type has a statically computed kind:
`Copy < Affine < Linear`

1. **`Copy`**: primitives, raw pointers, function pointers, `distinct` over `Copy`, `bitfield`, and `struct`/`enum`/`[T; N]` whose fields are all `Copy` and not marked `linear`. May be freely copied and silently discarded.
2. **`Affine`** (future/non-copy non-linear handles if marked `affine` or containing non-Copy non-linear fields): moved on transfer, may be discarded if unused.
3. **`Linear`**: any `linear struct`, `linear enum`, or any `struct`/`enum`/`[T; N]` containing a `Linear` field (including `Option[PhysFrame]`, `Result[PhysFrame, E]`).
   - **Must be moved/consumed exactly once on every control-flow path.**
   - Cannot be silently overwritten (`x = new_val` on a live linear `var x` is an error) or dropped at scope exit.
   - **Elimination (destructuring)**: a `linear struct` is consumed by unpacking all of its fields: `let PhysFrame { addr } = move frame;` (or `let PhysFrame { addr: a } = move frame;`, or `let Marker {} = move g;` for a visible empty type). Each unpacked field becomes a new local binding; `Copy` fields may be discarded (or bound to `_`), while any nested `Linear` field remains linear and must itself be consumed.
   - Generic parameter `[T]` defaults to non-linear (`Copy | Affine`). Generic parameter `[linear T]` accepts *any* kind (`Copy | Affine | Linear`) and enforces that the generic body never silently drops or copies `T`.

### 3.2 Parameter Passing Modes
Functions declare one of three modes per parameter:

| Mode | Declaration | Call site | Semantics |
|---|---|---|---|
| Read-only borrow (default) | `x: T` | `f(x)` | Immutable view for the duration of the call |
| Exclusive mutable borrow | `inout x: T` | `f(inout x)` | Exclusive mutable place for the duration of the call |
| Owned transfer | `own x: T` | `f(move x)` (required for linear/affine vars; optional for Copy/literals/temporaries) | Transfers ownership into callee |

### 3.3 Second-Class Lexical Borrows & Aliasing Rules
- Borrows are **modes, not first-class storable types**. `struct Bad { p: inout u64 }` is a syntax error.
- `Slice[T]`, `MutSlice[T]`, `dyn Interface`, and `@scoped_guard` linear structs are **second-class views**: permitted as function parameters and local bindings, restricted in stored fields and return values (`DL2005`).
- A record marked `@view` may group shared slices, other read views and scalar metadata. It is local to the borrow, cannot be sent to a task, stored in a global or embedded in an ordinary record. A non-FFI function may return a read view directly or via Option, Result, tuple or array when at most one borrowed source is possible. Literal text needs no input. For concrete non-ABI free functions whose possible sources are shared slices, the compiler infers which single input a read view may borrow. Other slices need only survive the call. The analysis follows direct calls, including recursion, and propagates through read views, Option, Result, tuples and arrays. A result independent of the inputs imposes no continuing borrow. Branches returning views of different parameters are rejected (DL2005), even when a particular caller passes the same slice twice. Use an owned result, a range, or a scoped callback for this case. An indirect function pointer conservatively retains all potential sources.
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
- `scoped fn(T) -> R` permits shared captures. `inout scoped fn(T) -> R` also permits exclusive captures of locals the callback modifies. A callback argument created at the call site releases its captures at the end of the enclosing expression. A local callback keeps its captures for its lexical scope.
- `move |x| ...` takes ownership of its captures. Moving a linear value into a closure makes it once-callable. A parameter of type `linear scoped fn(T) -> R` must be consumed by calling it or transferring ownership.
- Scoped callbacks cannot be returned or stored in aggregates or globals. A capture-free closure can initialize a plain `fn(T) -> R` directly. A dynamic scoped callback is a pair consisting of a stack environment pointer and a typed call pointer.
- In `fn visit(f: scoped fn() -> () can(E)) can(E)`, the call site supplies the callback's effects. A pure callback therefore needs no caller capability. Passing an allocating callback requires `Alloc`.

  - Functions/methods taking a borrowed input parameter may return a `Slice[T]`, `MutSlice[T]`, or `@scoped_guard` projecting from that input; returning a view derived from a local variable or an `own` parameter is rejected (`DL2005`).
  - Creating a slice or guard from a local owner `b` (e.g. `let s = b.as_slice();`) lexically borrow-locks `b` until the view is no longer live; mutating or moving `b` while `s` is live is rejected (`DL3002`).
- **Safe sub-slicing**: `s[lo..hi]`, `s[lo..]`, `s[..hi]`, and `s[..]` produce bounds-checked sub-slices on `Slice[T]`, `MutSlice[T]`, and `[T; N]` with zero `trust(RawPtr)`.
- **Local lexical borrow binding**: `let slot = inout pt.entries[i];` binds an exclusive borrow to a place for the enclosing block; the borrowed root (`pt`) cannot be read, mutated, or moved while `slot` is live.
- **Call-site aliasing check**: In a single call `f(arg1, arg2, ...)`:
  - Two `inout` arguments MUST refer to disjoint roots (or provably disjoint struct fields `inout s.a, inout s.b`).
  - An `inout` argument MUST NOT overlap any other read-only or `move` argument in the same call.
  - Overlapping places like `copy_buf(inout buf, buf)` or `swap(inout a, inout a)` are rejected with `DL3002`.

---

## 4. Linear Typestate, `try`, `defer`, and `errdefer`

DerpLang has **no implicit `Drop`** and **no exceptions/unwinding**.

### 4.1 Control Flow & Explicit `return`
- Functions returning non-`()` MUST terminate all reachable paths with explicit `return expr;`.
- `let x = expr;` binds an immutable local; `var x = expr;` binds a mutable local.
- `if cond { ... } else { ... }`, `while cond { ... }`, `loop { ... }`, `for i in lo..hi { ... }`, `for x in slice_or_arr { ... }`, `for i, x in slice_or_arr { ... }` (lexically borrow-locks the iterated collection during the loop), `break`, `continue`.
- `if let Some(v) = expr { ... } else { ... }` evaluates the scrutinee once. `while let Event.Pair(a, b) = next() { ... }` evaluates it at each loop head. Bindings live in the matching branch and follow the usual linear ownership and cleanup rules.
- `let Ok(v) = expr else { return; };` binds the payload for the remainder of the enclosing block. A reachable exit from the fallback block is a type error (`DL2002`).
- `opt ?? fallback` unwraps `Some`. For `Result` it unwraps `Ok`. Only the failure edge evaluates the fallback, which can produce a payload or exit via `return`, `break`, or `continue`. Chained operators associate to the right.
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
- Plain propagation requires the same error type. Use `let n = try read() else |e| return Err(MapErr.FromSub(e));` to map the error before cleanup. The binding is local to the failure path. For recovery that continues execution use `match`. The suffix `?` is a lexical error. `??` supplies a fallback for `None` or `Err`.
- `ensure(cond, err_expr);` requires a boolean condition and a function returning `Result`. Only the failing path evaluates the error and returns `Err(err_expr)`, including ordinary error cleanup.
- A bare statement discarding a copyable `Result` triggers DL2011. Use `try`, `match` or a deliberate `let _ = expr;`. Linear obligations remain in force. See [cleanup tests](tests/pass/ffi_policy.derp) and [negative tests](tests/fail/try_error_type.derp).

### 4.3 `defer` and Typestate-Disarmed `errdefer`
- **`defer stmt;`**: executes `stmt` on *every* exit from the enclosing block (normal fallthrough, `return`, `try` error, `break`, `continue`).
  - If `defer` moves a linear variable `x`, `x` is reserved for that `defer` (`LiveDeferred`): `x` may still be borrowed (`in` / `inout`) inside the block, **cannot** be moved again on normal paths, and is guaranteed consumed on every block exit.
- **`errdefer stmt;`**: executes `stmt` **only** when exiting the function via an error path (`try` failure or `return Err(...)`).
  - If `errdefer` moves a linear variable `x`, `x` transitions from `Live` to `LiveWithErrDefer`.
  - When `move x` occurs on the normal path (e.g., passed to `commit(move x)` or `return Ok(move x)`), `x` transitions to `Moved` — **statically disarming** that `errdefer` for all subsequent `try` / `return Err(...)` statements!
  - **Soundness restrictions**:
    1. An `errdefer` inside a loop CANNOT consume a linear variable declared outside the loop (`DL3104`).
    2. Moving a linear variable on only one branch of an `if`/`match` while an `errdefer` is attached is rejected (`DL3103`).
    3. Every linear variable must be `Moved` (or `LiveDeferred`) on every exit path (`DL3101`).

---

## 5. Static Capabilities (Effects & Scoped Privilege)

Capabilities are a compile-time bitset checked by subset inclusion (`callee_caps ⊆ caller_caps`). They have **zero runtime cost** and erase completely in C23.

### 5.1 Built-in Capability Set

**Architectural / Effect capabilities (CANNOT be discharged by `trust`):**
- `Alloc` — heap allocation / deallocation
- `Block` — sleeping, waiting, or context-switching I/O
- `IrqUnsafe` — operations forbidden inside interrupt handlers
- `Mmio` — hardware register / device memory access
- `Panic` — explicit trap/abort (`panic(...)`). Absence of `Panic` does not exclude implicit traps such as failed bounds checks. Traps do not unwind. [no_trap](tools/no_trap.py) checks a conservative subset of freestanding leaf functions.
- `std.sync.IrqGuard.assume_masked` and `CpuPin.assume_pinned` require `Assume`. The platform must establish and preserve the hardware state before issuing the proof. Releasing a proof does not change hardware state.
- `IrqMasked` — interrupts are masked on the current CPU (satisfied by `can(IrqMasked)` or a live linear `@proof_cap(IrqMasked)` token such as `std.sync.IrqGuard`)
- `PinnedCpu` — execution is pinned to the current CPU (satisfied by `can(PinnedCpu)` or a live linear `@proof_cap(PinnedCpu)` token such as `std.sync.CpuPin`; required to access `@cpu_local` values)
- **`@proof_cap` & `!AcrossYield` rules**: `@proof_cap(...)` is permitted only on `linear struct` types and only for `IrqMasked` or `PinnedCpu` (`DL4002`). The capability is active only while the token is live (revoked immediately after `(move g).release()`, `DL4001`), and `IrqMasked` / `PinnedCpu` are `!AcrossYield`: calling any `can(Block)` function while holding either proof token or capability is rejected (`DL4003`).
- `LockLevel <= N` — static lock-ordering discipline; `lock_scope(N) { ... }` requires `N <= active_level` and narrows the inner scope to `LockLevel <= N - 1`, rejecting lock level inversions (`DL4005`). `LockLevel <= N` is tracked on function pointer types (`fn(...) can(LockLevel <= N)`), preventing a higher-level function from coercing to a lower-level or unconstrained `fn` pointer (`DL4005`).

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

---

## 6. Operators, Arithmetic & Safety

- **No implicit integer widening or narrowing** between distinct integer types; explicit `x as u64` casts are required.
- **Bitwise & arithmetic**:
  - Standard `+`, `-`, `*`, `/`, `%`, `&`, `|`, `^`, `<<`, `>>`.
  - Wrapping operators: `+%`, `-%`, `*%`.
  - Checked builtins: `checked_add(a, b) -> Option[T]`, `checked_sub(a, b) -> Option[T]`, `checked_mul(a, b) -> Option[T]`.
- Bit & endianness builtins (pure, UB-free) and primitive integer methods:
  - Free intrinsics: `trailing_zeros(x)` / `ctz(x) -> u32`, `leading_zeros(x)` / `clz(x) -> u32`, `count_ones(x)` / `popcount(x) -> u32`, `bswap(x)`, `wrapping_add`/`wrapping_sub`/`wrapping_mul`, `saturating_add`/`saturating_sub`/`saturating_mul`, `checked_add`/`checked_sub`/`checked_mul`
  - Equivalent primitive integer methods: `x.popcount()`, `x.ctz()`, `x.clz()`, `x.wrapping_add(y)`, `x.saturating_add(y)`, `x.checked_add(y)`, etc.
  - `read_u16_le(s: Slice[u8], off: usize) -> u16`, `read_u32_le`, `read_u64_le`
  - `write_u16_le(inout s: MutSlice[u8], off: usize, v: u16)`, `write_u32_le`, `write_u64_le`
- Concurrency, Interior Mutability & Thread Safety:
  - Prelude `UnsafeCell[T]` (`.new(v)`, `.get() -> *mut T`, `.into_inner() -> T`) is the sole legal source of interior mutability; it is non-`Sync`, passed by `const T*` without `restrict`, and enables sound `in self` synchronization primitives (`std.sync.{SpinLock, Cell, SpinMutex, Mutex, IrqLock, RwLock}`).
  - Structural markers `Send`, `Sync`, `CpuLocal` with opt-out/proof attributes `@not_send`, `@not_sync`, `@cpu_local`, `@trusted_send`, `@trusted_sync` (`Sync` when `T: Send`), `@trusted_sync_shared` (`Sync` only when `T: Send + Sync`, e.g. `RwLock[T]`), `@scoped_guard`, and `@proof_cap(IrqMasked|PinnedCpu)`. All `static` items must be `Sync` (`DL4004`).
  - Prelude enum `Ordering { Relaxed, Acquire, Release, AcqRel, SeqCst }` and non-Copy atomic types `AtomicU32`, `AtomicU64`, `AtomicUsize`, `AtomicBool` with `.new(v)`, `.load(ord)`, `.store(v, ord)`, `.fetch_add(v, ord)`, `.fetch_sub(v, ord)`, `.swap(v, ord)`, `.compare_exchange(exp, des, succ, fail) -> Result[T, T]`, plus `atomic_fence(ord)`.
  - Top-level `static NAME: Type = init;` supports composite structs, atomics, and `UnsafeCell` (`@section(".name")` supported on functions and statics).
- Hardware Layout, Contracts & Lightweight Interfaces:
  - Compile-time layout assertions: `offset_of[Struct, field]() -> usize` and `static_assert(cond [, "msg"]);` (item and statement, emitting C23 `_Static_assert`, `DL2008`).
  - Lightweight contracts & optimizer hints: `requires(cond)`, `ensures(cond)` (with `result` in scope), and `assume(cond)`.
  - Lightweight `interface Name { fn ...; }` with `impl Name for Type { ... }` (exact method signature verification, `DL2009`), static monomorphization `[T: Name]`, and second-class `dyn Name` vtable fat-pointer views created via `x as dyn Name` (cannot be stored in structs/arrays or returned, `DL2005`).
  - Scoped return projections: functions/methods with a borrowed input parameter may return `Slice[T]`, `MutSlice[T]`, or `@scoped_guard` borrowing that input; local stack-backed or `own`-parameter-backed views remain rejected (`DL2005`).
  - C23 Aliasing Guarantee: internal `inout` parameters emit `T* restrict`, and non-atomic/non-`UnsafeCell` read-by-pointer parameters emit `const T* restrict` (while `@extern("C")` / `@export("C")` preserve exact C ABI).
- Inline assembly (gated by `can(Asm)`):
  - `asm("template", in(expr), out(place), clobber("memory"));`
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
- `@export("C") fn my_entry(x: u32) -> u32 { ... }` emits an unmangled C ABI symbol.
- `@abi("c" | "sysv64" | "win64" | "naked" | "interrupt")` and `@no_red_zone` control low-level calling conventions and red-zone emission.

For `emit-rust-ffi`, an unannotated `i32` remains a number. `inout` remains initialized mutable input regardless of its name. Use one of the following declarations on a concrete C export.

- `@ffi_status(0)` maps zero to success and other status codes to `Err(code)`.
- `@ffi_out(0)` additionally promises that the final `inout` parameter is fully initialized on success. The caller supplies zeroed storage. The callee must accept it and must not retain its address. This is a trusted ABI contract. Atomic and opaque outputs do not get an owned result wrapper.
- `@ffi_bytes(i)` identifies a zero-based consecutive byte pointer and usize pair, borrowed synchronously for this call. Mutability follows the pointer. Raw pairs without this annotation remain raw. There is no inferred callback lifetime.

Run [the ABI checks](tests/ffi/check.sh) for Rust 2024 consumer tests and freestanding builds on both LP64 targets.

### 7.2 Package Policy (`derp.toml`)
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
Key `std` modules include:
- `std.units` — phantom-typed `Addr[Space]`, `Offset[Space]`, `Point2[Space]`, `Size2[Space]`, `Rect2[Space]`, `Scale[From, To]`, `ScaledUnits[Domain, STRIDE]`, `SeqNum16`, `SeqNum32`. A `Measurement[Unit, Stage]` holds an optional offset and a `MeasurementRun` identifying the run, binary, device and input. Only equal units and stages type-check. `checked_sum` rejects mismatched identities or overflow. A missing observation propagates as a missing value, distinct from a measured zero.
- `std.path` — pure slice path helpers (`path_is_abs`, `path_file_name`, `path_extension`, `path_parent`, `path_has_traversal`) and allocating `path_join`.
- `std.fmt.FixedWriter[N]` stores formatted bytes on the stack. Initialize it with `FixedWriter[N].new()` and call `fmt_into(inout writer, "id={X} {:?}", id, value)`. Read the first `writer.len` bytes of `writer.bytes`. When output exceeds capacity, the writer retains the prefix and sets `writer.failed`.
- `fmt_into` compiles its literal into writer method calls. `{}` displays integers, booleans and byte strings. `{x}` and `{X}` format integers in hexadecimal. `{:?}` supports these same values, structs with `@derive(Debug)`, and structs implementing `debug_fmt(self, inout writer: WriterType)`. Use `{{` and `}}` for literal braces. Invalid templates and unsupported arguments produce `DL2002`.
- `std.text` — stack-allocated `SmallStr[N]` and `is_valid_utf8`.
- `std.str` — `StrBuf`, `FmtWriter`, `slice_eq`, `slice_eq_ascii_ci`, and search helpers.
- `std.vec` — `Vec[T]`, `Box[linear T]`, and `LinearVec[linear T]` for heap-owning linear values.
- `std.arena` — fixed `Arena[T, N]` and generational `SlotMap[T]` with `TypedHandle[T]`.
- `std.map` — `U64Map` and string-keyed `StrMap[V]`.
- `std.hw` — `PhysAddr`, `VirtAddr`, `DmaAddr`, `UserPtr[T]`, `MmioRo`/`MmioWo`/`MmioRw`/`MmioW1c`/`MmioMaskedHi16`.
- `std.refined` — `NonZeroU*`, `BoundedU*[MAX]`, `AlignedU*[N]`/`AlignedUsize[N]`, `Index[N]` (`self < N`), `Capacity[N]` (`self <= N`), and `NonEmptyArray[T, N]` (`static_assert(N > 0)`). Constructors return `Option` with `ensures` contracts, so `derp verify` can use the refinement at call sites and `--verify-elide-checks` can drop bounds checks proven redundant (e.g. `Index[N]` used as a slice index).
- `std.mutex` — blocking `Mutex[T]`.
- `std.concurrency` — `TaskScope` and `BoundedChannel[T, N]` with explicit capacity, cancellation and deadlines. A failed send returns the original item in `Unsent`. Closing wakes readers and writers and leaves queued items available to readers. `drain_batch` removes at most four items per lock acquisition, invokes the visitor in FIFO order after unlocking and reports wait and hold times separately in nanoseconds.
- `std.buffered` — `Lines.last_work(run)` reports bytes scanned and copied by the latest `next` call. The newline is scanned but excluded from the copy. Both values are absent before the first call.
- `std.sync` — `SpinLock`, `Cell[T]`, `SpinMutex[T]`, `IrqLock[T]`, `RwLock[T]` (with `@scoped_guard` guards), `IrqGuard`, `CpuPin`, `AtomicCounter`, `SpscRing[T, N]`, `WaitSignal`, and `poll_until_attempts`.

---

## 8. Diagnostic Codes

`derp check --json <entry>` emits one JSON object per diagnostic on stdout. Schema 1 fields are `schema`, `severity`, `code`, `file`, `line`, `column`, `message`. Source coordinates use one-based byte positions. Unknown positions are null. A successful check with no warnings emits no records. Tool invocation and dependency preparation can fail outside semantic analysis, so always check the exit code. The LSP uses zero-based UTF-16 positions.

`derp inspect <entry> --line 3 --column 5` uses one-based lines and UTF-16 columns. It follows the selected token through specialization and MIR lowering. Function calls and methods report the resolved signature and declaration file, effects, parameter modes, result properties and any recorded expansion origins. The returned signature may contain a specialized name. A request at a plain binding or local use can return `kind` equal to `local` or `parameter`, with `type`, `mode`, `linear`, `non_copy`, `mutable`, `contains_view` and `must_consume`. A borrowed linear parameter is non-copyable and does not transfer cleanup to the callee. For an owned binding, `must_consume` describes its obligation at initialization. This is not a statement about whether it has already been moved at the cursor.

For a view, `borrows` lists direct MIR borrow operations on named locals and `local_origins` lists possible named local storage sources across reachable assignments. Neither list includes every static or external source. For nominal types, `methods` lists visible concrete methods, including static functions. Field names, builtins and uninstantiated parameters may return null. A token in a template that resolves to different locals or callees in multiple specializations returns null. The LSP uses the same lookup for hover and definition. Definition navigation targets the declaration line.

For functions with MIR, `direct_calls` lists individual direct calls. `effect_paths` is a breadth-first tree through direct calls to functions with declared effects, including implicit FFI at extern declarations. Parent 0 denotes the inspected function. Other parent IDs are one-based indices in the array. Each edge reports a call line in its parent, a declaration file and line, a signature and effects. Each callee occurs once. The limit is 64 entries, with an explicit `effect_paths_truncated` flag. These edges indicate possible routes, not guaranteed runtime execution or effect propagation through trust blocks.

Each entry in `related` can identify a declaration, an active borrow, a reflected field, a derive site or a specialization request (`role` equal to `declaration`, `borrow`, `field`, `derive` or `instantiation`). The first request for a shared specialization is retained. The LSP presents these sites in `relatedInformation`. For imported templates, it can anchor the error at the requesting document and link to the definition. The `inspect` output can include `origins` for generated functions and their call paths.

Source ranges are half-open. Semantic diagnostics can include `end_line` and `end_column` in the same one-based byte coordinates as the start. In particular a type compatibility error reports the mismatched `expected` and `actual` types as strings, including for a nested payload or tuple element. The LSP reports these types under `data` and translates both endpoints to UTF-16, including an imported template's definition in related locations. For a conflict with a live borrow, the primary range identifies the access and a related range identifies the borrow when available. Diagnostics for proof obligations identify the missing capability or the active proof restricting a blocking call. Synthetic nodes and some MIR errors have only a line. Diagnostics can include related declarations and suggestions. Check for field presence before applying edits. `verify --json` emits separate condition and coverage records. An assumption is a premise. An unknown or skipped body has no complete proof.


| Range | Subsystem | Key Codes |
|---|---|---|
| `DL1000–DL1999` | Lexer & Parser | `DL1001` unexpected token, `DL1002` unterminated literal, `DL1003` invalid attribute, `DL1004` invalid borrow mode in type |
| `DL2000–DL2999` | Resolution & Types | `DL2001` undefined symbol / private field access, `DL2002` type mismatch / opaque by-value / invalid derive or ABI, `DL2003` missing explicit return, `DL2004` non-exhaustive match, `DL2005` second-class view (`Slice`, `dyn Interface`, `@scoped_guard`) escape, `DL2006` invalid const generic, `DL2007` invalid bitfield range / overlapping or misaligned `@offset`, `DL2008` failed `static_assert`, `DL2009` unsatisfied interface / signature mismatch, `DL2010` import disallowed by `[policy].allow_imports`, `DL2011` discarded Result, `DL2012` read-only pointer supplied for writable storage, `DL2013` incompatible pointer element types |
| `DL3000–DL3999` | Borrow & Linear | `DL3001` use after move, `DL3002` aliasing violation (`inout` overlap / lexical borrow lock), `DL3003` mutating immutable binding, `DL3004` missing call-site `inout`/`move`, `DL3101` unconsumed linear value, `DL3102` double-move / overwrite live linear value, `DL3103` inconsistent branch linearity, `DL3104` loop-crossing `errdefer` linear capture, `DL3105` linear type passed to non-linear `[T]` |
| `DL4000–DL4999` | Capabilities & Concurrency | `DL4001` missing capability in caller / released proof token, `DL4002` cannot `trust(...)` or `@proof_cap(...)` architectural capability, `DL4003` forbidden capability in `@irq_handler` or `!AcrossYield` (`Block` under `IrqMasked`/`PinnedCpu`), `DL4004` non-`Sync` type in `static` / `Send`/`Sync` bound violation, `DL4005` lock-ordering (`LockLevel`) violation, `DL4006` capability disallowed by `[policy]`, `DL4007` hosted std dependency in a freestanding build |
| `DL5000–DL5999` | Codegen / CLI / Warnings | `DL5001` verification failed, `DL5002` invalid C ABI export, `DL5003` large copy warning |
