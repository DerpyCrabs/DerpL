# DerpLang Hardening & Differentiation Goals (AI Execution Spec)

This document defines an ordered, falsifiable set of engineering goals to harden **DerpLang** from a fast self-hosted prototype into a battle-tested systems language that can credibly compete with Rust on OS kernels, drivers, and high-assurance systems code.

Every goal below has **mandatory implementation requirements**, **explicit anti-cheating rules**, and **machine-checkable acceptance gates**. A goal is **NOT** complete if any gate is skipped, mocked, weakened, or bypassed.

---

## Global Rules (Apply to EVERY Goal G1–G8)

1. **Single-compiler truth (no shadow paths):**
   - Stage 2 (`bootstrap/*.derp`) is the primary compiler. Do **not** build a "decorative" pass (e.g., an unused MIR or a fake SMT checker) while keeping the old AST/runtime path active. When a goal replaces an old pass, the old pass MUST be deleted.
   - Stage 0 (`crates/derp_*`) may be frozen as the bootstrap seed once Stage 1 builds cleanly, OR kept in parity — never silently break `bootstrap/verify_bootstrap.sh`.
2. **Fixed-point & sanitizer gate after EVERY goal:**
   - `bash bootstrap/verify_bootstrap.sh` MUST exit `0` with **Stage 2 ↔ Stage 3 byte-identical fixed-point**, **0 ASan/UBSan/LSan errors**, and **0 warnings** under `clang -std=c23 -Wall -Wextra -Werror`.
   - All existing negative soundness tests (`tests/fail/*.derp`, currently 42+) MUST continue to fail with their exact expected `DLxxxx` codes. Never delete or weaken an existing test.
3. **Zero test-hardcoding:**
   - Never special-case test filenames, function names, struct names, or literal constants to satisfy a gate. Every feature must work on randomized/fresh inputs.
4. **Both positive and negative tests required:**
   - Every new safety/language feature MUST add positive execution tests (under `--sanitize`) AND negative compile-fail tests in `tests/fail/*.derp` asserting the exact `DLxxxx` diagnostic code (rejected by `derpc check`, never leaking to `clang`).
5. **No hidden C23 UB or libc leaks:**
   - Freestanding kernel objects (`--freestanding`) MUST compile cleanly for both `x86_64-unknown-none-elf` and `aarch64-unknown-none-elf` with `nm -u` containing at most `memcpy` / `memset` (and `memmove` if strictly needed), and 0 warnings.
6. **Master verification script:**
   - Maintain `scripts/verify_hardening.sh` that runs every completed goal's gates end-to-end with a single command and exits non-zero on any failure.

---

## G1 — Zero-UB C23 Codegen, `#line` Source Mapping, and Unlimited Generics

### Problem in Current Codebase
- `bootstrap/c23.derp` emits bare `/`, `%`, `<<`, `>>` operators (C23 UB on `/ 0`, `INT_MIN / -1`, shift `>= bitwidth`, or negative left shift, even under `-fwrapv`).
- `bootstrap/c23.derp` emits zero `#line` directives (unlike Stage 0), breaking GDB/QEMU/UBSan source locations.
- `bootstrap/mono.derp` and `bootstrap/check.derp` hardcode at most 2 generic parameters (`gen_len >= 2`, `p0_ty`/`p1_ty`, `a0_node`/`a1_node`).
- `restrict` emission in `bootstrap/c23.derp` must never trigger C23 `restrict` UB when aliasing occurs through read-only parameters or sub-places.

### Required Implementation
1. **UB-free integer ops in `bootstrap/c23.derp`:**
   - Emit static inline checked helpers for signed/unsigned `/` and `%` (trapping via `dl_trap` on divisor `== 0` and signed `MIN / -1`, `MIN % -1`).
   - Emit static inline safe helpers for `<<` and `>>` (trapping via `dl_trap` if shift amount `>= bitwidth` or negative, and performing unsigned bit-level shifts for signed left shifts so `-fsanitize=undefined` never fires).
   - Provide explicit `wrapping_shl`/`wrapping_shr` methods that mask shift counts cleanly.
