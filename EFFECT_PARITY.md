# Effect reference and behavioural coverage

An API entry identifies an exported name or member. Its review status applies to
the behaviour described by its claim. A comparison runs specific scenarios and
may serve many claims. Neither count measures how many upstream tests have
been ported.

The [upstream mappings](tests/effect/upstream) record original test declarations
by file and line in [Effect 4.2.1](https://github.com/Effect-TS/effect/tree/97bb35b0d030a3423dd7ddb3517adfe7a1e4592b/packages).
Each mapping names a local test and the assertions it covers, or records a gap.
`ported` means the mapped scenario has a native equivalent. `partial` records a
remaining difference in the assertion or setup. `open` means no equivalent test
has been established. A test inside a loop or parameter table has one source
declaration and may generate several Vitest cases. Shared suites use their
definition files. The report covers selected files only. It checks references
and does not run either suite.

The final source inventory for the agreed scope described below
covers **6,190 API names** in 172 modules and 1,565 review groups. All
**4,489 direct test declarations** in 162 selected files have a ported
scenario. No declaration is partial, open or unmapped. The inventory lists
587 executable comparisons. They were exercised in stages as the relevant
paths changed. The final metadata check validated the mappings and evidence
links without rerunning the suites.

The [PostgreSQL comparison](libs/sql/tests/pg_verified.mjs) covers both
`pg_dump` commands for each policy. An explicit `PgTls.RequireUnverified`
matches Effect's `rejectUnauthorized: false` by requiring encrypted
transport without server authentication. The test compares the actual
command options and executes the dumps against a private loopback server.

The [review log](tests/effect/coverage) groups declarations by topic and observable behaviour.
[The inventory tool](tools/effect_coverage.mjs) expands the groups against the
TypeScript source, with one entry per module and exported name or member. It
writes source hashes, line numbers, the review log, outstanding work and the
checks run in this invocation to `target/effect-coverage.json`. The output is
local and reproducible. Run these commands from the repository root with Node 22.13 or newer (including `node:sqlite`),
npm and the built DerpL compiler.

```sh
npm install --prefix target/effect-reference --ignore-scripts --legacy-peer-deps \
  typescript@5.9.3 effect@4.2.1 @effect/ai-openai@4.2.1 \
  @effect/sql-sqlite-node@4.2.1 @effect/sql-pg@4.2.1 \
  @effect/ai-anthropic@4.2.1 @effect/ai-google@0.16.0
npm install --prefix target/effect-ws-reference --ignore-scripts --save-exact ws@8.21.2
npm install --prefix target/effect-google-reference --ignore-scripts --save-exact \
  effect@3.22.6 @effect/ai@0.37.0 @effect/platform@0.97.2 @effect/ai-google@0.16.0
node tools/effect_coverage.mjs target/effect-reference/node_modules --verify
```

To check the upstream mappings after installing the reference dependencies,
check out the source tag once. The published package omits the tests.

```sh
git clone --depth=1 --branch effect@4.2.1 https://github.com/Effect-TS/effect.git target/effect-source-4.2.1
node tools/effect_upstream.mjs
```

[The checker](tools/effect_upstream.mjs) reads the pinned Git objects and
writes the original titles, source links and outstanding cases to
`target/effect-upstream.json`. Duplicate mappings, missing anchors and uncovered
direct test declarations in a selected file fail the check. The separate
`unreviewedFiles` and `unreviewed` arrays list matching files and their direct
test declarations outside that selection. `helperFiles` lists matching files
with no direct declarations. For example, the persistence drivers invoke
shared suites whose assertions are mapped at the declaration site.
Discovery uses selected module names,
related test suites and drivers at the pinned revision. It cannot count generated
runtime cases or the separate Google 0.16 release. For example,
[semaphore scenarios](tests/effect/upstream/permits.json) cover interruption
on either side of admission and draining 10,000 scheduled requests. Run their
DerpL counterparts with `node tests/effect/permits.mjs target/effect-reference/node_modules --miri`.
[Transactional permits](tests/effect/upstream/tx-semaphore.json) include
invalid counts, defect classification and cleanup. To reproduce the three
reference suites in isolation, use the unmodified files from the same tag.

```sh
npm install --prefix target/effect-upstream-tests --ignore-scripts --save-exact vitest@5.1.2 @effect/vitest@4.2.1 effect@4.2.1
cp target/effect-source-4.2.1/packages/effect/test/{PartitionedSemaphore,Semaphore,TxSemaphore}.test.ts target/effect-upstream-tests/
(cd target/effect-upstream-tests && node_modules/.bin/vitest run PartitionedSemaphore.test.ts Semaphore.test.ts TxSemaphore.test.ts)
```

Without `--verify` or `--strict`, `tools/effect_coverage.mjs` only rebuilds the inventory and
checks evidence references. `--verify` dispatches each registered comparison
once, including explicitly reviewed scripts linked by evidence. Removing the
last evidence link to a registered supplemental comparison fails the inventory check. Add
`--miri` to select the interpreter where supported. Drivers with a fixed
backend retain it. The [SQLite service](tests/effect/sqlite_service.mjs)
and [PostgreSQL connection](tests/effect/pg_connection.mjs) use native calls.
The [statement](tests/effect/sql_interrupt.mjs) and [lease](tests/effect/sql_scope_interrupt.mjs)
interruption comparisons also use native execution. Miri cannot run a second
guest thread while a synchronous SQLite callback is in progress. With
`--miri`, these two drivers run their filtered native cases without ASan.
The default keeps sanitizer instrumentation. SQL and workflow fixtures
use named filters under Miri so their reference data applies only to the
intended cases.

The [Stream zip and partition comparison](tests/effect/stream_zip_partition.mjs)
always uses a focused native sanitizer build. Only the next input element
is readable at each zip step. The same process opens and closes 100
partition scopes, beyond the interpreter's thread identity limit.

Run the native PostgreSQL [session tests](tests/effect/pg_sessions.mjs)
and [service tests](tests/effect/pg_services.mjs) separately. Each script
starts a private database. The service tests also delay CancelRequest
delivery to check that a replacement session survives.

```sh
node tests/effect/pg_sessions.mjs
node tests/effect/pg_services.mjs
```

Database comparisons require the PostgreSQL utilities, libpq, SQLite and
OpenSSL. The Redis scenarios start a private loopback server and require
both server and CLI from Redis or Valkey. The [launcher](tests/effect/redis.mjs)
checks PATH before the local Valkey tools in
`target/effects-check/persistence-next/redis/usr/bin`.

Effect, both SQL adapters, the OpenAI adapter and the Anthropic adapter use 4.2.1. Google 0.16.0
has an Effect 3 peer dependency. It supplies a separate reference for provider
behaviour. Do not load it as an Effect 4 runtime plugin. The tool reads the
selected packages' source files directly. The selection covers service and
runtime APIs, transactional data structures, SQL, persistent jobs, observability,
workflows, typed HTTP, RPC and AI. The agreed scope excludes distributed
Entity and Cluster, Kubernetes, cloud workload identity, Swagger UI and Scalar.
Typed OpenAPI schemas and ordinary API key authentication remain in scope.
Generated provider endpoints, the standalone MCP protocol and AG-UI are
outside the current inventory. [OpenAI hosted MCP tools](libs/ai/docs/hosted-tools.md)
include proposals, approval replies and stored references. Full replay
rejects inline MCP calls and proposals before transmission. Servers accepting
those output items as input can opt into `OpenAiHistory.FullWithMcp`.
The source selection and member
extraction need review when the scope or reference version changes.

The [text](tests/effect/upstream/rpc-json.json) and
[binary](tests/effect/upstream/rpc-binary.json) mappings cover the 49
direct test declarations in `rpc/RpcSerialization.test.ts`. The
[HTTP comparison](tests/effect/rpc_binary_http.mjs) exercises both
SchemaBinary modes and custom JSON representation against Effect.
It checks typed errors, stream chunks and connection defects across
fragmented HTTP reads. Run it with
`node tests/effect/rpc_binary_http.mjs --miri`.

## Finding the evidence

The review files below connect individual Effect declarations to DerpL code,
fixtures and executable comparisons. The right column links to selected
failure and lifetime cases in each area.

| Area | Declaration review | Observable behaviour |
| --- | --- | --- |
| Effect, Layer, Scope and Cause | [Effect](tests/effect/coverage/effect.json), [resources](tests/effect/coverage/resources.json), [errors](tests/effect/coverage/errors.json) | [Release after acquisition](tests/effect/layer_release.mjs), [mixed causes](tests/effect/cause_details.mjs) |
| Stream, Channel and Sink | [Streams](tests/effect/coverage/stream.json), [channels](tests/effect/coverage/channel.json), [sinks](tests/effect/coverage/sink.json) | [Blocked producer and early consumer exit](tests/effect/stream_buffer_sink.mjs) |
| Fibers, reactor and deadlines | [Fibers](tests/effect/coverage/fibers.json), [runtime](tests/effect/coverage/runtime-names.json) | [Readiness on cancellation](tests/effect/fiber_reactor.mjs), [parent interruption during cleanup](tests/effect/fiber_race.mjs) |
| Deferred, Semaphore and PubSub | [Coordination](tests/effect/coverage/concurrency.json) | [Deferred completion](tests/effect/deferred_resume.mjs), [permits](tests/effect/permits.mjs), [subscribers](tests/effect/pubsub_readers.mjs) |
| RequestResolver and caches | [Requests and cache entries](tests/effect/coverage/requests.json) | [Singleflight](tests/effect/request_resolver.mjs), [overlapping batches](tests/effect/resolver_windows.mjs), [invalidation](tests/effect/cache_retirement.mjs) |
| Retry and fallback | [Schedules and plans](tests/effect/coverage/resilience.json) | [Captured services across attempts](tests/effect/plan_lifetime.mjs), [circuit transitions](tests/effect/memory_circuit.mjs) |
| Telemetry and OTLP | [Telemetry](tests/effect/coverage/telemetry.json) | [Finalizer context](tests/effect/tracer_finalizers.mjs), [exporter shutdown](tests/effect/telemetry_owned.mjs) |
| AI SDK and adapters | [Models](tests/effect/coverage/ai.json), [conversation](tests/effect/coverage/ai-conversations.json), [providers](tests/effect/coverage/providers.json) | [Agent approvals](tests/effect/ai_decision_commit.mjs), [structured replies](tests/effect/ai_object_tools.mjs), [embedding cancellation](tests/effect/embedding_dispatch.mjs), [consumer workload](#local-streaming-measurement) |
| SQL | [Statements and transactions](tests/effect/coverage/sql.json), [PostgreSQL](tests/effect/coverage/pg-client.json), [SQLite](tests/effect/coverage/sqlite-client.json) | [Retired bindings](libs/sql/tests/pg_bindings.mjs), [reservation ownership](tests/effect/sql_reservation.mjs) |
| Persistent queues and outbox | [Persistence](tests/effect/coverage/persistence.json) | [Lease takeover](tests/effect/queue_dispatch_lease.mjs), [producer restart](libs/persistence/tests/outbox.mjs) |
| Workflow | [Durable execution](tests/effect/coverage/workflow.json) | [SQL restart](libs/workflow/tests/sql_restart.mjs), [winner replay](libs/workflow/tests/race_restart.mjs) |
| HttpApi and RPC | [Endpoints](tests/effect/coverage/http-api.json), [RPC](tests/effect/coverage/rpc.json) | [Request scopes](tests/effect/http_request_scopes.mjs), [duplex recovery](tests/effect/rpc_duplex.mjs), [binary routing](tests/effect/rpc_binary_routing.mjs) |
| STM | [Transactions](tests/effect/coverage/stm.json) | [Retry and survivor wakeup](tests/effect/stm_contention.mjs) |

## Reading the review log

* An absent entry in the review log is open. Types, symbols, classes, overloads
  and inline service members are included. Exported namespaces contribute
  nested types and named members. Provider augmentations belong to their
  declaring files and include the target module name. Overload locations
  stay with their owning declaration. One behaviour can span many entries.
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
  runs the memory store. Separate [storage](tests/effect/kv_services.mjs)
  and [queue](tests/effect/queue_dispatch_lease.mjs) comparisons run against
  a local Valkey server. [Workflow dispatch](tests/effect/workflow_stored_dispatch.mjs)
  exercises takeover on PostgreSQL. In both queue paths DerpL declines
  stale work even when the reference invokes the old handler.
  The resolver comparisons cover duplicate requests, grouping, partial
  results, stale refreshes and typed failures. [Concurrent tags](tests/effect/request_resolver.mjs)
  require one client to receive a failure before another tag can finish.
  Both implementations let dispatched groups finish after their callers leave.
  [Dynamic delays](tests/effect/resolver_delay.mjs) cover independent groups,
  cutoff interruption and cancellation on withdrawal.
  [Batch races](tests/effect/resolver_batch_race.mjs) compare replies from
  opposite arms, duplicate completion, loser cleanup and two resolver errors.
  [Ordered producers](tests/effect/resolver_values.mjs) compare duplicates,
  missing and surplus results, prior completion and a failure after two replies.
  Tagged batches also test interruption of an unfinished sibling on overflow.
  [Embedding dispatch](tests/effect/embedding_dispatch.mjs) compares grouped
  requests, positional duplicates, resolver links, custom vectors and 18
  schema cases. Eight HTTP requests per SDK check nested settings,
  dimensions, direct batches, client reuse across provisions, model overrides,
  independent widths, base64 rejection and response count failures.
  [Independent fiber waits](tests/effect/fiber.mjs) compare interruption of a
  parked observer, first failure with a live sibling, registration order for
  completed failures and duplicate pending handles. The native fixture checks
  descriptor counts after timeout, interruption, failure and success.
  The RPC scenario runs Effect clients against DerpL servers
  and DerpL clients against Effect servers over HTTP and
  [TCP](tests/effect/rpc_messages.mjs). The [SQL comparison](tests/effect/sql_statement.mjs)
  checks compiled fragments and bound parameters with SQLite and PostgreSQL.
  [Transactions](tests/effect/sql_active.mjs) check result ownership through
  savepoint release and rollback. [Migrations](tests/effect/sql_migrator.mjs)
  compare history insertion, conflicting writers, scoped logs and spans,
  and post-commit export. A 1,500-byte name and an owned application error
  survive rollback of both the program write and the history write. The [driver comparison](tests/effect/sql_driver.mjs)
  checks lazy module inspection and a pre-epoch database timestamp.
  [Shared SQL queues](tests/effect/persistence_sql.mjs) exchange jobs and
  recover an Effect acquisition on SQLite and PostgreSQL.
  [SQL values](tests/effect/sql_values.mjs) compare primitive categories,
  segment tags, literal binds, nested errors and prototype keys. The live
  SQLite subtraction checks which parameter each marker addresses.
  [SQL push streams](tests/effect/sql_stream.mjs) check asynchronous batch admission,
  additional rows during pause, early shutdown and failure after buffered delivery.
  [SQL callbacks](tests/effect/sql_callbacks.mjs) compare captured request
  services, live subscriptions and repeated statement stream execution.
  Pinned reads observe both savepoint and outer rollback on one SQLite session.
  [Typed statement batches](tests/effect/sql_statement_batch.mjs) compare
  distinct compilers, rebinding, pre-dispatch failure and measured connection
  acquisition with a controlled clock. The same comparison rejects a stream before
  checkout and checks wait attributes for replay, asynchronous delivery and direct reads. [Nested SQL values](tests/effect/sql_json.mjs)
  compare key order, constructor shadowing and row projections.
  [SQL diagnostics](tests/effect/sql_diagnostic.mjs) check driver classification,
  typed defects, cyclic causes, error codecs and metadata before transaction cleanup.
  [SQL client views](tests/effect/sql_client_views.mjs) compare transaction
  identity across two sources, independent reservations, nested rollback, custom rendering and scoped SQLite integer
  conversion against the Node adapter. A negative fixture checks owner lifetime.
  [Record rendering](tests/effect/sql_rebind.mjs) compares the generated SQL and
  complete bind vector after replacement and recompilation across compilers.
  It includes custom cell markers and single-record updates with output binds.
  [Decisions](tests/effect/decision.mjs) compare requests, refusals, the first
  validation message per question and tool selection with a local OpenAI
  endpoint and a custom image provider. The comparison reuses a captured
  client after its construction scope ends and checks both names, strict
  refusal diagnostics and malformed responses. A settled result and a strict
  failure close separate model spans with the corresponding statuses.
  [Multipart responses](tests/effect/ai_parts.mjs) compare block IDs,
  provider metadata, continuation and replay with OpenAI and Anthropic.
  [Prompt schemas](tests/effect/ai_prompt_schema.mjs) compare part and message
  validation, normalized wire forms, iterables and model output text across 1,122 cases.
  The same network, file and opaque addresses pass through response sources.
  [Image markers](tests/effect/ai_identity.mjs) compare encoded bytes and URL
  serialization. Decision extraction checks matching Unicode and Punycode references.
  [Toolkit snapshots](tests/effect/ai_tool_snapshots.mjs) compare source and
  derived descriptors and execute a retained handler after both inputs close.
  [Dynamic tools](tests/effect/ai_tool_schema.mjs) distinguish omitted and raw
  schemas, preserve classification through typed overrides and dispatch
  the derived handler after transforming the provider schema.
  [Response schemas](tests/effect/ai_response_schema.mjs) compare decoded and
  re-encoded content, streams and their union on 144 inputs, including
  nested provider metadata and forged markers. [Tool projections](tests/effect/ai_response_tools.mjs)
  compare typed input, success and failure codecs with separate reader and
  writer services on 62 inputs.
  [Incremental requests](tests/effect/ai_incremental.mjs) cover prompt identity,
  custom model suffixes and full fallback before the first content event.
  [Prompt exchange](tests/effect/ai_prompt.mjs) imports portable history
  in both directions. [Portable prompts](tests/effect/ai_portable.mjs) compare
  restored message and part settings, empty messages, failure overrides,
  repeated reasoning identifiers, provider conversation state and stored
  references over seven HTTP requests per SDK. [Tool results](tests/effect/ai_tool_results.mjs) cover
  preliminary updates, model output and failure policies.
  [Service codecs](tests/effect/ai_service_codec.mjs) compare raw strict
  rejections and the failed inputs of three result encoders. A local
  record without derived codecs exercises the private diagnostic path.
  [Handler construction](tests/effect/ai_tool_builders.mjs) compares
  builder failure, service selection, reuse, annotations and typed results.
  [Model execution](tests/effect/ai_model_runtime.mjs) compares manual
  argument validation, provider completion and typed object projection.
  [Handler failures](tests/effect/ai_provider_tools.mjs) compare explicit
  and normalized AI error envelopes in both modes.
  [Native provider clients](tests/effect/ai_service_client.mjs) compare
  80 HTTP exchanges per SDK and 48 owned documents, including OpenAI
  request extensions, invalid responses and multipart text normalization.
  [Client middleware](tests/effect/ai_client_middleware.mjs) compares
  scoped transport replacement, retries and response ownership.
  [OpenAI wire schemas](tests/effect/ai_schema.mjs) compare both directions
  across 23 schemas, including embedding requests, rows and responses. [AI telemetry](tests/effect/ai_telemetry.mjs) compares
  request and response attributes across 30 spans, including the 16 standard
  provider names, empty values and custom stop reasons.
  [Approval IDs](tests/effect/ai_approval.mjs) compare custom alphabets, scoped
  overrides and restored conversations across nine HTTP exchanges per SDK.
  [Provider failures](tests/effect/ai_failure.mjs) compare OpenAI and
  Anthropic errors, retry delays, metadata and malformed streams.
  [Realtime transcription](tests/effect/ai_realtime.mjs) compares seven
  verified WSS sessions per client, replay, flush deadlines and failures.
  [Recorded transcription](tests/effect/ai_transcription.mjs) compares
  eight multipart requests per SDK, model identity, layer defaults,
  recording-only rejection and a custom provider with timed segments.
  Audio tests cover independent speaker fields, signed VAD settings,
  per-connection spans and typed source failures during retry waits.
  [Hosted OpenAI tools](tests/effect/ai_hosted.mjs) compare web search,
  code execution and file search requests, results and stored replay.
  [Tool approvals](tests/effect/ai_approval.mjs) exercise conditional and
  unconditional decisions, refusal, missing replies and restored sessions.
  [SQL acquisition](tests/effect/sql_acquisition.mjs) compares per-operation
  checkout, pinned transactions, committed callbacks and materialized results.
  The custom compiler decodes nested records and an enum during both normal
  and untransformed execution.
  [Application resources](tests/effect/sql_transaction_program.mjs) compare
  savepoint scopes, masked release, committed actions, change subscriptions,
  control spans and triple failures. [Acquisition](tests/effect/sql_admission.mjs)
  interrupts four kinds of pending loan and rejects a late write before reuse.
  [Bound statements](tests/effect/sql_client_views.mjs) retain a separate
  source across another client's active transaction and stream failure.
  [SQLite reservations](tests/effect/sql_reservation.mjs) compare repeated
  denied rollback and admission after recovery. [Host values](tests/effect/sql_host_values.mjs)
  compare typed custom rendering, opaque array members, lowered parameters
  and SQLite results. [SQL values](tests/effect/sql_values.mjs) cover global
  delimiter replacement and the second pass over dotted paths.
  [Committed effects](tests/effect/sql_committed.mjs) compare captured tenants,
  logging and fresh queries after release. [Nontransactional migrations](tests/effect/sql_merge_tree.mjs)
  compare a stateful ClickHouse driver protocol across a failed step, restart
  and no-op run, plus file URLs. [Host records](tests/effect/sql_host_records.mjs),
  [nested renderers](tests/effect/sql_host_composition.mjs),
  [transformer sources](tests/effect/sql_transform_sources.mjs) and
  [model spans](tests/effect/sql_model_spans.mjs) exercise compiler replay,
  returned rows, model service selection and trace links.

  [Transaction services](tests/effect/sql_transaction_services.mjs) compare
  simultaneous service bindings, independent reservations, sibling cancellation,
  stale savepoints, committed callbacks and the status of each control span.
  [SQL resolver windows](tests/effect/sql_dispatch.mjs) check structural payload
  equality and hashing separately from dispatch. The same payload can target a
  different client, transaction or savepoint. Automatic dispatch compares
  two idle clients, one shared transaction and two active transactions.
  SQLite also checks loan restoration after a failed second acquisition.
  [SQL schemas and resolvers](tests/effect/sql_schema.mjs) cover effectful
  mappings, per-input diagnostics, grouped keys and transaction identity.
  [SQL cursor tests](tests/effect/sql_cursor.mjs) cover projections, transformations,
  early stop and errors during a later fetch. [Cause projections](tests/effect/cause_projection.mjs)
  compare reason indices, annotation merging, cleanup and interruption.
  [PubSub](tests/effect/pubsub.mjs) checks replay, overflow, waiting readers,
  termination and batch prefixes. The [handoff tests](tests/effect/pubsub_readers.mjs)
  publish immediately after interrupting a middle reader and free capacity immediately
  after interrupting a batch writer. [Custom dispatch](tests/effect/pubsub_custom.mjs)
  checks the surviving FIFO and rejects the withdrawn completion identity before the
  interrupted worker rejoins. [Deferred and Semaphore](tests/effect/permits.mjs)
  compare publication, cancellation before join, resizing, scoped release credit,
  interrupted wait spans, borrowed PubSub storage and subscription widening. [Child workflows](tests/effect/workflow_child.mjs)
  compare nested execution, external observers, clock tokens and interruption.
  [Automatic replay](tests/effect/workflow_automatic.mjs) checks four turns
  with one durable queue delivery and a final result of 42 on SQLite WAL.
  [Workflow races](tests/effect/workflow_race.mjs) exercise durable
  completion and recovery. [Activity barriers](tests/effect/workflow_barrier.mjs)
  check suspension and resumption, ordered results and cancellation of
  losing operations with 65 native workers or four guest workers.
  The [workflow proxy](tests/effect/workflow_proxy.mjs)
  shares execution IDs across HTTP and RPC clients. It compares default
  fatal defects and request-local causes against both RPC server modes.
  [Retry replay](tests/effect/workflow_retry_schedule.mjs) compares 47 events
  across nested attempts, suspension and takeover.
  [Activity encoding](tests/effect/workflow_activity_exit.mjs) covers defect
  election. [Durable cleanup](tests/effect/workflow_compound.mjs) closes
  the database between failed releases and checks final reason order.
  [Workflow results](tests/effect/workflow_turns.mjs) compare suspension
  causes, both interruption modes, activity retries and SQLite recovery.
  [Workflow attempts](tests/effect/workflow_attempt.mjs) compare suspension,
  inherited activity causes, scope close failures and external interruption.
  [Registered services](tests/effect/workflow_registry.mjs) reuse a captured
  activity registry through replay and compare encoded results.
  [Cleanup recovery](tests/effect/workflow_cleanup.mjs) exercises handler registration,
  paused failures and compensation across process boundaries. The native
  worker relies on [borrowed mutex identity](tests/pass/dyn_borrow.derp).
  [Registered security](tests/effect/registered_security.mjs) compares
  generated OpenAPI scheme definitions and ordered alternatives inherited
  from multiple middleware layers. [HTTP services](tests/effect/http_services.mjs)
  uses distinct declarations for the client and server with a common key.
  [JSON-RPC](tests/effect/json_rpc.mjs) compares strict and extended frames
  and overlapping batches, custom media types, mixed arrays, recovery
  callbacks and UTF-16 line limits across byte boundaries.
  [Serialization](tests/effect/rpc_serialization.mjs) compares the permissive
  parser, which routes repeated IDs to the latest batch, with the explicit
  Reject and Report policies, which reject duplicate pending IDs.
  [Decoded server dispatch](tests/effect/rpc_server.mjs) compares 67 events
  across startup, request wrapping, streaming, deferred replies and shutdown.
  [Serialized servers](tests/effect/rpc_serialized.mjs) compare 32 replies
  and 11 hook and trace observations, including deferred completion,
  stream acknowledgement, disconnect and shutdown.
  [HTTP RPC](tests/effect/rpc_http_protocol.mjs) checks cancellation within
  batches, concurrent POST failures, targeted errors and native discard.
  [RPC envelopes](tests/effect/rpc_envelopes.mjs) cover mapped payloads,
  peer-bound replies, stream codecs, fractional interrupt IDs, repeated
  reasons and transferred buffers.
  [Custom RPC protocols](tests/effect/rpc_protocol.mjs) compare two peers
  with colliding request IDs, transfers, interruption, disconnects and
  typed JSON conversion.
  [Protocol receivers](tests/effect/rpc_inbox.mjs) compare 14 deliveries,
  including context replay, writes during registration and cancellation.
  [RPC workers](tests/effect/rpc_workers.mjs) compare two worker protocols
  with independently transferred bootstrap buffers, per-request routing,
  streaming acknowledgements, interruption, discard and typed failure.
  Native tests add saturation, deadline, cancellation, retirement and join.
  [Client errors](tests/effect/rpc_errors.mjs) compare all eleven wire
  reasons, nested causes, incomplete HTTP responses and decoder limits.
  [Bound RPC handlers](tests/effect/rpc_handlers.mjs) compare service selection
  on direct and remote calls. [HTTP and RPC codecs](tests/effect/service_codec.mjs)
  compare contextual success and rejection conversions.
  [Streaming HTTP codecs](tests/effect/http_stream_codec.mjs) exercise
  service bindings across uploads, NDJSON and SSE reads, middleware
  failures and all four buffered and streamed request and reply combinations.
  [RPC groups](tests/effect/rpc_group.mjs) compare composition, handler
  selection, direct value and stream access, annotation overlays, middleware order across merges,
  short circuits, streamed service lifetime, typed clients derived from
  registered methods and complete documents. [Local RPC](tests/effect/rpc_local.mjs)
  exercises typed calls, headers and stream cancellation with RpcTest.
  [Middleware](tests/effect/rpc.mjs)
  covers scoped header inheritance, per-call overrides, client rejection, remote failure, chunked sources, stream and
  defect construction, scoped services and cleanup.
  [OpenRPC](tests/effect/openrpc.mjs) compares complete documents including
  group overrides, examples, explicit errors and draft-07 stream metadata.
  Mixed positional records use fixed-length arrays. Explicit descriptor
  deprecation is tested natively because Effect filters this annotation.
  The nested comparison checks recursive components and first-wins error
  codes inferred from required literal messages. Explicit empty overrides
  suppress extraction. [Duplex RPC](tests/effect/rpc_messages.mjs)
  exercises native and JSON-RPC frames with real Effect clients and servers.
  [Stdio](tests/effect/rpc_stdio.mjs) compares the drain protocol, checks
  physical EOF with an outstanding timer, cancellation and mixed batch
  recovery. [Binary RPC](tests/effect/rpc_binary.mjs) exchanges all nine
  envelope variants byte for byte.
  [Binary transports](tests/effect/rpc_binary_socket.mjs) exchange a fragmented
  request with Effect over standard streams and exercise TCP, binary
  WebSockets and Unix worker sockets in DerpL. The [fingerprint comparison](tests/effect/rpc_fingerprint.mjs)
  covers positional payloads with optional fields, tuples and mapped wire
  values. [Typed RPC](tests/effect/rpc_binary_typed.mjs) compares 30 frames
  in evolving and positional modes, including discard acknowledgements,
  mapped values, row references, nonempty record chunks, infallible methods
  and mixed failure causes. [Binary shapes](tests/effect/rpc_binary_shapes.mjs) compare
  49 frames covering fixed-width integers, recursive records, typed chunks,
  grouped literals and unions selected by multiple fields. The reference
  rejects ambiguous plain alternatives and colliding sentinels.
  [Binary server workers](tests/effect/rpc_binary_workers.mjs) compare
  12 replies in each mode using the installed RpcServer and live DerpL
  standard streams. One stream waits for credit while a unary call finishes
  and a second stream is interrupted. The last Ack arrives after Eof.
  [Binary routing](tests/effect/rpc_binary_routing.mjs) checks concurrent
  unary and streaming calls, independent credit and late replies. One reader
  drives the socket. Cancelled IDs must remain unique while replies can arrive.
  [Execution](tests/effect/rpc_execution.mjs) compares permit order, queued
  interrupts, protected handlers, fork, per-client annotations and a stream
  without acknowledgement. [Rejections](tests/effect/rpc_rejections.mjs)
  compare pre-dispatch failures except the schema diagnostic text.
  [WebSocket](tests/effect/rpc_websocket.mjs) connects an Effect client to
  the HTTP server in all four JSON modes and exercises fragmented frames,
  controls and closure. DerpL clients use the same path on loopback.
  [HTTP registry](tests/effect/http_registry.mjs) checks group replacement,
  prefixing, root mounting, annotation precedence, middleware order, typed
  requests and the full OpenAPI document. The registry mounts buffered and
  streaming handlers. [Path templates](tests/effect/http_path_patterns.mjs)
  retain undeclared placeholders for raw routes. Typed paths require a
  field for each segment-leading parameter. Undeclared embedded colons
  remain literal.
  [Typed server services](tests/effect/http_services.mjs) compare two service
  changes, raw and decoded handler registration, rejection and recovery.
  The client uses explicit NotFoundNoContent for the 404 case. Effect's
  bare Void schema accepts other errors too, including a typed 403.
  [HTTP security](tests/effect/http_security.mjs) compares the six tested
  schemes, cookie attributes, admission order and terminal dispatch failure.
  [Protocol upgrades](tests/effect/http_upgrade.mjs) compare OpenAPI, a
  required offer, refusal, typed error, 101 reply and buffered duplex bytes.
  The Node bridge supplies the socket to the Effect route.
  [Client failures](tests/effect/http_client_error.mjs) compare serialized
  error kinds, message reconstruction, status and declared error ownership.
  [Selected groups](tests/effect/http_test_groups.mjs) exercise real client
  and server middleware, defaults and rejected calls to omitted groups.
  Effect reports a defect at the call. DerpL reports the name on scope exit.
  [HTTP schema metadata](tests/effect/http_schema_metadata.mjs) compares
  62 status literals, empty entities, mapped responses, middleware failure
  groups and OpenAPI payload order.
  [HTTP errors](tests/effect/http_errors.mjs) checks 21 direct error replies
  and reporting flags against the response objects returned by Effect.
  [Typed middleware errors](tests/effect/http_middleware_errors.mjs)
  compare five requests and complete OpenAPI responses, including two
  distinct JSON errors at 403, an empty 401 and a mapped validation error.
  [Problem middleware](tests/effect/http_problem_layer.mjs) compares public
  and detailed 400s, ordinary conflicts, redacted 500s and reporting of
  response encoding failures. Typed problem declarations also compare
  status overrides, issue messages, schema wrappers and OpenAPI output.
  DerpL uses a dedicated schema reporter.
  [Schema error middleware](tests/effect/http_transform.mjs) compares
  request and response failures and normal domain exits. [HTTP registry
  calls](tests/effect/http_registry.mjs) compare client layer order, local
  rejection, transformed requests and response inspection. Client services
  are explicitly owned, with one application error type for the stack.
  [Mapped replies](tests/effect/http_mapped.mjs) compare a transformed 422
  response, decoding rejection, reflected wire fields and OpenAPI. The
  mapping owns both inputs. A concrete response can use a separate domain
  type even inside a status-dispatched union.
  [OpenAPI annotations](tests/effect/openapi_annotations.mjs) compare three
  documents with tag, operation and root overrides, parameter descriptions,
  path items, schema metadata filtering, inlining and component name
  collisions. The comparison counts both uses of a response before replacing
  one of them, reads a renamed reference in the operation callback and
  checks the final ID in the document callback. [Registry calls](tests/effect/http_registry.mjs) keep their
  original names after the published operation ID changes.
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
  [Saved chat sessions](tests/effect/ai_chat.mjs) compare file and memory histories
  after validation failure and an interrupted stream. [Workflow activities](tests/effect/workflow_activity.mjs)
  compare parked attempts, retries, deferred publication and suspension on
  failure. [Stream transformations](tests/effect/stream_windows.mjs) cover
  overlapping windows, grouping, neighbours, pagination and sink leftovers.
  [Effect composition](tests/effect/effect_composition.mjs) compares mixed
  causes, conditional execution, validation and ordered traversal.
  [Parallel traversal](tests/effect/effect_traversal.mjs) and
  [exclusive results](tests/effect/owned_traversal.mjs) compare completion
  order, partition, validation, typed release failures and cancellation.
  The native cases also count releases of non-shareable buffers and events
  before slot reuse and after interrupted batches.
  [Unbounded traversal](tests/effect/unbounded_traversal.mjs) compares
  a seven-way barrier, replication, result order, interrupted siblings and
  cleanup defects. The blocking driver can require a native thread per
  input. Its static cause can overflow when many finalizers fail together.
  [Named jobs](tests/effect/record_traversal.mjs) compare heterogeneous
  records, typed exit observation, successful prefixes, discard, late job
  suppression and cleanup failures after cancellation. DerpL requires an
  explicit output type and a shared error type across the record.
  [Tool concurrency](tests/effect/ai_concurrency.mjs) compares default
  admission and approval replay at a barrier with 65 native handlers or
  eight guest workers. [Resumed approvals](tests/effect/ai_decision_commit.mjs)
  cover visitor cancellation after the first result and restoration without
  duplicate calls. [Collected turns](tests/effect/ai_collect.mjs)
  compare completion order through persisted OpenAI and Claude requests.
  [Stream piping](tests/effect/stream_pipe.mjs), [reason selection](tests/effect/stream_reason.mjs),
  [joins](tests/effect/stream_join.mjs) and [grouping](tests/effect/stream_groups.mjs)
  cover draining, recovery, competing sources and fanout.
  [Channels](tests/effect/channel.mjs) cover typed terminal values,
  transformation, recovery and fiber races. [Stream timing](tests/effect/stream_time.mjs)
  compares six traces. [Timed aggregation](tests/effect/stream_aggregate.mjs)
  checks previous outputs, schedule completion, failures, elapsed windows
  and count limits. A demand-driven worker preserves a blocked read across
  timer expiry. The writable comparison exercises close, abort, release
  and asynchronous destination failure during an upstream wait. [Persistence](tests/effect/persistence_exit.mjs) covers typed
  outcomes, expiry and cache misses. [Shared lookups](tests/effect/shared_persisted_cache.mjs) cover cancellation of the first reader, durable replay, negative entries, and borrowed values during eviction. [Persisted requests](tests/effect/persisted_resolver.mjs)
  compare batch codec services, per-request loader contexts and delivery
  before encoding. Two processes refresh the same stale SQLite row in
  reverse admission order. Repeated loader replies replace the pending value.
  [Rate configuration](tests/effect/rate_precision.mjs) and
  [probe leases](tests/effect/circuit_redis.mjs) compare computed options
  on Valkey. [Guard execution](tests/effect/persistence_guards.mjs)
  covers admission, rate control and circuit transitions on SQLite and PostgreSQL.
  [Resource pools](tests/effect/pool.mjs) compare lease sharing, invalidation
  and finalization. [Pool strategies](tests/effect/pool_strategy.mjs) exercise
  failed warmup, delivery to a waiting borrower and replacement. The SQL tests
  check pooled SQLite and PostgreSQL use. [SQLite reservations](tests/effect/sqlite_service.mjs)
  compare linked handles across two databases, exclusion during backup and
  extension loading, and recovery after a failed savepoint rollback. The
  native fixture rejects an expired reservation even on the same connection.
  [Interrupted persisted requests](tests/effect/persisted_interruption.mjs)
  compare refresh visibility on separate SQLite connections.
  [Transaction metadata](tests/effect/stm_metadata.mjs) compares conflict
  and retry, version changes, journal order and atomic cancellation.
  [STM collections](tests/effect/stm_collections.mjs) check transaction
  rollback, wakeups, map and set projections and stable priority order.
  [Transactional cells](tests/effect/stm_cells.mjs) compare raw writes,
  independent change cursors, shutdown rollback and restoring saved state.
  [Hash set snapshots](tests/effect/stm_set_snapshot.mjs) compare custom
  equality, collisions and independent copies across a rollback.
  [Managed pools](tests/effect/pool_managed.mjs) compare parallel acquisition
  rounds under changing demand. [Typed layer composition](tests/effect/layer_inference.mjs)
  checks fresh memo tables, parent lookups and projected services.
  [Layer contexts](tests/effect/layer_context.mjs) compare dynamic service
  selection, typed failure recovery and finalizer order.
  [Service environments](tests/effect/context_environment.mjs) exercise
  acquisition and scoped restoration. [Layer launch](tests/effect/layer_launch.mjs)
  checks interruption and span lifetime. [Reference-counted resources](tests/effect/rc_map.mjs)
  compare shared leases, invalidation and admission at capacity. DerpL holds
  each lease for the callback and uses a joined pool for lookups. The comparison
  covers service precedence and acquisition cleanup after failure.
  [Scope closure](tests/effect/scope_tree.mjs) compares parallel progress,
  compound finalizer failures and cleanup of owned results.
  [Layer stores](tests/effect/layer_store.mjs) compare shared dependencies,
  independent refresh while a generation is borrowed, failed builds and
  scheduled reload. Construction within one store is serialized.
  [Scoped services](tests/effect/layer_services.mjs) compare record and selector
  preloading, concurrent provider acquisition and release, rollback, cleanup
  defects, first-borrower context and nested overrides.
  A map can reuse a borrowed recipe after key invalidation. Refreshing a
  reference creates a separate generation. Both release entries before providers.
  [Retained stream attempts](tests/effect/stream_exit.mjs) compare schedule
  state, cancellation and scoped release across retries.
  [Stream I/O](tests/effect/sink_io.mjs) compares queue and subscription
  delivery, terminal causes and writable cleanup. [Tracing](tests/effect/tracer.mjs)
  checks context, sampling and status. [Span lifetimes](tests/effect/trace_scopes.mjs)
  compare manual and scoped completion, parent restoration, inherited links,
  annotation precedence and disabled timing. DerpL stores bounded metadata
  and bounded exit payloads. Manual completion requires the original tracer binding.
  [Telemetry hooks](tests/effect/telemetry_hooks.mjs) compare sampling
  decisions at all eight levels, ordered runtime failures, empty causes
  and gauge representation changes.
  [Trace export](tests/effect/otlp_trace_context.mjs) checks custom span construction,
  inherited settings, failure stacks and protobuf replay.
  [Exit tracking](tests/effect/effect_tracking.mjs) compares counters and
  reporting on mixed causes. Reporter callbacks have no automatic JS
  object identity deduplication. [OTLP](tests/effect/telemetry.mjs)
  compares cumulative metrics and trace and log delivery over HTTP.
  [Scoped delivery](tests/effect/otlp_dispatch.mjs) covers first-record timers,
  full batches, overflow and terminal failures.
  [Batch delivery](tests/effect/otlp_batches.mjs) gates two signals on one
  collector, checks 429 retry bytes and compares snapshots and scoped removal.

  [Scheduled metric snapshots](tests/effect/metric_schedule.mjs) compare delta sequences across manual and timed flushes, failed and successful scopes, a caller registry override and a disabled configuration.
  [Resource options](tests/effect/otlp_resource.mjs) compare typed values and
  configuration precedence. [Protobuf](tests/effect/otlp_protobuf.mjs) compares
  retained batches against Effect's binary codec after HTTP 503. It aligns
  the new metrics timestamp from the second flush before comparing bytes.
  [OTEL configuration](tests/effect/otlp_config.mjs) compares exporter
  selection, header decoding and gzip. [Proxy](tests/effect/otlp_proxy.mjs)
  checks eight HTTP cases and outbound requests on a shared collector.
  [Retained sinks](tests/effect/sink_plan.mjs) compare repeated runs,
  service shadowing, a shared resource scope, dependent demand, suffix
  ordering and recovery at the next input chunk.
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
  [Resource composition](tests/effect/resource_composition.mjs) checks
  nested memo lifetimes, scoped service sampling and expiration during resize.
  [Cached effects](tests/effect/cached_effect.mjs) compare exit policies,
  invalidation during a load, first-caller service capture, scheduler
  inheritance and last-observer abandonment. The source
  runs on a pair of dedicated workers. A second invalidation can queue
  until a worker is free. Visitors pin linear results across invalidation.
  [SharedCache](tests/effect/cache_scope.mjs) compares concurrent lookup,
  cancellation, refresh, failed loads and finalizers for evicted resources.
  The layer scenario compares resource creation, graph sharing and exit order
  across nested scopes. [Refreshable resources](tests/effect/scoped_resource.mjs)
  compare synchronized backing edits, independent acquisition, retained failed generations, interrupted
  refresh, policy decisions and finalizer failure. Concurrent streams compare
  ordering, failure and halt policies. The OTLP test inspects requests from
  both exporters at one local collector, including a retry after HTTP 429.
  [Persistence workers](tests/database/recovery.derp) compete across
  processes and recover after death during publication or acknowledgement.
  The workflow process test in `bin/derp test --exact database:check` kills a live
  worker, checks its replacement and interrupts a second active worker. In
  the immediate interruption fixture the reference memory engine invokes
  the same compensation twice. DerpL journals one acknowledged named action.
  The comparison checks the original trace and the idempotent result.
  The deferred scenario also resolves before submission, checks the first
  outcome on replay and separates activity attempts from deferred names.
  The SQL process test kills a writer before commit and checks delivery by
  a competing process. Sink checks include chunk suffixes, delimiters,
  input mapping, recovery on the next chunk and propagation of source errors.
  [Model span transformations](tests/effect/ai_span_transform.mjs) compare
  invocation overrides and response prefixes on failure and early termination.
  The planned stream fixture checks span closure across nine provider attempts.
  Planned pull streams and AI compare attempt traces before and after the
  first element, provider fallback and downstream errors. Pull tests also
  compare early success, a silent retry, the difference between resetting
  and continuous schedules, and layer finalization relative to attempt
  events. The AI fixture retries invalid structured output on request.
  The [structured tool comparison](tests/effect/ai_object_tools.mjs) checks
  standalone and stored turns against OpenAI and Claude. It compares
  resolutions, decisions, rollback, projection after token limits, and
  the tool declarations and beta headers under Claude format overrides.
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
  at the attempt limit. [Retained schedules](tests/effect/plan_lifetime.mjs)
  compare both paths after the capturing handlers return, including
  partial output and cleanup on failure.
  [Retained policy inputs](tests/effect/policy_names.mjs) check schedule
  and predicate requirements across joins. Captured providers must own
  data used after the original handler returns.
  [Transaction journals](tests/effect/effect_journal.mjs) exercise retry,
  publication and request withdrawal. [Resource updates](tests/effect/resource_updates.mjs)
  check named frames, map replacement and execution-plan intersections.
  [Hosted telemetry](tests/effect/telemetry_services.mjs) checks live fiber
  access, cause formatting, boundary rounding and delivery warnings.
  [OTLP proxy](tests/effect/otlp_proxy.mjs) checks request-local body limits.
  [Persistence boundaries](tests/effect/persistence_boundaries.mjs) exercise
  PostgreSQL cancellation, Redis settlement retries and owned exits.
  [Live workflows](tests/effect/workflow_live.mjs) compare interruption,
  activity races and proxy delivery. [OpenAPI and security](tests/effect/openapi_security.mjs)
  check document caching and credential selection. [RPC formats](tests/effect/rpc_formats.mjs)
  check envelope construction, method exits and codec selection.
  [Provider turns](tests/effect/ai_generation_scope.mjs) compare grouped
  calls, tracking and incremental fallback.
  [Computation variants](tests/effect/effect_variants.mjs) check owned record
  extension, ordered evaluation and scoped observers.
  [Resource protocols](tests/effect/resource_protocols.mjs) exercise parallel
  cleanup and generation inspection. [Schedule contracts](tests/effect/schedule_contracts.mjs)
  compare linear drivers, typed refinements and calendar transitions.
  [Execution protocols](tests/effect/effect_protocols.mjs) compare promise replay,
  service-preserving widening, owned fiber errors and interruption of mixed jobs.
  [Effect signatures](tests/effect/effect_kind.mjs) check inferred requirements
  and nested union normalization. [Scheduler admission](tests/effect/effect_dispatch.mjs)
  distinguishes immediate and deferred launches. The same comparison checks
  heterogeneous child exits and a parent that must signal both children before
  it can join either. A member closes its own scope. Rejected forks report
  the parent ID, while late attachment reports the running child's ID.
  [Tracing](tests/effect/effect_tracing.mjs)
  exercises active parents across recorder rotation.
  [Layer views](tests/effect/layer_views.mjs) exercise service narrowing and memo
  inheritance. [Request races](tests/effect/request_races.mjs) check withdrawal,
  late completion, resource closure and memory-backed refresh.
  [Workflow suspension](tests/effect/workflow_boundaries.mjs) checks registration
  transfer and defect recovery. [HTTP properties](tests/effect/http_properties.mjs)
  check conversions, redaction and upgrade ownership.
  [Generation boundaries](tests/effect/ai_generation_edges.mjs) compare dynamic
  schemas, concurrent approvals and audio replay.
  [Tool records](tests/effect/ai_record_contracts.mjs) compare approval rules,
  duplicate decoded keys, YAML merges, prompt issues, UTC normalization,
  argument rendering and wire projections. [Telemetry services](tests/effect/telemetry_services.mjs)
  check lexical installation, retained exits and cooldown warnings.
  [Workflow catalogs](tests/effect/workflow_catalog.mjs) compare 38 events and
  reject mismatched execution witnesses. [HTTP lookup](tests/effect/http_schema_lookup.mjs)
  checks mounted schemas and client requirements. [RPC identity](tests/effect/rpc_service_identity.mjs)
  compares borrowed declarations and linear middleware responses.
  [Tool dispatch](tests/effect/ai_tool_dispatch.mjs) distinguishes strict
  rejections from returned failures. [Portable models](tests/effect/ai_portable_runtime.mjs)
  compare history, cancellation, tokenizer candidates and embedding links.
  [Adapter catalogs](tests/effect/providers.mjs) check 129 model names, 17 Anthropic
  declarations and 32 loopback requests per SDK. [File inputs](tests/effect/ai_file_ids.mjs)
  compare 24 parts at the Responses client boundary across native and portable histories.
  [Metric and diagnostic values](tests/effect/telemetry_values.mjs) compare 26
  metric reports, 26 diagnostic projections and five OTLP records.
  [Layer dispatch](tests/effect/layer_dispatch.mjs) checks alternative providers.
  [Pool hooks](tests/effect/pool_strategy.mjs) and [reference inspection](tests/effect/rc_services.mjs)
  compare visibility during acquisition and retirement.
  [Schedule boundaries](tests/effect/schedule_boundaries.mjs) check typed captures.
  [Workflow policy](tests/effect/workflow_policy.mjs) and [activity state](tests/effect/workflow_activity_state.mjs)
  check retry replay and per-instance lifecycle.
  [Multipart routes](tests/effect/http_form_routes.mjs) exercise streamed and
  buffered alternatives. [Worker RPC](tests/effect/rpc_worker_link.mjs) checks
  client routing, reverse traffic and cancellation. [Middleware identity](tests/effect/rpc_service_identity.mjs)
  distinguishes declarations sharing one service key.
  [RPC transports](tests/effect/rpc_runtime.mjs) exercise scoped packet
  receivers, decoded clients, mounted WebSocket routes and transfer snapshots.
  [Stream service selection](tests/effect/stream_services.mjs) and
  [channel plans](tests/effect/channel_plan.mjs) check typed alternatives,
  independent environments and cleanup. [Deferred callbacks](tests/effect/deferred_resume.mjs)
  cover reentrant completion and withdrawal. [Hosted resolvers](tests/effect/resolver_hosted.mjs)
  and [persisted lookups](tests/effect/resolver_store.mjs) check precheck order,
  scheduler selection and cache interactions.
  [Workflow finalization](tests/effect/workflow_finalizers.mjs) checks suspension,
  interruption and ordered cleanup defects. [Connected RPC](tests/effect/rpc_connected.mjs)
  checks request isolation across TCP connections. [HTTP contract lookup](tests/effect/http_contract_lookup.mjs)
  covers method selection, header transformations and separate rejection types.
  [Provider errors](tests/effect/ai_failure_fidelity.mjs) compare redacted inspection
  and explicit serialization. [Structured output](tests/effect/ai_openai_output.mjs)
  checks OpenAI conversions. [Tool catalogs](tests/effect/ai_tool_catalog.mjs)
  and [dynamic tools](tests/effect/ai_tool_unknown.mjs) exercise typed and JSON dispatch.
  [Typed tools](tests/effect/ai_tool_typed.mjs) check values and failure origins.
  [Decision records](tests/effect/ai_decision_records.mjs) check answer projections.
  [Model boundaries](tests/effect/ai_model_boundaries.mjs) exercise incremental
  fallback. [Generated operations](tests/effect/ai_operations.mjs) cover the
  Anthropic and Google HTTP catalogs. The comparison exercises all 48 tagged
  Anthropic 4xx responses and the five binary streams that return status
  failures. It checks projected bodies and retained headers.
  Provider tests run all three SDKs on loopback and compare
  tool execution, structured results, error responses and usage.
* [Runtime turns](tests/effect/effect_turns.mjs) check queued continuations,
  cache clocks, positional ownership and interruption journals.
  [Telemetry bindings](tests/effect/telemetry_bindings.mjs) and
  [owned exporters](tests/effect/telemetry_owned.mjs) check observer loans
  and shutdown deadlines.
* [Tool choices](tests/effect/ai_tool_choices.mjs), [stream batches](tests/effect/ai_stream_batches.mjs)
  and [output contracts](tests/effect/ai_output_contracts.mjs) compare typed
  preflight, cancellation, approval replay and application transformations.
* [Request slots](tests/effect/http_slots.mjs), [scoped groups](tests/effect/http_scoped_groups.mjs),
  [standalone handlers](tests/effect/http_standalone.mjs) and
  [document options](tests/effect/openapi_options.mjs) compare multipart limits,
  middleware services, stream ownership, schema references and cookie coalescing.

* [Worker restart](tests/effect/rpc_recovery.mjs) and [socket recovery](tests/effect/rpc_duplex.mjs)
  compare interrupted calls and peer replacement. [Policy](tests/effect/rpc_policy.mjs),
  [fingerprints](tests/effect/rpc_fingerprint.mjs) and [results](tests/effect/rpc_results.mjs)
  check decoding, positional payloads and error channels.
* [Typed products](tests/effect/effect_fields.mjs), [map state](tests/effect/rc_map_state.mjs),
  [parent locations](tests/effect/span_capture.mjs),
  [finalizer tracing](tests/effect/tracer_finalizers.mjs) and [shared span exits](tests/effect/tracer_lifetime.mjs)
  compare ownership, release order, frame inheritance and completion across workers.
* [Tool model options](tests/effect/ai_tool_model.mjs) check direct execution,
  approval boundaries, original typed values and client rejection.
  [Timestamps](tests/effect/ai_output_contracts.mjs) include local timezone transitions.
* [HTTP scopes](tests/effect/http_request_scopes.mjs), [path patterns](tests/effect/http_path_patterns.mjs)
  and [product policies](tests/effect/parse_products.mjs) check temporary file
  cleanup, overlapping streams, URL composition and cooperative validation.
  Route constraints and SQL delimiter expressions share UTF-16 matching.
  The router comparison includes lookahead, lookbehind, backreferences and
  capture groups beyond the original 15-group ceiling.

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

Live SQL tests use `bin/derp test --exact database:check`. The process recovery test
creates its own temporary PostgreSQL cluster. [AI streaming](bench/ai_stream),
[queue](bench/persistent_queue), [resolver](bench/resolver) and [STM](bench/stm) benchmarks cover specific
workloads. Their results do not establish end-to-end application performance.

## Integration review on 18 December 2026

The inventory matched 6,190 names in 172 selected source modules. The 555
registered comparisons were checked in stages. Fifteen had just passed on their
affected changes. The integration pass exercised the other 540, including
the native drivers. Of the 473 comparisons in the first group, 20 failed.
Each failing path passed after correction. For the [stream plan](tests/effect/stream_plan.mjs)
only the failing section was repeated. The other 67 comparisons included
adjustments to backend selection and isolated database runs. SQLite and
PostgreSQL interruption were both exercised with native threads.

A separate native AI package build exposed a bad constant expression in a
test. The [tool mode comparison](tests/effect/ai_generation_scope.mjs)
now checks nine static projections and evaluates concrete options at runtime.
The native package and Miri both passed. The compiler rejects runtime calls
in static assertions and folds [static methods on specialized
types](tests/pass/comptime_static_method.derp). The affected HTTP contracts,
SQL statement batches and tagged request constructors were checked again.

This is a record of staged comparisons across compiler and fixture revisions.
A metadata-only run leaves `checksRun` empty. Use `--verify --miri` for a
fresh single invocation. The integration review did not run a repository-wide
test or sanitizer suite.

### Follow-up on observable differences

The first follow-up brought the registry to 560 comparisons. Five new comparisons passed individually for protected channels,
pool failure delivery, transactional handoff, circuit probes and PostgreSQL
tracing. The other changes below extend existing comparisons.

* [Group diagnostics](tests/effect/diagnostics.mjs) report 40 failing
  children as observed. One block covers the entire group. The snapshot
  preserves duplicate positions across unblock and tracker disposal.
  Twelve observers receive parent and child starts in installation order.
  Overlapping branches retain one copy of each observer identity.
  A live set grows past its initial reservation. A 12-reason exit keeps
  its interrupt metadata after 100 subsequent exits evict the original.
  Reusing a suspended exclusion read observes the new history.
  The exclusion check retains a second error with the same message and
  removes matching numeric defects, including NaN. Use a public
  `reportable` field to preserve object identity across typed exits.
  Opaque values without that field share a diagnostic projection.
  [Independent waits](tests/effect/fiber.mjs) cancel two observers of 40
  handles to one worker. The worker remains pending after both cancellations.
  DerpL releases each registration and restores the descriptor count.
* [Worker cancellation](tests/effect/effect_runtime.mjs) compares the abort
  signal supplied to a suspended callback with a nested wait on a duplicated
  runtime token. External cancellation stops both subscribers. Interrupting
  one handle preserves sender 37 and lets its sibling return 19. A masked
  wait finishes its body before reporting interruption. The [reactor](tests/pass/fiber_reactor.derp)
  treats both sources as one slot even after duplication and closure of
  the originals. A third descriptor uses a joined relay. Interrupting
  any one of the three sources runs cleanup once.
* [SQL transaction loans](libs/sql/tests/interruption.derp) check the
  session and caller signals directly. Cancelling either immediately
  before the statement interrupted the query on SQLite and PostgreSQL.
  The same client then returned 18 after rollback.
* [ManagedRuntime](tests/effect/managed_runtime.mjs) builds one failing
  layer with three failing finalizers. Context lookup, a synchronous call,
  a promise, a fork and its callback all retain the defects in order
  `7, 10, 9, 8`. The native release tests also exercise cancellation with
  the sender's stack and annotations. The shutdown fixture compares
  interruption by handle, external signal and host disposal. All three
  callbacks run before the service is released once.
* [PostgreSQL tracing](libs/sql/tests/pg_trace.mjs) compares 28 observations
  under both propagation settings, including cancellation, rollback and
  connection reuse. Statement text includes placeholders by default. Redact
  it explicitly when the SQL contains sensitive literals. A shared recorder
  traces pool attempts independently of statement propagation. The comparison
  checks startup SQLSTATE, background warmup and the successful retry link.
* [Streaming OpenAI errors](tests/effect/ai_incremental.mjs) compare ten
  loopback requests per SDK, including partial text, a failed finish, clean
  EOF, interruption and replay. SSE errors are response parts by default.
  WebSocket errors retain their typed failure channel.
* [Protected upstream failure](tests/effect/channel_upstream.mjs) compares
  lazy ownership transfer and restoration of mixed causes against Effect's
  `pipeToOrFail`. Ordinary `pipeTo` permits sink error mapping. Supply the
  interrupting fiber's identity to `Flow.abort` to preserve it on release.
* [Pool failures](tests/effect/pool_failures.mjs) check that cancellation
  withdraws only the waiting ticket. Errors 31 and 32 reach the next two
  borrowers directly, in order. A third acquisition waits for new demand.
  The keyed case uses one Effect pool per key.
* [Binary RPC](tests/effect/rpc_binary_routing.mjs) checks independent stream
  credit, disconnect and reuse of interrupted IDs after terminal delivery.
  A peer that withholds the exit keeps that ID reserved until disposal.
  [Socket tests](tests/effect/rpc_binary_socket.mjs) use the HTTP package
  entry. Its [middleware contracts](tests/effect/http_contract_lookup.mjs)
  require [nested constant assertions](tests/pass/comptime_nested_assert.derp)
  in specialized functions.
* [Repeated workflow submissions](libs/workflow/tests/sql_restart.mjs)
  retained the first input of 40 through resubmission with 91, 77 and −1.
  PostgreSQL observers received 42 after recovery. The [HTTP and RPC
  proxy](tests/effect/workflow_proxy.mjs) also joins an existing execution
  when its key matches. Unsafe interruption can publish an immediate domain
  failure during memory replay in Effect. SQL revokes the worker lease
  without running that body again. Each engine retains the published outcome.
  In the same comparison, a second execution returns 41 while the first
  is waiting and can then finish with 42. DerpL sets the worker count
  explicitly. The [native dispatch cases](libs/workflow/tests/sql_restart.derp)
  also check PostgreSQL lock contention and immediate recovery of two
  live executions after client exit. Those checks exercise the local
  journal's lease protocol. The timer case observes a real PostgreSQL
  lock wait and verifies that a recovering worker can still lock the
  interrupted step. Conversion and rearming retain the first deadline.
* [Transactional subscribers](tests/effect/stm_handoff.mjs) exercise blocked
  publication, cancellation, rollback, shutdown and reader slot reuse.
  The cases passed in Miri and with native sanitizer instrumentation.
* [Half-open cancellation](tests/effect/resilience_probe.mjs) checks a clock
  rollback, cancellation during retry sleep and a timeout on either side of
  the circuit boundary. In both placements the memory rate limiter retains
  the reservation. The next request waits for 120,000 ms of simulated time.
* [OTLP identifiers](tests/effect/otlp_resource.mjs) compare JSON text and
  protobuf bytes for custom IDs. [Custom tracer delivery](tests/effect/telemetry_services.mjs)
  checks parent restoration and byte-identical replay after HTTP 503.
  [W3C propagation](tests/effect/otlp_trace_context.mjs) still requires
  canonical IDs. Use those IDs for unambiguous protobuf correlation.

## Type identity

[Clock](tests/effect/clock.mjs) compares scoped replacement, nanosecond arithmetic,
zero-delay yielding and interruption. Unix nanoseconds fit a signed 64-bit
value. Runtime deadlines use the system monotonic clock. [Cron](tests/effect/cron.mjs)
checks both directions of traversal, overlap policies and lazy sequences.
Named zones use host TZif data and retain the supplied identifier.

[Effectable](tests/effect/effectable.mjs) compares freshly evaluated computations
and retained user values. Concrete composition supplies the implementation.
[Program entry](tests/effect/run_main.mjs) checks setup, joins, logging and
exit-code policy in 16 lifecycle cases. Process termination belongs to the host.
[Level comparisons](tests/effect/log_level.mjs) cover all 64 ordered pairs and
48 severity emissions. [Runtime settings](tests/effect/ambient.mjs) check
inheritance and restoration of scheduling, logger and tracer references.

[ErrorReporter](tests/effect/error_reporter.mjs) compares 20 deliveries,
including deduplication, ignores and annotations. Registrations retain numeric
identities until disposal. Calling code reuses the captured cause to identify
repeat observations. The reporter binds lexically and stores four attributes.
Automatic runtime reporting uses a common typed error and defect channel.

[Ref and SynchronizedRef](tests/effect/references_state.mjs) compare snapshot
visibility, failure, cancellation and ownership during updates.
[SubscriptionRef](tests/effect/subscription_ref.mjs) checks subscription timing,
duplicate publication, rollback and slow readers. Stored values are copyable
and sendable. The result of an update can be linear. The subscription limit
bounds concurrent readers. Backlog grows with the slowest reader.

[Family checks](tests/effect/effect_families.mjs) compare 77 snapshots across 62 identifiers, including native declarations, value-dependent cases and shadowing of inherited foreign properties. Restricted queues expose one role. [Channel checks](tests/effect/coordination_names.mjs) cover invariant storage, contravariant enqueue and covariant dequeue projections.

[Eager composition](tests/effect/eager.mjs) compares callback timing and
defect election. [Iterator steps](tests/effect/effect_iterator.mjs) compare
the first yield, repeated resumes, built-in identifiers, reference defaults and missing-service defects.
[Typed completion](tests/effect/typed_request.mjs) distinguishes a failed
entry from a defect that reaches all unanswered requests. [Fiber handles](tests/effect/fiber_map.mjs)
wait on the observed child even when a replacement is already running.

## Typed schedules and time zones

[Policy composition](tests/effect/schedule_policy.mjs) compares independent runs, captured initialization errors, mapper timing after a failed step, lazy phase changes and competing delays. DerpL uses nanoseconds and explicit clock, sleep and environment parameters. A projection can map each side’s requirements and errors. [Runtime schedules](tests/effect/schedule_runtime.mjs) exercise tagged outputs, child progress, predicate order, recovery, zero-delay yielding and clock selection. The [zone comparison](tests/effect/schedule_zone.mjs) checks 45 choices against Effect Cron across six named zones, including gaps, folds and dates after the last stored transition. It uses the installed TZif database.

[Retry and repeat options](tests/effect/schedule_options.mjs) compare predicate order, typed failures, metadata, fractional delay rounding and terminal outputs. [Retained plans](tests/effect/execution_plan.mjs) compare two uses after capture and merge, per-attempt acquisition and disposal, a skipped step and a provider acquisition failure. Runtime joins combine service and error alternatives through tagged unions. The typed runner compares provider fallback, predicate order, masking and schedule construction failures.

## HTTP input and request inspection

`tests/effect/http_raw.mjs` sends seven requests through Effect raw handlers and repeats the cases against a DerpL loopback server. A typed 201 reply retains its bytes and headers, a 418 can be consumed without a codec, wrong parameters fail before dispatch and raw input bypasses JSON selection. The DerpL projection explicitly names the non-body record. `tests/effect/http_contracts.mjs` compares declared statuses, payload counts and relative and absolute URL builders with escaped path segments and form query values. The registry merges endpoint and middleware error schemas for buffered routes. [Streaming routes](tests/effect/http_stream_codec.mjs) check independent NDJSON and SSE service records. [URL construction](tests/effect/http_urls.mjs) compares 20 links and targets, including five requests per client over loopback. Hosts use ASCII names or conventional IP addresses. IDNA and nonstandard numeric hosts remain outside the comparison.


`tests/effect/http_redaction.mjs` uses HttpApi annotations, a RedactedFromValue schema, Headers and UrlParams to compare two observer records with loopback traffic. Field metadata and name predicates replace JS schema traversal and regexes. The server verifies the original path, query and headers. DerpL also masks named security bindings and proxy authorization. [Mounted requests](tests/effect/http_properties.mjs) apply additional request-service rules before decoding and retain them in the handler. The comparison covers recursive records inside vector and variant layouts, malformed names, a rejected request and a successful unmodified input. An opaque application transformation must declare its wire keys or mark the enclosing field. The native codec can inspect declared types only.

`tests/effect/http_slots.mjs` compares six policies after nested overrides, exercises first or all errors and extra fields in a nested object, then checks four client replies. [Product parsing](tests/effect/parse_products.mjs) covers cooperative concurrent checks, disabled refinements and owned input snapshots for diagnostics. Blocking checks are unsupported. Unconfigured DerpL body decoding remains strict. Parser settings on projected fields apply at wire conversion and then at validation of the assembled record. This does not reproduce every possible cross-slot error order.

## Metric registry and runtime

[Runtime metric comparison](tests/effect/metric_runtime.mjs) exercises enabled, disabled and custom receivers, failure during finalization, interruption, mapped and constant inputs and registry dumps against Effect 4.2.1. Process totals use exporter labels. A metric region supplies isolated worker totals with inherited attributes and retires its handle on disposal. Automatic runtime layers and dynamic recognition of JS metric objects remain outside this comparison. Dump checks include empty distributions, preselected words and a live summary window.

## Logging

[Batch logging](tests/effect/log_batches.mjs) compares mapped output, periodic delivery while another producer writes, final drainage and exact file bytes for append and truncate modes. The generic callback reports failures. The file adapter ignores write errors.

[Managed logger factories](tests/effect/log_resources.mjs) acquire sinks in order. `ManagedLoggers.scoped` lends the completed set to the body for replacement or merging. Repeated identities dispatch once at their first position. Each factory retains its own owner. Failure rolls back acquired owners, and both normal and failed exits dispose them in reverse acquisition order.

`tests/effect/log_records.mjs` compares timestamps, repeated spans, typed fields, Unicode label separators, causes, JSON, simple text, logfmt and plain and colored terminal output with Effect's Logger. The 87 output lines include a daylight-saving transition and extended UTC years. Default and Pretty headings use host-local time. The tracer case checks multiple messages and a closed span. The exporter fixture in `tests/effect/telemetry.mjs` inspects OTLP severity codes on the wire. `tests/effect/log_batches.mjs` blocks one flush while another message arrives and observes both batches after scope exit. DerpL reports callback failures explicitly. `tests/effect/log_layers.mjs` compares nested replacement, merge, duplicate bindings, acquisition failure and UTC console output. The console and tracer pair needs explicit installation. [Browser console delivery](tests/effect/log_browser.mjs) compares 90 host calls including argument types, CSS styles, nested timing labels and date formatting. General JavaScript object inspection remains outside the typed representation. Log annotations and span events have explicit byte and field limits.

## Stream text and local circuits

[Stream decoding](tests/effect/stream_encodings.mjs) compares all byte values
across the 29 single-byte pages with Effect's streaming decoder, including
strict errors and split inputs. [The generator](tools/single_byte.mjs) records
the supported labels and conversion tables. Seven legacy multibyte encodings
also cover split inputs, shift state and batch pressure. Split malformed GB18030
continuations check the UTF-16 output bound used by Node 26.13.0.

[Local circuit admission](tests/effect/memory_circuit.mjs) advances a shared
logical clock through expiry, stale settlement, probe replacement and rolling
failure windows. The [store guide](libs/persistence/docs/guards.md) describes
ownership, deadlines and the distinction between local probes and leased probes.

## In-memory Queue

[The Queue comparison](tests/effect/queue.mjs) exercises registered waiters,
partial batches, cancellation, zero capacity and termination against the installed
Effect runtime. [Ownership tests](tests/pass/queue_ownership.derp) additionally
exercise deadlines, linear leftovers, cause preservation and sliding disposal.
Direct delivery commits under the queue mutex. The [dispatcher comparison](tests/effect/queue_dispatch.mjs)
interrupts a waiting reader before flushing and a suspended batch writer during
closure. At capacities zero and one, the next reader receives the buffered
value and the cancelled writer keeps the entire unaccepted suffix. Paired
cancellation releases both duplicated descriptors after the waiter returns.

Run `taskset -c 4 node bench/queue/run.mjs` to measure a single producer
filling and draining a 64-item queue on one thread. Each sample includes input
construction and a checked checksum over 4,096 waves of 64 integers. The batch
case reuses a DerpL deque. Medians of five samples after 256 warm-up waves
on a Core i7-13700K, in nanoseconds per offered and consumed value, were

| Implementation | Single operations | Batches of 64 |
| --- | ---: | ---: |
| DerpL 0.26.0 release | 22.13 | 1.40 |
| Effect 4.2.1 on Node 26.13.0 | 150.89 | 19.38 |

Batching amortizes locking and calls. These numbers exclude waiting,
cross-thread scheduling, disk storage and network traffic.

[SQL interruption](tests/effect/sql_scope_interrupt.mjs) exercises leases,
cursors and resolver departures against SQLite and PostgreSQL. A final departure
interrupts a contended session wait. Both implementations finish dispatched
SQL even when all callers have left and the resolver scope remains open.

## Cancellation and lifetime checks

[Fiber races](tests/effect/fiber_race.mjs) interrupt the parent from a losing
child's finalizer. Effect 4.2.1 reports interruption for all three timeout
variants and all four race variants. The winner hook still fires once for a
race. The timeout fallback never starts. The DerpL worker pool and cooperative
reactor check cancellation after joining the losers. Retained handles still
expose their original exits. The two regression cases also passed on native
threads.

[STM contention](tests/effect/stm_contention.mjs) checks stale retry, caught
retry followed by interruption, overlapping subscriptions and survivor wakeup.
[Replayable batches](tests/effect/take_batches.mjs) check three runtime sizes
and partial release after a failed transformation.
[Scoped cache retirement](tests/effect/cache_retirement.mjs) checks two
waiting readers, a replacement and cleanup during a suspended lookup.
Invalidation reports defects 113 and 112 in reverse registration order.
A late registration releases immediately with defect 114. Passive observers
do not keep resources open. Active visitors finish borrowing before release.

[Embedding dispatch](tests/effect/embedding_dispatch.mjs) compares twenty HTTP
requests per SDK, including cancellation during a partial response and a
shared provider failure. [Ordered SQL resolution](libs/sql/tests/pg_bindings.mjs)
checks the same retired transaction paths on PostgreSQL as on SQLite.
Miri runs the cached PostgreSQL queries with asynchronous preparation and
execution, including the first statement on a fresh checkout.
[Queue dispatch](tests/effect/queue_dispatch_pg.mjs) checks cancellation during
rejection and two PostgreSQL layouts after another worker claims a lease.
[Typed queue](tests/effect/queue_dispatch_lease.mjs) and [durable workflow](tests/effect/workflow_stored_dispatch.mjs)
consumers periodically renew during decoding, join the decoder, and synchronously
check ownership again before dispatch. Late refresh can still lose a lease.
A blocking user decoder delays shutdown. The payload must be safe to share
and transfer between workers.

[Durable race recovery](libs/workflow/tests/race_restart.mjs) replays the
recorded winners on PostgreSQL without registering losing handlers. Both
runtimes compensate once. Effect returns Suspended on orphan redelivery.
DerpL keeps the losing attempt unclaimed. Retired DerpL scopes receive
`Abandoned` where Effect reports unit success.

## Resolver measurement

[Resolver windows](tests/effect/resolver_windows.mjs) compare concurrent
dispatch, context overlays, coalescing, late completion and LRU ordering.
DerpL enforces capacity at admission. Effect trims after execution.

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
taskset -c 4,6,8,10 bun bench/ai_stream/integration.ts ../LocalChat ../ToolCallBench
taskset -c 4,6,8,10 bun bench/ai_stream/run.ts ../LocalChat
```

On a Core i7-13700K with Bun 1.4.5, Effect 4.2.1 and a DerpL release build,
the local integration fixture measured these complete turns in microseconds
after 10 warmups and 100 measured iterations. They include tool execution
and loopback HTTP. They exclude model inference. The clients encode slightly
different request bodies. On the first turn LocalChat sent 4,822 bytes and
DerpL sent 4,890. ToolCallBench sent 5,421 bytes and DerpL sent 5,607.
The run used LocalChat `46cab5f` and ToolCallBench `356e34b`, with all
processes on logical CPUs 4, 6, 8 and 10.

| Consumer path | Requests per turn | Consumer p50 | Consumer p99 | DerpL Agent p50 | DerpL Agent p99 |
| --- | ---: | ---: | ---: | ---: | ---: |
| LocalChat GenerationProvider | 3 | 895.3 | 2733.1 | 72.4 | 97.3 |
| ToolCallBench runTrial | 2 | 494.3 | 1006.4 | 57.6 | 69.0 |

All 1,100 requests passed validation. DerpL took a median 39.8 µs between
the first and last streaming requests and 21.0 µs between buffered requests.
The [baseline](libs/ai/docs/comparisons.md) used the same CPU affinity and
consumer revisions. An earlier run under concurrent load recorded a streaming
p99 of 174.1 µs. With 100 samples per path, tail latency is sensitive to individual delays.

After the compiler and streaming changes, the same integration workload
passed all 1,100 requests. The LocalChat and DerpL medians were 778.5 and
103.8 µs. The ToolCallBench and DerpL medians were 519.4 and 58.0 µs.
To investigate the higher streaming median, a paired run kept the same
fixture and request checks, pinned the DerpL client to CPU 6 and kept the
server on CPUs 4, 8 and 10. Running the previous build, the updated build
twice and then the previous build gave medians of 76.7, 75.8, 75.6 and
76.2 µs respectively. User-space instructions per client process ranged
from 51.54 to 51.65 million. The paired run did not reproduce a sustained
increase in median latency.

After the SSE error change, the rebuilt release passed all 1,100 requests
on the same cores. Streaming completion p50 and p99 were 856.5 and 3,575.2 µs
for LocalChat and 74.7 and 142.9 µs for DerpL. Buffered completion p50 and p99
were 540.0 and 1,124.1 µs for ToolCallBench and 68.7 and 182.4 µs for DerpL.

With paired cancellation, the rebuilt release again passed the 1,100
loopback requests. On the same cores, streaming completion p50 and p99 were
756.5 and 2,443.6 µs for LocalChat and 77.9 and 124.9 µs for DerpL. Buffered
completion p50 and p99 were 486.8 and 994.5 µs for ToolCallBench and 58.2 and
83.3 µs for DerpL. One sample does not isolate a latency change.

A separate Linux process measurement held 32 [programs](tests/pass/effect_runtime.derp)
at the `Action.Token` gate with one shared external event. Each worker
duplicated its runtime token before signalling entry. With all gates open
and cancellation still pending, counts from `/proc/PID/task` and
`/proc/PID/fd` fell from 65 threads and 292 descriptors to 33 and 228.
The same release workload ran on cores 4, 6, 8 and 10 of the i7-13700K.
Every worker observed cancellation and finalized once. Effect 4.2.1 on
Node 26.13.0 used seven threads and 22 descriptors before and during the
equivalent 32 suspended callbacks on one AbortSignal. DerpL still uses
one thread per standalone worker.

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
| Effect | 364.0 | 1366.0 | 877.8 | 3390.3 |
| DerpL | 14.8 | 51.4 | 64.1 | 100.2 |
| Effect with plan | 371.1 | 953.7 | 914.2 | 3135.9 |
| DerpL with plan | 14.2 | 68.3 | 64.1 | 118.2 |
| Effect with one retry | 1761.1 | 3412.5 | 2321.7 | 4627.6 |
| DerpL with one retry | 1116.9 | 1192.0 | 1167.3 | 1275.3 |

Both plans cover stream consumption, use one provider and allow two attempts.
The first planned pair succeeds on attempt one. For the retry pair, HTTP 200
carries an SSE overload error before any text. The Effect client promotes the
error part to stream failure as LocalChat does. The DerpL plan sets
`openai_fail_on_error: true` for the same policy. Both clients wait 1 ms before
trying again. The server verifies 220 requests per retry client, including
warmup. The time to first delta includes the unsuccessful exchange and delay.
Scheduling noise and the small sample limit comparisons between the successful
paths, particularly at p99.
