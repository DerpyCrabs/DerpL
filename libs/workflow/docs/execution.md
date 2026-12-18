# Submission and results

[Durable workflows](../README.md)

## Definitions with projected keys

Use `WorkflowDefinition[Codec,P,S,X,I,O,F,N]` when callers supply application
fields and the workflow determines the business key. The
[invoice example](../tests/definition.derp) uses an order and a shop number
as the key. Omitting the shop selects shop 8. Changing the amount leaves
the execution ID unchanged. The worker always sees the first admitted
amount, including after a restart.

```derp
let invoice = WorkflowDefinition::[Invoice,Order,i64,i32,Request,StrBuf,i64,4] {
    wire: Workflow::[Request,StrBuf,i64] { name: "invoice-📦", ..default },
    suspended_retry_schedule: Some(Schedule::[3].spaced(2000000)),
};
try invoice.register(inout engine,move service,handle) else |e| return Err(EngineError.Store(e));
with ExecutionDriver = engine;
let fields = Fields { order: 1, amount: 9, ..default };
let id = try invoice.submit(client,fields,deadline,stop);
defer (move id).dispose();
let result = try invoice.poll(client,id.as_slice(),deadline,stop);
```

The example shows the operations in order. Registration returns a
`SqlError` and consumes the worker service even on refusal. Client
operations return an `EngineError`. Run the registered dispatcher separately
or use [a scoped worker](workers.md). `execute(client,fields,deadline,stop)`
joins the result. It encodes once per call. Only a published suspension
advances the definition's retry schedule. An empty schedule still allows
the worker to start and finish a turn. The default starts at 200 ms, multiplies
by 1.5 and caps the delay at 30 seconds. Exhaustion leaves the run intact.
`control(id,action,deadline,stop)` accepts the same commands as the worker.

The codec is a type with public functions. Its application types are
`P`, `S` and `X`. Its JSON wire types are `I`, `O` and `F`. The table lists
the successful return type of each fallible function. Each returns a
`Result` with `SqlError`.

| Function | Returns | When it runs |
| --- | --- | --- |
| `make(fields)` | `P` | Apply constructor defaults and validate before deriving the ID |
| `idempotency_key(payload)` | `StrBuf` | Derive the owned key from a borrowed `P` |
| `encode_payload(client,payload)` | `I` | Prepare the request after projection |
| `decode_payload(service,input)` | `P` | Check admission and reconstruct each worker turn |
| `encode_success(service,own value)` | `O` | Consume a successful `S` |
| `decode_success(client,own value)` | `S` | Consume the stored `O` on each read |
| `encode_error(service,error)` | `F` | Encode each domain error in order |
| `decode_error(client,error)` | `X` | Decode each stored Fail reason |

`execution_id(fields)` needs no driver or service. It constructs the payload
and uses the same selector as submission. Keep the key stable across
payload encoding and decoding. The registry rejects a mismatched key at
admission and checks it again before each handler call. Make decoding
repeatable. A failed result decode leaves the stored bytes available for
a later reader. Use a new workflow name if these contracts change.

Call `definition.describe()` before registration, `engine.describe(name)`
after registration or `ctx.definition()` during a turn. Each returns an
owned snapshot of the name, annotations, optional retry schedule and wire
schemas. Dispose it after use. The snapshot can outlive the registry.
`validate_payload`, `validate_success` and `validate_error` check JSON bytes
against the wire types. They need no services. Application constraints
such as a positive order number still belong in the codec.

For a record payload, enumerate `field_at(index)` from zero until `None`.
`field_index(key)` looks up the JSON key, including any rename. Each field
view exposes its source name, wire key, type name, nullability and default
status. `required()` describes omission. `validate(bytes)` checks a present
value, so a defaulted integer may be omitted but cannot be null. Dispose
the JSON document returned by `schema()`. Scalars and array encodings have
no named fields.

The handler borrows the registered service and the decoded payload. It
receives `inout Instance` between them and returns
`Result[StepStatus[Exit[S,X,F,N]],SqlError]` using `std.core.cause.Exit`.
Waiting suspends the turn. Success during a cleanup turn acknowledges the
action. Finalizers inspect the original wire values. Errors and defects
are copyable, and a cause holds at most `N` reasons. Defects use `F`
directly. The infallible `Codec.defect(error) -> F` elects a domain error
for failure suspension. A pending graceful interrupt can instead complete
with the encoded domain failure. A projected ordinary suspension carries
a null cause, matching Effect's `intoResult` envelope.

