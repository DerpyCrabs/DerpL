# Testing DerpL projects

## i686 Linux

Use Clang with 32-bit glibc development files and an IA32-capable kernel.
Build the provider separately to keep the C and stdcall boundaries visible.

```sh
mkdir -p target/i686
bin/derp build --target i686-linux-gnu --obj --emit-h target/i686/provider.h tests/fixtures/i686/provider.derp -o target/i686/provider.o
ar rcs target/i686/libprovider.a target/i686/provider.o
bin/derp run --target i686-linux-gnu --release tests/fixtures/i686/client.derp -L target/i686 -l provider -l pthread
objdump -d target/i686/provider.o
```

The client checks ILP32 layout and calls both arithmetic exports repeatedly.
It also calls a separately compiled C void callback by address, passes a
native initializer to pthread_once and tests scoped dispatch and stored unit.
The C provider returns with `ret`. The stdcall provider returns with `ret $0x10`
for two four-byte words and one eight-byte argument. Both commands below
must reject the declaration with DL1003.

```sh
bin/derp check --target i686-linux-gnu tests/fixtures/i686/variadic.derp
bin/derp check --target x86_64-linux-gnu tests/fixtures/i686/provider.derp
```

## Cortex-M4F

Build the SDK with `compiler/build.sh`. Clang must include its ARM backend.
The [cross test](tests/ffi/thumbv7em_tests.derp) uses LLVM readelf, objdump and nm.

```sh
bin/derp test --tag embedded
bin/derp build tests/fixtures/thumbv7em/abi.derp --target thumbv7em-none-eabihf \
  --freestanding --no-alloc --obj --release -g -o target/abi.o
llvm-readelf -h -A --stack-sizes target/abi.o
llvm-objdump -d target/abi.o
```

The test checks ELF32, AAPCS VFP, register access and barriers, nested
PRIMASK restoration, word atomics, function sections, debug information,
layout, constant evaluation and rejection of unsupported operations.
The target object is linked by the board project with a vector table,
startup, memory layout and trap handler. `@max_stack` checks the static
frame of a single function. Budget callees and interrupt nesting separately.
Run portable tests on the host. A cross build does not execute MCU code.

## Hosted tests

Build the SDK with `compiler/build.sh`. Keep both executables in the same
`bin` directory. Start with a file or a package.

```sh
bin/derp test tests/pass/property.derp
bin/derp test tests/pass/expect_trap.derp --sanitize -j 4 --timeout-ms 15000
bin/derp test libs/testing --sanitize
bin/derp test tests/pass/property.derp --engine native,miri --seed 717 --json
bin/derp test tests/pass/system_test.derp -- --custom-flag value
bin/derp test --tag sdk --list
bin/derp test --exact 'pass:allocator.derp::allocator' --repeat 3
bin/derp test --tag fail -j 4 --case-jobs 4 --case-timeout-ms 30000
bin/derp test --failed
```

Native suites, including sanitized ones, reuse compiled binaries in
`target/derp_cache`. Each run executes the selected tests again. Set
`DERP_TARGET_DIR` to change the target root, or pass `--target-dir DIR`
to select a cache directory relative to the caller, even for an external
plan. Use `bin/derp clean` with the same settings to clear that cache.

Run `bin/derp test --exact incremental` to exercise native dependency
invalidation, same-timestamp edits and test selection on cache hits.
For timing a single suite, pass `--stats` and use the same `--target-dir`
on the first and subsequent invocations. Phase timings go to stderr.
Large native suites with `--sanitize` can compile in separate units. To
compare layouts, use `--single-unit` and `--modular` with the same suite
and sanitizer flags. The two layouts use distinct artifact cache entries.

## Selecting tests after a change

Run these commands from a package with a `derp.toml` file.

```sh
derp test --affected
derp test --affected src/parser.derp src/token.derp --list
derp inspect Parser.parse --callers
derp inspect Parser.parse --tests
derp inspect --graph
```

`--affected` accepts explicit file paths. Without paths it takes the union of staged, unstaged and untracked changes in the package's Git worktree. This includes sibling path dependencies in the same repository. Supply explicit paths for changes in a separate repository. Put a directory, manifest or standalone test entry before the flag when running from outside the package. The compiler checks the complete test entry before it narrows the executable test list. Native and Miri suites in a test plan use the same selection. External commands and non-test checks still run. Use `--filter`, `--exact` or `--failed` separately.

The reverse graph follows direct and private calls, concrete specializations, generated methods, callbacks, vtables and compile-time dependencies. A file can reach many tests through a shared helper. Each test is identified by its declaring file and function. Every changed file must have a proven path from a test. If even one file has no path, a path cannot be resolved or an indirect target is opaque, the compiler runs the whole package and explains the fallback on stderr.

`--callers` lists direct callers. `--tests` returns the statically reachable tests and reports `fallback` when they cannot safely be used as an exclusion list. Both queries accept a bare function or an owner-qualified method name. The `--graph` document contains versioned modules, nodes and edges. Node numbers are local to the document. Use `--calls` for example call sites from public APIs. Its chosen example per helper cannot enumerate covering tests.