2. **Accurate `#line` directives in Stage 2 `bootstrap/c23.derp`:**
   - Emit `#line <line> "<source_path>"` before functions and statements in generated C23 (with a `--no-line-directives` flag if needed for diffs, default ON).
   - Verify Stage 2 ↔ Stage 3 fixed-point still holds with `#line` enabled.
3. **Arbitrary generic arity (`N >= 1`) in `bootstrap/mono.derp` and `bootstrap/check.derp`:**
   - Replace hardcoded `p0`/`p1` and `a0`/`a1` fields with dynamic slices/vectors of generic parameters and arguments (supporting type params, `linear` params, `const` params, and interface/`Send`/`Sync` bounds for ALL parameter positions `0..N`).
4. **Sound `restrict` audit in `bootstrap/c23.derp`:**
   - Emit `restrict` ONLY when exclusivity is statically guaranteed (e.g., `inout` non-atomic parameters that cannot alias any other parameter or global reachable through another parameter); do NOT emit `const T* restrict` on two read-only pointers if any other parameter can mutate overlapping state or if C23 aliasing rules could be violated.

### Anti-Cheating Rules
- Do NOT disable `-fsanitize=undefined` or pass `-fno-sanitize=shift,integer-divide-by-zero` to hide UB.
- Do NOT merely raise the generic cap from 2 to 4 with `p2`/`p3` copy-paste — use an arbitrary-length vector (`Vec`/flat pool).

### Acceptance Gates
- [ ] New test `tests/pass/ub_free_arith_and_generics.derp` compiles and passes under `derpc test --sanitize` AND under both `clang -O2 -fsanitize=undefined` and `gcc -O2 -fsanitize=undefined`:
  - Explicitly exercises `wrapping_shl(64)`, `i64.MIN`, negative right shifts, boundary shifts (`bitwidth - 1`), and confirms trapping on `1 / 0`, `i64.MIN / -1`, `1u64 << 64` in child subprocesses (exit by trap, ZERO UBSan error messages on stderr!).
  - Instantiates a 5-parameter generic struct `struct Quint[A, B, C, D, const N: usize]` and a 4-parameter generic function with `Send`/`Sync`/interface bounds on parameter #4 (plus a negative test in `tests/fail/` failing bound check on parameter #4!).
- [ ] Source-mapping test: compile a `.derp` test with `-g` using Stage 2 `derpc`, run `llvm-symbolizer` / `addr2line` on a function symbol address, and assert the resolved location points to `<file>.derp:<exact_line>` (not `.c`).
- [ ] `bootstrap/verify_bootstrap.sh` passes 100% (Stage 2 == Stage 3 byte-identical).

---

## G2 — Real Typed CFG / MIR Layer (`bootstrap/mir.derp`) Replacing AST Tree-Walk Analyses

### Problem in Current Codebase
- Linearity (`DL3101`/`DL3102`/`DL3103`), borrow-locking (`DL3002`), `defer`/`errdefer`, and initialization checks currently run as fragile AST tree-walks in `bootstrap/check.derp`. Complex control flow (nested loop `break`/`continue`, short-circuit `&&`/`||` with `move`, conditional branch initialization, `match` guards) can easily desync from C23 lowering.

### Required Implementation
1. **Create `bootstrap/mir.derp`:**
   - Define an explicit Control-Flow Graph per function: `MirBody` containing `BasicBlock`s (`id`, `stmts`, `terminator`), typed `Place`s (`Local(id)` + projections `.field`, `[idx]`, `.*`), and `MirStmt` (`Assign`, `Move`, `Copy`, `BorrowShared`, `BorrowMut`, `ReleaseBorrow`, `Call`, `StorageLive`, `StorageDead`, `DeferPush`, `ErrDeferPush`, `DeferExec`).
   - Explicit `Terminator`: `Goto(bb)`, `Branch(cond, bb_then, bb_else)`, `SwitchInt(discr, targets, otherwise)`, `Return`, `Trap(msg)`.
   - Lower verified AST function bodies into MIR **with explicit `defer`/`errdefer` cleanup edges** on every normal exit, early `return`, `break`, `continue`, and `try`-error edge.