## Workflow clients

`definition.client::[Fields,Caller,Environment](env)` selects the fields of
`Caller` from the supplied environment. The resulting `WorkflowClient` owns
a copy of these services, the name, annotations and suspension schedule.
Store clients of different definitions together and dispose each one.
The worker layer projects its own service record independently. These
records are explicit and type checked. A handler that also calls workflows
needs the corresponding client services.

`client.describe()` describes the constructor fields and application
success and error types. `definition.describe()` describes the wire types.
Use `client.make(fields)` to apply the constructor and produce application
JSON. `idempotency_key` and `execution_id` take the same input JSON and
run that constructor before deriving identity. These operations need no
worker or driver. Application fields, payload and results must have JSON
representations for this client.

Bind `ExecutionDriver` for `submit`, `execute`, `poll` and `control`.
Submission returns the owned ID. Execution returns an application Exit as
JSON. Polling returns an optional application WorkflowResult as JSON.
Use the typed definition for child linkage. The [catalog test](../tests/catalog.derp)
shows retry exhaustion, resume, replay of the original input and a typed failure.

A handler can call `definition.with_execution(ctx,body)` to lend an
`Execution[Codec]` to a helper. The codec type identifies the workflow
family. The definition checks the exact runtime name before calling the
helper, including when several names share a codec. The helper can read
`tag()` and `id()` and register compensation through `with_compensation`.

## Registration layers

For an application that both registers and calls a workflow,
`requirements_handler::[C,H,R]()` checks at compile time whether
environment `R` supplies both the client record `C` and handler record `H`.
Use `layer.install_with_client::[Fields,C,WorkflowRuntime,R](inout runtime,env)`
to project both records, install the handler and return an owned client.
Dispose the client after use. The [price example](../tests/catalog.derp)
uses separate offsets to write a payload, read it on the worker, encode
the outcome and read it again on the client. A worker deployed separately
can still install just the handler.

`definition.to_layer::[H](handler)` borrows the definition. Pass the layer
or a record of layers to `WorkflowEngine.provide`. Each handler gets its
own copy of the required services. Use `()`, the supplied type itself, or a
record of public fields selected by name and type. For example, the
[layer test](../tests/layers.derp) acquires one environment from a managed
layer. The parent takes `offset` and `writer`, the child takes `offset` and
`add`. Both retain these values through suspension and replay.

```derp
let layers = Layers {
    orders: flow("parent").to_layer::[LayerParent](parent),
    charges: flow("child").to_layer::[LayerWorker](child),
};
let result: Result[(),EngineError] = WorkflowEngine.provide(layers,env,|engine| exercise(engine));
```

Declare the record with `@view` and public `WorkflowLayer` fields. The
registry owns the installed names and service copies. A later recipe for
the same workflow name replaces the earlier binding. An invalid recipe
fails the build before the body runs. On every return the registry is
disposed before the enclosing service scope ends. The body can return an
owned result, including a linear value. Use `register` directly
when the registry must take ownership of a linear service.

For a `Context[K,V,N]` service, call
`layer.with_context::[Context[K,V,N]](current)` before installation.
The [ticket handler](../tests/contract.derp) keeps a registered bonus and
selects a fresh offset each turn. The callback receives the instance and
returns a context of the same type. Its entries override the captured
values for payload decoding, handler execution and result encoding.
Admission uses the original capture. A changed key or a merge that exceeds
capacity fails before the handler runs. A reopened worker supplies its own
capture and callback when registering the definition again.

Inside a registered handler, use `start_child(ctx,client,fields,link)` to
submit and return the ID. A linked child participates in interruption and
targeted recovery. A detached child runs independently. Use
`child_exit(ctx,client,fields,interrupted)` to join a child. Return
`StepStatus.Waiting` to release the worker when the child is pending.
A later turn decodes the completed exit with the supplied client services.
An interruption-only exit becomes the supplied defect. A self-join fails admission. The SQL driver
also checks for cycles. Keep local child graphs acyclic. Reserve blocking `execute` for external clients.

To reattach to work running elsewhere, use
`definition.await_complete(client,id,deadline,stop)`. It sends only poll
and wait commands, so it needs no payload and cannot create work. The
first poll is free. Missing, newly admitted and active executions have
no result yet. Bound these waits with a deadline or cancellation, especially
when the ID may be unknown. A suspension spends a step just as in `execute`.
Exhaustion leaves the execution intact. A later observer can supply different
decoding services.

