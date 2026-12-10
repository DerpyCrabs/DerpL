# DerpLang V2 Architecture & Evolution Goals (AI Execution Spec)

This document defines the next ordered, falsifiable set of engineering goals for **DerpLang** following the completion and adversarial audit of `HARDENING_GOALS.md` (G1–G8) and cross-project mining of **951.7k LOC** of DerpLang ports (`AluminOS-DerpLang`, `DerpEcosystem-DerpLang`) alongside **454k LOC** of Rust (`AluminOS`, `DerpEcosystem`, `derp-media-server`) and the broader Derp ecosystem (`DerpBird`, `DerpUI`/`EffectWeb`, `DerpMessenger`).

Every goal below follows the same discipline as G1–G8: **mandatory implementation requirements**, **explicit anti-cheating rules**, and **machine-checkable acceptance gates**. A goal is **NOT** complete if any gate is skipped, mocked, weakened, or bypassed.

---

## Architectural Principle Driving V2: Small Core, General Typed Metaprogramming

Our empirical audit of G8 (`mmio_block` + `@wire`) and the real projects proved two critical lessons:

1. **Domain-specific grammar does not scale:**
   - `mmio_block` has **0 uses** outside `AluminOS`, accounts for only **0.05%** of `trust(...)` blocks even in `AluminOS-DerpLang`, and cannot express real hardware (NVMe runtime `CAP.DSTRD` doorbell stride, xHCI runtime `CAPLENGTH`/`RTSOFF`/`DBOFF` banks, Intel GPU generation-dependent offsets & Media GT `+0x380000` rebasing & C10/C20 indirect bus, NVIDIA relocatable Falcon bases & `0xbadf0000` fault checks, ARM GICv3 redistributor strides). Yet hardcoding `mmio_block` + `@wire` added **1,923 lines** to the compiler frontend (`0` lines in MIR/verify/C23 for `mmio_block`), baked Rockchip-specific `MaskedHi16` into `parser.derp`, and pushed `ast.derp`'s `FLAG_*` bitmask to bit 30 of 32.
2. **Avoid fragile native compiler plugins (`.so` AST hooks) AND heavy token-soup proc-macros:**
   - Instead, DerpLang uses a **two-layer extensibility model**:
     - **In-language typed `comptime` metaprogramming (V2-G1):** arbitrary structured attributes (`@attr(...)`), item/method synthesis (`comptime impl` / user-defined `@derive(...)`), and `compile_error(...)`, checked by the ordinary MIR/borrow/capability checker. This lets `std.mmio`, `std.wire`, bidirectional `std.json`, `std.fmt.Debug`, and ABI/syscall tables live in **normal libraries** while **deleting `mmio_block` and bespoke AST-synthesis boilerplate from the core compiler**.
     - **Hermetic build-time codegen (V2-G2):** declarative `[codegen]` (`build.derp`) in `derp.toml` + real `libclang`-backed `derpc bindgen` for external schemas (Wayland XML, D-Bus XML, SQL, `.ipc`, C headers) — replacing thousands of lines of shell/C glue (`gen_protocols.sh`) with inspectable, cached `.derp` sources.

---

## Global Rules (Apply to EVERY Goal V2-G1 – V2-G6)

1. **Single-compiler truth:** Stage 2 (`bootstrap/*.derp`) is the primary compiler. Whenever a V2 goal replaces hardcoded compiler syntax/derives with library `comptime`, the hardcoded compiler code MUST be **deleted** (verified by `grep` and LOC reduction checks).
2. **Fixed-point & sanitizer gate after EVERY goal:**
   - `bash scripts/verify_hardening.sh` MUST exit `0` (Stage 2 ↔ Stage 3 byte-identical fixed-point, 0 ASan/UBSan/LSan errors, 0 `clang -std=c23 -Wall -Wextra -Werror` warnings, all negative soundness tests passing with exact `DLxxxx` codes).
3. **Zero test-hardcoding:** Never special-case test filenames, struct names, attribute names, or constants. Every feature must pass randomized/freshly-named inputs.
4. **Both positive & negative tests + MIRI + Z3 parity:** Every new language/safety feature MUST include `--sanitize` tests, `PATH="" derpc miri --test` parity tests, and negative compile-fail tests in `tests/fail/` asserting exact `DLxxxx` codes.
5. **Freestanding dual-arch cleanliness:** Freestanding `--freestanding` outputs MUST compile cleanly for both `x86_64-unknown-none-elf` and `aarch64-unknown-none-elf` with `nm -u` containing at most `memcpy` / `memset` / `memmove`.
6. **Master V2 verification script:** Maintain `scripts/verify_v2.sh` (which also invokes `scripts/verify_hardening.sh` or its non-deleted gates) verifying every completed V2 goal end-to-end.

---

## V2-G1 — Generalized Typed `comptime` & Removal of `mmio_block` / Hardcoded Codegen from Core Compiler