Run `python3 tools/query_project.py index PROJECT -o INDEX` for offline queries. The index covers manifests and the runner's expanded native and Miri entries from `tests.toml`, including manual suites, glob exclusions and per-suite import paths. Discovery does not execute jobs. Each entry is checked in its own plan directory. A custom prefix or environment makes the selection conservative. A plan option that cannot be inspected safely stops indexing.

Use `refs INDEX Owner.method` for direct references and known covering tests. `impacted-tests INDEX FILE...` lists candidate cases in `impacted_tests`. With opaque calls or unresolved changes it returns all cases and `fallback: true`. The separate `other_jobs` list retains required commands, checks and negative tests with their plan, suite name and manual selection bit. Apply the same suite selection to those jobs as for a normal run. Paths are relative to the project root. Rebuild the index after edits. A failed inspection, stale index or invalid graph exits with an error so callers can run the full suite.

## Verifying the SDK

Run `python3 tests/matrix.py --sdk-only` from the repository root for the
standalone checks. Run `python3 tests/matrix.py` to include the sibling
projects and reference binaries from the parent directory.
The matrix bootstraps a compiler in a temporary directory. It records each
command's exit status, duration and log name in `target/matrix/report.json`.
The report is updated as each command finishes.

Run `bin/derp test --exact bootstrap:self_host_fixed_point` to check the
installed compiler. The runner emits the full compiler C source and compiles
it with Clang at `-O2` with warnings as errors. If available, `ccache` can
reuse the object across private job directories. The runner always links
the second compiler, runs it and compares both C files byte for byte.
Set `CCACHE_DISABLE=1` to force a fresh object.

For the SDK and full matrices, install both Effect reference trees in
`target/effect-reference` and `target/effect-google-reference` using the
pinned commands in [EFFECT_PARITY.md](EFFECT_PARITY.md). The matrix installs
and compares every local package in dependency order. A package contributes
public declarations to the SDK index when it has an `[sdk]` contract.

For the full matrix, build the release references in the sibling
`derp-llm-provider` and `derp-media-server` directories
with `cargo build --locked --release --target-dir target`. The gateway
checks compare CLI and HTTP behavior, hold 16 concurrent streams, test
cancellation and exact accounting, and exercise bridge errors on loopback.
Use `bin/derp test tests/pass/derive_command.derp --sanitize` and
`bin/derp test tests/pass/derive_config.derp --sanitize` for focused checks
of parsing, validation, error cleanup and source reporting.

With `git config core.hooksPath .githooks`, pre-commit runs the raw pointer
audit, the verification suite and the staged file checks concurrently.
Up to four tasks can run at once. Each non-test entry also has to compile
to a private object file. Run `git hook run pre-commit` to check the index
without committing.

The pre-push hook runs the SDK
once against a fresh PostgreSQL cluster. It sets `DERP_TEST_PG` for the
run and rejects failures and skipped tests. The server listens only on a
private Unix socket and is removed on exit. Install the PostgreSQL server
tools on `PATH` or under `target/pg/usr/bin`. Commits do not start a database
or run the full SDK suite.

Direct SDK runs can skip PostgreSQL tests when `DERP_TEST_PG` is unset.
Run `bin/derp test --exact database:check` for native and interpreted database
coverage. Run `bin/derp test --exact database:pre-push` to check the push gate
against a temporary local Git remote.

The SDK runs the Rune layer, cursor and window integration tests with
`bin/derp test --exact rune:wayland`. This native sanitizer job uses a
private socket pair and a real libwayland dispatch thread. The Rune unit
suite runs under both the sanitizer and Miri.

The graphics checks run a private Wayland compositor and Xwayland. The
matrix requires a working Vulkan driver and can use Mesa Lavapipe. The
native FFI checks use a test broker for seat requests and an in-memory GBM
backend. They do not switch the active terminal or reconfigure a monitor.

The SDK respects `VK_DRIVER_FILES` and `VK_ICD_FILENAMES`. With neither set,
the isolated Vulkan tests look for Mesa Lavapipe in `target/lavapipe/usr`.
When `rune:live` requires Vulkan on the private pixman compositor, it
prefers Lavapipe even with a hardware driver selected. This compositor
cannot import hardware GPU buffers. Vulkan is still required.
The test plan starts the graphics suites with
`VK_LOADER_DISABLE_DYNAMIC_LIBRARY_UNLOADING=1` and `__GL_APPLICATION_PROFILE=0`.
This keeps driver caches visible to LeakSanitizer and excludes NVIDIA desktop
profiles from the test process. Leak detection stays enabled. For direct
sanitized package runs outside the plan, pass these settings to the command.

The SDK index links each public declaration to test entry points. The final
check matches the suite path and test name against passing results, including
tests imported by a package. A reference can be inside a conditional or a
callback. To measure which branches ran, use `tools/coverage.py`.

Run `bin/derp test --exact guide` to exercise built-in topics and API
queries outside a project. It checks stale cache replacement, ownership
and effect filters, import suggestions, visibility, default fields,
compile-time errors and live borrow diagnostics.

## Declarations

