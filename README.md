# DerpLang

DerpLang is a clean, fast-compiling systems programming language for OS kernels, drivers, and low-level software. It compiles to UB-free ISO C23 (with optional Clang/Cranelift workflows) and is bootstrapped in Rust.

## Design Goals

- **Zero syntactic bloat**: no traits, no proc-macros, no `'a` lifetime annotations, no turbofish `::<>`, no implicit `Drop` magic, no semicolon-as-return traps.
- **Memory safety without GC**: Mutable Value Semantics with **second-class lexical borrows** (`in` / `inout` / `own`), catching use-after-free, double-free, and aliasing bugs in linear time.
- **Stronger than Rust for OS invariants**:
  - **True linear types** (`linear struct`) that must be consumed on every path, paired with static typestate-disarmed `errdefer` and `defer`.
  - **Zero-cost static capabilities** (`can(Alloc, Mmio, IrqUnsafe, RawPtr, Asm, Ffi, Block, Panic)`), replacing blunt `unsafe` and external architecture-layer scripts.
  - **Hardware-first layout**: `@repr(C)`, `@packed`, `@align(N)`, deterministic `bitfield` (lowered to shift/mask, never C bitfields), `distinct type` newtypes, `const` generics `[const N: usize]`, volatile MMIO, and C ABI interop.
- **AI-first ergonomics**: one compact specification ([SPEC.md](SPEC.md)), explicit call-site `inout`/`move`, left-aligned `try`, structured JSON diagnostics (`DL1001`–`DL5999`) with actionable fix hints, and programmatic `inspect`.

## Workspace Layout

- `crates/derp_diag` — spans, source map, diagnostic codes (`DLxxxx`), human & JSON formatting
- `crates/derp_ast` — pure syntax tree and token types
- `crates/derp_parse` — lexer and LL(1)/Pratt recursive-descent parser
- `crates/derp_hir` — name resolution, type/kind/capability representation, monomorphization & const-eval
- `crates/derp_check` — type, lexical borrow/aliasing, linear typestate (`defer`/`errdefer`), capability, and match exhaustiveness checkers
- `crates/derp_c23` — deterministic ISO C23 code generator (`-fno-strict-aliasing -fwrapv`)
- `crates/derp_cli` — `derp` CLI (`check`, `emit-c`, `build`, `run`, `test`, `inspect`)

## Quick Start

```sh
# Build the self-hosted CLI toolchain, native test runner, and native fuzzer
bin/derp build --release bootstrap/main.derp -o bin/derp
bin/derp build --release tools/test_runner.derp -o bin/derp-test
bin/derp build --release tools/fuzz/derp.toml -o bin/derp-fuzz

# Run fast suite (std, pass, fail, miri, Z3 verify — no fuzzing)
bin/derp-test

# Enable the tracked git hooks (there is no CI: these are the gate)
tools/install_git_hooks.sh
#   pre-commit: staged `derp check` + `derp-test --verify` + `derp-test --fast`
#   pre-push:   `derp-test --all` (libs, examples, bootstrap fixed point)

# Optional profiles
bin/derp-test --libs         # System library wrappers (sqlite, compress, tls, http_client, postgres)
bin/derp-test --examples     # OS driver and ecosystem test suites
bin/derp-test --bootstrap    # Self-hosting fixed-point verification

# Native fuzzing & overnight campaigns
bin/derp-fuzz --inproc 200000           # ~23k cases/s ASan+UBSan+LSan std/ + libs/ fuzzer
bin/derp-fuzz --tooling 400 --jobs 16   # Native parallel ASan fmt/lsp/check crash fuzzer
bin/derp-fuzz --hours 8 --jobs 16       # Full overnight multi-engine campaign (or --forever)

# One-command campaign over local and/or ssh hosts: sync, rebuild, launch
tools/fuzz/campaign.sh --local
tools/fuzz/campaign.sh --hosts "local spark-1 spark-2 spark-3"
tools/fuzz/campaign.sh --collect target/fuzz-campaign-1h-<timestamp> --hosts "spark-1 spark-2 spark-3"

# Local package repository (~/.derp/packages or $DERP_PKG_HOME)
bin/derp pkg install libs/sqlite
bin/derp pkg list
```

See [SPEC.md](SPEC.md) for the language specification and [ARCHITECTURE.md](ARCHITECTURE.md) for compiler invariants.