2. **Dataflow fixpoint analyses OVER MIR (replacing AST walks):**
   - **Linear typestate & definite initialization:** forward fixpoint over CFG joining block states (`Uninit`, `Live`, `Moved`, `MaybeMoved`). Reject:
     - using `Uninit` or `Moved` (`DL3001`/`DL3102`),
     - exiting any block/function with a `Live` linear local (`DL3101`),
     - mismatched linear states at merge points (`DL3103`),
     - moving a linear value inside a loop without reinitializing before the next iteration (`DL3102`).
   - **Borrow & lock-scope exclusivity:** forward/liveness fixpoint over CFG tracking active `SharedBorrow` / `MutBorrow` / `ScopedGuard` locks on `Place`s (including disjoint struct fields vs overlapping root places!), releasing locks precisely when the borrow/guard dies on all CFG paths.
3. **Codegen from MIR (so MIR cannot be dead code):**
   - Either lower MIR directly to C23 in `bootstrap/c23.derp` (preferred: basic blocks → C labels + `goto`, zero AST-vs-MIR semantic drift!), OR prove a strict 1-to-1 correspondence where every `defer`/`errdefer` and move is driven by MIR.
   - **DELETE** the old AST linear/borrow/defer tracking code from `bootstrap/check.derp`.
4. **CLI inspection:** add `derpc dump-mir <file.derp>` printing human-readable CFG basic blocks, places, and terminators.

### Anti-Cheating Rules
- Keeping the old AST linear/borrow checker alongside a side-by-side MIR is **FORBIDDEN**. `bootstrap/check.derp` MUST NOT contain duplicate AST-level linear/borrow passes after G2.
- `derpc dump-mir` must dump the actual MIR consumed by the analyses and codegen (mutating a statement in MIR must affect compilation output).

### Acceptance Gates
- [ ] All 42+ existing `tests/fail/*.derp` pass through the MIR checker with exact `DLxxxx` parity.
- [ ] Add ≥12 new adversarial CFG tests (6 pass in `tests/pass/mir_cfg.derp`, 6 fail in `tests/fail/mir_*.derp`):
  - **Pass:** conditional init of `linear` across `if/else` (`var x: Lin; if c { x = make(); } else { x = make(); } consume(move x);`); loop moving and re-initializing a `linear` local every iteration; `break` from inner loop running only inner `defer`s; `try` error running `errdefer` + `defer` in strict LIFO order; disjoint struct field `inout` borrows (`swap(inout s.a, inout s.b)`).
  - **Fail:** `linear` moved on RHS of short-circuit `cond && use_lin(move x)` (`DL3103`); `linear` moved in loop without reinit before `continue` (`DL3102`); `linear` leaked on `break` out of nested loop (`DL3101`); overlapping parent/field `inout` (`f(inout s, inout s.a)` → `DL3002`); using `Slice` across a `continue` edge that mutates the backing array (`DL3002`); reading uninitialized `var` on one branch (`DL3001`).
- [ ] `derpc dump-mir` produces valid CFG output with basic block IDs and terminators.
- [ ] `bootstrap/verify_bootstrap.sh` passes 100% (Stage 2 == Stage 3 byte-identical).

---

## G3 — Built-in MIR Reference Interpreter (`derpc miri`)

### Problem in Current Codebase
- There is no independent semantic oracle for DerpLang; if `c23.derp` miscompiles an expression, all tests compiled through `c23.derp` can silently agree with the bug.