An `@test` declaration is a concrete standalone function with no arguments, no unbound services, and a return type of `()` or `Result[(), E]` with a non-linear error. Test entries may request ordinary capabilities. A test succeeds on normal unit return or `Ok(())`. A returned `Err` fails and reports the error type and scalar or variant details. The harness never follows pointers in diagnostic values. Inside an `@test`, `test_skip("requires DERP_TEST_PG"); return;` records a skipped test. Supply a string literal of 1–1024 bytes without NUL. The caller still returns normally, so deferred cleanup runs. An error, trap, leak or abnormal exit takes precedence over a requested skip.

Use `--exact NAME` to select one whole name or `--filter TEXT` for substring matching. Both output modes run each native test in a fresh child process with `DERP_TEST_NAME` set. Pass `-j N` / `--jobs N` / `--case-jobs N` (up to 64 workers) to run native cases concurrently, each in its own isolated temporary directory and process group. Pass `--timeout-ms N` to bound each case; on expiry the harness kills the case's process group, sweeps descendants and reports `timeout after N ms` without stopping sibling cases. Pass `-- <args...>` after test options to forward arbitrary arguments to `std.linux.args` inside test cases. On Linux an unjoined direct child or a live descendant at teardown fails the test. The supervisor reaps already exited detached grandchildren without charging them to the test. Miri creates new guest memory for each test. A trap cannot suppress later results. The native and Miri JSON records use `status: "skip"` with the reason in `error` for skipped cases. A summary includes `skipped` only when nonzero. An all-skipped run has no passes and exits successfully. A selection containing no tests at all fails unless listing.

### Expected traps (`@expect_trap`)

Attach `@expect_trap` or `@expect_trap("substring")` to a standalone `@test` function (including parameterized `@case` functions) to assert that the test aborts via a DerpL runtime trap (`assert`, `assert_eq`, `panic`, bounds check, division by zero, etc.) rather than returning normally.

```derp
@test
@expect_trap("division by zero")
fn div_by_zero_traps() {
    var denom = 0i32;
    let _ = 42i32 / denom;
}

@test
@expect_trap("assertion failed")
@case("zero", 0i32)
@case("neg", -1i32)
fn positive_only(x: i32) {
    assert(x > 0i32);
}
```

- `@expect_trap` without `@test` fails compilation with `DL2002`. Duplicate `@expect_trap` attributes, non-string arguments, named arguments, multiple arguments, empty strings, strings over 1,024 bytes, or strings containing NUL fail with `DL1003`.
- When a substring is provided, the trap message must contain that substring; mismatches report `trap message mismatch`. Returning normally (or returning `Err` without trapping) fails with `expected trap did not occur`.
- Non-trap fatal signals such as `SIGSEGV` are never accepted as expected traps and fail with `signal N`. Unreaped child processes and timeouts still fail the case.
- Calling `test_skip(...)` and returning before trapping records a normal `skip` in both native and Miri runs.
- Both native execution and `derp miri --test` support `@expect_trap` with matching pass/fail/skip semantics.

`harness_skip_reporting` checks both skip cases in nested native and Miri
runs. It validates the case names, reasons and summary counts so every skip
in the outer SDK report still fails the push gate.

### Package test build settings (`[test]` in `derp.toml`)

A package manifest may declare test-only module roots and native build settings.

```toml
[test]
import_dirs = ["src"]
c_sources = ["tests/mock_driver.c"]
cflags = ["-DMOCK_MODE=1"]
ldflags = ["-Wl,--export-dynamic"]
libs = ["m"]
lib_dirs = ["tests/lib"]
pkg_config = ["sqlite3"]
```

With `test = "tests/native/suite.derp"` in `[package]`, this lets the suite import `dom.tree` from `src/dom/tree.derp` even when you run `derp test path/to/package` from another directory. Each relative root starts at the manifest directory. The compiler tries explicit `-I` paths first, then the listed directories in order. Use `cflags` for C header searches.

Test graph inspection uses the same module roots. Resolved module paths and contents participate in the native test cache key. Ordinary `derp build` and `derp run` ignore test settings. Unknown or invalid keys in `[test]` fail with `DL1003`.

### Named examples

A parameterized function carries `@test` and one or more `@case` attributes. Each case becomes a private zero-argument entry with the usual test contract. The first argument is a nonempty label containing only ASCII letters, digits and underscores. Each parameter requires one positional scalar or string literal. The compiler checks the resulting call and rejects duplicate entry names.

```derp
@test
@case("zero", 0, true)
@case("negative", -1, false)
fn is_zero(x: i32, expected: bool) {
    assert_eq(x == 0, expected);
}
```

The example registers `is_zero__zero` and `is_zero__negative`. Use `--exact is_zero__negative` to run only the second input.

### Generated inputs and replay

`std.core.property.Cases` takes a `seed`, positive `count` and `shrink_limit` in additional predicate calls. `run.check_u64(low, high, |n| ...)` and `std.alloc.property.check_bytes(run, min_len, max_len, inout sample, |raw| ...)` visit inclusive range boundaries first, then sample deterministically with SplitMix64. The supplied `Vec[u8]` is cleared on success and retains the reduced byte input on falsification. Return `false` on a counterexample and keep the predicate deterministic. A panic or trap aborts the case before shrinking. The integer search moves toward the lower bound. Byte shrinking removes chunks and clears bits, keeping only changes that preserve failure. The reported input need not be a global minimum.

