# DerpLang

DerpLang is a self-hosted systems language for kernels, drivers and hosted applications. The compiler lowers checked MIR to C23 and invokes Clang. Use `bin/derp --version` to identify the CLI, language, standard library and diagnostic schema.

## Workspace

- [Language specification](SPEC.md) and [compiler architecture](ARCHITECTURE.md)
- [Self-hosted compiler and LSP](bootstrap), [standard library](std) and [system libraries](libs)
- [Examples](examples), [regression tests](tests) and [native test runner](tools/test_runner.derp)

## Feedback loop

Start with `bootstrap/build.sh` on a fresh checkout. See [Quick Start](#quick-start) for the build dependencies. The [standard library layers](SPEC.md#73-standard-library-modules) describe the allowed dependency graph. Add `--freestanding --no-alloc` to check a kernel component with fixed storage.

```sh
bin/derp check --json tests/pass/lex_propagation.derp
bin/derp inspect tests/pass/lex_propagation.derp --line 3 --column 5
bin/derp inspect tests/pass/mmio_registers.derp --public
bin/derp inspect tests/pass/owned_array.derp --state --line 19 --column 9
bin/derp inspect tests/pass/heap_client.derp --calls
python3 tools/sdk_index.py
python3 tools/sdk_index.py --query target/sdk-index.json --resource 'LinearVec[Ticket]' --mode inout \
  --result 'Result[(),Unstored[Ticket]]' --allow Alloc --profile freestanding
bin/derp check --stats --target-dir target/check bootstrap/main.derp
python3 tests/cli_contract.py
python3 tests/check_incremental.py
tests/ffi/check.sh
```

Use `check --target-dir target/check` on Linux for unchanged source graphs. Add `--modular` to reuse successful MIR analyses after edits. Plain `check` runs every analysis. `--stats` prints phase timings to stderr.

Hosted executables support `build --modular --target-dir target/objects` or `modular = true` under `[build]`. Up to four Clang processes compile up to 16 groups of modules. Unchanged objects can be reused. Linking still runs. Use `--single-unit` to override the manifest. See [cache boundaries](ARCHITECTURE.md#cache-boundaries).

Run `bin/derp check path/to/derp.toml --write-lock` on a prepared SDK and `bin/derp build path/to/derp.toml --locked` with the same target and platform flags. The lock includes the compiler binary, std and native inputs. An exact dependency version must be installed under its own version directory. Use `"*"` or `"latest"` to select the latest installed package. Review changes before accepting an updated lock. Run `python3 tests/check_locked.py bin/derp` to exercise offline builds on Linux with bubblewrap.

## Native Rune on Linux

The [client](tests/fixtures/rune/client.derp) links [Rune](https://github.com/anomalyco/rune) into the same process. Install Rust 1.99.1 through rustup, Cargo, Wayland development files, wayland-scanner, libxkbcommon, Fontconfig, a Japanese font such as Noto Sans CJK JP and a Vulkan driver. The integration test uses Sway, swaymsg and the protocol XML from the desktop port. For deterministic software rendering install Lavapipe or unpack its package under `target/lavapipe/usr`.

```sh
bash libs/rune/build.sh
export LIBRARY_PATH="$PWD/target/rune-native/release${LIBRARY_PATH:+:$LIBRARY_PATH}"
bin/derp build tests/fixtures/rune/derp.toml -o target/rune-client
target/rune-client --tree target/rune-tree.json
python3 tests/rune/check.py
```

The build pins the Rune commit, verifies a [shutdown patch](libs/rune/native/orderly-exit.patch) and uses Cargo's lock file. Set `RUNE_REPOSITORY` to a local clone for the initial checkout. Once the source and dependencies are cached, `CARGO_NET_OFFLINE=true` works. The matrix runs the build and sets the search path for the SDK tests automatically. The integration test compares the rendered image and accessible tree with a separate Rust client. It drives a private Wayland seat through preedit, commit and close while a worker is waiting.

## Release checks

After preparing the native libraries above, `bin/derp-test --all` runs the SDK suites. Positive fixtures without tests build release objects. Use a `// mode: freestanding` directive for a freestanding object. A negative check fixture begins with `// expect-error: DL3002@8:17 borrow@7:5` or the corresponding code and sites. The runner requires exit code 1 and a matching JSON error including all distinct consecutive related sites in order. Positions are one-based byte coordinates, with zero for absent location fields.

Run `python3 tests/matrix.py` to bootstrap in a private directory, check the SDK and its tools, build and boot both AluminOS images, and run application and reference comparisons. Progress, exit codes, timings, file hashes, ELF stack measurements and the Clang frame sizes for the sanitized ext4 mount path are recorded in `target/matrix/report.json`. Logs for each step are beside the report. The generated `target/matrix/sdk-index.json` links examples to checks by name through `matrix_check`. A successful check alone does not establish that a specific branch ran. The desktop and server builds use a private output directory. The live desktop check creates a private Pixman compositor, exercises idle notifications and slot reuse, then checks shutdown with both SIGINT and SIGTERM. The Rune client also runs on this compositor with a compositor-managed input method and a check that the committed CJK glyph has replaced the temporary missing glyph in the actual frame, saved as `target/matrix/desktop.ppm` with its SHA-256 digest in the report. Each SDK package is installed, locked and tested from a temporary package directory. The [package contract](SPEC.md#sdk-package-contracts) identifies the scope of each check.

The media checks generate a two-second local clip and compare decoded thumbnail pixels and audio samples with the Rust service. They also exercise a chunked upload and a pipelined Range request on the same connection. The gateway checks cover subscriber allocation failure, retry, shutdown and cancellation of stalled HTTP and TLS transfers. The [HTTP contract](SPEC.md#http-and-streaming) starts with a freestanding decoder and includes the Linux transport and client pool. The matrix expects the sibling source trees and reference executables in [consumers.json](tests/consumers.json). It pins source content including local edits. Run `python3 tests/matrix.py --pin` only after reviewing changes to those inputs. The gate requires LLVM, Rust including aarch64 Linux std, QEMU for x86_64 and AArch64 with VirtIO GPU modules, e2fsprogs, bubblewrap, headless Sway, dbus-run-session, OpenSSL and the native dependencies of the ports. An unpacked AArch64 QEMU package tree can also be installed under `target/qemu/usr`.

Install versioned dependencies before the packages that import them. `derp pkg install` resolves path dependencies to exact installed versions when relocating a manifest. The source manifest stays unchanged. For example, install `libs/tls` before `libs/http_client`.

The TLS check uses an ephemeral local CA and verifies DNS and IP identities over loopback. The D-Bus check creates two independent connections inside a private session. The database check uses PostgreSQL server tools on PATH or unpacked in `target/pg/usr`. It creates a temporary cluster on a private Unix socket with TCP disabled. Run the check separately with `bash tests/database/check.sh`.

### Replaying local solutions

The [five fixed tasks](tests/autonomy/tasks.json) cover DMA ownership, ext4 directory search, streaming cancellation, SQLite recovery and late GUI events. Run `python3 tools/autonomy.py --reference -o target/reference.json` to validate the reference implementations. The matrix also checks that deliberate behavior changes, a type error, a new trust site and a discarded Result fail.

For a real run, save trusted local solutions in `<history>/<task>/1.derp`, `2.derp` and so on. Beside each one, save the complete input context for that attempt in `1.context`, `2.context` and so on. Run `python3 tools/autonomy.py --submission <history> -o target/results.json`. This compiles and executes local code. Use an isolated environment for untrusted submissions. The report counts first-pass successes, repairs, input bytes and compiler policy violations through the first passing attempt. Missing tasks remain unsolved. Context is measured from the supplied inputs in bytes. Reference runs omit model metrics. Keep verifier digests and compiler identity with each run.

## Quick Start

On Linux install Bash, Clang with C23 support (tested with 23.1.5), xz and GNU coreutils. The hosted process reader requires Linux with pidfd support and a libc exposing pidfd_open. The full tests also use LLVM tools, Python 3, Z3, Rust for ABI consumers and FFmpeg with ffprobe for media comparisons. The [bootstrap procedure](ARCHITECTURE.md#bootstrap) starts from a checked C snapshot included in this tree.

```sh
# Build the self-hosted CLI and native runner, including the fixed point
bootstrap/build.sh

# Run fast suite (std, pass, fail, miri, Z3 verify)
bin/derp-test

# Enable the tracked git hooks (there is no CI: these are the gate)
tools/install_git_hooks.sh
#   pre-commit: staged `derp check` + `derp-test --verify` + `derp-test --fast`
#   pre-push:   `python3 tests/matrix.py` (release checks and downstream ports)

# Optional profiles
bin/derp-test --libs         # System libraries and protocol packages
bin/derp-test --examples     # OS driver and ecosystem test suites
bin/derp-test --bootstrap    # Self-hosting fixed-point verification

# Local package repository (~/.derp/packages or $DERP_PKG_HOME)
bin/derp pkg install libs/sqlite
bin/derp pkg list
```

See [SPEC.md](SPEC.md) for the language specification and [ARCHITECTURE.md](ARCHITECTURE.md) for compiler invariants.