### Problem in Current Codebase
- `mmio_block` (698 LOC in `ast`/`parser`/`check`/`mono`) and `@wire` AST synthesis (1,102 LOC) + hardcoded `@derive(Eq/Default/Clone/Json)` live inside compiler internals (`bootstrap/mono.derp`), exhausting `ast.derp`'s `FLAG_*` bitmask while still being too rigid for real drivers (`NVMe` strided doorbells, `xHCI`, `Intel`/`NVIDIA` GPUs) and real JSON (0 uses of `@derive(Json)` in `DerpEcosystem-DerpLang` vs 926 hand-written `push_slice("{\"...")` calls because it lacks deserialization, `Option`, and enum support).
- `comptime.derp` currently cannot read arbitrary user attributes, iterate integer ranges/arrays, or synthesize methods/impl items, and has no user-callable `compile_error(...)`.

### Required Implementation
1. **User-defined structured attributes (`@attr(...)`) in AST & `comptime` reflection:**
   - Allow arbitrary `@name` and `@name(k1 = const_expr, ...)` / `@name(const_expr)` attributes on structs, enums, fields, variants, and functions (stored in a generic attribute table rather than 1-bit `FLAG_*` / `FFLAG_*` hacks!).
   - Expose reflection queries in `comptime`:
     - `f.has_attr("endian")`, `f.attr_str("json", "rename")`, `f.attr_int("reg", "offset")`, `f.attr_bool(...)`, `T.has_attr(...)`, `T.attr_int(...)` (and `v.has_attr(...)` on enum variants).
   - Add `comptime compile_error(msg)` that aborts compilation at the call site's span with `DL2008`.
   - Extend `comptime for` to iterate integer ranges (`0..N`), `comptime` arrays, `fields_of[T]()`, and `variants_of[E]()`.
2. **Typed `comptime` item/method synthesis (`comptime impl` & user-defined `@derive(path.ToDerive)`):**
   - Allow library code to define hygienic, type-checked item generators invoked via `@derive(my_lib.MyDerive)` or `comptime impl[T] ...` that inspect `fields_of[T]()` / `variants_of[E]()` / attributes, run `compile_error(...)` for invalid layouts (overlapping offsets, unsupported types, misalignment), and synthesize normal typed methods/associated functions (which then pass through standard MIR, borrow, linear, Z3 `verify`, and capability `can(...)` checking!).
   - Keep `comptime` strictly pure (no filesystem/network/process I/O, no `Alloc` leaking, deterministic output for Stage 2 ↔ Stage 3 fixed-point).
3. **DELETE `mmio_block` from core grammar/compiler and replace with `std.mmio`:**
   - **Delete** `mmio_block` keyword, AST nodes, parser rules, checker rules, and 486 lines of `mono.derp` AST synthesis (`bootstrap/{ast,parser,check,mono}.derp`).
   - Implement **`std/mmio.derp`** as a normal library using generics + `const` offsets + `can(Mmio)` + `comptime` layout validation:
     - Typed register descriptors: `RoReg[T, const OFF: usize]`, `WoReg[T, const OFF: usize]`, `RwReg[T, const OFF: usize]`, `W1cReg[T, const OFF: usize]`, `W1sReg[T, const OFF: usize]`, `MaskedHi16Reg[const OFF: usize]`.
     - **Real hardware capabilities that core `mmio_block` lacked:**
       - `StridedRegArray[Reg, const BASE: usize]` (supports runtime stride, e.g., NVMe doorbells `0x1000 + idx * (4 << dstrd)` and xHCI port arrays!),
       - Configurable barrier policies (`NoBarrier`, `DmbBarrier`, `DsbBarrier`, `ReadFlushBarrier`),
       - Explicit register endianness (`Le`, `Be`),
       - `@derive(std.mmio.MmioMap)` (or `comptime` validator `std.mmio.validate_map[T](min_size)`) that statically checks overlapping offsets, natural alignment, and `min_size` bounds via `compile_error(...)`!
   - Migrate `examples/verified_dma_driver/driver.derp` (including dynamic strided NVMe doorbells!) and `tests/pass/wire_and_mmio.derp` to `std.mmio` — keeping **100% of Z3 verification (all VCs `unsat`)**, `can(Mmio)` enforcement, and freestanding dual-arch cleanliness.
