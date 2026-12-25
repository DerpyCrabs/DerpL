# DerpL Compiler Architecture

## Bootstrap

Run [compiler/build.sh](compiler/build.sh) from a source checkout. The trust root consists of Clang, the build environment and the [pinned C snapshot](compiler/seed.sha256). The checksum detects corruption. Review the snapshot with the source that produced it. The script builds the seed, a first compiler from the current DerpL sources and a release compiler. Each stage has its own cache. Both compilers must emit identical C for the current compiler with line directives disabled. Only then does the script build the test runner and install both tools in `bin`.

For a change the seed cannot parse, first use a development compiler that understands the changed language and library layout. Run `compiler/refresh_seed.sh path/to/derp`. It compiles the new snapshot and checks that it reproduces itself before updating the compressed source and checksum. Recheck with the clean bootstrap.

The non-release `--sanitize` profile uses Clang ASan and UBSan at O1 with function inlining and sibling-call optimization disabled and frame pointers retained. This permits stack slot reuse for the MIR temporaries of large aggregates. Release builds use O3. Freestanding objects and binaries containing `@max_stack(N)` functions include LLVM `.stack_sizes` records; `derp build` inspects `.stack_sizes` and emits `DL5004` when any annotated function's static frame exceeds its budget. A static frame measurement excludes nested calls, recursion, dynamic stack allocation and interrupt frames.

## Source layout

The compiler resolves qualified imports from the directory of [main.derp](compiler/main.derp). Use `-I compiler` when importing compiler modules from another entry point. The driver, [package loader](compiler/pkg.derp), shared [MIR](compiler/mir.derp) and [verifier](compiler/verify.derp) live at the root alongside the bootstrap scripts.

- [frontend](compiler/frontend) contains tokens, syntax trees, parsing and integer primitives.
- [sema](compiler/sema) specializes generics, evaluates compile-time expressions, checks types and caches checking results.
- [codegen](compiler/codegen) emits C23, C headers and Rust declarations.
- [tooling](compiler/tooling) handles diagnostics, edits, formatting, LSP and bindgen.
- [miri](compiler/miri) executes MIR. The engine owns execution frames. Memory tracks storage, provenance and loans. The scheduler and race detector track execution order. The x86 module interprets register operations without assembling guest text.

