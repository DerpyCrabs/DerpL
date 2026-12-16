# Effect reference and behavioural coverage

The [review log](tests/effect_coverage.json) groups declarations by observable behaviour.
[The inventory tool](tools/effect_coverage.mjs) expands the groups against the
TypeScript source, with one entry per module and exported name or member. It
writes source hashes, line numbers, the review log, outstanding work and the
checks run in this invocation to `target/effect-coverage.json`. The output is
local and reproducible. Run these commands from the repository root with Node 22.13 or newer (including `node:sqlite`),
npm and the built DerpL compiler.

```sh
npm install --prefix target/effect-reference --ignore-scripts --legacy-peer-deps \
  typescript@5.9.3 effect@4.2.1 @effect/ai-openai@4.2.1 \
  @effect/ai-anthropic@4.2.1 @effect/ai-google@0.16.0
npm install --prefix target/effect-ws-reference --ignore-scripts --save-exact ws@8.21.2
npm install --prefix target/effect-google-reference --ignore-scripts --save-exact \
  effect@3.22.6 @effect/ai@0.37.0 @effect/platform@0.97.2 @effect/ai-google@0.16.0
node tools/effect_coverage.mjs target/effect-reference/node_modules --verify
```

Effect, the OpenAI adapter and the Anthropic adapter use 4.2.1. Google 0.16.0
has an Effect 3 peer dependency. It supplies a separate reference for provider
behaviour. Do not load it as an Effect 4 runtime plugin. The tool reads the
selected packages' source files directly. The selection covers service and
runtime APIs, transactional data structures, SQL, persistent jobs, observability,
workflows, typed HTTP, RPC and AI. The agreed scope excludes distributed
Entity and Cluster, Kubernetes, cloud workload identity, Swagger UI and Scalar.
Typed OpenAPI schemas and ordinary API key authentication remain in scope.
Generated provider endpoints, MCP and AG-UI are outside the current inventory. The source selection and member
extraction need review when the scope or reference version changes.

* An absent entry in the review log is open. Types, symbols, classes, overloads
  and inline service members are included. One behaviour can span many entries.
  Counts cannot establish functional parity.
