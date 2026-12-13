# DerpLang Compiler Architecture

## Bootstrap

Run [bootstrap/build.sh](bootstrap/build.sh) from a source checkout. The trust root consists of Clang, the build environment and the [pinned C snapshot](bootstrap/seed.sha256). The checksum detects corruption. Review the snapshot with the source that produced it. The script builds the seed, a first compiler from the current DerpLang sources and a release compiler. Each stage has its own cache. Both compilers must emit identical C for the current compiler with line directives disabled. Only then does the script build the test runner and install both tools in `bin`.

For a change the seed cannot parse, first use a development compiler that understands the changed language and library layout. Run `bootstrap/refresh_seed.sh path/to/derp`. It compiles the new snapshot and checks that it reproduces itself before updating the compressed source and checksum. Recheck with the clean bootstrap.

The non-release `--sanitize` profile uses Clang ASan and UBSan at O1 with function inlining and sibling-call optimization disabled and frame pointers retained. This permits stack slot reuse for the MIR temporaries of large aggregates. Release builds use O3. Freestanding objects include LLVM stack size records. A static frame measurement excludes nested calls, recursion, dynamic stack allocation and interrupt frames.

The Rust workspace under `crates/` is a test dependency for the external generated-AST suite in `DerpLang-fuzzers/soundness_fuzz.rs`. Its parser and checker cover a subset of the language. The release matrix runs their unit tests and the in-process AST test separately from the native DerpLang workload. Only the self-hosted compiler implements the release language and emits code.

## Pipeline

The [driver](bootstrap/main.derp) loads the package manifest, resolves module paths and parses each canonical file once. [The lexer](bootstrap/lexer.derp) records the first invalid token. The parser builds an [AST](bootstrap/ast.derp) with interned names. Hash collisions require a byte comparison. Name chains keep declaration order, including appended specializations.

[Monomorphization](bootstrap/mono.derp), compile-time evaluation and [format expansion](bootstrap/format_expand.derp) feed [type and effect checking](bootstrap/check.derp). [MIR](bootstrap/mir.derp) lowers cleanup and performs dataflow analysis. Linear initialization and scoped borrows use changed blocks and reach a fixed point before diagnostics are issued. The CLI and LSP both check MIR.

For state inspection the parser identifies a statement in the entry module and preserves its identity through template cloning and compile-time expansion. Only that query inserts MIR markers. After convergence, the ordinary initialization and liveness passes record the incoming state at the markers. Call inspection uses resolved MIR targets and follows specialization records back to source declarations. Templated calls resolve helper names against the definition module. Each written type keeps its lexical module through substitution, constant evaluation, layout and read-only lookups. A concrete struct belongs to the module declaring the generic. Two generic owners with the same spelling use separate specialization names. Receiver inference propagates through a successful `try` and through a match returning its successful binding. The module table carries a digest of the bytes actually parsed, including unsaved LSP text.

For inferred read views the type checker records candidate functions and resolved direct call targets. Before normal lowering, [MIR](bootstrap/mir.derp) builds a temporary graph of candidate bodies. Escape analysis probes independence and then each permitted parameter. The summaries progress from independent (`NO_NODE`) to one parameter (one-based) to conservative (zero). A reverse call worklist revisits dependent bodies, including recursive groups. If the result cannot be traced to a single input, the compiler diagnoses ambiguity or a local escape. Copied primitive values carry no borrow. Raw slice constructors cannot prove independence. The normal lowering creates the actual borrow edges with the final summaries and checks escapes again. The body cache hashes both caller and callee summaries. An edit that changes only a return expression can therefore invalidate an unchanged caller. The analysis is conservative across assignments and indirect calls.

The linearity pass stores eight locals per 32-bit word. Each four-bit slot uses three bits for uninitialized, live and moved, with zero denoting unreachable. OR joins predecessor sets. Reading any mix containing moved reports possibly moved. A write replaces all bits of the slot. Backward liveness uses one bit per local. Forward borrow propagation revisits blocks with changed input sets, including back edges. The final pass keeps declaration and block order when issuing diagnostics.

`check --stats` separates MIR lowering, body cache lookup, linearity, borrows and liveness, view escape, and storage origin analysis. The `mir` phase includes these counters as well as dispatch overhead. For cache hits the skipped analyses contribute zero.

[Compile-time evaluation](bootstrap/comptime.derp) has separate budgets for evaluation and expansion (200,000 steps and 200,000 expression visits respectively). A per-item cache stores up to 8,192 completed scalar results of pure generic calls. Keys include the function, body, depth, bound type IDs and scalar arguments. Each rewrite pass clears the cache before processing an item, since the AST can change. Run `derp check --stats tests/pass/wire_cached.derp` to see hits and misses.

The parser records byte ranges on expression and statement arena entries. Rewriting an entry preserves its range. Specialization and compile-time expansion inherit ranges on clones. The checker attaches the matching operand before falling back to an enclosing expression or statement. The LSP indexes non-ASCII offsets in the loaded source buffers, including unsaved edits, to convert locations to UTF-16.

For position queries the parser marks the selected token in the entry module. Only the marked IDs and their clones participate in lookup. MIR lowering records the resolved local or actual callee. The scoped view analysis collects possible backing storage for a selected view during its final pass.

Generated items retain their requesting item and line. Reflection also records the originating field where available. [Diagnostics](bootstrap/diagnostic.derp) follow this chain across modules, and C line directives refer to the template source for generated instructions.

[Verification](bootstrap/verify.derp), [interpretation](bootstrap/miri.derp) and [C emission](bootstrap/c23.derp) are separate consumers.

### Loop progress