```derp
import std.core.property.{Counterexample};
import std.linux.property.{generated_bytes};

@test
fn codec() -> Result[(),Counterexample] can(Alloc,Ffi,Block) {
    return generated_bytes(100usize,0usize,4096usize,256usize,|raw| roundtrip(raw));
}
```

For hosted tests, `generated_bytes(count, min_len, max_len, shrink_limit, predicate)` reads the runner's `DERP_TEST_SEED` through `Test.seed()` and writes the reduced input to `counterexample.bin` with `Test.artifact`. A returned `Counterexample` records the seed, zero-based index, original and reduced values or lengths, reason and probe count. Rerun with the same `--seed` and `--exact` or call `std.linux.property.replay_bytes(path, |raw| roundtrip(raw))` on that file. File replay runs one predicate call without generating more inputs. Pure tests pass an explicit seed and can run under Miri.

### Finding and replaying state-machine failures

Start with [the counter and scheduler tests](tests/pass/model.derp). Implement `Model[State, Action]` and make each scheduling choice an explicit action. Include every field that can affect future behavior in `state_eq`. Use a stable hash for equal states. Enumerate enabled actions in a fixed order so that a saved choice keeps its meaning.

1. Call `explore::[Machine, State, Action](Limits.new(states, depth, transitions), machine)` and defer disposal of the outcome. Require `is_exhaustive()` when checking a corrected model. On a limit, report the status and the explored state and transition counts.
2. On `is_counterexample()`, pass `outcome.path()` to `encode_trace`. Keep the returned bytes with the model revision and inputs. `Test.artifact` can attach them to a failed hosted test. A zero-step failure identifies a broken initial state.
3. Use `decode_trace` with that model, then pass the restored vector's slice to `replay` on a fresh target. Compare the observed resources as well as the returned result. The target's `apply` method supplies the actual effects and lock bound.

The [Wayland queue model](libs/wayland_protocols/tests/configure_model.derp) explores configure and acknowledgement order. The [file transaction model](libs/edits/transaction_model.derp) restores a shortest failing path, applies it to two real files and checks the published bytes and partial rollback result.

For fault injection, create a local `FaultPlan::[4, 32].new()`, check each `fail_point` or `fail_step` return value, and call the effectful path inside `with Fault = inout plan { ... }`. For example, `fail_point(FaultPoint.SyncFile, 1u64, FaultKind.Io(5i32))` fails the second file sync. Check `plan.dropped() == 0` before saving `records()`. Restore with `FaultPlan::[4, 32].from_records` and require both the same business outcome and `trace_eq`. See [write, sync and undo failures](libs/edits/edits_tests.derp) and [disconnect and timeout replay on loopback](libs/http_client/http_client_tests.derp).

Run the examples from the SDK checkout.

```sh
bin/derp test tests/pass/model.derp --sanitize
bin/derp test tests/pass/secret_and_fault.derp --sanitize
bin/derp test libs/edits/derp.toml --sanitize
bin/derp test libs/wayland_protocols/derp.toml --filter configure_queue_model
bin/derp test libs/http_client/derp.toml --sanitize
```

### Virtual time

`std.core.test_time.VirtualTime::[N].new(start, wall)` combines a fixed clock with a bounded timer heap. Schedule or reschedule a `Target` after a `Duration` using `driver.schedule(target, delay)`, or remove it with `driver.cancel(target)`. `driver.advance_to(limit)` steps to the next deadline at or before the limit and returns `Ok(Some(id))`. The caller can reschedule between steps, including tied deadlines, which use registration order. Continue with the same limit until `Ok(None)` reaches the requested time. Reversed time and overflow return errors without moving either clock. For a clock-dependent evaluation bind a fresh snapshot with `let clock = driver.clock(); with Clock = clock { ... }`. See `tests/pass/property.derp` for executable examples.

## Project suites

A directory with a `tests.toml` runs its plan. Otherwise a directory with
`derp.toml` uses the ordinary package test entry. To run every member of
a workspace, use `derp test DIR --workspace`. A directory without either
manifest discovers `tests/*.derp`. An explicit source file or package manifest
selects a single target. An explicit `--plan PATH` sets the working directory
to the plan's parent. In a plan, `entry` names a file or package manifest.
Use a package manifest to bypass any nested plan.

```toml
[artifacts.mock_server]
entry = "tools/mock_server.derp"
flags = ["--release"]

[artifacts.schema_bundle]
command = ["sh", "-ec", "cat schemas/*.json > \"$DERP_ARTIFACT_OUT\""]
output = "target/schema_bundle.json"

[fixtures.api_server]
command = ["$DERP_ARTIFACT_MOCK_SERVER", "--dir", "$DERP_FIXTURE_DIR"]
needs = ["mock_server"]
ready_file = "$DERP_FIXTURE_DIR/ready"
ready_output = "listening"
export_env = ["API_SOCKET=$DERP_FIXTURE_DIR/api.sock"]
timeout_ms = 15000

[tests.parser]
entry = "tests/parser.derp"
tags = ["unit"]
sanitize = true
engines = ["native", "miri"]
case_jobs = 4
case_timeout_ms = 15000
args = ["--strict"]

[tests.api_integration]
entry = "tests/api_tests.derp"
needs = ["schema_bundle"]
fixtures = ["api_server"]
tags = ["integration"]

[tests.errors]
include = "tests/fail/**/*.derp"
kind = "compile-fail"
flags = ["-I", "$JOB_DIR", "-I", "$JOB_PARENT"]
tags = ["negative"]

[tests.board]
command = ["bash", "scripts/boot.sh", "x86_64"]
timeout_ms = 90000
resource = "kvm"
manual = true
tags = ["boot"]
```