* A partial entry describes the implemented path and remaining checks. Anchors
  are checked against the working tree. A match proves that the code exists.
  Partial entries can already include executable checks of selected scenarios.
  The SQL adapter runs Effect's statement compiler, resolver and migrations on
  Node SQLite. The queue checks cover both memory and SQL. The cache scenario
  compares LRU order across lookup, refresh and conditional invalidation.
  Rate limiter checks compare fixed windows, token debt, timeout after
  reservation and adaptive responses to HTTP 429. Reference times are rounded
  up to DerpL milliseconds. The database suite adds SQLite reopen and stale
  feedback across PostgreSQL connections. Circuit breaker comparisons
  exercise delayed admission, transition metadata, schedule exhaustion,
  concurrent backoff resets and a 100-call rolling window. SQL probe
  generations follow the Redis store's takeover rule. The reference test
  runs the memory store. Live Redis comparisons remain open.
  The resolver comparisons cover duplicate requests, grouping, partial
  results, stale refreshes and typed failures. Embeddings use the reference
  model and a local HTTP provider. Fiber tests compare exit order and
  interruption. The RPC scenario runs Effect clients against DerpL servers
  and DerpL clients against Effect servers over HTTP and
  [TCP](tests/effect/rpc_messages.mjs). The [SQL comparison](tests/effect/sql_statement.mjs)
  checks compiled fragments and bound parameters with SQLite and PostgreSQL.
  [Decisions](tests/effect/decision.mjs) compare requests, refusals and tool
  selection with a local OpenAI endpoint.
  [Multipart responses](tests/effect/ai_parts.mjs) compare block IDs,
  provider metadata, continuation and replay with OpenAI and Anthropic.
  [Prompt exchange](tests/effect/ai_prompt.mjs) imports portable history
  in both directions. [Tool results](tests/effect/ai_tool_results.mjs) cover
  preliminary updates, model output and failure policies.
  [Provider failures](tests/effect/ai_failure.mjs) compare OpenAI and
  Anthropic errors, retry delays, metadata and malformed streams.
  [Realtime transcription](tests/effect/ai_realtime.mjs) compares seven
  verified WSS sessions per client, replay, flush deadlines and failures.
  [Recorded transcription](tests/effect/ai_transcription.mjs) compares
  multipart requests, responses and failures with the OpenAI adapter.
  [Hosted OpenAI tools](tests/effect/ai_hosted.mjs) compare web search,
  code execution and file search requests, results and stored replay.
  [Tool approvals](tests/effect/ai_approval.mjs) exercise conditional and
  unconditional decisions, refusal, missing replies and restored sessions.
  [SQL schemas and resolvers](tests/effect/sql_schema.mjs) cover effectful
  mappings, per-input diagnostics, grouped keys and transaction identity.
  [SQL cursor tests](tests/effect/sql_cursor.mjs) cover projections, transformations,
  early stop and errors during a later fetch. [Cause projections](tests/effect/cause_projection.mjs)
  compare reason indices, annotation merging, cleanup and interruption.
  [PubSub](tests/effect/pubsub.mjs) checks replay, overflow, waiting readers,
  termination and batch prefixes. [Deferred and Semaphore](tests/effect/permits.mjs)
  compare publication, cancellation, resizing, partial reservations and release. [Child workflows](tests/effect/workflow_child.mjs)
  compare nested execution, external observers, clock tokens and interruption.
  [Workflow races](tests/effect/workflow_race.mjs) exercise durable
  completion and recovery. The [workflow proxy](tests/effect/workflow_proxy.mjs)
  shares execution IDs across HTTP and RPC clients.
  [Cleanup recovery](tests/effect/workflow_cleanup.mjs) exercises handler registration,
  paused failures and compensation across process boundaries. The native
  worker relies on [borrowed mutex identity](tests/pass/dyn_borrow.derp).
  [JSON-RPC](tests/effect/json_rpc.mjs) compares strict and extended frames
  and overlapping batches. DerpL rejects a malformed batch atomically.
  Effect skips invalid entries when no decode error hook is installed.
  [RPC groups](tests/effect/rpc_group.mjs) compare composition, handler
  selection and complete documents. [Middleware](tests/effect/rpc.mjs)
  covers client rejection, remote failure, scoped services and cleanup.
  [OpenRPC](tests/effect/openrpc.mjs) compares complete documents including
  group overrides, examples, explicit errors and draft-07 stream metadata.
  Automatic literal error extraction and general recursive and heterogeneous
  parameter schemas remain open. [Duplex RPC](tests/effect/rpc_messages.mjs)
  exercises native and JSON-RPC frames with real Effect clients and servers.
  [Stdio](tests/effect/rpc_stdio.mjs) compares the drain protocol, checks
  physical EOF with an outstanding timer, cancellation and mixed batch
  recovery. [Binary RPC](tests/effect/rpc_binary.mjs) exchanges all nine
  envelope variants byte for byte. Automatic binary method codecs and
  typed binary dispatch remain open.
  [Execution](tests/effect/rpc_execution.mjs) compares permit order, queued
  interrupts, protected handlers, fork, per-client annotations and a stream
  without acknowledgement. [Rejections](tests/effect/rpc_rejections.mjs)
  compare pre-dispatch failures except the schema diagnostic text.
  [WebSocket](tests/effect/rpc_websocket.mjs) connects an Effect client to
  the HTTP server in all four JSON modes and exercises fragmented frames,
  controls and closure. DerpL clients use the same path on loopback.
  [HTTP registry](tests/effect/http_registry.mjs) checks group replacement,
  prefixing, root mounting, annotation precedence, middleware order, typed
  requests and the full OpenAPI document. With no parameter schema Effect
  allows a prefix with an undeclared parameter. DerpL requires a matching
  field for every capture. The registry currently mounts buffered handlers.
  [HTTP security](tests/effect/http_security.mjs) compares the six tested
  schemes, cookie attributes, admission order and terminal dispatch failure.
  [Protocol upgrades](tests/effect/http_upgrade.mjs) compare OpenAPI, a
  required offer, refusal, typed error, 101 reply and buffered duplex bytes.
  The Node bridge supplies the socket to the Effect route.
  [HTTP errors](tests/effect/http_errors.mjs) checks 21 direct error replies
  and reporting flags against the response objects returned by Effect.
  [Schema error middleware](tests/effect/http_transform.mjs) compares
  request and response failures and normal domain exits. [HTTP registry
  calls](tests/effect/http_registry.mjs) compare client layer order, local
  rejection, transformed requests and response inspection. Client services
  are explicitly owned, with one application error type for the stack.
  [Mapped replies](tests/effect/http_mapped.mjs) compare a transformed 422
  response, decoding rejection, reflected wire fields and OpenAPI. The
  mapping owns both inputs. A concrete response can use a separate domain
  type even inside a status-dispatched union.
  [OpenAPI](tests/effect/openapi.mjs) compares two complete 3.1 documents,
  registration conflicts and bidirectional typed HTTP exchanges. Cases include
  combined bindings, four success and fourteen failure alternatives on one route,
  RFC 9457 normalization, empty bodies, HEAD, OPTIONS, QUERY and DELETE,
  opt-in validation issue paths and generic response encoding failures,
  plus TRACE in the schemas and on DerpL loopback. Node Fetch rejects TRACE.
  Both peers exchange
  text, arbitrary bytes and forms. The server rejects unsupported content types. Both clients
  upload and download NDJSON and byte streams over loopback HTTP.
  Both implementations exchange typed headers on all three streaming formats.
  Both SSE clients receive a prefix before a typed failure. The schema
  comparison includes JSON event data, alternate media types and ordered causes.
  Multipart clients send a text field and a binary file. DerpL handlers run in
  streaming and temporary file modes. The Effect handler reads the stream.
  [AI source tests](tests/effect/ai_sources.mjs) compare provider citations,
  document inputs, annotated message replay and persistence.
  [Embedding batches](tests/effect/ai_embedding.mjs) exercise token inputs,
  dimensions, billing headers, retries and atomic cache updates.
  [Saved chat sessions](tests/effect/ai_chat.mjs) compare restored histories
  after validation failure and an interrupted stream. [Workflow activities](tests/effect/workflow_activity.mjs)
  compare parked attempts, retries, deferred publication and suspension on
  failure. [Stream transformations](tests/effect/stream_windows.mjs) cover
  overlapping windows, grouping, neighbours, pagination and sink leftovers.
  [Effect composition](tests/effect/effect_composition.mjs) compares mixed
  causes, conditional execution, validation and ordered traversal.
  [Stream piping](tests/effect/stream_pipe.mjs), [reason selection](tests/effect/stream_reason.mjs),
  [joins](tests/effect/stream_join.mjs) and [grouping](tests/effect/stream_groups.mjs)
  cover draining, recovery, competing sources and fanout.
  [Channels](tests/effect/channel.mjs) cover typed terminal values,
  transformation, recovery and fiber races. [Stream timing](tests/effect/stream_time.mjs)
  compares six traces. Windowing uses cooperative pulls with no background
  prefetch. [Persistence](tests/effect/persistence_exit.mjs) covers typed
  outcomes, expiry and cache misses. [Guard execution](tests/effect/persistence_guards.mjs)
  covers admission, rate control and circuit transitions on SQLite and PostgreSQL.
  [Resource pools](tests/effect/pool.mjs) compare lease sharing, invalidation
  and finalization. The SQL tests check pooled SQLite and PostgreSQL use.
  [Transaction metadata](tests/effect/stm_metadata.mjs) compares conflict
  and retry, version changes, journal order and atomic cancellation.
  [STM collections](tests/effect/stm_collections.mjs) check transaction
  rollback, wakeups, map and set projections and stable priority order.
  [Layer contexts](tests/effect/layer_context.mjs) compare dynamic service
  selection, typed failure recovery and finalizer order.
  [Service environments](tests/effect/context_environment.mjs) exercise
  acquisition and scoped restoration. [Layer launch](tests/effect/layer_launch.mjs)
  checks interruption and span lifetime. [Reference-counted resources](tests/effect/rc_map.mjs)
  compare shared leases, invalidation and admission at capacity. DerpL holds
  each lease for the callback and uses a joined pool for lookups.
  [Layer stores](tests/effect/layer_store.mjs) compare shared dependencies,
  independent refresh while a generation is borrowed, failed builds and
  scheduled reload. Construction within one store is serialized.
  [Stream I/O](tests/effect/sink_io.mjs) compares queue and subscription
  delivery, terminal causes and writable cleanup. [Tracing](tests/effect/tracer.mjs)
  checks context, sampling and status. [Span lifetimes](tests/effect/trace_scopes.mjs)
  compare manual and scoped completion, parent restoration, inherited links,
  annotation precedence and disabled timing. DerpL stores bounded metadata
  and final status. Manual completion requires the original tracer binding.
  [Exit tracking](tests/effect/effect_tracking.mjs) compares counters and
  reporting on mixed causes. Reporter callbacks have no automatic JS
  object identity deduplication. [OTLP](tests/effect/telemetry.mjs)
  compares cumulative metrics and trace and log delivery over HTTP.
  [Resource options](tests/effect/otlp_resource.mjs) compare typed values and
  configuration precedence. [Protobuf](tests/effect/otlp_protobuf.mjs) compares
  retained batches against Effect's binary codec after HTTP 503. It aligns
  the new metrics timestamp from the second flush before comparing bytes.
  [OTEL configuration](tests/effect/otlp_config.mjs) compares exporter
  selection, header decoding and gzip. [Proxy](tests/effect/otlp_proxy.mjs)
  checks eight HTTP cases and outbound requests on a shared collector.
  [Sink exits](tests/effect/sink_exit.mjs) compare recovery, cleanup, source
  failure, inherited leftovers, duration and collection.
  [Reusable computations](tests/effect/computation.mjs) compare lazy
  sequencing, record bindings, scope changes, interruption capture,
  repeated failure, tagged reasons and the first suspension boundary.
  Prefix state and typed records are explicit. DerpL resolves capabilities
  at specialization, and constants need a copyable result.
  [Resource scopes](tests/effect/resource_scope.mjs) compare reverse-order
  disposal, interruption and composite failure. Finalizers receive the
  original exit. Registration is bounded and scoped to a lexical owner.
  [Cached effects](tests/effect/cached_effect.mjs) compare exit policies,
  invalidation during a load and last-observer abandonment. The source
  runs on a pair of dedicated workers. A second invalidation can queue
  until a worker is free. Visitors pin linear results across invalidation.
  [SharedCache](tests/effect/cache_scope.mjs) compares concurrent lookup,
  cancellation, refresh, failed loads and finalizers for evicted resources.
  The layer scenario compares resource creation, graph sharing and exit order
  across nested scopes. The resource scenario includes failed refreshes and
  interruption during a blocked acquisition. Concurrent streams compare
  ordering, failure and halt policies. The OTLP test inspects requests from
  both exporters at one local collector, including a retry after HTTP 429.
  [Persistence workers](libs/persistence/check_processes.sh) compete across
  processes and recover after death during publication or acknowledgement.
  The workflow process test in `bash tests/database/check.sh` kills a live
  worker, checks its replacement and interrupts a second active worker. In
  the immediate interruption fixture the reference memory engine invokes
  the same compensation twice. DerpL journals one acknowledged named action.
  The comparison checks the original trace and the idempotent result.
  The deferred scenario also resolves before submission, checks the first
  outcome on replay and separates activity attempts from deferred names.
  The SQL process test kills a writer before commit and checks delivery by
  a competing process. Sink checks include chunk suffixes, delimiters,
  input mapping, recovery on the next chunk and propagation of source errors.
  Planned pull streams and AI compare attempt traces before and after the
  first element, provider fallback and downstream errors. Pull tests also
  compare early success, a silent retry, the difference between resetting
  and continuous schedules, and layer finalization relative to attempt
  events. The AI fixture retries invalid structured output on request.
  The [stream selection comparison](tests/effect/stream_select.mjs) exercises
  scans, prefix predicates, suffixes on failure and the different commit points
  for single items and chunked filtering. The [sink reduction comparison](tests/effect/sink_reduce.mjs)
  checks short-circuit predicates, transferred suffixes, and batch reductions
  on empty and nonempty input.
  The [stream exit comparison](tests/effect/stream_exit.mjs) runs ten
  outcomes with successful, defective and interrupted finalizers. It
  checks raw event causes, reasons visible at release, retry eligibility
  and final causes. Five more cases interrupt a live worker during
  acquisition, pull, consumption, release or a blocked queue offer. The
  release case waits for a separate gate to ensure cleanup finishes before
  publication. The queue case verifies that no late delivery takes place
  and the pending DerpL owner is still available after cancellation.
  The cause comparison checks explicit defects and interrupts during cleanup.
  Six additional cases compare typed recovery, defect handlers, handling
  the whole cause, attempt events and the terminal cause after exhaustion.
  They include failure mixed with interruption, multiple typed failures,
  defect promotion and an empty cause. Linear results are checked separately.
  The schedule comparison includes irregular timestamps, recovery outputs and
  skipped providers. The [capture comparison](tests/pass/plan_context.derp)
  runs six cases through both Effect and Stream. It checks which service is
  visible during schedule construction, decisions, layer acquisition and
  execution. A failing predicate can change the next provider's input even
  at the attempt limit. Scoped callbacks cover lexical lifetimes. Plans
  that outlive their original handlers still need separate checks.
  Provider tests run all three SDKs on loopback and compare
  tool execution, structured results, error responses and usage.