A `while` statement stores its measure expression in `StmtNode.b`. Expansion and specialization preserve its range. MIR resolves each operand to a local for definition queries and initialization checks. `MirLoopInfo` stores these local IDs and the expression ID. Neither evaluating the measure nor branching on it appears in the executable CFG.

The verifier checks unsigned subtraction on entry, then snapshots the measure after replacing modified values with symbolic variables and assuming the invariants. Each backedge checks definedness and strict decrease after cleanup. The previous measure's definedness is an inductive premise only for those checks. It cannot authorize removal of runtime checks. Joins share symbolic state. The number of strict comparisons follows backedges, independent of how many paths reach each edge.

In `verify --json`, progress records carry `check` (`arithmetic` or `decrease`), the obligation line, `measure_line`, `measure_column` and the expression in `label`. A satisfiable negation includes available model values in `counterexample`. An unknown solver result supplies no witness. The body cache hashes loop-local operand IDs and excludes global expression IDs and positions. Solver cache keys include the generated SMT query.

## Cache boundaries

The optional [check cache](bootstrap/check_cache.derp) hashes framed, ordered canonical import paths, loaded file bytes and the running compiler image. Only completed checks without diagnostics are recorded. Import resolution and parsing run on every check. Active manifest policies, verification and an unreadable compiler image bypass reuse. The driver hashes the executable once and shares that digest with the body cache. Graph and body records store digests, never user source. The MIR builder keeps expression and statement IDs in a parallel source table outside the hashed rows. It reorders this table with the instructions when flattening blocks and clears it when reusing local numbering. On a miss the driver repeats type checking and MIR construction. With `check --modular`, successful per-function dataflow results are reusable when the compiler, locally numbered MIR and relevant type properties agree. [Differential tests](tests/check_incremental.py) compare diagnostics with full checks.

The CLI and LSP share signature and body cache code. A signature slot suggests a type ID in the live interner, never a successful check. The resolver still checks the current module, child types, lengths, parameter modes and effects. A mismatched candidate falls back to normal interning. The resolver also memoizes successful lookups by AST type node and module within one check after type registration. Modular CLI checks persist the candidate slots in a .sig sidecar. The LSP keeps the last successful generation in process. Symbol queries require full MIR and only use the signature cache.

The check-only body key omits source locations, trailing padding and global expression indices used solely for code generation. It retains lowered statements, projection identities, call origins, indirect targets and type properties. Each integer word below 254 takes one byte, all ones takes marker 254 and other values use marker 255 plus four bytes. Table lengths and row widths delimit the data hashed with SHA-256. Changes to dataflow inputs must also be reflected in record_dataflow. LSP diagnostics retain only clean generations, so errors are located afresh on each edit.

The driver applies the freestanding stack and register restrictions after user flags. The single-unit cache hashes the effective compiler command, including these restrictions. Target-specific ABI checks precede any check-cache hit.

For modular hosted builds the driver splits C definitions into groups behind a common preamble. Object keys incorporate the emitted code, flags, compiler identity and Clang preprocessing of the shared preamble including macro definitions. Cache publication uses rename. Linking runs after the object jobs. This cache serves a different purpose from [derp.lock](bootstrap/lock.py), which records SDK inputs and does not pin the entire system header tree or dynamic loader environment. Private temporary directories allow deterministic source basenames across simultaneous builds.

## C23 Lowering Invariants

The generated C and its native dependencies must agree on layout, aliasing and calling conventions. External code and trusted operations require separate review.

1. **Always compile generated C23 with** `-std=c23 -fno-strict-aliasing -fwrapv`.
2. **Never emit C bitfields** (`uint64_t x : 1;`): `bitfield Name(U)` emits `typedef struct { U raw; } Name;` plus static inline shift/mask getter/setter functions using unsigned masks.
3. **Zero-Sized Types (ZSTs)**: `()` and empty `linear struct` tokens lower to `typedef struct { uint8_t _zst; } dl_unit;` so struct fields and generic function pointer ABIs remain valid ISO C23.
4. **Tagged unions (`enum`)**: lower to `struct { uint32_t tag; union { ... } payload; }` (or plain `uint32_t` enum when no variant has payload).
5. **Signed arithmetic & shifts**: wrapping arithmetic casts through unsigned; shifts mask or bounds-check shift counts so shift >= bitwidth never triggers C UB.
6. **`defer` and `errdefer`**: lowered cleanly using deterministic scope cleanup blocks / `goto` labels on error exits, with zero hidden runtime flags (typestate-disarmed `errdefer` is resolved purely at compile time).
7. **Slices**: `Slice[T]` lowers to `struct { const T* ptr; size_t len; }`, `MutSlice[T]` to `struct { T* ptr; size_t len; }`. Bounds checks trap via a configurable handler (`dl_trap`).
8. **Static capabilities**: erased completely at codegen time (zero runtime bytes, zero instructions).
9. **Source mapping**: `#line <line> "<file>"` emitted before functions and statements for GDB/QEMU/UBSan diagnostics.


## Native Rune integration

The Linux [static library](libs/rune/native/src/lib.rs) receives one opaque driver and a synchronous function pointer. The driver borrows the Derp model for the duration of `run`. Rune owns the event loop, text editing, accessibility and rendering. A frame stages a replacement tree. The binding releases its input borrow before synchronizing the next tree and retains edit state only for live input IDs. A callback failure stops dispatch and returns through the caller's cleanup path.

The pinned source needs two shutdown changes for the in-process lifetime. Release the Wayland session-lock queue while its display is still connected and release the cached font collection after the loop returns. The test runs with sanitizers on a private compositor and compares a native [reference](libs/rune/native/examples/reference.rs) against the Derp application.