* Use exactly one of `entry`, `include` and `command`. An include expands
  one `*` per path component or `**` recursively across zero or more
  directories (skipping hidden `.`-prefixed directories and `target/`) in
  sorted order. A match produces `group:relative/path` starting with the
  first wildcard component. A trailing `derp.toml` contributes only its
  parent. Use `exclude` with exact paths such as
  `["tests/fail/special.derp"]` to configure a matched file separately.
  Empty globs and unmatched or duplicate exclusions fail.
* In non-external suites, compiler `flags` expand `$JOB_DIR` (the matched
  job's parent directory) and `$JOB_PARENT` (that directory's parent) per
  expanded job, letting recursive `**` suites add per-file `-I` paths.
* `[artifacts.<name>]` declares a buildable prerequisite using either
  `entry` (with optional `flags`) or `command`, plus optional `output`,
  `env` and `timeout_ms` (default 300,000 ms). Selected jobs and fixtures
  declare dependencies with `needs = ["name", ...]`. Only artifacts needed
  by selected jobs or active fixtures are built, once per run (in parallel
  when multiple are needed); unused artifacts are skipped. During build,
  `DERP_ARTIFACT_OUT` holds the output path. Dependent jobs and fixtures
  receive `DERP_ARTIFACT_<UPPER_NAME>` (mapping `-`, `.` and `:` to `_`) in
  their environment, and external `command` arguments plus fixture fields
  expand `$DERP_ARTIFACT_<UPPER_NAME>`. An artifact failure fails dependent
  jobs and fixtures with the build error (saved under
  `<run>/artifacts-logs/<name>/`) while leaving independent jobs unaffected.
* `[fixtures.<name>]` declares a long-lived background service managed by
  the runner with `command`, optional `needs`, `ready_file`, `ready_output`,
  `env`, `export_env` and `timeout_ms` (default 15,000 ms). Each active
  fixture gets a private temporary directory exported as `DERP_FIXTURE_DIR`
  (and expanded via `$DERP_FIXTURE_DIR` in `command`, `ready_file`, `env`
  and `export_env`). Only fixtures referenced by selected jobs'
  `fixtures = [...]` are started. The runner waits for `ready_file` (regular
  file, socket or FIFO) and/or `ready_output` (substring on stdout or stderr)
  and detects early exits before readiness. Exported variables from
  `export_env` are injected into dependent jobs. On completion — whether
  jobs pass or fail — all fixtures receive `SIGTERM` (with a 1,500 ms grace
  window) followed by `SIGKILL`, their temporary directories are removed,
  and on failure or crash their logs are preserved under
  `<run>/fixtures/<name>/`.
* `--list` lists selected jobs without launching them. `--list-all` also
  includes manual suites. In JSON, `test_entry` gives the path for native
  and Miri jobs, with `flags` relative to the plan directory. Other jobs
  have a null `test_entry`. Commands, prefixes and environment values stay
  private. Choose suites with one `--tag`, `--filter TEXT` (substring of name
  or path), or `--exact NAME`.
  Append `::CASE` to a suite selector to apply the same match to case names.
  An empty execution fails. Direct test files accept a case selector alone.
  A suite with `manual = true` requires a matching tag, an exact name or
  a rerun with `--failed`. A substring alone keeps remote hosts idle. Use
  `--tag sdk` for the SDK, `--tag verify` for proofs, or `--tag contracts`
  for a small end-to-end runner check.
* A job runs natively unless `engines` or `--engine` selects Miri.
  `native,miri` requires matching names, order, outcomes and skip reasons.
  The two reports share a timeout. Sanitizers apply to native builds.
  A paired job stores the interpreter's report under `miri/`.
* `flags` supplies additional compiler arguments. Native suites also accept
  `case_jobs`, `case_timeout_ms` and `args = [...]` (forwarded after `--`
  to test cases); CLI `--case-jobs N` and `--case-timeout-ms N` override
  plan values. `prefix` wraps the executable with an argument vector, e.g.
  `["dbus-run-session", "--"]`. `env` takes an array of `"NAME=value"`
  strings. Commands are literal argv, with `"$DERP"` recognized in the
  executable position. A command returning zero succeeds. Set
  `report = "test"` to require native schema 1 JSON lines as well. Project
  plans and commands execute trusted code.
* `-j N` bounds concurrent jobs. With `-j 1` the runner follows plan order.
  When both kinds of work are ready, the parallel runner aims to use half
  the workers for native sanitizer packages and the rest for other jobs.
  A large package can run two Clang processes. Mixing the queues spreads
  memory use across the run. Either queue can use all available workers.
  Jobs with a named resource stay in the regular queue.
