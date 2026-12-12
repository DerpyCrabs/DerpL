# DerpLang

DerpLang is a self-hosted systems language for kernels, drivers and hosted applications. The compiler lowers checked MIR to C23 and invokes Clang. Use `bin/derp --version` to identify the CLI, language, standard library and diagnostic schema.

## Workspace

- [Language specification](SPEC.md) and [compiler architecture](ARCHITECTURE.md)
- [Self-hosted compiler and LSP](bootstrap), [standard library](std) and [system libraries](libs)
- [Examples](examples), [regression tests](tests) and [native test runner](tools/test_runner.derp)

## Feedback loop

```sh
bin/derp check --json tests/pass/lex_propagation.derp
bin/derp inspect tests/pass/lex_propagation.derp --line 3 --column 5
bin/derp check --stats --target-dir target/check bootstrap/main.derp
python3 tests/cli_contract.py
python3 tests/check_incremental.py
tests/ffi/check.sh
```

Use `check --target-dir target/check` on Linux for unchanged source graphs. Add `--modular` to reuse successful MIR analyses after edits. Plain `check` runs every analysis. `--stats` prints phase timings to stderr.

Hosted executables support `build --modular --target-dir target/objects` or `modular = true` under `[build]`. Up to four Clang processes compile up to 16 groups of modules. Unchanged objects can be reused. Linking still runs. Use `--single-unit` to override the manifest. See [cache boundaries](ARCHITECTURE.md#cache-boundaries).

Run `bin/derp check path/to/derp.toml --write-lock` on a prepared SDK and `bin/derp build path/to/derp.toml --locked` with the same target and platform flags. The lock includes the compiler binary, std and native inputs. An exact dependency version must be installed under its own version directory. Use `"*"` or `"latest"` to select the latest installed package. Review changes before accepting an updated lock. Run `python3 tests/check_locked.py bin/derp` to exercise offline builds on Linux with bubblewrap.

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
bin/derp-test --libs         # System libraries and protocol packages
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