After reopening the journal, call
`definition.recover(engine,client,id,options,stop)` with the original ID.
It checks the workflow name before claiming work, drives the linked graph
and decodes the terminal exit. No constructor, new input or key is needed.
Resume or signal a parked execution to make it runnable. An already complete
graph can be read with different client services without rerunning handlers.

## Process-local execution

Use `WorkflowRuntime.new()` to drive projected registrations without
installing workflow tables. Bind a client to `Database` because application
handlers can use it. The runtime keeps its own state in memory. The
[runtime comparison](../tests/runtime.derp) uses an empty database.

```derp
with Database = database;
var runtime = WorkflowRuntime.new();
defer (move runtime).dispose();
try invoice.register(inout runtime,move service,handle) else |e| return Err(EngineError.Store(e));
with ExecutionDriver = runtime;
let id = try invoice.submit(client,fields,deadline,stop);
defer (move id).dispose();
let result = try invoice.poll(client,id.as_slice(),deadline,stop);
```

Submission drives ready turns synchronously. A duplicate joins the first
payload. A later registration replaces the handler for new IDs. A suspended
ID keeps its original handler, services and input. The original registration
is released after its last execution closes and the name has been replaced.
Disposing the runtime abandons outstanding owners and drops all state.

For a scoped client, use `WorkflowRuntime.provide(layers,env,client,program)`.
It builds one layer or a record of layers, binds the driver for
`program(client)` and disposes the runtime on return, including errors.
Bind `Database` around the call. The [cleanup example](../tests/finalizers.derp)
installs three definitions and passes a separate argument to the client.

### Scoped background execution