* A verified entry names an executable comparison and a DerpL test. Run
  `--verify` to execute the comparisons. For example, the workflow scenario
  actually runs Effect's memory engine, then supplies its generated keys and
  deferred token to the sanitized DerpL test. Omitting the flag only rebuilds
  the inventory.
* A constraint needs an executable reproducer, a test and an explanation of the
  effect limitation, including the equivalent implementation attempted. Missing
  implementation or missing test coverage stays open.
* `--strict` runs the checks and also fails on open or partial entries. Assess
  behavioural equivalence, recovery under failure, ownership, cancellation and
  application performance separately before claiming parity.

Live SQL tests use `bash tests/database/check.sh`. The process recovery test
creates its own temporary PostgreSQL cluster. [AI streaming](bench/ai_stream),
[queue](bench/persistent_queue), [resolver](bench/resolver) and [STM](bench/stm) benchmarks cover specific
workloads. Their results do not establish end-to-end application performance.

## HTTP input and request inspection

`tests/effect/http_raw.mjs` sends seven requests through Effect raw handlers and repeats the cases against a DerpL loopback server. A typed 201 reply retains its bytes and headers, a 418 can be consumed without a codec, wrong parameters fail before dispatch and raw input bypasses JSON selection. The DerpL projection explicitly names the non-body record. `tests/effect/http_contracts.mjs` compares declared statuses, payload counts and relative and absolute URL builders with escaped path segments and form query values. The registry exposes declared codecs. Automatic middleware error schema unioning, observable client middleware composition and general URL normalization are still incomplete.