* Parallel proof and check-elision jobs
  share the solver budget of one verifier (up to 16 online CPUs), with
  at least one worker per job. Set `DERP_VERIFY_JOBS` in the environment
  or a job's `env` to choose that verifier's worker count. A single job
  uses the standalone verifier's default.
* Equal nonempty `resource` names serialize
  jobs within one invocation. A resource name does not lock another runner
  or reserve a machine outside the process. A job has a 300,000 ms default
  timeout and a combined 64 MiB output budget. `--repeat N` repeats each
  selected job serially with the same seed. Each attempt has a new directory.
* The runner exports absolute `DERP`, `DERPC`, `DERP_STD_DIR`,
  `DERP_TEST_TMP`, `DERP_TEST_ARTIFACTS` and decimal `DERP_TEST_SEED`. Use `--seed` for
  generated inputs. Miri's separate `--schedule-seed` selects a thread
  schedule for a direct interpreter run.
* `--json` on a plan emits one schema 1 `job` per completed attempt,
  followed by a `summary`. Job counts include repetitions. `skipped_tests`
  counts skipped cases. `tests` records case names and `results` contains
  their original rows, including failures and skips when the report is
  valid. Invalid, duplicate or incomplete reports fail without publishing
  partial results.
  A direct case run emits `test` or `miri` rows followed by its case summary.
  Always check the process exit code.
* Inspect `target/test-results/run-*/<index>-<attempt>/result.json`.
  Completed failures, timeouts and external commands retain captured
  `stdout.log` and `stderr.log`. A timeout kills the process group, preserves
  partial captured output in the attempt logs and `error` field, and removes
  its temporary tree.
  `--failed` intersects selection with job names from the most recent
  execution in this project. Listing leaves that history intact.
* Compiler suites also support `kind` values `check`, `compile-fail`,
  `miri-fail`, `verify`, `verify-fail`, `bootstrap` and `auto`.
  The last mode builds object-only examples when their source lacks
  `@test`. A negative fixture may place normal leading comments and blank
  lines before its expectation directive (`// expect-error:`, `// error:`,
  `// expect:` or `// expect-verify-error:`), e.g.
  `// expect-error: DL2002@7:9 instantiation@11:0, DL2001@8:4`.
  Every occurrence needs its own match, in any order. Zero represents a
  missing coordinate. In `compile-fail` suites, fixtures specifying `DL5001`
  or `// expect-verify-error:` are automatically executed with `derp verify`
  and checked for a real verifier counterexample. See [the SDK plan](tests.toml)
  for executable examples.

### Hosted system tests

`std.linux.test` builds on `std.linux.proc.Command` with explicit ownership.
Use a fresh `Test.temp_dir()` for a workspace, or `Test.short_temp_dir()` to
allocate directly under `/tmp/dt-XXXXXX` (14 bytes, ignoring nested
`DERP_TEST_TMP`) when creating Unix domain sockets subject to `UNIX_PATH_MAX`.
`TempDir` provides `join(name)`
for a single child name, `join_path(rel)` for validated relative paths,
`mkdir(rel)`, `write_file(rel, data)` (creating parent directories as needed),
`read_file(rel)` and `chmod(rel, mode)`. Close the directory after its workers.
`close()` removes files and directories recursively and unlinks symlinks.
In a native test, `DERP_TEST_TMP` provides the parent for `Test.temp_dir()`
when available. The fallback is `/tmp`.

```derp
import std.linux.proc.{Command, ExitStatus};
import std.linux.test.{Test, Failure};

@test
fn readiness() -> Result[(), Failure] can(Alloc, Block, Ffi) {
    var cmd = try Command.new("/bin/sh") else |e| return Err(Failure.Process(e));
    defer (move cmd).dispose();
    for arg in ["-c", "echo ready; exec sleep 15"] {
        try cmd.arg(arg) else |e| return Err(Failure.Process(e));
    }
    var worker = try Test.spawn(cmd, None, "peer");
    let ready = Test.step("startup", || worker.wait_output("ready", 3000));
    if let Err(e) = ready {
        let _ = (move worker).close();
        return Err(e);
    }
    let sent = worker.signal(9);
    let exited = (move worker).expect(ExitStatus.Signaled(9, false), 3000);
    try sent;
    return exited;
}
```

* `Test.run(cmd, cwd, label, ms)` expects exit zero.
  `Test.run_output(cmd, cwd, label, ms)` and
  `Test.run_output_with_stdin(cmd, cwd, input, label, ms)` run a bounded
  command and return its owned `CommandOutput` (exit code, stdout and stderr
  up to 64 MiB). `Test.spawn` and `Test.spawn_stdin` return a linear `Worker`
  in a new process group (`spawn_stdin` pipes stdin for `worker.write_stdin`
  and `worker.close_stdin`). `cwd` is optional and affects only the worker.
  `worker.pid()` returns the worker's PID and `signal` targets its process
  group. `wait(ms)` retains ownership even after exit or timeout. Consume the
  worker with `expect(status, ms)` or `close()`. The latter terminates a live
  group and reaps its leader.
* `Test.free_port()` binds and releases an ephemeral IPv4 loopback port (`127.0.0.1:0`)
  and returns the assigned `u16` port number for subprocesses that require an
  explicit listen port.