Use `WorkflowMemory.provide(layers,env,workers,program)` to run a private
registry on a positive number of workers. The scoped program borrows a
`WorkflowMemory`. Bind it with `with ExecutionDriver = driver;` for client
calls. Use `try driver.clone()` when transferring a handle to another
owner, including a [proxy group](../../workflow_proxy/README.md#driver-bound-groups).
The [live comparison](../../../tests/effect/workflow_live.derp) uses two
workers so a second workflow can finish while the first blocks.

Submit admits the first payload and queues work. Poll returns no result
while the body or its cleanup is running. The driver stores workflow,
activity, deferred and timer state in memory. Worker SQL clients are local
to their callbacks. Use a durable engine when operations require shared
database transactions or recovery after process exit. The provider cancels
active work, wakes observers and joins the workers on both return paths.
Active workflows run their interruption compensations during shutdown.
A client still waiting for the result receives `EngineError.Wait(WaitError.Cancelled)`.
Keep all clients inside the provider lifetime.

A deferred completion stores its exit before waking the execution.
Completing a name still in the active wait log can cancel the current
body and replay it as a suspension. Finishing a held operation releases
its own waits. An explicit wake takes priority over an automatic wake.
A completed execution stays closed.

For interruption, pass `ExecutionControl.Interrupt` to `control`. A live
request signals `ctx.cancellation` and waits for active cleanup. Pass that
token to blocking operations and propagate cancellation as
`SqlError.Aborted`. On this path the cancelled turn closes first. Replay
then reconstructs compensation and records the interrupt. A workflow
finalizer registered on both turns runs twice. Completed activities replay
from their checkpoints and the interrupted body cannot start a fresh
activity. Cleanup runs with a usable token. A graceful
`RequestInterrupt` takes effect at suspension. Neither mode preempts native
code that ignores cancellation.

### Local finalizers and compensation

Use `ctx.hold(move resource,release)` for a resource whose release takes
ownership and receives a `ScopeExit`. On registration failure the resource's
ordinary destructor runs. It must need at most `Alloc`.

Use `ctx.add_finalizer::[R,D](move services,OnExit.Always,run)` for workflow
cleanup. The owner retains the services and captures the retry attempt,
activity annotations, clock threshold and failure policy. The callback
borrows those services, an `inout Instance` and the original `ResultEncoded`.
Use `reply.outcome()` for the category or `reply.project::[S,X,D,N]()`
for the complete wire value and all failure reasons. The callback can use
`Database` and `ExecutionDriver`. It must finish in this invocation. Adding
another action or resource to a closing scope returns `SqlError.Invalid`.

Return `Ok(None)` on success or `Ok(Some(defect))` to report a defect of
the result's wire type. The runtime drains the stack in reverse registration
order. Each action sees the original exit. Cleanup defects turn success
into failure or follow the original reasons. Choose a reader capacity
large enough for the combined cause. A storage error returns after all
releases run and prevents publication.

Use `OnExit.Failure` for failure-only actions. For a copyable success,
`ctx.with_compensation::[V,F,D,N](step,undo)` returns the step unchanged
and retains only a ready success. The undo function receives that value,
the instance and the workflow exit. It runs on failure, defect or
interruption. A wait or failed step registers nothing.

A suspended workflow retains only turns with registrations. The last
turn closes with the actual outcome. Earlier turns close newest first
with unit success, skipping their compensations. Their deferred wait
logs are empty and their completion sets and activity latches retain
their own state. In an earlier turn's finalizer, `ctx.suspended()` is true.
Use `ctx.failure_paused()` to distinguish a failure pause and
`ctx.suspension_cause::[D,N]()` to read that turn's reasons. A replay
starts with fresh state. A completed activity closes its independent stack before
the runtime caches its result. A parked activity abandons its resources
and may be entered again.

With `CaptureDefects` disabled, a workflow or cleanup defect escapes.
The driving call and later polls report `EngineError.Store(SqlError.Aborted)`.
Use `runtime.escaped_exit(id)` to obtain an owned copy of the escaped
workflow Exit JSON while the run is in that state. The same accessor is
available on `WorkflowMemory` and `WorkflowSession`. Nested activities pass
the escaping exit to the enclosing scope. Both local drivers retain this
failure by activity name and attempt, so explicit resume replays the defect
without repeating the activity body. An uncaptured body
defect and a failing finalizer contribute reasons in that order. This
accessor does not report a storage error or a native panic as a defect.
A linked parent waiting on a child receives the escaped cause even when
an earlier suspended turn's finalizer fails. Direct polls still report the
driver error. Explicit resume re-enters with the original payload and fresh scope.
`Abandon` releases resources while skipping workflow actions. A later
`Resume` retains completed activities. For restart-safe registrations use
[durable cleanup](workers.md).

Use `ctx.activity_execute`, `deferred_result`, `deferred_done`,
`clock.schedule` and projected child calls for portable work. A completed
activity is cached by execution ID, name and attempt. A failed suspension
ignores automatic wakes until explicit recovery. A pending interrupt can
read checkpoints and blocks fresh work. `RequestInterrupt` permits normal
completion. `Interrupt` also overrides a successful replay. An immediate
domain failure during replay remains a failure. Only an applied interrupt
propagates to unfinished linked children. Once applied, `ctx.interrupted()`
is true in cleanup and its activities. Cleanup can start fresh activities
and publish deferred exits before the terminal reply becomes visible.

A first join drives the child's initial turn inline. Its suspension causes
reach the parent without applying the child's failure pause to the parent.
Completion wakes the parent after child cleanup. A join back to an active
ancestor fails with `SqlError.Invalid`. Discarded submissions and wakes queue
until the current turn returns. Timers advance on dispatch and during
scheduled waits. There is no background thread or preemption of a blocking
callback. Use the [managed worker](workers.md) for concurrent clients,
lease recovery and persistent cleanup.

## Submission and recovery with explicit keys

Declare a `Workflow[P, S, X]` with a name and a lease in milliseconds. Use a
business key unique within that workflow. `submit(key, input, now_ms)` persists
work and returns `true` for the first admission. Later valid submissions for
the same workflow and key return `false`, even with a different input. The
first payload survives lease takeover and restart. A duplicate leaves a
suspended run parked and keeps any saved success, failure, defect or
interruption. Use a fresh key to request different work. A stored digest
belonging to another workflow or key returns `SqlError.Duplicate`.

`poll` returns the current state or an owned terminal
result. An absent key returns `None`. A timer with a future due time is queued.
An execution waiting only on an external event is suspended.

* `run` processes due executions of one workflow until cancellation, deadline
  or error. Each worker has a primary SQL client and an independent heartbeat
  connection. PostgreSQL skips locked claims. SQLite serializes writers.
* `execute` submits and drives the same worker loop until its requested result
  is ready. It can pick up **other keys of the same workflow**. The handler
  must work for all of them. Use `ctx.key` for the current key.
* `execute_exit::[N]` takes the same arguments and drives the same worker.
  It returns a complete `std.core.cause.Exit[S,X,X,N]`, including up to
  `N` ordered reasons. An undersized reader gets
  `EngineError.Store(SqlError.InvalidPayload)` and can read the stored
  exit again with a larger capacity.
* `await_complete(key, schedule, deadline, stop)` watches an external execution
  without submitting or claiming work. It also waits for keys that have yet
  to be submitted. Give each wait a `std.core.retry.Schedule[N]`, a monotonic
  deadline or `None`, and a cancellation view. The first read costs no retries.
  A nonterminal observation advances the schedule. For example,
  `Schedule::[1].exponential(200000000,2.0f64,30000000000).take(6)` polls up to
  seven times, starting with a 200 ms delay. Times are nanoseconds rounded
  up to the reactor's millisecond resolution. Reserve zero-delay schedules
  for bounded checks. Exhaustion returns `EngineError.ScheduleExhausted`.
  Deadline expiry, cancellation and exhaustion leave the workflow unchanged.
  The waiter needs a connection outside a transaction. SQLite observes the
  next scheduled poll. On PostgreSQL use a dedicated session. The observer
  subscribes to `derp_workflow_<execution-id>` before its first read, races
  the scheduled delay against that channel and unsubscribes on exit.
  PostgreSQL publishes a wake when the final state commits, including
  interruption of a linked descendant. Rolled back exits and pending
  finalizers stay silent. The row determines the outcome. A notification
  only advances the next observation. Polling remains the fallback when
  an older worker or an external writer does not publish a wake. See
  [the Effect comparison](../../../tests/effect/workflow_notify.mjs).
* `tick` drives one execution at an explicit wall time. It returns false when
  idle. Use it with an existing scheduler or to advance simulated time. It has
  no background task. Use `ctx.renew(now_ms, lease_ms)` for a manual extension.
* `resume` requests immediate replay. A notification that races an active
  handler is retained when the handler suspends.

A handler borrows `P`. It can succeed, fail, report a defect, suspend or
acknowledge cleanup. To forward a full exit use
[`Decision.from_exit`](activities.md#forwarding-an-activity-exit).
A decision owns its payload. Return it to the worker or dispose of it.
A storage error leaves the lease recoverable. Restart the worker on a
healthy connection. Supply Unix milliseconds for persisted times.

### Recovering a database session

Set `WorkerOptions.reconnect` to
`Some(Schedule::[3].spaced(100000000).take(4))` to allow four recovery
attempts spaced 100 ms apart during one worker invocation. The default
`None` hands storage failures to the caller. PostgreSQL recovery applies
to `Workflow.run`, `execute`, `execute_exit` and the registry's `run`,
`scoped` and `recover`. The client callback of `scoped` is never restarted. SQLite
and standalone manual ticks do not use this policy.

The worker joins the previous heartbeat and handler before restarting.
A lost heartbeat interrupts the current activity and restarts the monitor.
A disconnected primary uses [SQL session recovery](../../sql/docs/sessions.md#session-recovery).
A live primary keeps its identity. The next turn checks the journal, waits
for a previous lease if necessary and reuses committed checkpoints. An
uncommitted external operation can run again. Deduplicate it by activity
key. Configure required session settings in libpq startup options.
Cancellation and deadlines apply to backoff. Set a libpq connection
timeout to bound blocking reconnects. A spent retry budget returns the
last storage error. Set `DERP_TEST_PG` and run `--filter worker_reconnect`
to terminate each test session separately and exercise epoch recovery.

## Execution results

For external callers holding the execution ID returned by discard, use
`poll_result::[P,S,X,D,N](flow,id)`. The read is one SQL snapshot filtered by
the workflow name and ID. IDs are 32 lowercase hexadecimal bytes. A malformed
ID is invalid. A different workflow, an absent run, a running lease, initial
admission or an immediate replay returns `None`. A body parked with a
scheduled deadline returns `Suspended`. The ordinary `flow.poll(key)` still
reports that timer as `Queued` because it exposes the scheduler state.

`RunStatus` APIs such as `poll`, `execute`, `await_complete` and child status
reads summarize a failure with its first domain error, falling back to
the first defect. To inspect every reason use `poll_result`, `execute_exit`
or the [registered client](workers.md). The scalar summary and ordered
cause commit together. Both become visible after durable cleanup.

Use `flow.await_terminal(key, schedule, deadline, stop)` to observe a
complete owned result without choosing a reason capacity. A failure holds
a flag for an initiating interruption and a vector of typed reasons.
Call `dispose` after inspecting it or consume it with `into_status`.
A timeout ends observation and leaves the execution runnable.

A returned `WorkflowResult[S,X,D,N]` is one of the following.

* `Complete(exit)` carries a typed `std.core.cause.Exit`. A successful
  result owns its payload. Failure records ordered errors and defects or
  an anonymous interruption. Set `D` to match `X` for terminal defects.
* `Suspended(info)` represents an external wait. An ordinary pause has an omitted or null cause. On a workflow's own failure, `failed` is true and the saved value
  becomes a defect in the cause. Choose `D` to match the paused operation,
  which can have a different failure type from `X`. A mismatch returns
  `SqlError.InvalidPayload`. An [awaited child](replay.md#child-workflows)
  can supply a cause without marking the parent as failed.

Use `result.encode()` to obtain owned JSON and
`WorkflowResult::[S,X,D,N].decode(bytes)` to read the Effect 4.2.1
`Schema.toCodecJson(Workflow.Result(...))` envelope. Dispose of the JSON
buffer and consume the result, or call `(move result).dispose()` when
the success type supports disposal. For journal and wire input, choose a
positive upper bound `N` on the number of reasons in one cause. Repeated
reasons count separately. The wire codec can also carry interruption IDs.
It rejects overflow and any Fail reason in a suspension.
`Suspension.cause` and `failed` preserve omitted fields as
`None`, explicit JSON null as `Some(None)` and values as `Some(Some(...))`.
Success values may be linear. Error and defect types must be copyable and
have compatible JSON representations. Use a projected definition for service-dependent field transformations.
Arbitrary JavaScript exception objects are outside this model.

For a transport that does not know the payload types, call
`ResultEncoded.decode(bytes)` and dispose the returned document after use.
It checks both tags, required fields and every reason. Use
`reply.project::[S,X,D,N]()` to apply the static codecs and reason capacity
later. A projection failure leaves the document available for another reader.
`reply.exit_json()` extracts an owned Exit from a completion. A suspended
reply has no exit. `reply.can_resume(false)` admits automatic wakes only
for ordinary suspensions. Pass true for an explicit wake.

`CompleteSchema[S,X,Enc,Dec]` takes an `ExitSchema` in its `exit` field.
Use `schema.encode::[D,N](writer,exit)` to write the Complete envelope and
`schema.decode::[D,N](reader,reply)` to read it. Its two field codecs
transform successes and each domain failure. Defects and interruption IDs
pass through unchanged. The typed Exit uses unsigned integer IDs.
`is_result::[T]()` checks the nominal type at compile time. For a runtime
JSON object, `has_result_marker(doc,node)` checks for the marker property
only. Wire envelopes omit it. Decode the envelope to validate its contents.

Run `node tests/effect/workflow_result.mjs target/effect-reference/node_modules`
with optional `--miri` and `DERP_TEST_PG` to compare encoded values, error
cases and suspended retry behavior.

## Custom execution drivers

[The encoded driver test](../tests/encoded.derp) runs one projected
definition against a local transport and a reopened SQL journal. To
receive a handler, implement
`install_registration(inout self, own entry: WorkflowRegistration) -> Result[(),SqlError]`.
Call `definition.register(inout backend,move services,handler)` or
`layer.install(inout backend,env)`. The backend owns each entry on all
paths. Dispose refused entries immediately and retained entries when
the backend closes. A custom backend chooses its own replacement policy.

Use `entry.name()` to route work and `entry.describe()` for owned wire
schemas. Invoke `entry.execute(id,key,payload,now_ms,stop)` with the first
admitted payload. It checks the digest and projected key, decodes the
input, invokes the captured handler and returns owned `WorkflowResult`
JSON. Bind both `ExecutionDriver` and `Database` when invoking a handler.
The custom backend test uses a database without workflow tables. An
external instance has epoch zero and holds no SQL lease. Use the driver
operations below in portable handlers. The backend owns replay, wakes,
interruption, activity caching and publication of results. An individual
`entry.execute` invocation owns a local scope. Completion closes that
scope and suspension abandons it.

To retain resources in a custom backend, store the registration in
`Arc[WorkflowRegistration]`. Use `WorkflowSession.open(entry,key,payload)`
once per execution. It validates the projected key, derives the execution
ID, pins the handler and copies the input. Read the address with
`session.execution_id()`. Call `session.execute(now_ms,stop,interrupt)`
on each turn with a fresh cancellation view and an optional `InterruptMode`.
Dispose the returned JSON after reading it. A suspension keeps the cleanup
stack. A terminal result closes it and rejects further calls. An escaped
workflow defect is readable with `session.escaped_exit()` until another
turn begins. Dispose the session when removing the run. Disposal abandons
any remaining resources and skips workflow actions. See the
[custom registration test](../tests/boundaries.derp).

* `ctx.activity_execute::[V,F,D,N](catalog,name,attempt)` checks the
  positive checkpoint attempt and decodes the driver's Exit JSON.
  A custom driver can use `catalog.run_result(name,ctx)` to run a fresh
  activity with its own suspension state. Decode those bytes with
  `ResultEncoded.decode`, then call `ctx.activity_reply(reply)` to transfer
  either the encoded Exit or the suspension to the caller. Cache completed
  replies only. Use `catalog.run_encoded(name,inout ctx)` when the backend
  handles the failure policy itself. The SQL driver journals each attempt
  separately. The explicit number leaves the enclosing retry metadata unchanged.
* `reply.deferred_result(reader,ctx,wait)` returns an optional decoded
  exit. Set `wait` to register a wake on a miss. Return
  `StepStatus.Waiting` when the handler needs the missing value.
  `reply.deferred_done(writer,workflow,token,exit)` checks the address
  and encodes the exit before delivery, including on duplicates. The
  driver borrows both values and reports whether it saved the first exit.
* `clock.schedule(workflow_name,execution_id)` arms a timer through the
  driver from a client or handler. Before submission the SQL driver stores
  only the deadline at the qualified deferred address. Polling still returns
  no run. The first deadline survives duplicate schedules and admission.
  Scheduling can also wake a parked run after the handler has returned.
  `clock.sleep(inout ctx)` chooses between a checkpointed local activity
  and a scheduled deferred. The last argument of
  `ExecutionDriver.schedule_clock` carries the scoped threshold for
  automatic replay. Direct scheduling passes `None`.

The SQL journal methods `ctx.schedule_clock`, `reply.done`, `reply.result`
and `reply.wait` remain available to manual SQL handlers. Durable cleanup,
holds and managed races require the journal. A custom turn can use the
[driver example](../tests/turns.derp) without installing any workflow tables.
The handler returns `Waiting` after a suspension. Each joined child adds
its cause to the turn in observation order. Only an activity in the same
execution propagates its failed flag. Combining two nonempty causes removes
duplicate encoded reasons. An ordinary wait produces an explicit null cause.
The driver checks cancellation again after the handler returns and discards
a late reply with `SqlError.Aborted`. Replaying the registration starts a
new turn with empty suspension state.

### Attempt lifetime

Use `flow.into_result` with a fresh `WorkflowAttempt`, a conversion from the
typed failure to a defect, the body and a scope closer. The body returns a
typed Exit after joining its children. The closer borrows that Exit and
receives the abandonment flag. On abandonment it releases only local resources.

The closer runs after handler cleanup. By default a cleanup defect turns
success into a failed `Complete` and combines with a typed failure in
the same result. With `CaptureDefects` disabled, the defect escapes through
the outer error. Interrupting the closer without a defect also escapes
without producing `Complete`. A suspension leaves the scope open. Use `attempt.inherit` to accumulate child
causes and `attempt.inherit_activity` for an activity in this execution.
Return `attempt.suspend::[S,X]()` when the parent actually waits. Set
`retrying` for the body of a retry policy.

Set `pending_interrupt` to `Some(InterruptMode.Graceful)` or
`Some(InterruptMode.Immediate)` when the driver receives a request. Look
up completed activity checkpoints before checking `can_start_activity()`.
A pending request prevents fresh activity work until terminal cleanup.
Graceful interruption permits a body to finish normally. It takes effect on
a wait, abandonment or a failure that would otherwise suspend. Immediate
interruption also overrides a successful replay. A mixed failure retains
the non-interrupt reasons. The [comparison](../../../tests/effect/workflow_attempt.mjs)
covers mixed causes and failed cleanup.