The [Linux dispatcher](compiler/miri/linux/dispatch.derp) routes hosted operations to file, socket, signal, process, synchronization and io_uring models. [FFI adapters](compiler/miri/ffi) translate guest arguments into library-specific calls, register host handles and re-enter the interpreter for supported callbacks. [Graphics](compiler/miri/ffi/graphics) supports offscreen Vulkan rendering, Cairo, librsvg and Poppler. Vulkan extension procedures are bound to a device and signature. The PDF adapter resolves supported Poppler procedures through typed handles. Run `python3 tools/vulkan_layout.py --check` with the Vulkan registry and LP64 headers installed to verify its generated field offsets. See [the execution contract](SPEC.md#63-miri-execution) for the limits of these checks.

## Pipeline

The [driver](compiler/main.derp) resolves `TargetInfo` (`triple`, `arch`, `os`, `freestanding`, `ptr_bits`, `has_atomic_64`) once before module loading, cache lookup and monomorphization. Package loading ([pkg.derp](compiler/pkg.derp)) parses `[workspace]` manifests (`members`, `default_member`, `{ workspace = true }`) and traverses the dependency graph via iterative cycle-checked DFS with no fixed dependency cap. [The lexer](compiler/frontend/lexer.derp) records the first invalid token. The parser builds an [AST](compiler/frontend/ast.derp) with interned names. Hash collisions require a byte comparison. Name chains keep declaration order, including appended specializations.

[Monomorphization](compiler/sema/mono.derp) specializes generic `struct`, `enum`, `interface`, `distinct type`, `fn`, and inherent/interface methods, evaluates const-generic arithmetic expressions (`[T; N + 1]`, etc.), expands `fmt_into` literals directly into `std.core.fmt` writer calls, evaluates compile-time target queries (`target_arch()`, `target_os()`, `is_freestanding()`) and `comptime` blocks/derives, and normalizes struct field defaults (`..default`) before [type and effect checking](compiler/sema/check.derp).

[Type and effect checking](compiler/sema/check.derp) validates:
- Arbitrary-arity enum payloads (`@repr(u8|u16|i32|u32|u64)`) and recursive pattern matching (shared, `match inout` mutable NLL projections, and `match move` owned destructuring) with constructor-matrix exhaustiveness and concrete missing-case witnesses.
- `dyn Interface[Args]` dispatch for all four nominal receiver kinds (`struct`, `enum`, `distinct type`, `bitfield`) plus owned linear `Box[dyn Interface[Args]]` heap trait objects (`box_dyn::[Iface](val)`).
- `@repr(C) union` active-member / `Transmute` rules and `@repr(transparent)` single-field ABI erasure.
- Protocol-dependent effect clauses (`can(Alloc, T.dispose)`) and inferred specialized-call effect summaries for `std.core.fmt` and `dispose(own self)`, plus deterministic opt-in `@auto_dispose` RAII on `linear struct` types. MIR schedules owned arguments and moved captures at body entry, then local bindings as they are initialized. Move analysis disarms transferred owners. The destructor handles its own receiver explicitly.
- Control-flow joins store only required values. An effect-only branch evaluates its tail in its actual type and retains any linear obligations. Checking an `if` without `else` always passes the discarded context to its body.
- First-class contextual effects: named nominal tags (`effect Tag = Interface[Args]`), lexical `with` expressions and block-scoped `with ...;` statements, lexical handler capture, handler-private built-in capabilities (`Alloc`, `Ffi`, `Block`, `IrqUnsafe`, `Panic`, `LockLevel`) checked at binding sites with backward lock/IRQ/`!AcrossYield` constraint propagation, and first-class `sync scoped fn(...)` `Sync` capture/effect verification across any module.

Compiler tables must stop on failed growth before publishing an index. `require_storage` checks fallible vector and buffer appends. Index-returning arenas already stop on allocation failure.

[MIR](compiler/mir.derp) lowers cleanup (`defer`, `errdefer`, `out` destination initialization, `with` handler scopes), performs dataflow analysis (linearity, `out`-parameter full initialization on normal exit and linear rollback on `Err` exit, scoped borrows, view escape, storage origin), and records state inspection markers. Linear initialization and scoped borrows use changed blocks and reach a fixed point before diagnostics are issued. The CLI and LSP both check MIR.

`inspect --state` is error-tolerant: even when MIR dataflow reports borrow or linearity errors (`DL300x`/`DL310x`), the lowered state markers (live bindings, `must_consume` obligations, pending cleanups, active loans) are still emitted so agents can diagnose and fix errors in a single turn. Diagnostics carry machine-applicable `edits` verified against `source_version` SHA-256 digests (`derp fix`), and `--json` is supported uniformly across `check`, `verify`, `test`, `miri`, `build`, and `dump-mir`.

[Verification](compiler/verify.derp), [interpretation](compiler/miri/engine.derp) and [C emission](compiler/codegen/c23.derp) are separate consumers. `derp verify --json` emits Z3 counterexamples for satisfiable negated conditions. Infeasible `requires` entries (`infeasible`) and unknown results fail verification with no counterexample. An explicit `assume` is guarded in SMT so the verifier retries successful proofs without the assumption, distinguishes `conditional` results, and aborts `--verify-elide-checks` when any proof is conditional, infeasible, or fails. Raw-pointer writes keep runtime checks in that body, and static/const initializer escapes preserve private callee `requires` checks. Bounded quantifiers (`forall`/`exists` over `..` or `..=`) lower to executable loops in MIR/C23/MIRI and are translated directly into SMT-LIB2 quantifiers by the verifier; `old(expr)` inside `ensures(...)` snapshots pre-body state at function entry (and uses pre-call state at modular call sites).

Verifier assurance runs across five layers:
- `python3 tests/integer_semantics.py` exhaustively checks every `u8`/`i8` pair (65,536 pairs) and unary/cast input across MIRI, the MIRI integer evaluator, C23 (guarded, elided, and native overflow under UBSan), and universal SMT equivalence across all integer widths (`u8`..`isize`).
- `bin/derp test --exact verifier:differential` replays Z3 counterexamples directly in MIRI and sanitized C23 binaries and verifies both positive check elision and fail-closed elision rejection.
- `bin/derp test --exact verifier:mutation` mutates both verified programs and `compiler/verify.derp` itself to measure mutation kill rate across the verification test suite.
- `uv run --no-project tests/solver_agreement.py` replays uncached SMT-LIB 2.6 queries across Z3 and cvc5 with internal model checking, proof checking, and Alethe proof certificate validation.
- `uv run --no-project proofs/verifier_core_soundness.py` (mirrored in Lean 4 at [VerifierCore.lean](proofs/VerifierCore.lean)) machine-checks the core soundness theorems (branch merge, check-elision observational equivalence, inductive loop rule, alias havoc, and `assume`-guard soundness) in both Z3 and cvc5/Alethe.

## C23 Lowering Invariants

The generated C and its native dependencies must agree on layout, aliasing and calling conventions. External code and trusted operations require separate review.

1. **Always compile generated C23 with** `-std=c23 -fno-strict-aliasing -fwrapv`.
2. **Never emit C bitfields** (`uint64_t x : 1;`): `bitfield Name(U)` emits `typedef struct { U raw; } Name;` plus static inline shift/mask getter/setter functions using unsigned masks.
3. **Zero-Sized Types (ZSTs)**: `()` and empty `linear struct` tokens lower to `typedef struct { uint8_t _zst; } dl_unit;` so struct fields and generic function pointer ABIs remain valid ISO C23.
4. **Tagged unions (`enum`) and C unions (`@repr(C) union`)**: enums lower to `struct { <repr_t> tag; union { ... } payload; }` (or plain `<repr_t>` when payload-free, defaulting to `uint32_t` or `@repr(u8|u16|i32|u32|u64)`); `@repr(C) union` emits a direct C `union` with size rounded up to max alignment.
5. **`@repr(transparent)` and owned `Box[dyn Interface]`**: `@repr(transparent)` lowers directly to the underlying field/distinct C ABI typedef at all boundaries; `Box[dyn Interface]` lowers to a 24-byte `{ void *data; const dl_vtable_I *vtable; void (*drop)(void *); }` struct with generated drop shims.
6. **`out` destination parameters & placement-return**: lower directly to `T *dst`, writing nested struct fields, indexed elements, and `Result`-returning large aggregates directly in place without materializing an output-sized aggregate on the callee stack. `@max_stack(N)` enforces per-function static frame budgets via LLVM `.stack_sizes` (`DL5004`).
7. **Extended inline `asm`, `global_asm`, `@naked`, `@abi("interrupt")`, `@used`, `@weak`**: `{0}` operand placeholders and register-width modifiers (`{0:w}`, `{0:x}`, `{0:b}`, `{0:h}`, `{0:k}`, `{0:q}`) remap cleanly to GNU extended `__asm__ volatile`; named fixed-register constraints (`{reg}`, `={reg}`, `=&{reg}`, `+{reg}`) lower to C23 GNU local register variables (`register T _dl_areg_N __asm__("reg")`), implicit fixed x86 registers need not appear in templates, and `in("i")` accepts integer `const` identifiers; bare `asm("...")` emits `"memory", "cc"` clobbers; `global_asm("...")` emits file-scope `__asm__`; `@naked` emits `__attribute__((naked))`; `@abi("interrupt")` emits `__attribute__((interrupt))` on x86_64 freestanding; `@export("C") static` emits external linkage and `emit-h` `extern` declarations; `@used`/`@weak` emit GNU attributes.
8. **Contextual effects & scoped threads**: `dyn` fat pointers (`{ void *data, const dl_vtable_I *vtable }`) pass as hidden parameters per nominal effect tag; `ThreadPool.scoped` / `thread.scoped` pass a pinned stack environment containing required `Sync` handlers and captures with zero heap allocation for effect transport.
9. **Signed arithmetic & shifts**: wrapping arithmetic casts through unsigned; shifts mask or bounds-check shift counts so shift >= bitwidth never triggers C UB.
10. **`defer` and `errdefer`**: lowered cleanly using scope cleanup blocks. A forwarded `Result` or `Option` branches on the already evaluated tag when cleanup differs. Typestate disarms moved owners at compile time. Reachable fallthrough in a named value-returning function fails during MIR analysis (DL2003).
11. **Slices**: `Slice[T]` lowers to `struct { const T* ptr; size_t len; }`, `MutSlice[T]` to `struct { T* ptr; size_t len; }`. Bounds checks trap via a configurable handler (`dl_trap`).
12. **Static capabilities**: erased completely at codegen time (zero runtime bytes, zero instructions).
13. **Source mapping**: `#line <line> "<file>"` emitted before functions and statements for GDB/QEMU/UBSan diagnostics and `tools/coverage.py` LLVM source-mapped coverage.
14. **Global initializers** require function prototypes after type definitions and before `const` and `static` definitions so initializers can take the address of a named function or capture-free closure.


## Test execution

The compiler resolves a single entry and builds the [native harness](compiler/codegen/test_runtime.derp) or runs MIR. A project plan delegates to `derp-test` beside the resolved compiler executable. [Discovery](tools/test_plan.derp) produces immutable jobs and offsets into a shared byte buffer. The [scheduler](tools/test_runner.derp) claims jobs and publishes results under a mutex. Child processes own compilation and execution. Only jobs with the same resource name exclude each other. [Remote execution](tools/test_ssh.derp) is an explicit plan command using the same native reports.

[Testing DerpL projects](TESTING.md) describes the execution contract and the Linux harness.