### Required Implementation
1. **Create `bootstrap/miri.derp` (invoked via `derpc miri <file.derp>` and `derpc miri --test <file.derp>`):**
   - Executes `MirBody` directly without invoking `clang` or C23 codegen!
   - Tracks an abstract memory model per allocation:
     - `AllocId`, byte buffer, per-byte `init: bool` bitmap, freed flag,
     - active borrow/exclusivity tags (detecting aliasing violations through raw pointers / slices / `inout`),
     - exact integer semantics matching DerpLang's spec (checked div/rem/shift traps, bitfields, tagged unions, slices, function pointers, `dyn Interface` vtables),
     - heap allocation tracking (`alloc_bytes`/`realloc_bytes`/`free_bytes`) with mandatory **zero-leak check** at program/test exit.
   - Immediately aborts with a precise diagnostic (`MIRI-UB: ...`) on: out-of-bounds, use-after-free, double-free, uninitialized memory read, dangling pointer dereference, aliasing write to shared borrow, div-by-zero, `INT_MIN / -1`, shift `>= bitwidth`, or memory leak.

### Anti-Cheating Rules
- `derpc miri` MUST NOT shell out to `clang`, `gcc`, or compile to C. Verify by running `derpc miri` with `PATH=""` (no C compiler accessible!).

### Acceptance Gates
- [ ] `PATH="" ./bin/derpc miri --test std/tests.derp` passes 100% (all stdlib unit tests execute purely in MIR interpreter, 0 leaks).
- [ ] `PATH="" ./bin/derpc miri --test tests/pass/systems_features.derp` and `tests/pass/v2_ergonomics_ffi_policy.derp` (pure/non-extern tests) match the exact outputs of compiled C23 binaries.
- [ ] UB detection test suite (`tests/miri_fail/*.derp`, ≥8 tests): `derpc miri` catches and reports `MIRI-UB` on: (1) use-after-free via `trust(RawPtr)`, (2) out-of-bounds raw pointer read, (3) double-free, (4) memory leak, (5) uninitialized heap read, (6) `i64.MIN / -1`, (7) `1u64 << 64`, (8) mutating through raw pointer derived from a read-only `Slice`.

---

## G4 — 4-Way Differential Fuzzer & Soundness Mutator (`tools/fuzz/`)

### Problem in Current Codebase
- Zero automated fuzzing; compiler confidence rests solely on hand-written tests.

### Required Implementation
1. **Valid-Program Generator (`tools/fuzz/gen.py` or `.derp`, inspired by YARPGen + Rustlantis):**
   - Deterministically (`--seed N`) synthesizes nontrivial, type-valid, UB-free DerpLang programs exercising:
     - nested `if`/`else`/`while`/`for`/`match` with `break`/`continue`,
     - signed/unsigned arithmetic, shifts, bitfields, structs, enums with payloads, arrays, slices (`s[lo..hi]`),
     - `linear struct` creation, moves across branches/loops, `defer`/`errdefer`, `try ... else`/`map`,
     - generics (1–4 params), `inout` parameters, function pointers, and `interface`/`dyn Interface`.
   - Every generated program computes and prints a deterministic FNV-1a checksum over all mutated state and exits `0`.
2. **4-Way Differential Oracle (`tools/fuzz/diff_fuzz.py`):**
   - For each generated program, runs ALL FOUR backends and asserts identical exit code + stdout checksum + zero sanitizer diagnostics:
     1. `derpc miri` (reference interpreter),
     2. `derpc` → `clang -O0 -fsanitize=address,undefined,leak`,
     3. `derpc` → `clang -O3`,
     4. `derpc` → `gcc -O2` (when `gcc` is present — `/usr/bin/gcc` is installed).
   - On any mismatch or crash, saves the minimal reproducer (with seed) under `target/fuzz-failures/`.
3. **Soundness Mutator (`tools/fuzz/soundness_fuzz.py`):**
   - Takes valid programs and applies targeted adversarial mutations (drop a `move`, duplicate an `inout` arg, smuggle a `Slice`/`@scoped_guard` into a struct/enum/return, swap `LockLevel` order via `FnPtr`, skip `linear` consumption on one branch, mutate a slice root while slice is live).
   - Asserts the **Soundness Invariant**: if `derpc check` exits `0` (accepts the mutated program), then running it under BOTH `derpc miri` AND `clang -fsanitize=address,undefined,leak` MUST NOT fail with any memory-safety, UB, aliasing, or leak violation!

