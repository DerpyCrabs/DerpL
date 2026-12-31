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

A local slice such as `let bytes = files.at[i].text.as_slice();` keeps `files` borrowed through the last use of `bytes`. A method can also [return a slice from an element](tests/pass/subscript_return_view.derp) with `return self.items.at[i].bytes();`. The caller must finish using the slice before changing the vector.

When a tuple or record only contains copied numbers, you can update the collection immediately after destructuring it. See [subscript initializers](tests/pass/subscript_initializer.derp). You can also update `next.at[i]` inside `while let Some(n) = next.at[i]` when `n` is a [copied index](tests/pass/subscript_match_copy.derp).

### SDK ownership and secrets

The compiler requires `can(RawPtr)` on public pointer parameters, including C imports. It also checks local flows from public `usize` parameters into pointer casts. The SDK audit checks conventional address names and foreign parameters. Run `python3 -B tools/rawptr_audit.py` before committing binding changes. `getenv_str` takes a byte slice and returns an owned optional string. A caller that already has an output buffer can use `getenv_slice`.

Use [SecretBuf](std/linux/secret.derp) for credentials. Move an existing string into `SecretBuf.take` or copy a slice with `SecretBuf.from_slice`. The latter leaves cleanup of the original bytes to the caller. Use `SecretBuf.zeroed(len)` and `expose_mut()` for direct derivation into fixed-size storage. Read the result through `expose()`. Replacement and disposal wipe the stored bytes. For authentication, `AuthToken.from_slice` rejects empty input and retains a SHA-256 verifier. Compare a candidate with `ct_eq`. The compiler rejects structural equality for these types, including inside an aggregate.

The [D-Bus iterator](libs/dbus/dbus.derp) borrows its message. Finish each container cursor and pass the result to the owning guard's `end`, or abandon the guard on failure. Keep the owner of a Vulkan texture, GBM buffer, PipeWire proxy or XCB reply alive until the last use of its raw view. Borrow a KMS fence for submission and transfer an owned descriptor when importing a Vulkan wait.

### Static Capabilities & Contextual Effects

Functions declare their requirements in `can(...)`, checked at compile time with zero runtime cost:

- **Privilege capabilities** (`RawPtr`, `Ffi`, `Asm`, `Transmute`, `Assume`) can be locally scoped and audited with `trust(...)`.
- **Architectural effects** (`Alloc`, `Block`, `Mmio`, `IrqUnsafe`, `IrqMasked`, `PinnedCpu`, `LockLevel <= N`) propagate to callers and can **never** be hidden inside `trust`.
- **Contextual effects** (`effect` / `with`) inject interface implementations lexically (e.g., `Clock`, `Logger`, `Rng`, `Queue[T]`, custom tags) without global state or threading parameters through every call.
- **Tracing and metrics** — [SpanScope](tests/pass/trace_scopes.derp) can keep spans open across operations and close them together on success, error or cancellation. [Exit observers](tests/pass/effect_tracking.derp) record results, duration and mixed causes without consuming the caller's payload.
- **Logging** — `std.linux.log.LogScope[N]` carries per-fiber annotations and timers. Use a borrowed record for text, JSON, logfmt, colored terminal output and trace events. Bind `LayerLogger[N]` to dispatch through `CurrentLoggers`, or `std.linux.log_layer.BatchLogger[S,A,N]` for typed batches. `log_layer.to_file` drains the final batch before closing the file.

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

### Owned records

Use `..default` to fill omitted fields from their declarations. For example, `struct Width { preferred: f32 = -1.0f32 }` gives `Width { ..default }` a preferred width of `-1.0f32`. [Floating-point defaults](tests/pass/literal_precision.derp) also accept named literal constants and preserve negative zero. A non-generic enum can supply a [default with a payload](tests/pass/enum_defaults.derp), such as `word_spacing: Length = Length.Px(0.0f32)`. Each argument must be a compile-time value. A [record default](tests/pass/record_defaults.derp) can reuse another record’s defaults, as in `struct Style { family: Family = Family { ..default } }`.

Use [Dispose](std/core/dispose.derp) when every resource has an infallible hook and declaration order is the desired cleanup order. The generator infers effects from the specialized field types. The caller still chooses when to release the record.