`tests/effect/http_redaction.mjs` uses HttpApi annotations, a RedactedFromValue schema, Headers and UrlParams to compare two observer records with loopback traffic. Field metadata and name predicates replace JS schema traversal and regexes. The server verifies the original path, query and headers. DerpL also masks named security bindings and proxy authorization. Server-side ambient redaction and automatic detection inside arbitrary schema transformations remain open.

`tests/effect/http_slots.mjs` compares six policies after nested overrides, exercises first or all errors and extra fields in a nested object, then checks four client replies. Schema validation remains synchronous. Disabling checks and embedding raw inputs in diagnostics have no equivalent in this path. Unconfigured DerpL body decoding remains strict. Parser settings on projected fields apply at wire conversion and then at validation of the assembled record. This does not reproduce every possible cross-slot error order.

## Metric registry and runtime

[Runtime metric comparison](tests/effect/metric_runtime.mjs) exercises enabled, disabled and custom receivers, failure during finalization, interruption, mapped and constant inputs and registry dumps against Effect 4.2.1. Labels for built-in worker totals are attached at exporter registration. Separate per-context worker series, automatic runtime layers and dynamic recognition of JS metric objects remain outside this comparison. Dump checks include empty distributions, preselected words and a live summary window.

## Logging

`tests/effect/log_records.mjs` compares timestamps, repeated spans, typed fields, Unicode label separators, causes, JSON, simple text, logfmt and plain and colored terminal output with Effect's Logger. The terminal fixture runs in UTC. The tracer case checks multiple messages and a closed span. The exporter fixture in `tests/effect/telemetry.mjs` inspects OTLP severity codes on the wire. `tests/effect/log_batches.mjs` blocks one flush while another message arrives and observes both batches after scope exit. DerpL reports callback failures explicitly. General JavaScript object inspection, browser consoles, local timezone selection and ambient logger sets are outside these checks. Log annotations and span events have explicit byte and field limits.