4. **Migrate `@wire` codegen and `@derive(Eq, Default, Clone, Json, Debug)` out of `mono.derp` into `std`:**
   - Delete the 864 lines of `@wire` AST synthesis and hardcoded `@derive(Eq, Default, Clone, Json)` generators from `bootstrap/mono.derp` (keeping only `@offset(N)` / `@repr(C)` physical layout rules needed by C ABI).
   - Implement in `std/` using generalized `comptime` + custom attributes:
     - **`std/wire.derp`**: `@derive(std.wire.Wire)` (supporting `@wire(size = N)`, `@endian(le|be)`, `@offset(N)`, nested `@wire` structs with guaranteed gap zeroing, fixed arrays, bitfields, `compile_error` on overlap/exceeds-size/invalid-endian).
     - **`std/json.derp`**: `@derive(std.json.Json)` supporting **BOTH serialization (`to_json`) AND deserialization (`from_json`)**, `Option[T]`, nested structs, enums, `@json(rename = "...")`, and `@json(default)`!
     - **`std/fmt.derp`**: `@derive(std.fmt.Debug)` formatting arbitrary structs/enums cleanly into `StrBuf` / writer.
     - **`std/cmp.derp` / `std/default.derp` / `std/clone.derp`**: library `@derive(Eq, Default, Clone)`.

### Anti-Cheating Rules
- `grep -rn "mmio_block" bootstrap/` MUST return **0 matches** after V2-G1.
- `grep -rn "FLAG_WIRE\|FFLAG_ENDIAN_LE\|FFLAG_JSON_RENAME\|FLAG_DERIVE_JSON\|FLAG_DERIVE_CLONE" bootstrap/` MUST return **0 matches** after V2-G1 (all replaced by generic structured attributes + library `comptime` derives!).
- `bootstrap/mono.derp` MUST shrink by **≥ 1,200 LOC** compared to commit `3bfa595` (proving the bespoke AST-synthesis code was genuinely deleted, not kept alongside).
- `std.mmio` MUST express NVMe runtime-strided doorbells (`stride = 4 << dstrd`) and a custom user-defined register policy (`W1sReg` + `FaultCheckedReg` checking `0xbadf0000` like NVIDIA BAR0) **without modifying the compiler**.

### Acceptance Gates
- [ ] `grep` anti-cheat checks pass (0 `mmio_block`, 0 hardcoded `FLAG_WIRE`/`FFLAG_JSON_RENAME`/`FLAG_DERIVE_*` in `bootstrap/`, `mono.derp` net LOC reduction ≥ 1,200).
- [ ] New test `tests/pass/v2_comptime_std_mmio_wire_json.derp` passes under `--sanitize`, `PATH="" derpc miri --test`, and `derpc verify`:
  - Defines a custom user `@derive(my_mod.CheckSum)` in user code (never seen by `std` or compiler!) and applies it to a fresh randomized struct.
  - Exercises `std.mmio` with `RoReg`, `RwReg`, `W1cReg`, `W1sReg`, `MaskedHi16Reg`, runtime-strided `StridedRegArray`, and a user-defined `FaultCheckedReg`.
  - Exercises `@derive(std.wire.Wire)` (mixed endian, nested gaps zeroed), `@derive(std.json.Json)` **round-trip encode + decode** (with `Option`, enum, nested struct, `@json(rename)`), and `@derive(std.fmt.Debug)`.
- [ ] Negative compile-fail tests (`tests/fail/v2_mmio_overlap.derp`, `v2_mmio_exceeds_min_size.derp`, `v2_mmio_missing_cap.derp`, `v2_wire_overlap.derp`, `v2_custom_derive_compile_error.derp`) all fail with exact `DL2008`/`DL4001` diagnostics via `compile_error` / capability checker (never leaking to `clang`).
- [ ] `examples/verified_dma_driver/` migrated to `std.mmio` + `std.wire`: `derpc verify` (all VCs `unsat` independently in Z3), `--verify-elide-checks`, `miri`, and dual-arch freestanding (`nm -u` clean) ALL pass.

---

## V2-G2 — Second-Class (Non-Escaping) Lexical Closures

### Problem in Current Codebase
- Across the Rust codebases we mined, there are **13,122 closures** (`9,590` in `AluminOS`, `2,455` in `DerpEcosystem`, `1,077` in `derp-media-server`).
- Without closures, `AluminOS-DerpLang` and `DerpEcosystem-DerpLang` fell back to **546 `ctx: *mut u8` void-pointer trampolines**, **709 raw function pointers**, and **0 uses of `dyn Interface`** (vs 408 `dyn Trait` in Rust).

### Required Implementation
1. **Second-class closure syntax & types (zero lifetimes, zero heap allocation):**
   - Syntax: `|x: i32, y: i32| -> i32 { ... }` and inferred-type shorthand `|x| x + local_var`.
   - Function parameter type: `f: fn(i32) -> i32` remains a plain C-ABI-compatible stateless function pointer; add second-class closure parameter mode `f: scoped fn(i32) -> i32 can(...)` (or `Fn(i32) -> i32` / `FnMut(i32) -> i32` — **second-class like `Slice[T]` and `dyn Interface`**!).
   - **Capture semantics:**
     - Shared (`in`) captures borrow the captured local immutably for the lexical duration of the closure (`SharedBorrow` in MIR).
     - Mutable (`inout`) captures borrow the captured local exclusively (`MutBorrow` in MIR — `FnMut` / `inout` closure).
     - Capturing a `linear` local by move (`move |...|` / once-callable `FnOnce` closure) consumes the closure exactly once (enforced by MIR linear typestate — calling a `FnOnce` closure twice → `DL3102`, dropping without calling → `DL3101`!).
   - **Capability polymorphism (`can(E)`):** Higher-order functions like `slice.for_each(f)` propagate the closure's capabilities (`can(E)`) cleanly without duplicating functions for `can()` vs `can(Alloc)` vs `can(Io)`.
   - **Strict non-escaping invariant (`DL2005`):** Second-class closures CANNOT be stored in structs/enums, assigned to globals, or returned from functions (eliminating `'a` lifetime annotations completely!).
