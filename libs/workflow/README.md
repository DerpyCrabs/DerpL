# Durable workflows

Bind a [SQL client](../sql/README.md) to `Database` and call `install()` before
starting workers. Use file SQLite or PostgreSQL for restart recovery. Use the
same types and versioned names across workers. Installation serializes DDL
and upgrades existing tables in one transaction, including owner and attempt
columns on steps, pending interrupts and exit state on runs, the inline child
flag and the deferred watch and timer fields. Old deferred payloads and active
leases survive. New flags default to inactive. This cannot infer changes to
application JSON or reconstruct information absent from earlier journals.
See [engine and replay tests](workflow_tests.derp) for executable examples.

## Submission and recovery

Declare a `Workflow[P, S, X]` with a name and a lease in milliseconds. Use a
business key unique within that workflow. `submit(key, input, now_ms)` persists
work and returns whether it was new. Reusing the key with a different encoded
input returns `Duplicate`. `poll` returns the current state or an owned terminal
result. An absent key returns `None`. A timer with a future due time is queued.
An execution waiting only on an external event is suspended.

* `run` processes due executions of one workflow until cancellation, deadline
  or error. Each worker has a primary SQL client and an independent heartbeat
  connection. PostgreSQL skips locked claims. SQLite serializes writers.
* `execute` submits and drives the same worker loop until its requested result
  is ready. It can pick up **other keys of the same workflow**. The handler
  must work for all of them. Use `ctx.key` for the current key.
* `await_complete(key, schedule, deadline, stop)` watches an external execution
  without submitting or claiming work. It also waits for keys that have yet
  to be submitted. Give each wait a `std.core.retry.Schedule[N]`, a monotonic
  deadline or `None`, and a cancellation view. The first read costs no retries.
  A nonterminal observation advances the schedule. For example,
  `Schedule::[1].exponential(200000000,2,30000000000).take(6)` polls up to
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
  [the Effect comparison](../../tests/effect/workflow_notify.mjs).
* `tick` drives one execution at an explicit wall time. It returns false when
  idle. Use it with an existing scheduler or to advance simulated time. It has
  no background task. Use `ctx.renew(now_ms, lease_ms)` for a manual extension.
* `resume` requests immediate replay. A notification that races an active
  handler is retained when the handler suspends.

A handler borrows `P`. It returns `Decision.Succeed`, `Fail`, `Die`, `Suspend` or
`Finalized`. A storage error leaves the lease recoverable. Restart the worker
on a healthy connection. Supply Unix milliseconds for persisted times.

### Recovering a database session

Set `WorkerOptions.reconnect` to
`Some(Schedule::[3].spaced(100000000).take(4))` to allow four recovery
attempts spaced 100 ms apart during one worker invocation. The default
`None` hands storage failures to the caller. PostgreSQL recovery applies
to `Workflow.run`, `execute` and the registry's `run`, `scoped` and
`recover`. The client callback of `scoped` is never restarted. SQLite
and standalone manual ticks do not use this policy.