### Anti-Cheating Rules (MANDATORY Mutation Kill-Test)
A fuzzer that only generates trivial programs is useless. Therefore:
- Include `tools/fuzz/verify_fuzzer_effectiveness.py` that temporarily injects **3 real synthetic bugs** into a copy of `derpc` (or via a dedicated `--inject-bug=...` test flag strictly gated or patched in a temp build):
  1. Disable linear double-move check (`DL3102`),
  2. Disable slice bounds check,
  3. Corrupt signed division or `bitfield` mask emission.
- **The fuzzer MUST catch all 3 injected bugs within ≤ 200 iterations each!** If it fails to catch any injected bug, the generator/mutator is too weak and G4 is NOT complete.

### Acceptance Gates
- [ ] `verify_fuzzer_effectiveness.py` catches 3/3 injected compiler bugs in ≤ 200 iterations each.
- [ ] **2,000** consecutive randomized programs pass the 4-way differential oracle (`miri` == `clang -O0 ASan/UBSan` == `clang -O3` == `gcc -O2`) with **0 failures** (and any real compiler bugs discovered during fuzzing MUST be fixed and added as permanent regression tests!).
- [ ] **1,000** consecutive soundness mutations pass with **0 soundness escapes**.

---

## G5 — Real SMT / Z3 Static Contract Verification (`derpc verify`)

### Problem in Current Codebase
- `requires(...)` and `ensures(...)` currently compile only to runtime `if (!cond) dl_trap(...)` checks — identical to Rust's `assert!`. DerpLang's linear types and non-aliasing `inout` semantics make it uniquely suited for fast, modular SMT verification (like Verus / Ada SPARK), which Rust lacks natively.