2. **Zero-overhead MIR & C23 lowering:**
   - Direct call / monomorphized generic closure calls inline completely (0 indirect jump, 0 heap allocation).
   - Dynamic/type-erased `scoped fn(...)` lowers to a stack fat-pointer `{ void* env; Ret (*call)(void* env, ...); }` — zero heap allocations, 100% freestanding-compatible (`x86_64` & `aarch64`), and fully modeled in `bootstrap/miri.derp` (including borrow-tag exclusivity on captured locals!).
3. **Stdlib adoption:** Add closure-taking helpers to `std.vec`, `std.slice`, `std.arena.SlotMap`, `std.map.StrMap` (`for_each`, `find`, `filter_into`, `sort_by`, `retain`, `with_lock` scoped callbacks).

### Anti-Cheating Rules
- Closures MUST NEVER heap-allocate their capture environment (`malloc`/`alloc_bytes` in generated C23 for a closure call is an immediate gate failure!).
- A stateless closure (capturing nothing) MUST coerce cleanly to a plain C function pointer `fn(...) -> ...` without a trampoline.
- Both `derpc check` (MIR borrow/linear checker) AND `derpc miri` MUST enforce capture exclusivity and `FnOnce` linearity.

### Acceptance Gates
- [ ] Positive test `tests/pass/v2_closures.derp` passes under `--sanitize`, Clang/GCC `-O2 -fsanitize=undefined`, and `PATH="" derpc miri --test`:
  - Shared capture, mutable (`inout`) capture across nested loops, `FnOnce` linear capture consumed exactly once, higher-order capability polymorphism (`can(Alloc)` vs pure), `sort_by` + `retain` + `SlotMap.for_each`, stateless closure -> `fn(...)` coercion.
  - C23 audit confirms **0** `malloc`/`alloc_bytes` inside closure-using functions, and freestanding dual-arch `.o` has clean `nm -u`.
- [ ] ≥ 6 negative compile-fail tests (`tests/fail/v2_closure_*.derp`):
  - Escaping closure via return or struct field → `DL2005`,
  - Mutating captured local while `inout` closure is live → `DL3002`,
  - Mutating read-only captured local inside shared closure → `DL3003`,
  - Calling `FnOnce` linear closure twice → `DL3102`,
  - Dropping `FnOnce` linear closure uncalled → `DL3101`,
  - Calling a `can(Alloc)` closure inside a pure (no-`Alloc`) higher-order caller → `DL4001`.

---

## V2-G3 — Control-Flow & Diagnostic Ergonomics (`if let`, `while let`, `orelse` / `??`, Compile-Time `fmt`)

### Problem in Current Codebase
- `AluminOS-DerpLang` + `DerpEcosystem-DerpLang` contain **5,630** trivial `match x { Some(v) => v, None => ... }` unwraps.
- `AluminOS` Rust contains **631 `format_args!`** calls; DerpLang currently forces manual `StrBuf.push_slice` / `push_u64` chains everywhere.

### Required Implementation
1. **`if let Pat = expr { ... } else { ... }` and `while let Pat = expr { ... }`:**
   - Full MIR CFG lowering with proper `linear` typestate, `defer`, `break`/`continue`, and exhaustiveness/binding rules (including `Some(v)`, `Ok(v)`, `Err(e)`, and user tagged enum variants!).
   - Support `let Pat = expr else { return ...; };` (diverging `let-else`, like Rust/Swift `guard let`, verified to diverge on the `else` branch in MIR!).
2. **`orelse` (or `??`) short-circuit unwrap operator:**
   - `opt ?? fallback` (for `Option[T]`) and `res ?? fallback` (for `Result[T, E]`): evaluates `fallback` lazily ONLY on `None`/`Err` (supports `return`/`break`/`continue` as `fallback`, e.g., `let v = map.get(k) ?? return Err(NotFound);`!).
   - Proper MIR short-circuit control flow so `linear` values on the RHS are verified identically to `if/else` (`DL3103` on divergence!).
3. **Compile-time type-checked formatting (`fmt_into(inout buf, "x={} hex={x} dbg={:?}", x, y, s)`):**
   - Parsed and type-checked at compile time (wrong placeholder count, invalid format specifier, or argument lacking `Display`/`Debug` → compile error `DL2002`, zero runtime format-string parsing overhead, works in `--freestanding` with fixed stack buffers!).

