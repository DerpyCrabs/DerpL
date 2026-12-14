# DerpL

**DerpL** is a self-hosted, zero-GC systems programming language targeting ISO C23 for OS kernels, drivers, native desktop apps, and Linux servers.

DerpL makes ownership transfers (`move`), propagation (`try`), cleanup (`defer` and `errdefer`) and unsafe operations (`trust`) explicit. A mutable argument uses `inout`. For a method, the receiver mode is declared on `self`. A shared receiver can still update synchronized state through atomics or locks. The language uses static ownership checks and has no garbage collector, exceptions, stack unwinding, lifetime parameters or trait solver.

---

## Language Features

### Linear Ownership & Explicit Cleanup

Resources declared as `linear struct` must be consumed exactly once on every control-flow path (or opt into deterministic scope-exit cleanup via `@auto_dispose`, including for owned arguments and moved captures). `defer` runs on every block exit. Active `errdefer` handlers run on `Err` and `None` exits, including forwarded calls and `try` propagation. Moving a guarded owner statically disarms its cleanup. Owned heap trait objects `Box[dyn Interface]` can be stored in structs and `LinearVec`.

```derp
linear struct Buffer {
    len: usize,
}

impl Buffer {
    fn free(own self) can(Alloc) {
        let Buffer { len: _ } = move self;
    }
}

fn load_config(path: Slice[u8]) -> Result[Buffer, IoErr] can(Alloc, Block) {
    var buf = try alloc_buffer(4096usize);
    errdefer (move buf).free(); // runs only on error; disarmed once moved

    try read_into(path, inout buf) else |e| return Err(e);
    return Ok(move buf);
}
```

### Second-Class Lexical Borrows (No `'a` Lifetimes)