### Required Implementation
1. **Create `bootstrap/verify.derp` (invoked via `derpc verify <file.derp|derp.toml> [--dump-smt <dir>]`):**
   - Translates MIR functions with `requires(...)`, `ensures(...)`, and loop `invariant(...)` (add `invariant(cond);` syntax in parser/AST/MIR for `while`/`for`/`loop`) into **precise bitvector SMT-LIB2** (`QF_BV` / `AUFBV`, exact 8/16/32/64-bit two's-complement semantics — NOT unbounded math integers `Int` that miss overflow!).
   - Generates Verification Conditions (VCs) for:
     1. Every `ensures(...)` postcondition on every normal return path,
     2. Every callee's `requires(...)` precondition at call sites (modular verification!),
     3. Loop `invariant(...)` entry + inductive preservation,
     4. Automatic safety VCs inside verified functions: no slice/array index out-of-bounds, no division/modulo by zero or `MIN / -1`, no shift `>= bitwidth`, no checked arithmetic overflow.
   - Invokes real `/usr/bin/z3 -smt2` (with per-VC timeout, e.g. 5s).
   - **Concrete counterexamples:** when Z3 returns `sat`, calls `(get-model)` and formats concrete input values in `error[DL5001]: verification failed for ...; counterexample: x = 4294967295, y = 1`.
2. **Proof-driven check elision (`--verify-elide-checks`):**
   - Only for bounds/div/shift/requires checks whose VC Z3 proved `unsat`, mark the MIR node `proven_safe = true` so `c23.derp` omits the runtime `dl_bounds_check` / `dl_trap` for that site. Unproven sites MUST keep their runtime checks.

### Anti-Cheating Rules
- **No fake/toy solver:** every VC MUST be emitted as standard SMT-LIB2 (`--dump-smt` writes `.smt2` files that `/usr/bin/z3 -smt2` independently parses and solves with the exact same `unsat`/`sat` verdict).
- **No unbounded-integer cheating:** overflow bugs like `(x: u32, y: u32) -> u32 requires(x > 0 && y > 0) ensures(result > x)` where `x + y` wraps around `2^32` MUST be caught as `sat` with an overflowing counterexample!
- **Elision audit:** verify via `grep` on emitted `.c` that `--verify-elide-checks` actually removes `dl_bounds_check` on proven loops/accesses and **retains** `dl_bounds_check` on unproven accesses.

### Acceptance Gates
- [ ] `derpc verify` proves **zero OOB, zero div/shift UB, and exact postconditions** on:
  - A real ring-buffer / queue module (modeled on `examples/aluminos_nvme/nvme_queue.derp` or `nvme_wire.derp` `Capabilities.doorbell` + `direct_prps` + `Pair` index bounds),
  - Binary search with loop `invariant(lo <= hi && hi <= arr.len())` (proving `mid` is never out-of-bounds and never overflows `lo + (hi - lo) / 2`).
- [ ] Negative verification tests (`tests/verify_fail/*.derp`, ≥6 tests) where `derpc verify` MUST fail with `DL5001` AND emit a **concrete counterexample** that actually violates the property:
  1. Off-by-one loop `i <= s.len()` indexing `s[i]`,
  2. `u32` addition wraparound breaking `ensures(result >= a)`,
  3. Missing `requires(b != 0)` on `a / b`,
  4. Missing `requires(a != i64.MIN || b != -1)` on signed `i64` division,
  5. Broken loop `invariant` not preserved by loop body,
  6. Caller failing callee's `requires(...)`.
- [ ] Check-elision test confirms `0` `dl_bounds_check` calls emitted for proven binary search under `--verify-elide-checks`, and `>= 1` without proof / on unproven function.

---

## G6 — Hylo-Style `subscript` Projections (Zero-Lifetime Mutable Container Access)

### Problem in Current Codebase
- Because references/views are second-class (no `'a` lifetimes), mutating an element inside `Vec[T]`, `LinearVec[T]`, `SlotMap[T]`, or `StrMap[V]` currently requires either raw pointers or popping/reinserting values.

### Required Implementation
1. **Language & MIR support for `subscript` (inspired by Hylo/Swift):**
   - Syntax:
     ```derp
     impl Vec[T] {
         pub subscript at(self, idx: usize) -> T { ... yield self.ptr[idx]; }
         pub subscript at(inout self, idx: usize) -> inout T { ... yield inout self.ptr[idx]; }
     }
     ```
   - Call-site usage: read projection `let v = vec.at[i];`, in-place mutation `vec.at[i] = val;`, passing as `inout` `inc(inout vec.at[i]);`, and field access `vec.at[i].count += 1;`.
   - **Post-yield cleanup (`defer`):** code after `yield` (or `defer` inside `subscript`) runs deterministically when the projection's lexical scope ends (e.g., to re-establish invariants or mark a container dirty).
   - **MIR borrow enforcement:** while a projection is live, the receiver container is locked (`SharedBorrow` for read `subscript`, `MutBorrow` for `inout subscript`); projections cannot escape into structs, enums, or return values (`DL2005`).
   - **Linear element safety:** mutating or temporarily swapping a `linear` element through an `inout subscript` must leave the slot initialized before the projection ends (`DL3101`/`DL3102`).
   - **Zero-overhead C23 lowering:** inlined / pointer-projected directly in C23 with zero heap allocations and zero coroutine frame overhead.
2. **Standard library adoption:** add safe `subscript` accessors to `std.vec.Vec`, `std.vec.LinearVec`, `std.arena.SlotMap`, and `std.map.StrMap`.

### Anti-Cheating Rules
- Do NOT implement `subscript` by copying `T` out, mutating a temporary, and writing back (that breaks `linear` types, identity, and large structs!). It MUST yield a true in-place projection (`T*` in C23) with zero copies.

### Acceptance Gates
- [ ] Positive tests (`tests/pass/subscripts.derp` under `derpc test --sanitize` AND `derpc miri`):
  - In-place mutation of non-Copy and `linear` elements inside `LinearVec` and `SlotMap` (verifying element address is unchanged — zero copy!).
  - Chained projection (`grid.row[r].at[c] += 1`).
  - Post-yield cleanup running deterministically after projection mutation.
- [ ] Negative tests (`tests/fail/subscript_*.derp`, ≥4 tests):
  - Access/mutation of container while `inout` projection is live → `DL3002`,
  - Returning/storing a projection → `DL2005`,
  - Moving a `linear` value out of an `inout` projection without writing a replacement → `DL3101`,
  - Mutating through a read-only `subscript` → `DL3003`.

---

## G7 — Compile-Time Reflection (`comptime`) & Automatic Rust/C FFI Codegen (`derpc emit-rust-ffi`)

### Problem in Current Codebase
- Real integration of DerpLang drivers into Rust OS kernels (`AluminOS` `drivers/nvme` and `drivers/iwlwifi`) required **~3,400 lines of hand-written `ffi.rs`** and **154 manual `unsafe` blocks**, and `@derive(Eq, Default, Clone, Json)` is hardcoded inside compiler internals.

### Required Implementation
1. **Structured `comptime` type reflection:**
   - Support `comptime fn`, `comptime if`, and `comptime for f in fields_of[T]()` / `variants_of[E]()` evaluated deterministically at compile time (during/before monomorphization) with access to field names, offsets, types, and attributes (`@json(rename = "...")`, `@offset(N)`).
   - Migrate at least `@derive(Eq)` and `@derive(Default)` (or a generic `comptime` serializer/debug formatter) to prove reflection works on arbitrary user structs without compiler special-cases.
2. **Built-in `derpc emit-rust-ffi <entry.derp> -o <out.rs>`:**
   - Inspects all `@export("C")` functions and transitively referenced `@repr(C)` structs/enums.
   - Emits a complete, `#![allow(non_camel_case_types)]`, warning-free Rust 2024 `no_std` module containing:
     - exact `#[repr(C)]` struct definitions,
     - compile-time `const _: () = { assert!(core::mem::size_of::<T>() == ...); assert!(core::mem::offset_of!(T, field) == ...); };` matching the C23 layout byte-for-byte,
     - `unsafe extern "C"` declarations (automatically marking pure by-value functions `safe fn`),
     - ergonomic safe Rust wrappers with minimal `unsafe` (converting `*const u8, usize` pairs ↔ `&[u8]`, `*mut u8, usize` ↔ `&mut [u8]`, and C error codes ↔ `Result`).

### Anti-Cheating Rules
- Generated Rust FFI MUST compile with `rustc --edition 2024 -D warnings` with **zero manual edits** and link cleanly against the freestanding `.o` produced by `derpc emit-c --freestanding`.
- `comptime for` MUST actually iterate AST/type metadata (test on a brand-new struct with 7 fields of mixed types never seen by the compiler).

### Acceptance Gates
- [ ] `derpc emit-rust-ffi examples/aluminos_nvme/nvme_c_abi.derp -o /tmp/nvme_gen_ffi.rs`: compiles with `rustc --edition 2024 -D warnings`, links against `/tmp/nvme_abi.o`, and passes an end-to-end Rust consumer test invoking Capabilities, Command, Completion, DirectPRPs, and Queue operations.
- [ ] `tests/pass/comptime_reflection.derp` passes under `--sanitize` and `derpc miri`: generic `comptime` structural equality, field-offset dumper, and JSON encoder working on arbitrary user structs (including nested structs and `@json(rename)`).
- [ ] Negative test: `comptime` calling a runtime `can(Alloc)` or non-const function fails with `DL2008`.

---

## G8 — Declarative Wire Protocols (`@wire`, `@endian`), `mmio_block`, and Verified Linear DMA Ownership

### Problem in Current Codebase
- Hardware drivers still hand-code hundreds of `read_u32_le(buf, 28 + i * 4)` offset calculations and manage DMA device-vs-CPU ownership manually without compile-time typestate proof.

### Required Implementation
1. **Declarative `@wire` structs with `@endian(le|be)` and `@offset(N)`:**
   - Compiler validates non-overlapping `@offset(N)`, exact total wire size (`@wire(size = N)`), and generates zero-copy `decode(buf: Slice[u8]) -> Option[Self]` and `encode(self, inout buf: MutSlice[u8]) -> bool` using exact endianness without unaligned UB.
2. **Declarative `mmio_block`:**
   - Syntax defining a typed MMIO register map with explicit offsets, access modes (`RO`, `WO`, `RW`, `W1C`, `MaskedHi16`), and total BAR minimum size:
     ```derp
     mmio_block NvmeRegs(min_size = 0x1008) {
         0x00: cap: RO[u64],
         0x08: vs: RO[u32],
         0x0c: intms: WO[u32],
         0x14: cc: RW[u32],
         0x1c: csts: RO[u32],
     }
     ```
   - Compiler statically rejects overlapping register offsets or offsets exceeding `min_size` (`DL2007`), and requires `can(Mmio)` on all register reads/writes (`DL4001`).
3. **End-to-end Linear DMA Typestate + Z3 Proof Showcase (`examples/verified_dma_driver/`):**
   - Implement a realistic NVMe/ring DMA submission & completion driver using:
     - `linear struct DmaBuf[State]` (`CpuOwned` vs `DeviceOwned`),
     - `mmio_block` for controller registers,
     - `@wire` + `bitfield` for descriptors,
     - `requires`/`ensures`/`invariant` verified by `derpc verify` (Z3).

### Anti-Cheating Rules
- Every state transition (`CpuOwned` → `DeviceOwned` → `CpuOwned`) MUST consume the previous linear token; trying to free a `DeviceOwned` buffer without hardware fence MUST fail `derpc check` (`DL2002`/`DL3101`).
- `derpc verify` MUST statically prove zero OOB and zero overflow on the showcase driver (and fail if a bounds/fence guard is deliberately removed).

### Acceptance Gates
- [ ] `derpc check` + `derpc verify` + `derpc test --sanitize` + `derpc miri` + freestanding `x86_64`/`aarch64` compile (`nm -u` clean) ALL pass on `examples/verified_dma_driver/`.
- [ ] Negative tests (`tests/fail/wire_overlap.derp`, `tests/fail/mmio_block_overlap.derp`, `tests/fail/mmio_block_ro_write.derp`, `tests/fail/dma_free_while_device_owned.derp`) all fail with exact `DLxxxx` codes.

---

## Execution Order & Final Verification Checklist

Work strictly in order **G1 → G2 → G3 → G4 → G5 → G6 → G7 → G8**. Do not start G(k+1) until all gates for G(k) are green and recorded in `scripts/verify_hardening.sh`.

When all goals are complete, a single run of `bash scripts/verify_hardening.sh` MUST verify:
1. `bash bootstrap/verify_bootstrap.sh` (Stage 2 ↔ Stage 3 byte-identical fixed-point, 0 leaks, 0 warnings)
2. All `tests/fail/*.derp` negative soundness tests (exact `DLxxxx` codes)
3. All `tests/pass/*.derp` and `std/tests.derp` under BOTH `derpc test --sanitize` AND `PATH="" derpc miri --test`
4. `tools/fuzz/verify_fuzzer_effectiveness.py` (3/3 injected bugs caught) + 2,000 differential fuzz runs (`miri` == `clang -O0 ASan/UBSan` == `clang -O3` == `gcc -O2`) + 1,000 soundness mutations
5. `derpc verify` (real `/usr/bin/z3` SMT-LIB2 proofs + counterexample negative tests + `--verify-elide-checks` audit)
6. `derpc emit-rust-ffi` end-to-end `rustc --edition 2024 -D warnings` link & test
7. Freestanding `x86_64-unknown-none-elf` + `aarch64-unknown-none-elf` compilation of `examples/verified_dma_driver/` (`nm -u` clean)