### Anti-Cheating Rules
- `if let` / `let ... else` / `??` MUST lower through MIR (no AST-only shortcut) and MUST obey full `linear` typestate & `defer` LIFO rules.
- `fmt_into` MUST validate placeholder counts and argument types at compile time (NEVER via runtime `snprintf` format strings!).

### Acceptance Gates
- [ ] Positive test `tests/pass/v2_ergonomics_flow_fmt.derp` passes under `--sanitize`, Clang/GCC `-O2 UBSan`, `PATH="" derpc miri --test`, and freestanding dual-arch (`nm -u` clean):
  - `if let`, `while let` with `linear` payloads and `defer`, `let Some(x) = opt else { return ...; };`, lazy `??` short-circuit (confirming RHS is NOT evaluated on `Some`, and RHS can `return`/`break`), `fmt_into` into fixed stack buffer with `{}`/`{x}`/`{X}`/`{:?}` on custom `@derive(Debug)` structs.
- [ ] ≥ 6 negative tests (`tests/fail/v2_flow_*.derp`):
  - Non-diverging `let-else` block → `DL2002`,
  - `linear` leak inside `if let` / `while let` / `??` RHS → `DL3101`/`DL3103`,
  - `fmt_into` argument count mismatch → `DL2002`,
  - `fmt_into` unknown format specifier → `DL2002`.

---

## V2-G4 — Hermetic Build-Time Codegen (`derp.toml [codegen]`), `libclang` `bindgen`, and Safe Global Containers

### Problem in Current Codebase
- `DerpEcosystem-DerpLang` needed a **5,432-line bash+C script (`gen_protocols.sh`)** with **198 hand-written C shims** for Wayland/XCB/KMS/Vulkan/libinput because `derp.toml` has no build-time codegen step and `bootstrap/bindgen.derp` is a 1,123-line toy C parser that misses real preprocessor macros, enums, nested structs, and `static inline` wrappers.
- `AluminOS-DerpLang` has **449 `static mut`** declarations and **307+ `trust(RawPtr)`** global-array accesses because safe synchronized `static` containers (`SpinMutex`, `RwLock`, `OnceCell`) still have ergonomic friction.

### Required Implementation
1. **Declarative `[codegen]` in `derp.toml` (`bootstrap/pkg.derp` + `bootstrap/main.derp`):**
   - Support `[[codegen]]` entries in `derp.toml` declaring:
     - `script = "build/gen_proto.derp"` (a pure DerpLang generator compiled & executed on the host, or an explicit whitelisted schema generator),
     - `inputs = ["protocols/xdg-shell.xml", ...]`,
     - `outputs = ["src/gen/xdg_shell.derp"]`.
   - Content-hash caching (SHA-256 of script + inputs): skip re-running when cache hits, re-run deterministically on any input change, and include generated `.derp` files transparently for `derpc build`, `derpc check`, `derpc verify`, `derpc test`, and `derpc lsp`!
2. **Real Clang-backed `derpc bindgen`:**
   - Upgrade `derpc bindgen` to parse real C headers via `clang -Xclang -ast-dump=json` (or `libclang`), handling `#include` search paths (`-I`), `#define` integer/flag constants, `typedef` chains, nested `struct`/`union`, `enum` constants, function pointer typedefs, and generating:
     - `@repr(C)` structs with `static_assert(size_of[T]() == ...)` and `offset_of` checks,
     - `@extern("C")` declarations with exact C types,
     - Optional `--safe-wrappers` emitting typed opaque handles and `(ptr, len)` ↔ `Slice[u8]` wrappers (eliminating boilerplate `trust(Ffi)`/`trust(RawPtr)` at call sites).
3. **Ergonomic safe `static` synchronized containers (`std/sync.derp`):**
   - Add `OnceLock[T]` and ergonomic `SpinMutex[T].with(inout self, f: scoped fn(inout T) -> R)` (using V2-G2 closures!) and `static` const-initialized `SpinMutex`/`RwLock`/`OnceLock` arrays so OS kernels & daemons need zero `static mut` for global tables.

### Anti-Cheating Rules
- `[codegen]` cache MUST prove real invalidation (modifying an input XML/schema file MUST regenerate the `.derp` output; untouched inputs MUST hit cache in `< 20 ms`).
- `derpc bindgen` MUST parse **real system headers** (`/usr/include/drm/drm.h`, `/usr/include/sqlite3.h` or `/usr/include/wayland-server-core.h`) AND compile + link a live C call through the generated bindings with **0 manual edits**!