## In-memory Queue

[The Queue comparison](tests/effect/queue.mjs) exercises registered waiters,
partial batches, cancellation, zero capacity and termination against the installed
Effect runtime. [Ownership tests](tests/pass/queue_ownership.derp) additionally
exercise deadlines, linear leftovers, cause preservation and sliding disposal.
DerpL transfers ready values under the queue mutex. Effect can defer taker
notification to its dispatcher.

Run `taskset -c 4 node bench/queue/run.mjs` to measure a single producer
filling and draining a 64-item queue on one thread. Each sample includes input
construction and a checked checksum over 4,096 waves of 64 integers. The batch
case reuses a DerpL deque. Medians of five samples after 256 warm-up waves
on a Core i7-13700K, in nanoseconds per offered and consumed value, were

| Implementation | Single operations | Batches of 64 |
| --- | ---: | ---: |
| DerpL 0.26.0 release | 20.20 | 1.38 |
| Effect 4.2.1 on Node 26.13.0 | 147.57 | 24.12 |

Batching amortizes locking and calls. These numbers exclude waiting,
cross-thread scheduling, disk storage and network traffic.

## Resolver measurement

After installing the reference packages, run
`taskset -c 4 node bench/resolver/run.mjs` on a machine where CPU 4 is available.
The driver checks 128 distinct operations per wave of 256 requests and validates
the checksum. It warms up for 20 waves, then measures five samples of 200 waves.
Each printed sample is elapsed nanoseconds divided by submitted requests.
The DerpL loop drives the coordinator directly. The Effect loop includes
`Effect.all`, request allocation and fiber scheduling. Both exclude network,
storage and provider time.