* `wait_marker(path, ms)` checks for a nonempty regular file.
  `wait_output(bytes, ms)` searches either stream. Both detect premature exit.
  Waits drain pipes while active and retain the last 64 KiB of each stream.
  A noisy process may block on its pipes between waits. Closing saves these
  tails as `<label>.stdout` and `<label>.stderr`. Use a unique label per worker.
* `Test.until(ms, || ...)` probes immediately, then retries `Ok(false)` with
  a monotonic deadline. It returns on `Ok(true)` or the first error. Bound
  blocking work inside each probe. `Test.seed()` reads `DERP_TEST_SEED` as a
  decimal u64 and defaults to zero when absent.
* `Test.artifact(name, bytes)` replaces a single file. `Test.step(name, body)`
  records start and finish around a fallible action and propagates errors.
  `Test.trace(name, data)` appends a UTF-8 annotation. These events go to
  `events.jsonl` with monotonic timestamps and durations in milliseconds.
  Files live under `$DERP_TEST_ARTIFACTS/$DERP_TEST_NAME`. Standalone defaults
  are `target/test-results` and no case subdirectory when the name is absent.

The [recovery suite](tests/database/recovery.derp) builds ASan worker
executables and exercises SQLite and private PostgreSQL through independent
processes. It checks signals, leases, replay and lock state. Run from the
repository root with PostgreSQL tools (`initdb`, `postgres`, `psql`) on PATH.

```sh
export PATH="$PWD/target/pg/usr/bin:$PATH"
bin/derp test tests/database/recovery.derp -I libs/testing --filter outbox_
bin/derp test tests/database/recovery.derp -I libs/testing --exact workflow_queue
```

### Integration fixtures

Add the `testing` SDK package as a test dependency, or use `-I libs/testing` from the SDK checkout. The package uses the host's Linux facilities and no external linkage. Run `bin/derp test libs/testing --sanitize` or `bin/derp miri --test libs/testing`.

```derp
import testing.{Format,Side};
import std.linux.test.{Failure};

@test
fn compare_catalogs() -> Result[(),Failure] can(Alloc,Ffi,Block) {
    return Format.Json.differential(|side,inout out| {
        let binary = if side == Side.Reference { "reference" } else { "candidate" };
        return request_catalog(binary,inout out);
    });
}
```

The project's `request_catalog` runs each implementation and appends the same observation to a fresh buffer. Errors from either invocation fail the test. The project validates and removes volatile fields before comparison. On mismatch the harness writes both observations to the test's artifact directory as `reference` and `candidate`. Only compare data suitable for inclusion in the report.

- `assert_contains(haystack, needle)` and `assert_not_contains(haystack, needle)` verify byte substrings and print escaped excerpts on failure.
- `Format.Text.expect(actual, expected)` compares bytes, including terminal newlines. Mismatches identify the first differing line and byte column, starting at one. Both excerpts are escaped.
- `Format.Json.expect(actual, expected)` compares decoded values and ignores whitespace and object key order. It preserves array order and exact numeric tokens and rejects duplicate object members. The first difference includes its path, expected value and actual value. `compare(actual, expected, inout detail)` returns the diagnostic through the supplied buffer. Use `Format.Json.expect_ignoring(actual, expected, ignored_keys)` and `compare_ignoring(...)` to skip volatile object keys recursively, or `Format.Json.scrub(input, ignored_keys, inout out)` to re-serialize JSON with those keys removed.
- `Format.Text.snapshot(actual, path)` and `Format.Json.snapshot(actual, path)` load an existing reference file. Failed reads and comparisons fail the check. Snapshot execution never creates or updates the reference.
- `PpmImage` parses (`PpmImage.parse`, `PpmImage.read`), builds (`PpmImage.from_rgb`), encodes (`encode`), and queries (`pixel_rgb`, `count_rgb`, `as_rgb`) binary P6 PPM (RGB24, maxval 255) images in pure DerpL with zero external C linkage. `compare_rgb(actual, expected, width, height, max_channel_tol, max_diff_pixels)` and `compare_ppm(actual, expected, max_channel_tol, max_diff_pixels)` return an `ImageDiff` summary (`total_pixels`, `differing_pixels`, `max_channel_diff`, `mean_abs_diff_x1000`, `first_x`, `first_y`). On failure they print a diagnostic with dimensions, differing pixel count, max channel diff and first mismatch coordinates to stderr; `compare_ppm` also saves `actual.ppm` and `expected.ppm` via `Test.artifact` when `DERP_TEST_ARTIFACTS` is set.
- `HttpMock.open()` binds an ephemeral IPv4 loopback listener. Start a client against `mock.address`. Each `mock.reply(ms, status, media, body, |req| ...)` checks one request and sends a response with an explicit content length and closes the connection. The callback borrows the method, target, headers and decoded body for up to 16 MiB of payload. A single monotonic deadline bounds accept, input and response writes. Join the client and check `(move mock).close()` to detect unexpected queued connections.
- `HttpServer::[S].start(state, handler)` (and `start_http_server(handler)` for `Stateless` handlers) runs a concurrent multi-connection loopback HTTP/1.1 test server on an ephemeral port (`server.port()`). Handlers receive the borrowed `ObservedRequest` and an `inout HttpReply` supporting fixed responses (`send`, `send_headers`), chunked streaming (`start_stream`, `write_chunk`, `finish_stream`), raw socket I/O (`write_raw`, `read_raw`), connection control (`close_after`, `abort`) and shutdown polling (`is_cancelled`). Stop and join with `(move server).close()`.
- Test HTTP client helpers `http_get(port, target, ms)`, `http_post(port, target, media, body, ms)` and `http_request(...)` return an owned `HttpResponse` (`status`, `body()`, `header(name)`). For SSE or chunked streaming endpoints, `http_open_stream(...)` returns an owned `HttpClientStream` supporting `read_some`, `read_line` and `close()`.
- `Postgres.start()` requires `initdb` and `postgres` in PATH. It initializes a temporary cluster and supervises the foreground server until it reports readiness. The server accepts connections only on a private Unix socket. Call `pg.apply(inout cmd)` on each child command and connect to database `postgres`. This sets the private host, port, user and database and unsets inherited service and host-address settings. Check `(move pg).close()` after finishing the workload, including when the workload fails. It requests fast shutdown, waits for exit and removes the private cluster.
- `Command.unset_env(key)` removes one inherited variable in the child process. Calls to `env` and `unset_env` are applied in declaration order across command launch modes.