### Acceptance Gates
- [ ] End-to-end `[codegen]` test: multi-file package with `derp.toml` generating a typed protocol `.derp` module from a schema file, proving (1) clean build + `--sanitize` test, (2) cache HIT on second run, (3) automatic regeneration when schema changes, (4) `derpc lsp` hover/definition works on generated symbols!
- [ ] Live `derpc bindgen` test on `/usr/include/drm/drm.h` AND a complex multi-header C fixture (nested structs, `#define` bitmasks, function pointers, `typedef` enums): generated `.derp` passes `derpc check`, `static_assert` layout checks match `clang`'s `sizeof`/`offsetof` byte-for-byte, and links/executes against a compiled `.c` library under `--sanitize`.
- [ ] Safe global table test (`tests/pass/v2_safe_statics.derp`): `static` `OnceLock` + `SpinMutex[FixedTable].with(|t| ...)` runs with **0 `static mut`** and **0 `trust`** blocks under `--sanitize` and `miri`.

---

## V2-G5 — Grammar-Driven Differential Fuzzer & Real AST Soundness Mutator

### Problem in Current Codebase
- Audit of G4 showed that `tools/fuzz/gen.py` uses a mostly fixed structural skeleton (only arithmetic kernels are recursively synthesized), and 17 of 19 operators in `tools/fuzz/soundness_fuzz.py` inject pre-written adversarial snippets rather than structurally mutating arbitrary generated CFGs/ASTs. As a result, G4 did not catch the partial-move (`move b.a`), `EX_ASSIGN` slice borrow, `subscript` field-steal, or Z3 aliasing soundness bugs found by manual audit!

### Required Implementation
1. **Recursive CFG/Type/Feature Synthesizer (`tools/fuzz/gen.py`):**
   - Generate arbitrary nested CFG blocks, loops (`while`/`for`/`loop` with `break`/`continue`), `if let`/`while let`/`??`, `subscript` projections, second-class closures, `linear` structs inside outer structs/enums (partial moves, re-init), slice reassignments (`EX_ASSIGN`), and `comptime` generic structs.
2. **Real Structural AST/Source Mutator (`tools/fuzz/soundness_fuzz.py`):**
   - Mutate **randomly generated programs directly** (not just injecting fixed snippets): drop `move`, insert `move s.lin_field`, reassign slices/views via `=`, swap `inout` arguments, insert `try` around temporary `subscript`s, duplicate `FnOnce` calls, escape closures/views across nested `if`/`while`/`match` blocks.
3. **Z3 Verifier Differential Fuzzer (`tools/fuzz/verify_fuzz.py`):**
   - Synthesize random functions with contracts (`requires`/`ensures`/`invariant`), `MutSlice`/sub-slice writes, `ref_alias`, `FnPtr` calls, and array indexing.
   - **Soundness Invariant for `derpc verify --verify-elide-checks`:**
     - If `derpc verify` exits `0` (claims proven safe!), compile with BOTH `--verify-elide-checks` AND unelided `--sanitize` (plus `derpc miri`) and execute on boundary + randomized inputs (including `0`, `1`, `MAX`, `MIN`, `-1`, `len`, `len-1`) satisfying `requires(...)`.
     - **ANY runtime trap, ASan/UBSan crash, or divergence between elided and unelided binaries on a verified function is an IMMEDIATE SOUNDNESS FAILURE!**

