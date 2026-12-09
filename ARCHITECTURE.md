# DerpLang Compiler Architecture

## Pipeline

```text
Source (.derp)
  │
  ▼  derp_parse   (lexer + LL(1)/Pratt parser, zero lookahead hacks)
AST (derp_ast)
  │
  ▼  derp_hir     (name resolution, module loading, type/kind/cap model,
  │                const-eval, monomorphization of [T, const N])
Typed HIR (derp_hir)
  │
  ▼  derp_check   (1. type checking & exhaustive match
  │                2. lexical borrow & call-site aliasing check
  │                3. linear typestate + defer/errdefer verification
  │                4. static capability bitset verification)
Verified HIR
  │
  ▼  derp_c23     (deterministic ISO C23 codegen + #line directives)
C23 (.c / .h)
  │
  ▼  derp_cli     (clang -std=c23 -fno-strict-aliasing -fwrapv
                   + optional -fsanitize=address,undefined or -ffreestanding)
Native Object / Executable / Static Library
```

## Cleanliness Invariants

1. **No crate may bypass a previous phase**: `derp_c23` only runs on verified HIR and never performs type inference or ad-hoc fixups.
2. **No grammar hacks**: `[T]` generics parse as postfix bracket nodes in expression position and are disambiguated in `derp_hir`. `inout` and `own` are parameter/binding modes, never AST types.
3. **One source of truth for kinds & capabilities**: `Kind` (`Copy`, `Affine`, `Linear`) and `CapSet` (u16 bitset) live in `derp_hir` and are queried uniformly by `derp_check`, `derp_c23`, and `derp inspect`.
4. **Actionable diagnostics**: every error carries a `Span`, a `DLxxxx` code, a short message, and an optional `help` hint for both humans and coding agents.

## C23 Lowering Invariants

To guarantee zero C undefined behavior across Clang and GCC (`x86_64` and `aarch64`):

1. **Always compile generated C23 with** `-std=c23 -fno-strict-aliasing -fwrapv`.
2. **Never emit C bitfields** (`uint64_t x : 1;`): `bitfield Name(U)` emits `typedef struct { U raw; } Name;` plus static inline shift/mask getter/setter functions using unsigned masks.
3. **Zero-Sized Types (ZSTs)**: `()` and empty `linear struct` tokens lower to `typedef struct { uint8_t _zst; } dl_unit;` so struct fields and generic function pointer ABIs remain valid ISO C23.
4. **Tagged unions (`enum`)**: lower to `struct { uint32_t tag; union { ... } payload; }` (or plain `uint32_t` enum when no variant has payload).
5. **Signed arithmetic & shifts**: wrapping arithmetic casts through unsigned; shifts mask or bounds-check shift counts so shift >= bitwidth never triggers C UB.
6. **`defer` and `errdefer`**: lowered cleanly using deterministic scope cleanup blocks / `goto` labels on error exits, with zero hidden runtime flags (typestate-disarmed `errdefer` is resolved purely at compile time).
7. **Slices**: `Slice[T]` lowers to `struct { const T* ptr; size_t len; }`, `MutSlice[T]` to `struct { T* ptr; size_t len; }`. Bounds checks trap via a configurable handler (`dl_trap`).
8. **Static capabilities**: erased completely at codegen time (zero runtime bytes, zero instructions).
9. **Source mapping**: `#line <line> "<file>"` emitted before functions and statements for GDB/QEMU/UBSan diagnostics.