## Machines and devices

Use an explicit manual target for each machine, with a resource name for
the device or shared lab host. Give the command a bounded deadline and
verify the expected guest output before returning success. The SDK's
`bin/derp test --tag qemu` runs freestanding x86-64 and AArch64 guests. It
requires the matching Rust targets, Clang, LLD and both QEMU system emulators.
The guest scripts retain the linked ELF and serial or debug console log
in the attempt directory. The full matrix runs the main AluminOS checkout's
`scripts/local-check.sh derpl` with `ALUMINOS_DERPL_BIN` pointing to the
freshly bootstrapped compiler. This covers its freestanding builds, host tests
and Rust ABI checks. DerpBird UI and DerpMessenger Linux tests run in private
D-Bus sessions. Use `python3 tests/matrix.py --sdk-only` for the standalone SDK.

### AArch64 Linux over SSH

The manual `spark:aarch64` suite verifies the remote machine type and writes a per-case architecture artifact. Run it from the SDK checkout.

```sh
bin/derp test --plan tests.toml --exact spark:aarch64 --json
```

For another self-contained suite use an external job like this one. Select the host through an existing SSH alias with noninteractive authentication and a known host key.

```toml
[tests."spark:harness"]
command = ["$DERP", "run", "tools/test_ssh.derp", "--", "spark-3", "tests/pass/system_test.derp"]
report = "test"
resource = "spark-3"
tags = ["spark", "remote"]
timeout_ms = 180000
manual = true
```

The adapter uses the current SDK's `emit-c --test --target aarch64-linux-gnu` locally. It sends the generated C and numeric seed over SSH. The remote host needs a POSIX shell, Clang with C2x support, GNU timeout and ustar-capable tar. It runs in a private temporary directory with its own HOME, TMPDIR and test paths. No remote SDK, checkout or deployment is required. Fixtures on the controller's filesystem and its environment variables are not copied.

The adapter bounds the remote compile at 60 seconds and the suite at 40 seconds. It retrieves report.jsonl, stderr, platform and per-case artifacts in one stream even on test failure. The archive and SSH diagnostics share a 32 MiB transfer budget. The adapter checks archive paths, rejects links and creates fresh files below `$DERP_TEST_ARTIFACTS/ssh-*`. It forwards the native JSON lines to the runner for validation and propagates remote failures. A remote exit trap removes the private directory after the transfer. The host account must be trusted to run the selected test code.

## HTTP and optional TLS

Run `bin/derp test --exact tls:check` on Linux with readelf, pkg-config
and OpenSSL installed. The plain HTTP build rejects OpenSSL pkg-config
queries and checks the executable's dynamic dependencies. The script runs
the plain server suite, the separate [HTTPS package](tests/tls/https/derp.toml)
and a client against a TLS peer with ephemeral trust roots.
Run `bin/derp test libs/tls --sanitize` for provider-specific tests including
mutual authentication and stream termination. A close alert returns zero.
An unexpected EOF between records returns `Reason.Eof`. Interrupted record
headers and payloads return `Reason.Protocol`. Run `bin/derp test libs/http_client --sanitize` for
client integration.

The `tls.test_tls` module provides reusable TLS test fixtures for DerpL suites:

- `generate_ec_cert(dir, label, cn, san, inout key_path, inout cert_path)` generates an ephemeral self-signed P-256 EC certificate and key (with optional `subjectAltName`), and `append_cert_bundle(cert_path, bundle_path)` appends PEM certificates to a trust bundle.
- `TlsPeer.start(config, handler)` and `TlsPeer.start_sequence(configs, handler)` run a loopback TLS server on an ephemeral port (`peer.port()`), accepting connections on a background thread and recording SNI values across both succeeded and failed handshakes. Use `peer.wait_processed(count, timeout_ms)` to synchronize and `(move peer).close()` to retrieve an owned `TlsPeerReport` (`accepted`, `failed_handshakes`, `snis`, `sni_count()`, `sni_eq(index, expected)`).