### Anti-Cheating Rules (Expanded Mutation Kill-Test)
- Extend `tools/fuzz/verify_fuzzer_effectiveness.py` to inject **6 real synthetic compiler bugs** (the original 4 PLUS: #5 disabling partial-linear-field move check in `mir.derp`, #6 disabling `MutSlice` aliasing havoc in `verify.derp`), and assert the fuzzers catch **6/6 within ≤ 200 iterations each**!

### Acceptance Gates
- [ ] `verify_fuzzer_effectiveness.py` catches **6/6** injected compiler bugs in ≤ 200 iterations each.
- [ ] **2,000** randomized programs pass 4-way `diff_fuzz.py` (0 failures).
- [ ] **1,000** structural soundness mutations pass `soundness_fuzz.py` (0 escapes).
- [ ] **500** randomized contract programs pass `verify_fuzz.py` (`derpc verify` + `--verify-elide-checks` vs unelided ASan/UBSan/MIRI, 0 soundness escapes!).

---

## V2-G6 — Zero-Heap Structured Concurrency (`select` & Event-Loop State Machines) for High-Level Services

*(Target: enabling DerpLang to cleanly replace Rust/TS in `DerpEcosystem`, `derp-media-server`, and `DerpMessenger` — without infecting `AluminOS` kernel code with `Pin`/async bloat.)*

### Problem in Current Codebase
- While `AluminOS` kernel has **0 `async fn`**, `DerpEcosystem` + `derp-media-server` use **584 `async fn`** and **57 `tokio::select!`** for IPC, D-Bus, HTTP/SSE/WebSocket, timers, and file watchers. Porting them to DerpLang required manual `epoll`/`timerfd` + `pthread` C shims.

### Required Implementation
1. **Explicit, zero-heap structured event loop & `select` (`std.io.reactor` + optional `task` / `select` sugar):**
   - Scoped task group (`scope.spawn(...)` with linear join guarantee — a `TaskScope` is `linear`, so **orphaned background tasks are statically impossible** (`DL3101`)!).
   - Typed `Channel[T]` (bounded, zero-allocation ring buffer supporting `linear` payloads — moving a `linear` token across threads via `Send` channel preserves single ownership!).
   - Multi-source `select` multiplexing ready sockets/fds, timers, and channels cleanly with `can(Block)` capability tracking (so IRQ/non-blocking kernel paths can NEVER call `select` or wait — enforced statically by `DL4001`/`DL4003`!).
   - Deterministic cancellation via `CancelToken` + `defer` cleanup (cancelled tasks ALWAYS run `defer` and consume `linear` handles — zero leaked fds or buffers under LSan!).

### Anti-Cheating Rules
- A `linear` resource owned by a spawned/cancelled task MUST be statically guaranteed to be consumed on BOTH normal completion and cancellation (`DL3101` if dropped on cancel!).
- Calling `select` / blocking channel ops inside a function without `can(Block)` MUST fail `derpc check` with `DL4001`.

### Acceptance Gates
- [ ] Positive test `tests/pass/v2_structured_concurrency.derp` passes under `--sanitize` (ASan + UBSan + LSan, 0 leaks, 0 races):
  - Scoped multi-task fan-out/fan-in transferring `linear` `StrBuf`/token payloads through bounded `Channel[T]`,
  - Live loopback TCP/Unix-socket + timer + channel `select` multiplexing,
  - Mid-flight cancellation proving deterministic `defer` + `linear` cleanup (0 leaked bytes under LSan).
- [ ] Negative tests (`tests/fail/v2_conc_unjoined_scope.derp` → `DL3101`, `v2_conc_non_send_channel.derp` → `DL4004`, `v2_conc_select_without_block.derp` → `DL4001`).

---

## V2-G7 — Contextual User Effects on `interface` (`can(Iface)` + `with`)

### Motivation & Strict Orthogonality Design
- For backend services (`derp-media-server`, `DerpEcosystem`, `DerpMessenger`), the #1 reason AI writes fewer bugs in Effect-TS is its explicit, swappable dependency channel (`R`) — every function states what services it needs (`Clock`, `Db`, `Storage`, `Logger`), tests swap in deterministic fake implementations with zero mocking hacks, and the compiler refuses to run `main()` if any transitive dependency is missing.
- **Strict Orthogonality (ONLY ONE new keyword `with` — NO separate `effect` declaration kind!):**
  - Any ordinary **`interface Name { fn op(self, ...) -> ...; fn mut_op(inout self, ...) -> ...; }`** implemented via `impl Name for ConcreteType { ... }` can be used statically (`[C: Clock]`), explicitly (`dyn Clock`), OR contextually as a user effect (`can(Clock)` + `with Clock = handler { ... }` + `Clock.now_ms(...)`).
  - Functions declare user-effect requirements inside the **existing `can(...)` clause** (e.g. `can(Alloc, Clock, MediaRepo)`), unifying built-in capabilities (`Alloc`/`Block`/`Mmio`) and user interfaces in one syntax, with automatic propagation through explicit `[cap E]` second-class closure polymorphism (`can(E)`).
  - Unresolved names in `can(...)` MUST fail with `DL2001` (never silently ignored).
  - Calls inside a scope with `can(Clock)` invoke the active handler directly via `Clock.now_ms(...)` / `MediaRepo.save(...)`.
  - `with Clock = SystemClock {}, MediaRepo = inout sqlite_repo { ... }` binds handlers lexically on the stack (holding `SharedBorrow` or `MutBorrow` in MIR!), discharges those interfaces from the enclosed block's `can(...)` requirement, and supports nested shadowing (`with Clock = FakeClock { ... } { ... }`).
  - **Purity & Handler-Effect Soundness:**
    - Built-in architectural capabilities (`Alloc`, `Block`, `Mmio`, `IrqUnsafe`, `Panic`) on `impl Iface for T` methods MUST stay bounded by the `interface` method's own `can(...)` signature — preserving "pure by default" and `@irq_handler` soundness (an allocating handler cannot secretly smuggle `Alloc` into a pure `can(MediaRepo)` caller unless the `interface` method permits `Alloc` or the `with` site enforces the bound).
    - Handler-private user effects (e.g., `AuditedRepo` calling `Clock.now_ms()` and `Logger.info(...)` internally while implementing `MediaRepo`) MUST be **lexically captured** in the stack handler frame at the `with` site (checked against the enclosing scope's `can(...)` / outer `with` bindings), so callers of `can(MediaRepo)` do not leak `AuditedRepo`'s private dependencies into their signatures, and dynamic shadowing stays lexically sound.
  - **C ABI boundary:** User interfaces in `can(...)` pass implicit stack fat-pointer parameters in C23, so `@extern("C")` and `@export("C")` functions MUST reject user interfaces in `can(...)` with `DL5002`.
  - Lowers in C23 to implicit stack fat-pointer parameters `{ void* env; const VTable* vtbl; }` (identical to `dyn Interface` — **0 heap allocations, 0 thread-local globals, 0 continuations, 100% freestanding dual-arch & `derpc miri` & `derpc verify` compatible**).

### Anti-Cheating Rules
- Do NOT introduce a separate `effect` keyword or duplicate `IT_EFFECT` item kind; unify directly onto `interface` (`IT_INTERFACE`) + `with`.
- Handlers MUST NOT use global/thread-local mutable state (`_Thread_local` / `static` globals) in emitted C23 — they MUST pass explicitly down the stack so nested `with` shadowing, recursion, and multi-thread `TaskScope` workers remain 100% isolated and race-free!
- Zero heap allocation (`malloc`/`alloc_bytes`) for `with` handler binding or effect dispatch in generated C23.
- Calling `Clock.now_ms()` without `can(Clock)` or an enclosing `with Clock = ...` MUST fail `derpc check` with `DL4001`.
- Mutating a local `repo` inside a `with MediaRepo = inout repo { ... }` block MUST fail MIR borrow checking with `DL3002`.

### Acceptance Gates
- [ ] Positive test `tests/pass/v2_contextual_effects.derp` passes under `--sanitize`, Clang/GCC `-O2 -fsanitize=undefined`, `PATH="" derpc miri --test`, and freestanding dual-arch (`x86_64` + `aarch64`, `nm -u` clean, 0 `_Thread_local` / `malloc`):
  - Realistic `derp-media-server`-style service (`interface Clock` + mutable `interface MediaRepo` + `interface Logger`) run with BOTH a prod-style handler and a deterministic fake test handler via `with`,
  - Multi-hop transitive propagation across 3+ functions with zero manual parameter plumbing,
  - Nested `with` shadowing (inner `Clock` overrides outer `Clock`, outer restored on scope exit),
  - Effect-polymorphic higher-order closure (`fn run[cap E](f: scoped fn() -> u64 can(E)) -> u64 can(E)`) propagating user interface effects cleanly,
  - Handler whose own implementation requires another user effect (`impl MediaRepo for AuditedRepo` needing `can(Clock, Logger)`, lexically captured at the `with` site!),
  - Same `interface Clock` used both via `dyn Clock` / `[C: Clock]` AND via `can(Clock)` + `with Clock = ...` in one test!
- [ ] ≥ 7 negative compile-fail tests (`tests/fail/v2_effect_*.derp`):
  - Calling `Clock.now_ms()` without `can(Clock)` or `with` → `DL4001`,
  - Calling a `can(Clock)` function from `main()` without providing `with Clock = ...` → `DL4001`,
  - Mutating `repo` while `with MediaRepo = inout repo { ... }` is live → `DL3002`,
  - Passing immutable `let repo` to a handler with `inout self` method → `DL3003`,
  - Passing a type that does not implement `interface Clock` to `with Clock = ...` → `DL2009` / `DL2002`,
  - Handler method requiring `can(Alloc)` or `can(Logger)` bound in a scope lacking that capability/effect → `DL4001`,
  - `@export("C") fn bad() can(Clock)` rejected → `DL5002`.
- [ ] Stage 0 (`./target/debug/derp check bootstrap/main.derp`) + Stage 2 ↔ Stage 3 byte-identical fixed-point + ASan/LSan 0 leaks.

---

## Execution Order & Final Verification Checklist (`scripts/verify_v2.sh`)

Each goal **V2-G1..V2-G6** may be developed independently in an isolated git worktree branch and verified locally on its own gates before integration into `master` and the final combined `scripts/verify_v2.sh` run.

When all V2 goals are complete, a single run of `bash scripts/verify_v2.sh` MUST verify:
1. Stage 2 ↔ Stage 3 byte-identical fixed-point + 0 ASan/UBSan/LSan errors + 0 warnings
2. `mmio_block` and hardcoded `@wire`/`@derive` synthesis completely deleted from `bootstrap/` (`mono.derp` net LOC reduction ≥ 1,200), replaced by `std.mmio`, `std.wire`, bidirectional `std.json`, `std.fmt.Debug`
3. Second-class closures (0 heap allocs, full MIR/MIRI enforcement, freestanding dual-arch clean)
4. `if let`, `while let`, `let-else`, `??`, and compile-time checked `fmt_into`
5. `derp.toml [codegen]` caching + invalidation + live Clang-backed `derpc bindgen` + safe `static` containers
6. 6/6 mutation kill-test + 2,000 diff-fuzz + 1,000 structural soundness mutations + 500 Z3 `verify_fuzz` runs (0 escapes)
7. Structured concurrency (`linear` `TaskScope`, `Channel[T]`, `select`, cancellation cleanup, `can(Block)` enforcement)