A function can return a borrowed slice when its origin is unambiguous. A record marked `@view` can group borrowed fields for the lifetime of the borrow. Exclusive views also require disjoint access. Ordinary stored records and heap containers cannot retain local borrows. Guards marked `@scoped_guard` stay in their scope. See [the view rules](SPEC.md#33-second-class-lexical-borrows--aliasing-rules).

### Static Capabilities & Contextual Effects

Functions declare their requirements in `can(...)`, checked at compile time with zero runtime cost:

- **Privilege capabilities** (`RawPtr`, `Ffi`, `Asm`, `Transmute`, `Assume`) can be locally scoped and audited with `trust(...)`.
- **Architectural effects** (`Alloc`, `Block`, `Mmio`, `IrqUnsafe`, `IrqMasked`, `PinnedCpu`, `LockLevel <= N`) propagate to callers and can **never** be hidden inside `trust`.
- **Contextual effects** (`effect` / `with`) inject interface implementations lexically (e.g., `Clock`, `Logger`, `Rng`, `Queue[T]`, custom tags) without global state or threading parameters through every call.

```derp
import std.core.effect.{Clock, FixedClock};
import std.core.time.{WallTime};

// RawPtr is scoped locally; Mmio still propagates to callers.
fn write_mmio(addr: usize, val: u32) can(Mmio) {
    trust(RawPtr) {
        volatile_write(addr as *mut u32, val);
    }
}

fn uptime_ms() -> Result[u64, i32] can(Clock) {
    let ns = try Clock.monotonic_ns();
    return Ok(ns / 1_000_000u64);
}

@test
fn test_uptime() {
    let Some(epoch) = WallTime.from_unix(0i64, 0u32) else { assert(false); return; };
    let clock = FixedClock.new(250_000_000u64, epoch);
    let ms = with Clock = clock { uptime_ms() };
    assert(ms == Ok(250u64));
}
```

### Hardware & Kernel Primitives

DerpL compiles cleanly under `--freestanding --no-alloc` and provides first-class low-level layout and stack controls:

- Deterministic `bitfield`s lowered to explicit shifts and masks (never C bitfields)
- Zero-cost `distinct type` newtypes, `@repr(u8|u16|i32|u32|u64)` enums, `@repr(C)` / `@repr(transparent)` / `@align(N)` / `@offset(N)` / `@derive(Pod)`
- Const-generic arithmetic (`[T; N + 1]`), in-place `out` initialization, and placement returns for large structs
- `@max_stack(N)` compile-time stack-frame budgets checked via LLVM `.stack_sizes`
- `@irq_handler` (forbids `Alloc`, `Block`, `IrqUnsafe`), `@naked`, `@abi(...)`, `@export("C") static`, `@used`, `@weak`, `global_asm`, inline `asm`, `--no-sse`, and `x86_64` / `aarch64` / `riscv64` freestanding targets

```derp
distinct type PhysAddr = u64;

bitfield Pte(u64) {
    present:  0,
    writable: 1,
    paddr:    12..52,
    nx:       63,
}

struct Page { bytes: [u8; 4096] }

// Fails the build if the compiled frame exceeds 256 bytes.
@max_stack(256)
fn zero_page(out dst: Page) {
    dst = Page { bytes: [0u8; 4096] };
}
```

### Formal Verification (Z3) & MIRI

Functions can attach `requires`, `ensures`, `invariant`, and `decreases` clauses verified automatically by Z3 via `bin/derp verify`, with `--verify-elide-checks` to strip proven-safe bounds and overflow checks. `bin/derp miri` interprets MIR directly to catch undefined behavior, aliasing violations, data races and leaks. [Hosted execution](SPEC.md#63-miri-execution) can perform real I/O and call native libraries. Only run trusted programs.

```derp
pub fn gauss_sum(n: u32) -> u32
    requires(n <= 250u32)
    ensures(2u32 * result == n * (n + 1u32))
{
    var sum: u32 = 0u32;
    var i: u32 = 0u32;
    while i < n
        invariant(i <= n && sum <= 32000u32)
        invariant(2u32 * sum == i * (i + 1u32))
        decreases(n - i)
    {
        i = i + 1u32;
        sum = sum + i;
    }
    return sum;
}
```

---

## Standard Library & Official Packages

### 6-Layer Standard Library (`std/`)

| Layer | Purpose | Allowed Dependencies |
|---|---|---|
| `std.core` | Portable primitives, fixed containers, sync (`Linear*` locks, `TicketLock`, `SeqLock`, `PerCpuSlot`, `WaitQueue`), crypto (`SHA-*`, `BLAKE3`, `ChaCha20-Poly1305`, `AES-128-GCM`, `AES-256-GCM`, `X25519`, `Ed25519`, `Argon2id`), `tar`, `elf`, `test`, `telemetry` | none (`--freestanding --no-alloc`) |
| `std.kernel` | MMIO, addresses, DMA, `paging` (x86_64/AArch64/Sv48), `arch`, `alloc` (Bitmap/Buddy/Slab/Bump/FreeList), `bus` (PCIe ECAM), `virtio`, `acpi`, `fdt` | `std.core` |
| `std.alloc` | `Allocator` / `AllocProvider` effect, `AllocVec`, `Vec`, `LinearVec`, `HashMap`, `OrderedMap`, `StrBuf`, `Arc` / `Weak` | `std.core` |
| `std.codec` | JSON, TOML, schemas/OpenAPI/TypeScript codegen, `base64`, localized messages | `std.core`, `std.alloc` |
| `std.protocol` | Transport-independent HTTP/1.1 framing, URL parsing, `mime`, `multipart`, `sse` | `std.core`, `std.alloc`, `std.codec` |
| `std.linux` | Files (`statx`/`btime`/`stat_fd`/`metadata_at`), `inotify`, `epoll`/`io_uring`/reactor, TCP/UDP/Unix sockets, processes, threads, signals, timers, `config` (`LayeredConfig`), `telemetry` (`PromRegistry`) | `std.core`, `std.alloc` |

### Official Packages (`libs/`)

- **Networking & Web:** `http_client`, `http_server` (TLS, WebSocket, worker-pool streaming, HTTP/WS proxy), `tls` (OpenSSL sockets and authenticated callback transports), `websocket`
- **Cryptography** — `crypto` (OpenSSL 3.5+ EVP signature verification and ML-KEM-768)
- **Data & Text:** `sqlite`, `postgres`, `compress` (gzip/zlib/zstd/Brotli), `archive`, `regex`, `unicode`
- **Desktop, Graphics & Media (Linux):** `wayland` (+ `tools/wayland_bindgen.py` pure-DerpL XML protocol codegen), `drm`, `input`, `dbus` (client RPC & server dispatch), `pipewire`, `image`, and `rune`

`libs/rune` is a native DerpL Linux port of **[anomalyco/rune](https://github.com/anomalyco/rune)** (MIT-licensed UI framework by Anomaly), targeting upstream revision [`26974aa`](https://github.com/anomalyco/rune/tree/26974aa9e879ee46073ca0c2ca6a2798a5beb0b9) with embedded SIL OFL [Inter](https://rsms.me/inter/). See [libs/rune/README.md](libs/rune/README.md) for upstream credits and licensing.

---

## Quick Start

**Requirements (Linux):** Bash, Clang with C23 support, `xz`, and GNU coreutils. Optional: Z3 (for `derp verify`), Python 3 (for tooling and integration suites).

```sh
# 1. Build the self-hosted compiler from the C23 seed
compiler/build.sh

# 2. Run the native parallel test suite
bin/derp-test

# 3. Common compiler commands
bin/derp check  path/to/file.derp       # type, borrow, linearity & capability check
bin/derp build  path/to/derp.toml       # compile binary or workspace
bin/derp run    path/to/file.derp -- …  # compile and run directly, forwarding arguments
bin/derp test   path/to/file.derp       # run @test functions (--sanitize for ASan/UBSan/LSan)
bin/derp verify examples/verified_theorems.derp
bin/derp miri   --test tests/pass/http_stream.derp
bin/derp miri   --test --schedule-seed 42 tests/pass/miri_publication.derp
bin/derp fmt    --write path/to/dir
```

### Tooling & Machine-Readable Output

- Every core command (`check`, `test`, `verify`, `miri`, `fix`) supports `--json` for editors and coding agents.
- `derp miri --test` uses the manifest's test entry for a package directory or a `derp.toml` path. Add `--list --json` to enumerate tests. Both `test` and `miri --test` reject empty selections during execution.
- `derp-test` requires a nonempty selection for execution. Negative fixtures declare each required diagnostic in a comma-separated `// expect-error: DL2001@2:0, DL2006@3:0` header. The runner checks distinct matches independent of emission order. Duplicate test names and incomplete reports fail the run.
- `bin/derp inspect <file> --state --line L --column C` reports live bindings, pending linear obligations, and active loans even on files that do not yet compile.
- `bin/derp fix` applies verified machine fixes (with cascading multi-pass convergence); `bin/derp lsp` starts the built-in language server (diagnostics, hover, definition, references, completion, signature help, document symbols, code actions, formatting).
- Workspaces (`[workspace]` in `derp.toml`), incremental modular builds (`--modular`), and offline lockfiles (`--write-lock` / `--locked`) are built into `bin/derp`.
- The `bin/derp-test --miri` profile runs a quick selection and all interpreter failure fixtures. For full standalone SDK verification (all packages, QEMU freestanding guests, Rune, FFI, CLI/LSP contracts), run `python3 tests/matrix.py --sdk-only`. Run `python3 tests/matrix.py` to include pinned sibling projects and their integration checks.
- The [execution check](tests/interpreted.py) compares declarations, native results and Miri executions for every positive SDK suite, including libraries, examples and OS tests. It also runs tests in the compiler, standalone examples, reference solutions and generated bindings. The binding clients check layouts and callbacks under Miri and sanitizers. Their native executables also link the actual C fixtures. Expected Miri diagnostics are counted separately. The matrix checks the Vulkan ABI table against the installed LP64 headers and registry. It starts a private PipeWire server and uses a private D-Bus session for RPC tests. For standalone PipeWire tests, provide a running server. [Generated contracts](tests/language_contracts.py) exercise equivalent programs with sanitizers, optimization and Miri, as well as negative diagnostics and allocation failure.
- Each public SDK declaration needs a checked reference from an executed test root. This includes statically referenced callbacks. The SDK index does not measure branch coverage.

---

## Documentation & Layout

- [SPEC.md](SPEC.md) — complete language specification
- [ARCHITECTURE.md](ARCHITECTURE.md) — compiler architecture, MIR, and C23 codegen
- [compiler/](compiler) — self-hosted compiler, LSP, and compressed C23 bootstrap seed
- [std/](std) & [libs/](libs) — standard library and official packages
- [examples/](examples) & [tests/](tests) — example programs, Z3 theorems, and regression tests