```derp
import std.alloc.str.{StrBuf};
import std.core.dispose.{Dispose};

@derive(Dispose)
linear struct Message { body: StrBuf, id: u64, sent: bool }

fn take_body(own message: Message) -> StrBuf {
    let Message { body, .. } = move message;
    return move body;
}
```

In a consuming pattern, `..` can discard only non-linear fields. When cleanup has a required order or can fail, write the method explicitly and handle the result of `close` or `finish`. See [ownership and effects](tests/pass/derive_dispose.derp).

### Hardware & Kernel Primitives

DerpL compiles cleanly under `--freestanding --no-alloc` and provides first-class low-level layout and stack controls:

- Deterministic `bitfield`s lowered to explicit shifts and masks (never C bitfields)
- Zero-cost `distinct type` newtypes, `@repr(u8|u16|i32|u32|u64)` enums, `@repr(C)` / `@repr(transparent)` / `@align(N)` / `@offset(N)` / `@derive(Pod)`
- Const-generic arithmetic (`[T; N + 1]`), in-place `out` initialization, and placement returns for large structs
- `@max_stack(N)` compile-time stack-frame budgets checked via LLVM `.stack_sizes`
- `@irq_handler` (forbids `Alloc`, `Block`, `IrqUnsafe`), `@naked`, `@abi(...)`, `@export("C") static`, `@used`, `@weak`, `global_asm`, inline `asm`, `--no-sse`, and `x86_64` / `aarch64` / `riscv64` / [`thumbv7em` (Cortex-M4F)](TESTING.md#cortex-m4f) freestanding targets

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

Functions can attach `requires`, `ensures`, `invariant`, and `decreases` clauses. `bin/derp verify` proves simple conditions from value ranges and branch guards, then submits the remaining obligations to Z3. Use `--verify-elide-checks` to strip proven-safe bounds and overflow checks. `bin/derp miri` interprets MIR directly to catch undefined behavior, aliasing violations, data races and leaks. [Hosted execution](SPEC.md#63-miri-execution) can perform real I/O and call native libraries. Only run trusted programs.

Struct predicates such as `struct Span invariant(self.lo <= self.hi) { lo: usize, hi: usize }`
are checked at construction, direct field updates and function boundaries.
[Verified bounds](tests/pass/verified_bounds.derp) combines checked dynamic
indices, vector growth, loop invariants and float-to-integer conversions.
[Bounded predicates](tests/pass/verify_quant_elide.derp) shows how a bound
such as `i <= values.len()` makes every access in
`forall k in 0usize..i { values[k] > 0u64 }` safe. The verifier also
checks the predicate when the loop preserves the invariant. Keep the
predicate pure so its evaluation cannot invalidate earlier facts.

Run `bin/derp test --tag verify` for the verification suite. Use
`DERP_VERIFY_CACHE_STATS=1 bin/derp verify libs/image/derp.toml` to check reuse.
Add `--no-verify-cache` to bypass the disk cache. The statistics include
local proofs (`local`), duplicate requests within the batch (`shared`),
disk cache hits (`hits`, `model_hits`) and queries sent to Z3 (`solver_calls`).
The query count includes linear arithmetic attempts, exact bit-vector
fallbacks, model requests and assumption rechecks. A query key includes
the solver version, time limit and SMT input through that obligation.
Moving a diagnostic line preserves its key. A change to a premise or goal
invalidates it. Unknown results are retried. In JSON output, failed solver
queries carry a `reason` of `timeout`, `unknown` or `solver_error`.
The proof count covers generated conditions. External calls and bodies
outside the verification scope are listed separately by `--json`.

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
| `std.core` | Portable streams, batching, scoped caches, resilience, fixed containers, sync (`Linear*` locks, `TicketLock`, `sync64.SeqLock`, `PerCpuSlot`, `WaitQueue`), crypto (`SHA-*`, `BLAKE3`, `ChaCha20-Poly1305`, `AES-128-GCM`, `AES-256-GCM`, `X25519`, `Ed25519`, `Argon2id`), `tar`, `elf`, `test`, `telemetry` | none (`--freestanding --no-alloc`) |
| `std.kernel` | MMIO, addresses, DMA, `paging` (x86_64/AArch64/Sv48), `arch`, `alloc` (Bitmap/Buddy/Slab/Bump/FreeList), `bus` (PCIe ECAM), `virtio`, `acpi`, `fdt` | `std.core` |
| `std.alloc` | `Allocator` / `AllocProvider` effect, `AllocVec`, `Vec`, `LinearVec`, `Deque`, `HashMap`, `OrderedMap`, `StrBuf`, `Arc` / `Weak` | `std.core` |
| `std.codec` | JSON, streaming NDJSON, TOML, schemas/OpenAPI/[OpenRPC](libs/http_api/docs/rpc.md#openrpc)/TypeScript codegen, `base64`, localized messages | `std.core`, `std.alloc` |
| `std.protocol` | Transport-independent HTTP/1.1 framing, URL parsing, `mime`, `multipart`, `sse` | `std.core`, `std.alloc`, `std.codec` |
| `std.linux` | Files (`statx`/`btime`/`stat_fd`/`metadata_at`), `inotify`, `epoll`/`io_uring`/reactor, TCP/UDP/Unix sockets, processes, threads, cooperative tasks, signals, timers, `config` (`LayeredConfig`), `telemetry` (`PromRegistry`) | `std.core`, `std.alloc` |

### Official Packages (`libs/`)

For HTML data URLs, percent-decode the body with `PercentMode.Literal` before calling [forgiving_base64_decode](std/codec/base64.derp). Use `base64_decode` for strict RFC 4648 input.

- [AI services](libs/ai/README.md) cover OpenAI Responses and Chat Completions, Anthropic Messages, Google Gemini, multipart continuations, [tool approvals](libs/ai/docs/execution.md#approving-local-tools), typed tools, agent loops, structured generation, decisions with tool routing and batched embeddings with a per-source cache.
- [SQL](libs/sql/README.md) provides composable statements, typed rows and transaction-aware batches. [Persistent queues](libs/persistence/README.md) and [durable workflows](libs/workflow/README.md) share the same database effect. A workflow can run [nested children](libs/workflow/docs/replay.md#child-workflows) and resume them after a restart.
- [HTTP endpoints](libs/http_api/README.md) share path, query, header, [streaming body](libs/http_api/docs/endpoints.md#streaming-bodies) and status declarations between the client, server and OpenAPI. [Security middleware](libs/http_api/docs/routing.md#security-middleware) uses those declarations for outgoing and incoming calls. [RPC groups](libs/http_api/docs/rpc.md#rpc-groups) share handlers between HTTP and TCP. [Duplex RPC](libs/http_api/docs/transports.md#duplex-rpc-over-tcp) supports per-stream acknowledgements and cancellation over TCP. [OpenTelemetry](libs/opentelemetry/README.md) exports traces, metrics and logs over HTTP.
- **Networking & Web:** `http_client` (HTTP/1.1 streams expose the received status phrase with `StreamingResponse.reason()`), `http_server` (TLS, WebSocket, worker-pool streaming, HTTP/WS proxy), `tls` (OpenSSL sockets and authenticated callback transports), `websocket`
- **Cryptography** — `crypto` (OpenSSL 3.5+ EVP signature verification and ML-KEM-768)
- **Data & Text:** `sqlite`, `postgres`, `compress` (gzip/zlib/zstd/Brotli), `archive`, `regex`, `unicode`, [`shell`](libs/shell/shell.derp) (read-only pipelines)
- **Desktop, Graphics & Media (Linux):** `wayland` (+ `tools/wayland_bindgen.py` pure-DerpL XML protocol codegen), `drm`, `input`, `dbus` (client RPC & server dispatch), `pipewire`, `image`, and `rune`

`libs/rune` is a native DerpL Linux port of **[anomalyco/rune](https://github.com/anomalyco/rune)** (MIT-licensed UI framework by Anomaly), targeting upstream revision [`26974aa`](https://github.com/anomalyco/rune/tree/26974aa9e879ee46073ca0c2ca6a2798a5beb0b9) with embedded SIL OFL [Inter](https://rsms.me/inter/). See [libs/rune/README.md](libs/rune/README.md) for upstream credits and licensing.

For display, `image.decode_display` applies EXIF orientation to JPEG, PNG and WebP images. It converts embedded RGB profiles in JPEG APP2 and WebP ICCP to sRGB before rotation. Missing or unusable profiles leave decoded pixels unchanged. PNG uses libpng's simplified RGBA output. Use `image.decode_auto` when working in source coordinates or managing color separately.

After a PNG decode failure, browser image loaders can explicitly call `image.png_recover_idat` for 8-bit non-interlaced RGB or RGBA. It tolerates IDAT CRC and Adler-32 errors only when the complete DEFLATE payload expands to exactly the required scanlines with valid filters. It returns raw pixels without color conversion or orientation. Keep the standard decoders for validation.

### Wayland server contracts

Use `wayland.server` at the libwayland boundary. Keep one state machine per resource and run it before changing the scene. The [core protocol](https://wayland.freedesktop.org/docs/html/apa.html) and the [extension XML files](https://gitlab.freedesktop.org/wayland/wayland-protocols) define the legal requests. XML names, opcodes, versions and error codes feed the generator. The rules in the description text are implemented in the following modules and checked with `derp verify` and protocol tests.

| State or obligation | SDK module | Dispatch rule |
|---|---|---|
| Surface role | [role](libs/wayland_protocols/role.derp) | Keep the permanent role when the role object goes away. An unused XDG base reserves a choice of role. Check the role again before publishing queued content. |
| XDG configuration | [configure](libs/wayland_protocols/configure.derp), [configure_events](libs/wayland_protocols/configure_events.derp) | Reserve a serial before role events. Consume the linear reservation by sending the final configure. ACK consumes an ordered prefix, including the matching serial. |
| Session lock | [session_lock](libs/wayland_protocols/session_lock.derp) | Check the acknowledged logical size on commit. Allow unlock only after the locked event. |
| Data transfer | [offer](libs/wayland_protocols/offer.derp) | Check each incoming request. Finish requires an accepted MIME type, a final action and a drop on this offer. Only destroy remains legal afterwards. |
| Subsurface updates | [subsurface](libs/wayland_protocols/subsurface.derp) | Bind a synchronized update to its direct parent update and preserve dependencies when coalescing. |
| Viewport | [viewport](libs/wayland_protocols/viewport.derp) | Resolve pending scale, transform and source against the committed buffer before queuing the immutable mapping. |
| Buffer lifetime | [buffer](libs/wayland/buffer.derp), [timeline](libs/wayland_protocols/timeline.derp) | Consume each implicit use or explicit release point once. Defer retirement until the last reader is done. |
| Presentation | [presentation](libs/wayland_protocols/presentation.derp) | Consume feedback by presenting or discarding it. Software clocks cannot claim hardware presentation flags. |
| Shell and placement | [shell_rules](libs/wayland_protocols/shell_rules.derp), [layer](libs/wayland_protocols/layer.derp) | Validate positioners, layer commits, popup bounds, associations and configure serials. |
| Input | [input](libs/wayland_protocols/input.derp) | Match focus and serials, track gesture recipients, keyboard initialization, IM batches, hotkey identity and idle transitions. |
| Capture and buffers | [capture](libs/wayland_protocols/capture.derp), [dmabuf](libs/wayland_protocols/dmabuf.derp) | Validate one-shot capture, damage, buffer layout and submitted DMA-BUF planes. |
| Outputs | [output](libs/wayland_protocols/output.derp) | Reject repeated head properties, incomplete configurations and invalid leases. |
| Activation and security | [authority](libs/wayland_protocols/authority.derp) | Seal metadata at commit. Consume a grant independently of its token resource. |
| Timing and style | [scheduling](libs/wayland_protocols/scheduling.derp) | Take timestamps and FIFO state once per commit. Keep persistent style separate. |
| Color | [color](libs/wayland_protocols/color.derp) | Validate transfer functions and luminance against the negotiated version. |
| Client | [client](libs/wayland_protocols/client.derp) | Track buffer ownership, configure sequences, focus, versions and clipboard framing. |

Generated server senders check the resource class and negotiated version before marshalling. Object arguments must belong to the same client and match the XML interface. Callers must supply live resources, valid storage and a legal event sequence. The checks cannot detect a dangling resource pointer.

Dispatch owns resource lifetimes, peer identity, accurate connector and device events, and conversion of rejected transitions into protocol errors. A failed configure reservation must stop publication. The bounded queues retain all outstanding serials until acknowledgement or reset.

Regenerate the typed core declarations with the same Wayland XML revision as the checked-in bindings.

```sh
python3 tools/wayland_bindgen.py --contract-interface wl_data_offer --contract-interface wl_surface \
  --contract-interface wl_subsurface --contract-interface wl_subcompositor --contract-interface wl_pointer \
  --contract-interface wl_data_device --contract-interface wl_seat /usr/share/wayland/wayland.xml -o libs/wayland_protocols/core_gen.derp
python3 tools/wayland_bindgen.py --events-only /usr/share/wayland/wayland.xml -o libs/wayland_protocols/core_events.derp
python3 tests/wayland_bindgen/check.py
bin/derp test libs/wayland_protocols --sanitize
```

### Building a service

The [Effect coverage map](EFFECT_PARITY.md) links the reference sources to implementations, comparisons and remaining gaps.

Use a scoped handler for each dependency. A request can depend on `LanguageModel`, `Database` and `Metrics`. Bind real providers at the entry point, then substitute captured model responses and an in-memory SQL client in tests. Choose a worker per blocking operation or drive multiple `Provider.start_multi` transfers from one loop.

| Need | Checked example |
| --- | --- |
| Share dependencies and release them on the last scope exit | [Layer graph](tests/pass/layer.derp), [SQL service](libs/sql/tests/sessions.derp), [scheduled refresh](tests/pass/resource.derp), [replaceable scoped values](tests/pass/scoped_ref.derp) |
| Merge streams or process records concurrently with backpressure | [Bounded worker window](tests/pass/stream_concurrent.derp) |
| Transfer batches between workers, drain on close or interrupt a sender | [AsyncQueue](tests/pass/async_queue.derp), [linear owners](tests/pass/queue_ownership.derp) |
| Propagate trace context and flush telemetry at shutdown | [OTLP exporter](libs/opentelemetry/README.md) |
| Retry or switch sources and release each attempt’s resources | [Stream plans](tests/pass/stream_plan.derp), [failure and interruption](tests/pass/stream_exit.derp) |
| Stop reading while a consumer is full | [Stream and sink](tests/pass/stream_sink.derp), [sink composition](tests/pass/stream_sink_composition.derp), [terminal cleanup](tests/pass/sink_exit.derp), [windows and grouping](tests/pass/stream_windows.derp), [NDJSON](tests/pass/ndjson_stream.derp) |
| Wait on sockets, cancel siblings or limit workers | [TaskSet and parallel_map](tests/pass/task_set.derp), [Fiber and FiberSet](tests/pass/fiber.derp), [parallel traversal and validation](tests/pass/effect_traversal.derp), [unbounded traversal](tests/pass/unbounded_traversal.derp), [exclusive results](tests/pass/owned_traversal.derp), [named jobs](tests/pass/record_traversal.derp), [races and timeouts](tests/pass/fiber_race.derp), [timing and repetition](tests/pass/effect_execution.derp), [exit finalizers](tests/pass/effect_finalizers.derp) |
| Find blocked fibers and defects that no fiber awaited | [Supervisor and FiberDiagnostics](tests/pass/diagnostics.derp), [Effect comparison](tests/effect/diagnostics.mjs) |
| Share one completion, bound work by key or subscribe to events | [Deferred and Semaphore](tests/pass/coordination.derp), [PubSub with replay](tests/pass/pubsub.derp) |
| Commit changes to several cells or wait for a transactional queue | [STM](tests/pass/stm.derp) |
| Group requests, share operations and manage cached resources | [Resolver](tests/pass/request_resolver.derp), [Cache](tests/pass/scoped_cache.derp), [concurrent resource cache](tests/pass/cache_scope.derp) |
| Resolve stored requests and refresh stale hits | [Persisted resolver](libs/persistence/tests/storage.derp) |
| Serve typed HTTP and streaming RPC | [Endpoints, middleware and RPC](libs/http_api/README.md), [response alternatives](libs/http_api/docs/endpoints.md#several-response-statuses) |
| Retry, repeat or switch providers after a failure | [Schedules and execution plans](tests/pass/schedule.derp), [captured services](tests/pass/plan_context.derp), [AI policies](libs/ai/docs/failures.md#failure-and-transport-policy) |
| Recover typed errors, inspect defects and track interruption during cleanup | [Cause and Exit](tests/pass/cause.derp), [projections and annotations](tests/effect/cause_projection.mjs) |
| Limit traffic and isolate an unhealthy dependency | [TokenBucket and CircuitBreaker](tests/pass/resilience.derp) |
| Stream text, run tools and validate model output | [AI tool handling](libs/ai/tests/handlers.derp), [documents and citations](tests/effect/ai_sources.mjs), [embedding batches](tests/effect/ai_embedding.mjs), [saved sessions](libs/ai/docs/sessions.md#stateful-turns-and-persisted-sessions), [comparison harness](bench/ai_stream/run.ts) |
| Inspect a tool call, hand it to a SQL worker and resume the chat | [Queued skill turn](tests/database/agent.derp) |
| Read a query in bounded pages and stop early | [SQL cursors](tests/effect/sql_cursor.mjs) |
| Recover a workflow and its linked cleanup | [WorkflowEngine](libs/workflow/README.md), [restart comparison](tests/effect/workflow_cleanup.mjs) |
| Process durable jobs and recover leases | [Two PostgreSQL workers](tests/database/two_workers.derp), [SQLite benchmark](bench/persistent_queue/run.ts) |

For [fiber diagnostics](std/linux/fiber_diagnostics.derp), create a tracker with `make_unsafe(capacity)` or evaluate `make(capacity)`. Install `tracker.supervisor()` on `RunOptions.supervisor` before starting work. Child options inherit the chain. Dispose the tracker after reading its snapshots. Each snapshot owns its vector. Use `publish_in` and `publish_all_in` to see which PubSub topic is holding up a publisher. The surplus handler receives the same topic key through its third argument.

`settle` yields up to ten turns. A scoped `watch` reports a live snapshot once per quiet period. The tracker keeps the latest 100 unjoined defects. To exclude defects already reported by a region, pass `DiagnosticCause.capture(exit as dyn FiberExit)`’s successful value to the defect reader. The reader compares projected `SpanValue` values, so distinct opaque payloads can compare equal. Exceeding the requested live capacity or eight reasons in a retained cause makes reads fail with `EOVERFLOW`. Group waits report up to 32 child IDs together. Larger groups report the child currently being awaited.

Run `bin/derp test libs/ai --sanitize` for local provider fixtures and `bin/derp test --exact database:check` for a disposable PostgreSQL instance. The [service contracts](docs/sdk/service_composition.md) describe scheduling, ownership and replay.

---

## Quick Start

**Requirements (Linux):** Bash, Clang with C23 support, `xz`, and GNU coreutils. Optional: Z3 (for `derp verify`), Python 3 (for tooling and integration suites).

```sh
# 1. Build the self-hosted compiler from the C23 seed
compiler/build.sh

# 2. Run the native parallel test suite
bin/derp test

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

### Testing

[Testing DerpL projects](TESTING.md) covers named cases, generated inputs and replay, process and HTTP tests, private PostgreSQL, snapshots, Spark and QEMU. The [SDK plan](tests.toml) is also a working example for multi-package projects.

```sh
bin/derp test --tag sdk --list
bin/derp test --list-all --json
bin/derp test --tag libs -j 4 --json
bin/derp test --exact 'pass:allocator.derp::allocator' --engine native,miri
bin/derp test libs/wayland_protocols --affected libs/wayland_protocols/configure.derp
bin/derp inspect libs/wayland_protocols --tests ConfigureQueue.new
```

### Commands and configuration

Declare options once with `@derive(Command)` from `std.linux.cli`.
The generated `parse_command` reads a `CliParser`. The two callbacks on
`command_info()` render help and list completions from the same fields.
Use `@derive(Config)` from `std.linux.config` to validate layered settings
and report all invalid fields with their source locations. Both derives
work with `@derive(Dispose)` for structs that own strings or secrets.

See the [command tests](tests/pass/derive_command.derp) for subcommands,
flags and conflicts, and the [configuration tests](tests/pass/config_sources.derp)
for nested sections, redacted errors and environment overrides.

### Tooling & Machine-Readable Output

Use the guide from any directory, including outside a package.

```bash
bin/derp guide ownership
bin/derp guide DL3002 --json
bin/derp guide api std.linux.cli.Command
bin/derp guide api FaultPoint
bin/derp guide api LinearVec.push --mode own --allow Alloc
bin/derp guide api "parse integer" --profile no-alloc --allow ''
```

Topics and diagnostics are built into the compiler. API lookup uses Python 3 and the SDK installed alongside it. The first lookup checks public declarations and caches the result. A query with an effect budget excludes functions whose exact requirements still depend on a type, callback or handler.

- Every core command (`check`, `test`, `verify`, `miri`, `fix`) supports `--json` for editors and coding agents.
- `derp miri --test` uses the manifest's test entry for a package directory or a `derp.toml` path. Add `--list --json` to enumerate tests. Both `test` and `miri --test` reject empty selections during execution.
- `derp test` requires a nonempty selection for execution. Negative fixtures declare each required diagnostic in a comma-separated `// expect-error: DL2001@2:0, DL2006@3:0` header. The runner checks each required occurrence independent of emission order. Duplicate test names and incomplete reports fail the run.
- `bin/derp inspect <file> --state --line L --column C` reports live bindings, pending linear obligations, and active loans even on files that do not yet compile.
- `bin/derp fix` applies verified machine fixes (with cascading multi-pass convergence); `bin/derp lsp` starts the built-in language server (diagnostics, hover, definition, references, completion, signature help, document symbols, code actions, formatting).
- Workspaces (`[workspace]` in `derp.toml`), incremental modular builds (`--modular`), and offline lockfiles (`--write-lock` / `--locked`) are built into `bin/derp`.
- The `bin/derp test --tag miri` profile runs a quick selection and all interpreter failure fixtures. For full standalone SDK verification (all packages, QEMU freestanding guests, Rune, FFI, CLI/LSP contracts), run `python3 tests/matrix.py --sdk-only`. Run `python3 tests/matrix.py` to include sibling projects and their integration checks.
- The [execution check](tests/interpreted_tests.derp) compares declarations, native results and Miri executions for every positive SDK suite, including libraries, examples and OS tests. It also runs tests in the compiler, standalone examples, reference solutions and generated bindings. The binding clients check layouts and callbacks under Miri and sanitizers. Their native executables also link the actual C fixtures. Expected Miri diagnostics are counted separately. The matrix checks the Vulkan ABI table against the installed LP64 headers and registry. It starts a private PipeWire server and uses a private D-Bus session for RPC tests. For standalone PipeWire tests, provide a running server. [Generated contracts](tests/language_contracts.py) exercise equivalent programs with sanitizers, optimization and Miri, as well as negative diagnostics and allocation failure.
- Each public SDK declaration needs a checked reference from an executed test root. This includes statically referenced callbacks. The SDK index does not measure branch coverage.

---

## Documentation & Layout

- [SPEC.md](SPEC.md) — core language specification
- [docs/sdk/](docs/sdk/) — modular SDK & subsystem specifications ([service composition](docs/sdk/service_composition.md), [AI/RPC/telemetry](docs/sdk/ai_rpc_telemetry.md), [SQL & workflows](docs/sdk/sql_and_workflows.md), [HTTP & streaming](docs/sdk/http_and_streaming.md), [selected modules](docs/sdk/selected_modules.md))
- [ARCHITECTURE.md](ARCHITECTURE.md) — compiler architecture, MIR, and C23 codegen
- [compiler/](compiler) — self-hosted compiler, LSP, and compressed C23 bootstrap seed
- [std/](std) & [libs/](libs) — standard library and official packages
- [examples/](examples) & [tests/](tests) — example programs, Z3 theorems, and regression tests