The worker joins the previous heartbeat and handler before restarting.
A lost heartbeat interrupts the current activity and restarts the monitor.
A disconnected primary uses [SQL session recovery](../sql/README.md#session-recovery).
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
`poll_result::[P,S,X,D](flow,id)`. The read is one SQL snapshot filtered by
the workflow name and ID. IDs are 32 lowercase hexadecimal bytes. A malformed
ID is invalid. A different workflow, an absent run, a running lease or queued
work returns `None`. This includes a parked timer represented by a future
runnable time. The ordinary `flow.poll(key)` distinguishes those scheduler
states when the caller has the business key.

A returned `WorkflowResult[S,X,D,1]` is one of the following.

* `Complete(exit)` carries a typed `std.core.cause.Exit`. A successful
  result owns its payload. Failure records a domain error, explicit defect
  or anonymous interruption. Set `D` to match `X` for terminal defects.
  The journal only publishes the terminal exit after cleanup.
* `Suspended(info)` represents an external wait. An ordinary pause has no
  fields. On a workflow's own failure, `failed` is true and the saved value
  becomes a defect in the cause. Choose `D` to match the paused operation,
  which can have a different failure type from `X`. A mismatch returns
  `SqlError.InvalidPayload`. Child pauses do not mark the parent as failed.

Use `result.encode()` to obtain owned JSON and
`WorkflowResult::[S,X,D,N].decode(bytes)` to read the Effect 4.2.1
`Schema.toCodecJson(Workflow.Result(...))` envelope. Dispose of the JSON
buffer and consume the result, or call `(move result).dispose()` when
the success type supports disposal. For wire input, choose an upper bound
`N` on all ordered reasons in one cause. The journal itself records a single
exit reason. The codec also handles combined causes, interruptions with a
fiber ID and repeated reasons. It rejects overflow and any Fail reason in a
suspension. `Suspension.cause` and `failed` preserve omitted fields as
`None`, explicit JSON null as `Some(None)` and values as `Some(Some(...))`.
Success values may be linear. Error and defect types must be copyable and
have compatible JSON representations. Runtime JS schema transforms and
arbitrary exception objects are outside this model.

Run `node tests/effect/workflow_result.mjs target/effect-reference/node_modules`
with optional `--miri` and `DERP_TEST_PG` to compare encoded values, error
cases and suspended retry behavior.

## In-memory execution

After registering handlers on `WorkflowEngine`, use
`engine.memory::[A](deadline, poll_ms, program)` to run a client with a
background dispatcher and heartbeat. It installs an isolated SQLite journal
for each invocation. The program receives a borrowed SQL client and a
cancellation view, just like `engine.scoped`. Bind `with Database = db`
inside the program. No outer database or path is needed.

```derp
let result = engine.memory::[i64](Some(end), 5, |db, stop| {
    with Database = db;
    let flow = Workflow::[i64,i64,i32] { name: "Memory", ..default };
    let _ = try flow.submit("order", 40, 0) else |e| return Err(EngineError.Store(e));
    let state = try flow.await_complete("order", Schedule::[1].spaced(2000000), Some(end), stop);
    return match state {
        RunStatus.Succeeded(n) => Ok(n),
        _ => Err(EngineError.Store(SqlError.Invalid)),
    };
});
```

Worker failure requests client cancellation. Returning from the program
stops and joins the worker and monitor before releasing their connections.
All journal contents disappear on the last close. Reusing the registry in
another call starts with an empty journal. Use file or server storage if
pending work, deferred replies or compensations must survive scope exit.

To control lifetime manually, bind
`Client.from_sqlite(try SqliteDb.open_shared_memory(name))` as the primary
and set `WorkerOptions { source: name, shared_memory: true, ..default }`.
SQLite's memdb VFS must be available. The name is 1 to 128 ASCII letters,
digits, underscores or hyphens and identifies one database within this
process. Each connection has its own transaction and statement state.
The private `:memory:` form cannot be used across connections.

`node tests/effect/workflow_memory.mjs target/effect-reference/node_modules`
compares execution, timer replay, an external completion, duplicate joins
and fresh state after scope exit against Effect. Add `--miri` for the
interpreter.

## Managed workers

For persistent managed calls, pass the SQLite file path or libpq connection string
in `WorkerOptions.source`. It must reach the same database and schema as the
bound client. A private SQLite `:memory:` database works with `tick` only. The
worker opens its own heartbeat connection before invoking user code. The worker
uses the system wall clock for leases and a monotonic deadline for waits.

The heartbeat runs on a scoped thread while the caller drives the handler,
including its activities and finalizers. It checks ownership at intervals of
at most `min(poll_ms, lease_ms / 3)` and extends only the current unexpired
epoch. Choose a lease of at least three milliseconds with enough room for
query latency, scheduling delays and clock skew. Keep write transactions short
and configure database timeouts. A synchronous SQL call can delay a heartbeat.

Here the handler waits for a descriptor while retaining its lease. The
application supplies the bound client and keeps the descriptor open.

```derp
import workflow.{Workflow, WorkerOptions, RunStatus, EngineError, Decision, StepStatus};
import sql.{Database, SqlError};
import std.linux.reactor.{Cancellation, Interest, wait_for};

fn await_input(source: Slice[u8], ready: Interest, stop: Cancellation)
    -> Result[RunStatus[i64,i32], EngineError] can(Database, Alloc, Block, Ffi, Panic) {
    let flow = Workflow::[i64,i64,i32] { name: "input-v1", lease_ms: 3000, ..default };
    let options = WorkerOptions { source: source, ..default };
    return flow.execute("job-1", 42, options, stop, |inout ctx, input| {
        let result = try ctx.activity::[i64]("readable", 1000, |epoch, cancel| {
            try wait_for(ready, cancel, None) else |e| return Err(SqlError.Aborted);
            return Ok(input);
        });
        return Ok(match result {
            StepStatus.Ready(value) => Decision::[i64,i32].Succeed(value),
            StepStatus.Waiting => Decision::[i64,i32].Suspend,
        });
    });
}
```

Pass `ctx.cancellation` into long handler waits. The operation supplied to
`ctx.activity` receives its step epoch and the same cancellation view. For
`ctx.retry` the first argument is the logical attempt. In a managed run each
step also inherits its parent execution lease. A live parent prevents a second
worker taking over a short step. After process death the existing step deadline
still applies. A replacement retries only after both leases permit it.

## Owner-local workflow resources

`flow.provide_scope::[R](key, input, options, stop, release, handler)`
drives just this execution. Other keys stay available to other workers,
including keys of the same workflow. The handler receives
`(inout ctx, payload, inout scope)`. Use a linear enum for `R` when one
execution holds several kinds of resource.

* `scope.hold(move value)` transfers a resource and returns its slot.
  An allocation failure returns `Unstored[R]` with the original owner.
* `scope.with(slot, visit)` lends the resource to a callback. It returns
  `None` if no such slot exists. The slot is local to this invocation.
  `scope.len()` includes resources from earlier suspensions.
* `release(own value, exit)` consumes one resource. Handle any close errors
  inside this callback. A resource must be safe to clean up after the
  database connection fails.

Resources remain open through suspensions and the run's journaled
finalizers. After the terminal result is read, the owner releases the last
body's resources in reverse order with `ScopeExit.Terminal(exit)`.
Earlier suspended bodies then close in reverse order with
`ScopeExit.Terminal(Exit.Success)`, matching Effect's superseded scopes.
The durable result can be observed independently before local cleanup
finishes.

Worker cancellation, timeout, lost ownership or a storage error releases
all retained resources with `ScopeExit.Abandoned`. Connection recovery
starts a fresh scope. An explicit workflow interrupt that reaches a
terminal result produces `ScopeExit.Terminal(Exit.Interrupted)`.
Process death cannot run local cleanup. Register persistent compensations
with `ctx.on_exit` or `ctx.compensated`. They follow the journal and
survive a change of owner.

The [workflow_owner_scope test](workflow_tests.derp) uses an event handle
and owned strings, transfers a lease between connections, and resumes
durable cleanup. Run
`node tests/effect/workflow_scope.mjs target/effect-reference/node_modules`
to compare close order with Effect. Add `--miri` for the interpreter
and set `DERP_TEST_PG` to include PostgreSQL.

## Suspendable activities

Use `Activity[V,F]` when a single journaled operation needs a durable clock,
a child workflow or an external callback. The callback receives a borrowed
`Instance` and returns `StepStatus[Outcome[V,F]]`. Here an approval can arrive
before submission, while the handler runs or after a restart.

```derp
import workflow.{Activity, DurableDeferred, Instance, Outcome, StepStatus};
import sql.{Database, SqlError};

fn authorize(inout ctx: Instance)
    -> Result[StepStatus[Outcome[i64,i32]], SqlError] can(Database, Alloc, Block, Ffi) {
    let payment = Activity::[i64,i32] { name: "payment", ..default };
    return payment.execute(inout ctx, |inout local| {
        let gate = DurableDeferred::[i64,i32] { name: "approval" };
        return gate.wait(local);
    });
}
```

* Return `Decision.Suspend` when the activity returns `Waiting`. The current
  step releases its lease and keeps the attempt number. The handler and
  activity body start over after a wake. Journal irreversible work separately
  or give the remote service an idempotency key. A crash before release leaves
  the lease in place until takeover.
* A completed operation stores its typed success or failure as JSON. Later
  calls read the saved outcome. The attempt-aware form
  `activity.retry(inout ctx, delay_ms, body)` calls `body(inout local, attempt)`.
  The delay policy receives the attempt and borrowed error. Only a scheduled
  retry advances the attempt. Nested step names share the execution namespace.
  Include the logical attempt in a nested name to repeat that step per retry.
* `deferred.into(inout ctx, body)` runs a body on every call and returns its
  own outcome. The first completed outcome wins for `deferred.wait(ctx)`.
  A parked body, lost epoch or storage error publishes nothing. A successful
  write and its wake commit together. The callback runs synchronously under
  the workflow's lease and can use the provided cancellation view.
* `deferred.into_exit::[D,N](inout ctx, body)` accepts a body returning
  `StepStatus[Exit[V,F,D,N]]`. The caller receives the original exit.
  For `deferred.wait_exit::[D,N](ctx)`, an interrupt-only local failure
  leaves the address open. In a mixed failure, only the ordered domain
  errors and defects are stored. A later body still runs and returns its
  own result while the first stored reply stays unchanged. Explicit
  external completions through `resolve_exit` preserve interrupt reasons.

### Parallel activities and suspension

`ctx.activities::[V,F](names, lease_ms, limit, body)` drives independent
journaled operations. Each name identifies one ordinary `Activity.execute`
checkpoint. The list must contain distinct nonempty names and the concurrency
limit is 1 through 64. Empty input succeeds with an empty vector. The driver
holds one database session. A worker runs
`body(index, attempt, stop) -> Result[StepStatus[Outcome[V,F]],SqlError]`
on a thread. Pass it shareable state and use its cancellation view during
blocking I/O. It receives no database session or nested `Instance`.

* A completed outcome commits before another job takes that slot. A saved
  result skips the worker on subsequent turns. Logical attempts survive
  interruption. A replacement can still repeat uncommitted side effects.
* A body can return `Waiting` to release its claim and park. Other workers
  finish and save their outcomes before the workflow can suspend. Arrange
  a durable wake in the outer handler or resume the workflow explicitly.
  If a different worker holds a lease, the earliest expiry schedules replay.
* Return `Decision.Suspend` on `Waiting`. On `Ready(values)` the owned
  `LinearVec[Outcome[V,F]]` follows input order. Dispose the vector after
  reading, or transfer ownership of each outcome. Domain failures are
  ordinary results unless `SuspendOnFailure` is set. In that case the first
  observed failure pauses new admissions. Active siblings still finish and
  successful checkpoints remain eligible for replay.
* A transport error cancels and joins active callbacks. The original error
  reaches the driver. Already committed rows remain visible. Incomplete
  operations can be reclaimed after lease expiry. A stale completion
  cannot publish after its execution loses ownership.

`node tests/effect/workflow_barrier.mjs target/effect-reference/node_modules`
compares a parked activity and a delayed sibling with Effect's registration
count and latch. Add `--miri` for the interpreter. The same test exercises
bounded admission, owned JSON results, transient failure, cancellation
and replay after lease takeover on SQLite and optionally PostgreSQL.

### Metadata and explicit defects

Create a mutable definition, add typed annotations and then register it.
Registration copies the annotations, including the two policy keys. Each
process must install its own definitions. Metadata belongs to code and
can change on deployment. It does not change run IDs or checkpoint names.

```derp
import std.core.telemetry.{Attributes, Value};

var payment = Workflow::[i64,i64,i32] { name: "payment", ..default };
try payment.annotate("SuspendOnFailure", Value.Bool(true));
var fields = Attributes.new();
let _ = fields.text("summary", "Authorize payment");
try payment.annotate_merge(fields);
```

`Workflow` and `Activity` each accept four `Attributes` entries. Later
entries replace existing keys. An invalid key, wrong policy type or full
map fails the entire update with `SqlError.Invalid`. Inside a handler,
`ctx.annotations` contains the workflow metadata. The innermost activity's
metadata is available as `ctx.activity_annotations`, including during an
activity retry. The workflow controls both policies. An activity cannot
change them just by setting a key with the same name.

`Decision.Die(x)` records an explicit defect distinct from
`Decision.Fail(x)`. Both use the workflow's `X` payload schema. Failure
cleanup runs with `Exit.Defect` and may read `result::[X]()`. Only after the
last cleanup does `poll` report `RunStatus.Defected(x)`. The proxy sends an
RPC Die containing the value, so choose a safe, serializable description.
Panic, process death and database errors remain separate from this protocol.

`Activity[V,F].execute_exit::[D,N](inout ctx, exhausted, op)` accepts
`StepStatus[std.core.cause.Exit[V,F,D,N]]`. The journal stores the ordered
cause, including mixed typed failures and defects, or the successful value.
Choose a positive reason capacity `N` and use the same compatible codecs
across workers. Success may own resources. `F` and `D` must be copyable.
An incompatible stored value fails with `InvalidPayload`. A checkpoint
name used for this operation cannot also identify an outcome-only activity.

If the operation returns a cause containing interruption, its next attempt
is scheduled durably. The default allows ten retries with delays starting
at 400 ms and increasing by a factor of 1.5 to a 10 s cap. Set
`interrupt_delays_ms: Some(delays[..])` to supply a schedule in milliseconds.
An empty slice skips retries. Exhaustion produces the caller's typed
`exhausted` defect. Returning `Waiting`, losing the lease or stopping a worker
does not consume an interrupt retry. The run can release the connection
between attempts.

`CaptureDefects` defaults to true. When false, an activity still returns its
defect to the caller but leaves the step uncommitted. An escaping
`Decision.Die` returns `SqlError.Aborted` and leaves the run available after
lease expiry. Handle the original cause inside the operation if it is needed
for diagnostics. `SuspendOnFailure` takes precedence over that policy.

Run `node tests/effect/workflow_activity_exit.mjs target/effect-reference/node_modules`
with optional `--miri` and `DERP_TEST_PG` to check the wire results against
Effect, including recovery on a fresh connection and a distinct worker.

### Pausing on failure

Set the `SuspendOnFailure` annotation to true on all workers to keep a failed
execution and its cleanup registrations open for repair. The default is false.
An unhandled failure or explicit defect parks the run at
`RunStatus.SuspendedFailure`. Read `flow.suspended_cause::[F](key)` with the
failing operation's error type, which can differ from the workflow error type.
It returns `None` outside that state. A pause stores a single typed reason.
A multi-cause exit contributes its first domain error, or its first defect
when there is no domain error.

A signal, deferred completion or child completion can save data while paused.
Only explicit `resume` restarts ordinary processing. A resume requested during
a handler takes precedence over automatic notifications. A failed
`Activity.execute` runs again because it has no completed outcome.
`Activity.retry` first applies its retry policy and saves the exhausted error.
A resumed handler sees that same error until it handles it or the workflow
is stopped. Storage errors leave the worker lease recoverable as usual.

A safe `request_interrupt` replays a failure-suspended run without starting
new activities. A saved outcome may finish the workflow, including a terminal
domain error. Another wait applies the interruption and schedules compensation.
Use `interrupt` for direct revocation. A failed child remains independently
resumable. The parent can await its result in ordinary suspension.

## Interruption

* A worker stop or deadline wakes cooperative operations and returns
  `EngineError.Wait`. A lost epoch wakes the same waits and returns
  `EngineError.Store(SqlError.LostLease)`. A late activity result is discarded.
  The workflow stays recoverable. An ordinary handler already returning a
  decision may finish. Blocking work that ignores cancellation delays the join.
* `request_interrupt(key)` allows an active operation to finish. A handler
  that completes immediately can still succeed. Starting a new activity returns
  `Waiting`. Return `Suspend` to apply the persisted interrupt. Queued and
  ordinarily suspended runs can be interrupted immediately.
* `interrupt(key)` revokes the active execution, propagates to linked children
  and schedules registered cleanup. On the next ownership check, a managed
  worker signals the callback and starts a fresh scope for cleanup. An external
  call already in progress may still have side effects. `abandon(key)` skips
  pending cleanup.

## Replay

The engine re-enters the handler from the beginning with the persisted input.
Keep decisions deterministic. Use a unique name per checkpoint. Give a changed
protocol or codec a new name. Repeating a checkpoint reads its recorded result.

* `ctx.sleep(clock)` returns false while a [clock](#clocks) is pending.
  Return `Suspend` on false. The earliest pending timer schedules the next run.
* `ctx.activity` records a result. `ctx.retry` distinguishes a typed failed
  outcome from a storage error. The pure delay policy returns milliseconds or
  `None` to stop. A handled failure advances the logical attempt and saves its
  next due time. Reclaiming a lost attempt preserves its number. On `Waiting`
  return `Suspend`. Both callbacks run outside a transaction. An external
  action can occur twice if the worker dies before recording it. Use
  `Step.idempotency_key(None)` for a stable key or include the logical attempt
  when retries must be distinct.
* `Step.dispatch` persists a queued operation. `complete` commits the result,
  wakeup and queue acknowledgement together. Pruning acknowledged deliveries
  preserves the checkpoint. For long queued activities acquire the delivery
  with `NamedQueue.take_until` and borrow it via `delivery.run_renewing`.
  The caller renews the lease while a scoped worker runs the handler. Pass
  the worker's cancellation view into long waits. On success, read the
  current wall time and pass the owned delivery directly to `complete`.
  On error, settle the delivery according to the retry policy. See
  [slow_activity](workflow_tests.derp) for a job running past its initial
  lease on SQLite and PostgreSQL. Queue delivery renewal and workflow
  heartbeats are independent. Bind `Clock` for the queue API.
* `DurableDeferred[V,F].wait` reads a typed external result. See
  [external callbacks](#external-callbacks) for addressing and delivery.
* [Child workflows](#child-workflows) can share the caller's worker or use
  independent workers. Persist their input under a stable key.
* `ctx.compensated::[T](name, lease_ms, operation)` stores a successful
  top-level activity result and its failure-only compensation in one commit.
  The callback takes the step epoch and cancellation view. It runs outside
  the transaction and returns `Result[T,SqlError]`. Use a stable idempotency
  key for remote effects that may finish before a crash or store failure.
  Replay returns the saved value. A failed publication rolls back the
  registration too. Handle cleanup under the same name and read
  `action.value::[T]()` to obtain the original success. Reserve this name in
  the step and finalizer namespaces. A nested activity or an active finalizer
  cannot use this operation.
* Register a named `ctx.on_exit` with a serializable value. `OnExit.Always`
  runs on every exit. `OnExit.Failure` compensates a domain failure or
  interruption. Handle `ctx.finalizer` **before** the ordinary workflow body.
  Each invocation receives the next pending action, last registered first.
  Read its `name`, `exit`, saved `value` and, on success or failure, `result`.
  Return `Finalized` to acknowledge it. Cleanup may itself suspend. The final
  outcome is published after all required acknowledgements. Make cleanup
  idempotent. A crash can repeat the last unacknowledged action. When a
  registration and a local business write must be atomic, put both inside one
  SQL transaction.

The application owns journal retention. Remote services, other worker loops and
process supervision remain external.

## Clocks

Pass `DurableClock { name: "retry", duration_ms: 500, ..default }` to
`ctx.sleep`. Zero duration completes immediately without writing a checkpoint.
Managed workers use an interruptible activity for durations up to and including
`WorkerOptions.in_memory_threshold_ms` (default 60000). Set it to zero on
workers which must release their lease for all sleeps. A clock can override
that policy with `in_memory_threshold_ms: Some(limit)`. A completed activity
replays without sleeping. A process that dies during a local wait may repeat
the delay. If the replacement worker requires durable waits, it fences the
old attempt and retains the original due time. An explicitly released
attempt without a deadline starts a new delay.

Set `in_memory_threshold_ms: Some(0)` for a durable sleep. Manual `tick` always
uses this mode because it only advances logical time. A persisted timer stays
durable on workers with a higher threshold. Its first call journals the
deadline in Unix milliseconds. Early
explicit resumes preserve it. At or after that time the worker records a
successful deferred and continues. No worker needs to stay alive during the
delay. `clock.deferred_name()` returns the owned name `DurableClock/<name>`.
Reserve it for the clock in both the checkpoint and deferred namespaces. The
deferred uses `Outcome[bool,bool].Success(true)` as the completion marker.
Its token has the same address as the Effect clock. On a new lease the
engine publishes elapsed clock markers before entering the handler, including
when a restarted handler reads the deferred directly. A managed live wait
also sees the deadline through its heartbeat. A worker must be running for
the journal to advance.

## Child workflows

Use the child's workflow definition to choose how it runs.

* `child.execute_child(inout ctx, key, input, handler)` claims one due turn
  of exactly that key. The caller handles `RunStatus.Succeeded(value)`,
  `Failed(error)` or `Interrupted`. For `Running`, `Queued` or `Suspended`
  return `Decision.Suspend`. A parent with several children can start each
  one before suspending. The calls run sequentially in the parent thread.
* `child.child(ctx, key, input)` registers a link and reads the status. An
  independent worker executes the child. Use this for remote work or parallel
  processing. While waiting, return `Decision.Suspend` as above.
* `child.start_child(ctx, key, input, ChildLink.Linked)` returns the owned
  execution ID immediately. An independent worker handles it. Use
  `ChildLink.Detached` to skip both the completion wake and interruption
  linkage. A later linked call can attach to that execution. A detached call
  never removes an existing link.

For example, the root can execute the child in its own worker. This handler
turns the interruption of a child into an application failure.

```derp
import workflow.{Workflow, Instance, Decision, RunStatus, DurableClock};
import sql.{Database, SqlError};

fn purchase(inout ctx: Instance, value: i64)
    -> Result[Decision[i64,i32], SqlError] can(Database, Alloc, Block, Ffi, Panic) {
    let line = Workflow::[i64,i64,i32] { name: "price-v1", ..default };
    let status = try line.execute_child(inout ctx, "item-42", value, |inout job, input| {
        let clock = DurableClock { name: "confirm", duration_ms: 100, in_memory_threshold_ms: Some(0) };
        if !(try job.sleep(clock)) { return Ok(Decision::[i64,i32].Suspend); }
        return Ok(Decision::[i64,i32].Succeed(input));
    });
    return Ok(match status {
        RunStatus.Succeeded(n) => Decision::[i64,i32].Succeed(n),
        RunStatus.Failed(e) => Decision::[i64,i32].Fail(e),
        RunStatus.Interrupted => Decision::[i64,i32].Fail(-1),
        _ => Decision::[i64,i32].Suspend,
    });
}
```

Submission and registration commit together. The name and key identify the
child across all parents. Derive a key from the parent ID when the child must
be private. Reusing an ID with different input fails. Self links and cycles
are rejected. An interrupted child is observable by its other parents.
An immediate parent interrupt revokes pending linked descendants. Graceful
interruption lets active children finish and propagates further when they
suspend. A failure-paused child replays under a pending graceful interrupt.
If it returns the same domain error its compensation observes that failure.
Propagation stops at already completed branches.

Each inline level has its own execution lease. Managed workers use one extra
heartbeat connection and scoped thread per active level. The parent's deadline
and worker cancellation bound the nested wait. A suspended parent keeps the
earliest timer or lease expiry it saw. Resume requests and callbacks wake the
chain through the nearest independent worker. A replacement can drive it
from the root alone. The handler must call the same child on every replay
until the status is terminal. A completed parent no longer calls its children.
Register their handlers for independent cleanup and recovery.

## Registered workers and tree recovery

Use a `WorkflowEngine` to run multiple workflow types on one worker. Register
each versioned name once, including children that normally run inline. The
registry owns a copy of the name and a typed function pointer. The handler
borrows its payload, just as in `Workflow.run`. It can use `Database`, `Alloc`,
`Block`, `Ffi` and `Panic`. The process supplies the bound database at dispatch.
Closures that capture application resources belong in the scoped single-type
`Workflow.run` API. Each replacement process sets up its own registry.

```derp
import workflow.{WorkflowEngine, Workflow, WorkerOptions, EngineError, Instance, Decision};
import sql.{Database, SqlError};
import std.linux.reactor.{Cancellation};

fn serve(source: Slice[u8], stop: Cancellation,
    purchase: fn(inout Instance, bool) -> Result[Decision[bool,bool], SqlError] can(Database, Alloc, Block, Ffi, Panic),
    payment: fn(inout Instance, i64) -> Result[Decision[i64,i32], SqlError] can(Database, Alloc, Block, Ffi, Panic))
    -> Result[(), EngineError] can(Database, Alloc, Block, Ffi, Panic) {
    var worker = WorkflowEngine.new();
    defer (move worker).dispose();
    let orders = Workflow::[bool,bool,bool] { name: "order-v1", ..default };
    let charges = Workflow::[i64,i64,i32] { name: "payment-v1", ..default };
    try worker.register(orders, purchase) else |e| return Err(EngineError.Store(e));
    try worker.register(charges, payment) else |e| return Err(EngineError.Store(e));
    return worker.run(WorkerOptions { source: source, ..default }, stop);
}
```

A typed client can use the registered worker or another implementation of
`ExecutionDriver`. The client and the driver can live in different scopes.
An execution owns the workflow name, business key and derived ID. Use
`run.id()` for correlation while the execution is live.

```derp
let run = try WorkflowExecution::[Invoice,i64,i32,i32,2].open(flow,"order-42")
    else |e| return Err(EngineError.Store(e));
defer (move run).dispose();
with ExecutionDriver = worker {
    return run.execute(invoice,Schedule.spaced(1000000000).take(30),deadline,stop);
}
```

This waits for a separate worker to process the request. The client never
runs the handler. `submit` dispatches and returns immediately. `poll` reads
one optional typed result. `control` sends a command by ID, including an
explicit interrupt. Canceling a wait leaves the durable execution intact.
The type arguments after the success type specify the workflow error,
defect and maximum number of causes. These errors and defects must be
copyable. Dispose any owned success value returned in an exit.

Custom drivers receive a borrowed `DriverOperation`. `Submit` and `Control`
must return `None`. `Execute` and `Poll` return optional owned JSON result
envelopes checked against the client's codecs. An absent or suspended
response consumes a retry step. `Wait` may wake early or wait until its
deadline. The next `Execute` repeats the same bytes and address with the
observation flag set. This permits transports to retransmit idempotently.
The SQL implementation submits only on the first observation, checks the
key against the address before writing, and uses PostgreSQL notifications
with a read after subscribing. Waiting requires a connection outside a
transaction. Registration, clocks, activities and child dispatch still use
the SQL worker. See `tests/effect/workflow_driver.mjs` for the differential
retry and exhaustion checks.

A caller that does not know the generic arguments can work by name.

* `worker.describe(name)` returns a `Definition` with an owned name, a copy
  of annotations and JSON Schema documents for the payload, success and
  error. Dispose the definition after use. A definition remains valid if the
  registry is dropped. Workflows may use scalar payloads.
* `worker.execution_id(name, key)` hashes the same explicit idempotency key
  as the typed client. `worker.submit_encoded(name, key, bytes, now_ms)`
  decodes the JSON before writing. A retry with different JSON whitespace
  keeps the same execution. Reusing the key with a different decoded
  payload returns `EngineError.Store(SqlError.Duplicate)`.
* `worker.poll_encoded(name, id)` returns an owned JSON `Workflow.Result`
  or `None` if absent, queued or active. A malformed terminal value fails
  validation against the registered codec. A paused activity can have a
  different error schema. Its stored reason is checked as JSON and returned
  as a suspension defect. This API also accepts workflows with linear errors.
* `worker.control(name, id, command)` accepts `ExecutionControl.Resume`,
  `RequestInterrupt`, `Interrupt` and `Abandon`. All commands check the registered
  name and execution ID. A valid ID belonging to a different registered
  workflow has no effect. `Interrupt` revokes the epoch and preserves named
  cleanup. `Abandon` also skips pending cleanup and must be requested explicitly.
  Effect 4.2.1's in-memory unsafe interrupt can replay a suspended body and
  observe an immediately returned domain error. A revoked SQL handler cannot
  publish that error.

Use `ActivityRegistry.register::[V,F,D,N](activity, exhausted, handler)` to
choose operations by a durable name inside a workflow. Register once per
catalog. Names, annotations and interrupt delays are copied. The handler
receives a borrowed `inout Instance` and returns the same typed status as
the callback of `Activity.execute_exit`. A catalog entry's `describe` result
has no input payload schema. `execute_encoded(name, inout ctx)` produces
`StepStatus.Waiting` or an owned JSON Exit. Propagate a wait to the enclosing
workflow. On replay the registry validates the saved Exit using that entry's
typed decoder and returns the journal bytes without another operation. Keep
the name stable for the whole replay lifetime of each schema. Unknown
workflow and activity names return `EngineError.Unregistered`.

* `worker.run(options, stop)` serves all registered names by earliest due
  time, including unfinished finalizers and expired claims. Unknown names
  remain available for other workers. An empty registry is invalid.
* `worker.scoped::[A](options, |client,stop| ...)` runs the registry for
  the lifetime of a cooperating client. The callback starts on a scoped
  thread after the monitor can read the journal. Bind `with Database = client`
  inside it. The client borrows a separate connection for its whole call
  and can submit work, read results and send callbacks. Return
  `Result[A,EngineError]`. The callback must be sync-scoped, its captures
  must be shareable and the owned result must be Send. The registry drives
  recovery on the caller's connection. A third connection renews leases.
  A normal client exit stops the registry. A service failure or deadline
  signals the client through `stop`. Both sides join before returning.
  Cooperative cancellation cannot interrupt a blocking database call.
  Unfinished work remains durable when the client exits. To drain an
  execution before leaving the scope, wait for its result inside the callback.
* `worker.recover(root_id, options, stop)` starts with an existing execution
  ID from `flow.execution_id(key)`. It follows persisted links through
  completed or interrupted intermediates. It leaves detached and unrelated
  executions alone. Shared descendants can still wake their other parents.
  Recovery returns when every linked execution is terminal. Missing handlers
  for due work return `EngineError.Unregistered` before claiming the row.
  Completed nodes need no handler. A suspended callback, failure pause or
  active lease can keep the worker waiting. Set a deadline to bound the wait.
* Each mode owns one heartbeat connection for the worker lifetime. The
  shortest registered lease bounds the heartbeat interval. Each claim uses
  the policy and lease duration of its workflow. Selection gives no ownership.
  The guarded update and epoch checks decide which worker may publish.
  Each worker invokes one top-level handler at a time. Use additional workers
  for concurrency. Synchronous SQL may wait on another transaction.
* During an interrupted child's cleanup, handle `ctx.finalizer` before
  ordinary work. The cleanup can suspend on a durable callback, survive
  process death and resume in another worker. A crash after an external
  write but before `Finalized` can repeat the action. Deduplicate it by
  execution ID and cleanup name. The [process test](workflow_tests.derp)
  kills the owner after a refund, then recovers through two terminal ancestors.

## Live waits and replay

A managed handler may register a durable wait and continue other work in
the same turn. Registration belongs to the current epoch. When a matching
external deferred completes or a durable clock reaches its deadline, the
monitor signals the active cancellation view. It joins the old turn before
releasing unfinished activity leases and requesting immediate replay. A
restarted operation retains its logical attempt and idempotency key. A late
decision from the cancelled turn is discarded. This also applies during
durable cleanup. The heartbeat interval bounds detection in the absence of
SQL contention. Preemption is cooperative.

Use `ctx.await_signal::[T](name)` to install the same live watch for
`flow.signal`. Its checkpoint reserves the name even before delivery.
`Step.await_signal` reads a checkpoint without installing a watch. A repeated
signal with the same payload is idempotent and a conflicting value fails.
An activity's nested waits can wake a parked workflow without interrupting
the enclosing live operation. `DurableDeferred.into` suppresses preemption by
its own completion. Use the external `resolve` entry point only for a producer
outside the tracked body.

A wait set coalesces repeated registrations of the same name in one epoch.
There are no independently detachable wait handles. A different name, an
old epoch or an unrelated workflow cannot interrupt the current operation.
Manual `tick` has no monitor. Its handler needs to return `Suspend` and the
caller must arrange subsequent turns.

See `workflow_background` and `workflow_wake` in the
[workflow tests](workflow_tests.derp). Run
`bash libs/workflow/check_processes.sh --wake` for independent SQLite and
PostgreSQL processes, or
`node tests/effect/workflow_wake.mjs target/effect-reference/node_modules`
with optional `--miri` for a comparison against Effect's deferred state and
compensation order.

## External callbacks

Create a `DurableDeferred[V,F]` with a stable name. After `install()` a producer
can resolve it **before submission**, even if no worker is running. The callback
does not create an execution. Submit the same workflow and business key to
run it later. The [producer and consumer tests](workflow_tests.derp) exercise
both orders of delivery.

* `gate.token_from_key(flow, key)` derives the same execution ID as `submit`.
  Inside a handler use `gate.token(ctx.workflow, ctx.id)`. The unpadded
  base64url token encodes a JSON array of workflow name, execution ID and
  deferred name. The sender needs separate authorization. A token contains
  neither a credential nor a schema.
* `gate.resolve(flow.name, token, outcome)` checks the workflow and deferred
  names, then stores either `Outcome.Success(value)` or `Outcome.Failure(error)`.
  The first committed outcome wins. The winner returns true. All later
  deliveries return false, even a conflicting failure after success. A caller
  inside a transaction must wait for commit before acknowledging the sender.
* `gate.wait(ctx)` returns `StepStatus.Ready(outcome)` on every replay.
  The caller owns the decoded outcome. An incompatible decoder returns
  `InvalidPayload` without consuming the result. On `StepStatus.Waiting`,
  return `Decision.Suspend`. The engine registers the execution epoch before
  returning `Waiting`. Completion and notification commit together, including
  when a callback arrives just before suspension. Only a registered epoch is
  notified. An unrelated callback leaves a sleeping run alone.
* `derp_deferreds` keys results by all three address fields. A deferred can
  share its name with an activity, timer or `Step.signal`. Ordinary step names
  still share one namespace and conflicting `Step.signal` payloads return
  `Duplicate`. For a callback per retry, `gate.attempt_name(attempt)` returns
  an owned name such as `reserve/2`. Borrow it as the deferred name on both
  ends. The same literal name aliases that attempt, as in Effect. Use the
  logical attempt from `ctx.retry`, never the worker lease epoch.

* `DeferredToken.from_string(token)` decodes the address into a single
  owned document. Its `workflow()`, `execution_id()` and `name()` borrow
  the decoded strings. `encode()` returns an owned canonical token. Dispose
  both owned values. All three routing fields must be nonempty UTF-8 strings
  without NUL. The parser accepts only a three-element array.
* Use `resolve_exit::[D,N]` and `wait_exit::[D,N]` together when an address
  needs a full `std.core.cause.Exit[V,F,D,N]`. This uses the Effect JSON
  envelope and preserves ordered failures, defects and interruption IDs.
  Success values may be linear. Errors and defects must be copyable.
  The decoder reports `InvalidPayload` if a stored cause exceeds N.
  Select one codec per address. The two-channel `Outcome` representation
  used by `resolve` and `wait` has a different wire format.

Retain the deferred row for as long as a replay or late delivery is possible.
Early callbacks for keys that are never submitted need an application retention
policy too. Historical callbacks stored as ordinary signals are unsupported.

## Racing callbacks and activities

A `DurableRace[V,F,N]` records the successful value or combined failures
under a stable name. V and F must be copyable. Pass a nonempty list of up
to N distinct names. Once a result commits, every replay reads the saved
exit without starting work. Keep names and schemas stable across deployments.

* `race.deferreds(ctx, ["primary","backup"])` reads named
  `DurableDeferred[V,F]` outcomes. It locks the participants and publishes
  the wait set in one transaction. If all arms park, return
  `Decision.Suspend`. A callback between registration and suspension wakes
  that epoch. Only the current epoch gets notified. When several successes
  are visible on replay, declaration order breaks the tie. When failures
  and parked arms coexist, the failures remain and the parked interruptions
  are omitted. A late loser cannot replace the saved result.
* `race.activities(inout ctx, names, lease_ms, handler)` runs the remaining
  activity bodies concurrently, up to 64 per call. The sync-scoped handler
  receives the index in `names` and a cancellation handle. Return
  `Result[V,F]`. The first success cancels outstanding calls and waits for
  cleanup. If every handler fails, the cause preserves completion order.
  The workflow database remains with the caller. The caller commits the
  race result, the completed activity checkpoints and release of unfinished
  leases together after verifying ownership. Cancelled arms may be run again
  individually. A process can die before commit, so use idempotent handlers
  and make blocking operations observe cancellation.
* Match `StepStatus.Ready(exit)` to read `Exit[V,F,(),N]` or suspend on
  `StepStatus.Waiting`. Reserve `raceAll/<name>` for callback races and
  `raceAll/Activity/<name>` for activity races. This API covers direct
  deferred waits and interruptible typed activities. A single race cannot
  combine arbitrary nested workflows, parked handler bodies and live I/O.

## Typed durable queues

Call both `workflow.install()` and `persistence.install_queue()` in the same
database. A `DurableQueue[P,V,F,K]` lets a workflow wait for independent workers
to produce a success of type `V` or a domain failure of type `F`. The [queue
recovery test](workflow_tests.derp) runs a reservation workflow with compensation.

Choose a stable name and a copyable payload key strategy `K`. Use the same
strategy on producers and workers. It borrows the payload and appends the
business key to an initially empty buffer. In a queue for one operation
per workflow run the key can be constant. An error prevents callback
registration and enqueue. For example, an account operation can use

```derp
struct AccountKey {}
impl AccountKey {
    pub fn idempotency_key(self, account: i64, inout key: StrBuf)
        -> Result[(),SqlError] can(Alloc) {
        key.append("account:");
        key.write_i64(account);
        return Ok(());
    }
}

let queue = DurableQueue::[i64,i64,i32,AccountKey] {
    name: "reserve", key: AccountKey {}, ..default
};
```

* Optionally set `max_attempts` (default 10). In the workflow call
  `queue.process(ctx, move payload, parent)` with an optional `SpanId`.
  The method takes ownership of the JSON value, including during replay.
  Return `Decision.Suspend` on `StepStatus.Waiting`. On `Ready(outcome)`,
  consume the result or call `(move outcome).dispose()`.
* The SQL queue name returned by `queue.queue_name()` is `DurableQueue/<name>`.
  The job ID is the Effect activity hash of the execution ID and
  `DurableQueue/<name>/<key>`. The envelope carries the durable deferred token,
  payload, trace ID, span ID and sampling decision. Without a parent the IDs
  are empty and sampling is off. Reserve the corresponding deferred name
  `DurableQueue/<name>/<job-id>` for this queue. The token is an address.
  Restrict write access to the queue and journal.
* `queue.describe()` returns an owned definition with the name and JSON
  schemas for payload, success and error. `queue.job_id(run, payload)`
  produces the id for status checks or dead-letter recovery. Supply an
  execution ID, not a workflow business key. `queue.callback_name(run,
  payload)` returns the full name for a `DurableDeferred[V,F]`. It can
  be resolved before submission. A matching first replay reads the stored
  result directly. Workers recompute the job id from the token's execution
  ID and the received payload before any handler runs. A mismatched key
  goes to the dead-letter queue. This check cannot distinguish different
  payloads that deliberately share the same business key.
* Within one execution the first offer for a key wins. Replaying a pending
  offer is safe. Callback registration precedes enqueue, so a response racing
  suspension latches a wake. Completed callbacks survive queue pruning.
  Keep their journal entries for the lifetime of the workflow.
* `offer_retry` controls retries of the idempotent enqueue transaction on
  serialization failure, deadlock, lock timeout or statement timeout.
  Managed workflows default to a 500 ms delay multiplied by 1.5, capped at
  one minute. Manual ticks use caller-supplied wall time and return on the
  first error by default. Supply `Some(Schedule::[3].spaced(1000000).take(1))`
  for one retry after 1 ms in either mode. Attempts reuse the payload, job ID
  and deferred token. They check cancellation, deadline and execution
  ownership before retrying. An exhausted policy returns the original SQL
  error. Broken sessions use the outer worker recovery policy. This policy
  is separate from the worker's delivery attempt budget.
* Bind `Database` and `Clock` outside the workflow. Call
  `queue.work_one::[E](options, stop, retry_ms, handler)` for one delivery or
  `queue.run_worker::[E](config, stop, handler)` for a pool. Use
  `persistence.Consumers { take: options, concurrency: 4, ..default }`
  to handle up to four deliveries using one SQL connection. `TakeOptions`
  supplies the lease, poll interval and absolute deadline. An optional
  `config.limit` counts handler calls, including retries. The default is
  unlimited. Each completed slot can be reused while other handlers run.
  The scoped handler borrows `Delivery[QueueMessage[P]]` on a worker thread.
  Use `job.item.payload`, `job.item.parent()` and the cancellation argument.
  Use `job.id` to deduplicate external side effects. The main thread renews
  the lease while the handler runs. A dead worker can cause redelivery.
* Return `Ok(Outcome.Success(value))` or `Ok(Outcome.Failure(error))` to
  publish a terminal answer. Publication, wake and acknowledgment commit
  together. Loss of the delivery lease rolls them back. A handler `Err(e)`
  schedules a retry or moves the job to the dead-letter state. The loop
  continues after a successful retry settlement and returns storage, lease or
  wait errors to its caller. An interrupted worker releases the delivery and
  refunds its attempt. Requeue a dead job with `persistence.requeue_dead`
  to continue the waiting workflow.

### Producer and worker spans

Bind `Tracer`, `ActiveSpan` and `Clock` to call
`queue.process_traced::[D,N](ctx,move payload)`. It returns the same full
exit as `process_exit`. The producer emits a `DurableQueue/<name>/process`
span with the job ID in the `id` attribute. The retry loop reuses its trace,
span and sampling flags. A stored reply creates no new offer span.

A consumer handler may use `queue.trace_worker::[T](job,|span| ...)` to
run its body with a `DurableQueue/<name>/worker` span as the current span.
A worker thread needs its own `SpanContext`. A thread-safe exporter can be
shared. A job without an upstream span starts a new trace. The previous
thread context is restored on return. The callback reports
`Result[T,SqlError]` for the transport operation. A terminal domain error
inside a delivered exit is a successful transport result. The span covers
the handler and ends before the SQL acknowledgment transaction.
See `run_durable_workers` in [workflow_tests.derp](workflow_tests.derp)
for a concurrent example with cancellation and redelivery.

### Full exits and scoped workers

For a queue whose replies can contain defects, interrupts or several reasons,
pair `queue.process_exit::[D,N](ctx,move payload,parent)` with
`queue.run_exit_worker::[D,N,E](config,stop,handler)`. The first call
returns `StepStatus[std.core.cause.Exit[V,F,D,N]]`. A handler returns
that exit inside `Ok`, or a transport error `E` inside `Err`. Explicit
interrupt reasons are data and complete the deferred. Cancelling the worker
refunds unsettled deliveries and publishes no replies for them. The worker
pool requires sendable, shareable payloads and replies. The cause holds at
most `N` ordered reasons with copyable errors and defects. Use a distinct
queue name for each response codec, including during upgrades.

`queue.with_workers::[D,N,E,A](config,handler,program)` runs a full-exit
pool beside a scoped program. Leave `config.limit` unset. The program
receives a cancellation view and returns `Result[A,ProcessError[E]]`.
Its return stops the pool. A worker infrastructure error wakes the program.
Both sides join before the scope returns. The coordinator keeps the SQL
client. Use a separate connection for database work in the program.
The [pool tests](workflow_tests.derp) cover shutdown with active deliveries,
attempt refunds, recovery, typed exits and replay after deleting the jobs.

The caller supplies the business key and span context. Unhandled storage
failures propagate to the caller for supervision. Driver calls are
synchronous. Handlers should observe their cancellation token during I/O.

## Checks

* `bin/derp test libs/workflow --sanitize` and `bin/derp miri --test libs/workflow`
  exercise SQLite. Set `DERP_TEST_PG` to include a live PostgreSQL server.
* `bash libs/workflow/check_processes.sh` uses independent native processes
  against a new SQLite file and a temporary PostgreSQL server. It verifies
  nested timers, an independent result observer and callback delivery across
  five processes. It also checks exclusive ownership after the initial deadline, kills the worker during its
  second activity, then checks replay with the same attempt and idempotency
  key. It also tests remote interruption, early callbacks, the death of a
  sender before commit and delivery by a second sender after rollback.
  A second queue worker handles a typed failure while the first renews. A
  third worker recovers the first job after SIGKILL. A final process replays
  the success and runs the stored compensation after queue pruning.
* `bash libs/workflow/check_processes.sh --queue` runs only the queue
  lease, peer, crash, recovery and compensation checks on both SQL backends.
* `node tests/effect/workflow_workers.mjs target/effect-reference/node_modules`
  compares concurrency, delivery count, success, failure, defect and interrupt
  with Effect 4.2.1 using its SQL queue. Add `--miri` for the interpreter.
* `bash libs/workflow/check_processes.sh --cleanup` selects the linked
  refund test. A competing process waits through a full lease before
  SIGKILL. A replacement replays the refund and suspends for an audit.
  Two further processes deliver the callback and acknowledge the cleanup.
* `node tests/effect/workflow_cleanup.mjs target/effect-reference/node_modules`
  compares interrupted parent and child IDs, refund order and a paused
  child's domain error against Effect 4.2.1. The memory engine closes
  superseded attempt scopes with success. The comparison observes terminal
  cleanup. DerpL journals named actions once across replays. Use
  `--filter registered_cleanup` for direct native or Miri runs.
* `node tests/effect/workflow_race.mjs target/effect-reference/node_modules`
  checks token encoding, early failure causes, mixed and all-failed races,
  replay of the first winner, cancellation and joining of a losing activity.
  Use `--filter workflow_race` for direct runs. SQLite closes and reopens
  between a callback and replay. Set `DERP_TEST_PG` for PostgreSQL.
* `node tests/effect/workflow_activity.mjs target/effect-reference/node_modules`
  compares activity entry counts, saved causes, callback results, retry
  exhaustion, interrupt filtering and safe interruption with Effect 4.2.1.
  Add `--miri` for the interpreter. Use
  `--filter suspendable_activity` for SQLite reopen and PostgreSQL replay.
  `--filter activity_ownership` covers lease takeover, nested timers, racing
  wakes, owned errors and compensation after a paused operation.
* `node tests/effect/workflow_registry.mjs target/effect-reference/node_modules`
  compares registered workflows and activities, execution IDs, replay,
  interruption and heterogeneous JSON exits. The SQL test also rejects
  duplicate registrations, malformed inputs and corrupt saved defects.
  Add `--miri` for the interpreter.
* `node tests/effect/workflow_child.mjs target/effect-reference/node_modules`
  drives the upstream test clock, three nested workflows and linked versus
  detached executions. The DerpL test compares both callback addresses, IDs
  and results. Use `--filter child_recovery` and `--filter child_managed`
  for lease recovery, independent heartbeats and remote interruption.
* `node tests/effect/workflow_recovery.mjs target/effect-reference/node_modules`
  runs the actual Effect 4.2.1 SQL queue with both worker entry points.
  It compares duplicate offers, job IDs, tokens, handler inputs, terminal
  outcomes and compensation. Use `--filter queue_recovery` on the DerpL test
  commands for the same cases plus expiry, cancellation and dead letters.
  The first offer encounters a transient error. With `DERP_TEST_PG` the
  DerpL test uses a session-local PostgreSQL trigger to raise SQLSTATE 40001,
  then checks retry, exhaustion and the number of committed jobs.
  Add `--miri` for the interpreter.
* `node tests/effect/workflow.mjs target/effect-reference/node_modules` compares
  identifiers, timers, retry attempts, cleanup and interruption with Effect
  4.2.1. It compares early success and failure, conflicting duplicates, a
  same-name activity, per-attempt tokens and replay before and after submission.
  `request_interrupt` corresponds to `Workflow.interrupt`. The immediate
  case uses `WorkflowEngine.interruptUnsafe`. In this scenario Effect rebuilds
  the compensation during replay and invokes the same action twice. DerpL
  persists the named registration once. The test checks both traces and
  compares the result for an idempotent compensation.


Durable queue worker errors must be JSON encodable. Use
`persistence.last_failure::[E](queue_name, id)` to read a handler error or
permanent rejection, including invalid callback addresses. Expired ownership
prevents diagnostic writes under the same lease rules as acknowledgement.