On a Core i7-13700K, DerpL 0.26.0 release measured a median of 346 ns per ticket
with table scans and 11.2 ns with the indexed coordinator. The Effect 4.2.1
loop on Node 26.13.0 measured 2,439 ns per request in the latter run. These
figures describe this in-memory workload on one core.

## Local streaming measurement

Build the release client and run both checks with the consumer checkouts nearby.

```sh
bin/derp build bench/ai_stream --release -o target/ai-stream-bench
bun bench/ai_stream/integration.ts ../LocalChat ../ToolCallBench
bun bench/ai_stream/run.ts ../LocalChat
```

The integration test imports LocalChat's generation provider and ToolCallBench's
trial runner. It checks a streamed skill with a file and a buffered tool call
against local responses. The timing driver measures a separate request through
the OpenAI adapter installed in LocalChat and through DerpL's OpenAI provider.
It serves the same 16,835-byte SSE response with 128 deltas on loopback.
Each client makes 10 warmup requests and 100 measured requests. Each checks
512 bytes of output and 128 reported tokens. Timing includes HTTP, provider
encoding and parsing. The server sends the whole response immediately, so
these results exclude model generation, remote latency and token pacing.

On a Core i7-13700K with Bun 1.4.5, Effect and its OpenAI adapter at 4.2.1,
and DerpL 0.26.0 release, the observed latencies in microseconds were

| Client | First delta p50 | First delta p99 | Completion p50 | Completion p99 |
| --- | ---: | ---: | ---: | ---: |
| Effect | 335.8 | 654.2 | 846.2 | 2762.0 |
| DerpL | 14.6 | 66.1 | 49.9 | 116.7 |
| Effect with plan | 339.8 | 599.6 | 873.7 | 3332.0 |
| DerpL with plan | 14.1 | 68.5 | 49.4 | 103.4 |
| Effect with one retry | 1689.3 | 3094.3 | 2260.0 | 4094.7 |
| DerpL with one retry | 1106.8 | 1230.9 | 1147.2 | 1267.6 |

Both plans cover stream consumption, use one provider and allow two attempts.
The first planned pair succeeds on attempt one. For the retry pair, HTTP 200
carries an SSE overload error before any text. The Effect client promotes the
error part to stream failure as LocalChat does. Both clients wait 1 ms before
trying again. The server verifies 220 requests per retry client, including
warmup. The time to first delta includes the unsuccessful exchange and delay.
Scheduling noise and the small sample limit comparisons between the successful
paths, particularly at p99.
