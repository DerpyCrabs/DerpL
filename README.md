# DerpL

DerpL is a self-hosted, zero-GC systems language targeting ISO C23 for OS kernels, drivers, native GUI apps, and hosted servers. It pairs linear ownership, second-class lexical borrows, static capabilities, first-class contextual effects (`effect` / `with`), compiler-enforced stack budgets (`@max_stack`), Z3 contract verification, and an AI-native JSON tooling loop with a batteries-included 6-layer standard library (`std.core` → `std.kernel` → `std.alloc` → `std.codec` → `std.protocol` → `std.linux`) and 17 official system/protocol/UI libraries (`libs/*`, 0% Rust). Use `bin/derp --version` to identify the CLI, language, standard library, and diagnostic schema.

## Workspace Layout

- [Language specification](SPEC.md) and [compiler architecture](ARCHITECTURE.md)
- [Self-hosted compiler and LSP](bootstrap), [standard library](std), and [official libraries](libs) (`archive`, `compress`, `dbus`, `drm`, `http_client`, `http_server`, `image`, `input`, `pipewire`, `postgres`, `regex`, `rune`, `sqlite`, `tls`, `unicode`, `wayland`, `websocket`)
- [Examples](examples), [regression tests](tests), [native parallel test runner](tools/test_runner.derp), and [AI-native tools](tools)

## AI-Native Feedback Loop

Start with `bootstrap/build.sh` on a fresh checkout. Add `--freestanding --no-alloc` to check a kernel component with fixed storage.

```sh
bin/derp check --json tests/pass/lex_propagation.derp
bin/derp fix --dry-run --json path/to/file.derp
bin/derp inspect tests/pass/lex_propagation.derp --line 3 --column 5
bin/derp inspect tests/pass/mmio_registers.derp --public
bin/derp inspect tests/pass/owned_array.derp --state --line 19 --column 9
bin/derp inspect tests/pass/heap_client.derp --calls
bin/derp test --json tests/pass/integer_semantics.derp
bin/derp verify --json examples/verified_theorems.derp
bin/derp miri --json --test tests/pass/http_stream.derp
python3 tools/sdk_index.py
python3 tools/sdk_index.py --query target/sdk-index.json --resource 'LinearVec[Ticket]' --mode inout \
  --result 'Result[(),Unstored[Ticket]]' --allow Alloc --profile freestanding
python3 tools/coverage.py libs/regex/derp.toml
python3 tools/query_project.py index libs/regex -o target/project-index.json
python3 tools/query_project.py impacted-tests target/project-index.json regex.derp
python3 bench/run_ab.py
```

`inspect --state` is error-tolerant and emits live bindings, `must_consume` linear obligations, pending cleanups, and active loans even on files with borrow/linearity errors. `derp check --json` and `derp fix` (and `tools/derp_fix.py`) apply `source_version`-verified machine edits atomically. `derp fmt` supports `--stdin`, `--check`, `--write`, and multi-file/directory formatting.

## Workspaces, Caching & Offline Locks

Multi-crate repositories use `[workspace]` (`members = [...]`, optional `default_member`, `{ workspace = true }` dependencies) with cycle-checked DFS dependency resolution and no fixed package cap.

Use `check --target-dir target/check` on Linux for unchanged source graphs, and `--modular` to reuse successful per-function MIR analyses after edits. Hosted builds support `build --modular --target-dir target/objects` or `modular = true` under `[build]`. All caches and lockfiles are keyed by resolved `TargetInfo` (`target_arch()`, `target_os()`, `is_freestanding()`).

Run `bin/derp check path/to/derp.toml --write-lock` on a prepared SDK and `bin/derp build path/to/derp.toml --locked` with the same target and platform flags. Run `python3 tests/check_locked.py bin/derp` to exercise offline builds on Linux with bubblewrap.

## Rune Port in Pure DerpL (Linux, 0% Rust)

[libs/rune](libs/rune) is a native DerpL Linux port of **[anomalyco/rune](https://github.com/anomalyco/rune)** (the MIT-licensed UI framework by Anomaly), targeting and verified against upstream revision [`26974aa`](https://github.com/anomalyco/rune/tree/26974aa9e879ee46073ca0c2ca6a2798a5beb0b9). It implements the Linux subset in pure DerpL (Flexbox/CSS Grid layout, spring/Bézier motion, grapheme-aware UTF-8/IME text editing, FreeType/HarfBuzz/Fontconfig text shaping with embedded SIL OFL [Inter](https://rsms.me/inter/) + CJK fallback, CPU/Pixman & direct `libvulkan` 2D renderers, Wayland `xdg-shell` + `zwp_text_input_v3` IME, and live AT-SPI2 D-Bus accessibility). See [libs/rune/README.md](libs/rune/README.md) for upstream credits and licensing.

```sh
bin/derp build tests/fixtures/rune/derp.toml -o target/rune-client
target/rune-client --tree target/rune-tree.json
python3 tests/rune/check.py
```

## Release Checks

- `bin/derp-test` (`--fast`, `--all`, `--libs`, `--examples`, `--bootstrap`, `--json`) runs the parallel native test runner.
- `python3 tests/matrix.py --sdk-only` runs the complete standalone SDK verification suite (bootstrap fixed-point, pure DerpL Rune + Sway/IME, `derp-test --all`, examples, SDK index/query, CLI/LSP contracts, incremental/locked checks, autonomy, PostgreSQL, TLS, D-Bus, FFI, x86_64/AArch64 QEMU guests, GICv2/GICv3 IRQ, bindgen, tools, Wave 4 AI tooling, VS Code extension, and isolated install/lock/test of all 17 `libs/*` packages) without requiring sibling consumer repos.
- `python3 tests/matrix.py` runs the full release matrix including pinned downstream consumers (`AluminOS-DerpL`, `DerpEcosystem-DerpL` + `derp-media-server`, `derp-llm-provider-derp`, `DerpL-fuzzers`). Run `python3 tests/matrix.py --pin` only after reviewing consumer changes.

## Quick Start

On Linux install Bash, Clang with C23 support (tested with 23.1.5), xz, and GNU coreutils. Full release checks also use LLVM tools (`llvm-profdata`, `llvm-cov`), Python 3, Z3, Node.js, QEMU (`x86_64` and `aarch64`), bubblewrap, headless Sway, `dbus-run-session`, OpenSSL, PostgreSQL, and FFmpeg.

```sh
bootstrap/build.sh
bin/derp-test
tools/install_git_hooks.sh
```
