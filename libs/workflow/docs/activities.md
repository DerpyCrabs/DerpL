# Activities and interruption

[Durable workflows](../README.md)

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
  calls with the same execution, activity name and logical attempt read
  the saved outcome. Nested activities inherit the attempt automatically.
* `deferred.into(inout ctx, body)` runs a body on every call and returns its
  own outcome. The first completed outcome wins for `deferred.wait(ctx)`.
  A parked body, lost epoch or storage error publishes nothing. A successful
  write and its wake commit together. The callback runs synchronously under
  the workflow's lease and can use the provided cancellation view.
  A parked body keeps the live watches it created. On completion the
  engine releases those watches and preserves any enclosing registrations
  for the same addresses. This also applies to [typed exits and races](callbacks.md#typed-exits).
* `reply.into(writer, inout ctx, body)` accepts a body returning
  `StepStatus[Exit[V,F,D,N]]`. Use `reply.run(writer, inout ctx, inout effect)`
  for a `Computation`. Both return the original result. Local interrupt-only
  failures leave the address open. The journal drops interrupts from mixed
  failures. Explicit `reply.done` retains them.
* `Decision::[V,F].from_step::[N](move step)` forwards a wait or held
  result to the workflow when the defect type is F. A parked step suspends
  and a ready step transfers its value or ordered failure cause.

### Retry and replay

For immediate retries, call
`ctx.retry_immediate::[V,F,D,N](options,elect,body)`. This path needs no
retry name, database or durable timer. Each invocation of the body receives
the current attempt starting at one. Use the same activity name on each
attempt so journaled failures replay under the corresponding attempt number.
The surrounding attempt and failure policy are restored when the call returns.

`RetryOptions[F]` accepts an optional `while_error` predicate, `until_error`
predicate and `times` limit in that order. The limit counts retries after the
initial call. Without any condition, retries continue until success,
suspension, cancellation or an unrecoverable cause. Exhaustion returns the
first domain error of the last attempt. A defect elects every domain error
to a defect through `elect` and bypasses the policy. A wait or pure
interruption also bypasses retries. The [turn test](../tests/turns.derp)
uses an immediate retry with a registered activity and checks its replay.

For predicates that perform work or can fail, use
`ctx.retry_immediate_with::[V,F,D,N](times,elect,keep,until,body)`.
Both predicates return `Result[bool,F]`. A predicate failure becomes
the result immediately. A false `keep` skips `until`. The limit test comes
last, including on the final failed attempt.

For a typed schedule, use `ctx.retry_scheduled` with a `StepSchedule`,
its service value and a `ScheduleScope[F,F]`. Bind the same scope as
`CurrentMetadata[F,F]` in the body. The factory opens once per turn.
A schedule cursor can own resources. The driver disposes an opened cursor
when it leaves the turn, including on suspension and error.
Each failed attempt reads a checkpointed timestamp, steps the schedule,
then applies the while predicate, until predicate and retry limit in order.
A factory and each step have independent deterministic random streams.
The next body sees the previous error as both metadata input and output,
even when the schedule produces a different type. The scope restores
the enclosing metadata on return. A schedule or predicate error replaces
the failed exit. A stopped schedule returns the original exit.
Use the same error type for the body, schedule and predicates. A factory
error surfaces on the first schedule step. If the body succeeds immediately,
there is no step and the factory error stays unobserved.
See the [registered retry test](../tests/policy.derp) for a complete example.

Use `activity.retry(inout ctx, policy, body)` for a single scheduled activity. The
body receives the same `inout Instance` as `execute`. For example, the
following operation tries up to three times. It gives each attempt a
different deferred address and waits ten milliseconds between failures.

```derp
let payment = Activity::[i64,i32] { name: "payment", ..default };
return payment.retry(inout ctx, |meta, error| {
    if error == 7 && meta.attempt < 3 { return Some(10i64); }
    return None;
}, |inout local| {
    let gate = DurableDeferred::[i64,i32] { name: "approval" };
    let name = try gate.attempt_name(local.current_attempt());
    defer (move name).dispose();
    let reply = DurableDeferred::[i64,i32] { name: name.as_slice() };
    return reply.wait(local);
});
```

For a composition returning `StepStatus[Exit[V,F,D,N]]`, use
`ctx.retry_exit::[V,F,D,N](name, elect, policy, body)`. Give the retry a
unique name. The composition runs again from the beginning on replay.
Each activity inside it reads its own completed attempts. Journal external
effects individually. The first typed error reaches the policy. Any defect
bypasses the policy and elects typed errors to defects. A pure interrupt
also bypasses it. The caller handles the final exit, for example with
`Decision.from_step`.

The policy takes `RetryMetadata` and the borrowed error. Return `None` to
stop, `Some(0)` to continue immediately or a positive delay in milliseconds
to use [DurableClock.sleep](replay.md#clocks). A negative delay is invalid.
Manual ticks and long managed delays park until the original deadline.
Reserve `Activity.retry/<name>/<attempt>` and the matching
`DurableClock/` address for the timestamp and wait. Use a new workflow
version when changing policies or checkpoint formats.

* `local.current_attempt()` starts at one. Parking, lease takeover and an
  activity's internal interrupt retries keep the same number. The outer
  instance regains its prior attempt after the body returns.
* The policy runs again on replay with saved errors and timestamps.
  `start_ms` is the first failure time, `now_ms` the current failure time,
  and `elapsed_ms` and `since_previous_ms` are differences from the first
  and previous times. Copy the metadata into a mutable variable and call
  `random()` for deterministic draws seeded by execution, name and attempt.
  Rebuild policy state on each workflow turn.
* `local.retry_metadata()` is `None` on attempt one. Later bodies see
  the previous decision including its selected `delay_ms`. The current
  decision has no delay yet and passes zero to the policy.
* The retry region suppresses failure suspension for its own execution.
  Unhandled exhaustion reaches the workflow's failure policy. An explicit
  resume replays recorded failures, so recovery code can handle the error
  without repeating completed work.

See the [retry schedule test](../tests/retry.derp) for a nested activity
that suspends partway through its second attempt.

### Parallel activities and suspension

`ctx.activities::[V,F](names, lease_ms, limit, body)` drives independent
journaled operations. Each name identifies one ordinary `Activity.execute`
checkpoint. The list must contain distinct nonempty names and the concurrency
limit must be positive. With `std.linux.task.UNBOUNDED`, each remaining name
can use a native worker. Empty input succeeds with an empty vector. The
driver holds one database session. A worker runs
`body(index, attempt, stop) -> Result[StepStatus[Outcome[V,F]],SqlError]`
on a thread. Pass it shareable state and use its cancellation view during
blocking I/O. It receives no database session or nested `Instance`.
For a first-success race with journal access in each arm, use
[concurrent workflow operations](callbacks.md#concurrent-workflow-operations).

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

### Racing registered activities

Call `catalog.race_all::[V,F,D,N](inout ctx,name,names,elect)` with a
nonempty list of distinct registered names. Each activity uses its own
services and decoder. Their decoded exits must fit the common result
types. The race uses the current attempt for each activity and saves the
winner or combined failure under `raceAll/Activity/<name>`. Replaying that
address returns the saved exit. Keep the name and result types stable.

The engine looks up the race before resolving the individual handlers.
A worker recovering a recorded winner can continue with an empty activity
catalog. A parked loser keeps its logical attempt and has no saved exit.
Replaying the race leaves that activity untouched. On a cache miss the
engine checks every registration before starting any arm. A missing handler
returns `SqlError.NoRows`. See the [PostgreSQL restart test](../tests/race_restart.derp).

With [WorkflowMemory](execution.md#scoped-background-execution), registered
arms run concurrently with independent activity scopes. The first success
cancels the other arms and waits for their cleanup before returning.
Forward each arm's cancellation token to blocking calls. Each result type
must be `Send`. Choose a reason capacity large enough for an all-failure
result. A parked arm contributes no domain error.

The caller-driven runtime and single-session driver visit arms in order.
Return `Waiting` to let the next arm run while one is parked. For parallel
callbacks with independent managed SQL sessions use `ctx.race_concurrent`.

### Metadata and explicit defects

Each annotation call returns a new definition. Register the returned value
to capture its annotations, including the two policy keys. Each
process must install its own definitions. Metadata belongs to code and
can change on deployment. It does not change run IDs or checkpoint names.

```derp
import std.core.telemetry.{Attributes, Value};

let base = Workflow::[i64,i64,i32] { name: "payment", ..default };
let paused = try base.annotate("SuspendOnFailure", Value.Bool(true));
var fields = Attributes.new();
let _ = fields.text("summary", "Authorize payment");
let payment = try paused.annotate_merge(fields);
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
last cleanup does `poll` report `RunStatus.Defected(x)`. The proxy exposes the
value to RPC clients, so choose a safe, serializable description.
Panic, process death and database errors remain separate from this protocol.

`Activity[V,F].execute_exit::[D,N](inout ctx, exhausted, elect, op)` accepts
`StepStatus[std.core.cause.Exit[V,F,D,N]]`. The journal stores success or the first
recoverable error. If any defect is present, `elect: fn(F) -> D` converts
each typed error to a defect. The checkpoint preserves their order.
Replay reads the saved result without invoking `elect`.
Choose a positive reason capacity `N` and use the same compatible codecs
across workers. Success may own resources. `F` and `D` must be copyable.
An incompatible stored value fails with `InvalidPayload`. A checkpoint
name used for this operation cannot also identify an outcome-only activity.

If the operation returns a cause containing interruption, the worker
schedules another invocation of the same logical attempt durably. The default allows ten retries with delays starting
at 400 ms and increasing by a factor of 1.5 to a 10 s cap.
`interrupt_retry: Some(policy)` replaces the default. The callback receives
the internal attempt starting at one and the ordered JSON cause for **every**
failure. Return `Some(delay_ms)` to retry or `None` to stop. A negative delay
is invalid. Exhausting an interruption produces the caller's typed
`exhausted` defect. Returning `Waiting`, losing the lease or stopping a worker
does not consume an interrupt retry. The run can release the connection
between attempts.

`activity.run::[D,N](inout ctx, exhausted, op)` runs the uncached body with
the same policy and cancellation token. Delays here wait locally. This path
returns the original failure cause unless interruption retries ran out.
`catalog.run_encoded(name,inout ctx)` applies error election and the
registered Exit encoder to a fresh invocation. `catalog.execute_encoded`
dispatches through `ExecutionDriver` at the current logical attempt. The SQL
driver journals the result. A registered action can use the bound driver
to read a deferred. Both paths leave suspended work without a completed exit.

Use `catalog.execute::[V,F,D,N](name,inout ctx)` to decode a typed exit
through the same driver. Bind `Tracer`, `ActiveSpan` and `Clock`. A named
span with the `executionId` attribute covers dispatch and decoding, including
cache hits. See the [registered quote activity](../tests/automatic.derp).

Like workflows, activities retain their original annotations when you derive
a new definition. Registration copies the merged attributes.

### Activity codecs

An `ActivityRegistration` keeps the services needed by its `ExitSchema`.
Use `encode_field` or `decode_field` with `ActivityField.Success` or
`ActivityField.Error` and one JSON value. Encoding reads application JSON
and returns wire JSON. Decoding reverses the transformation. Dispose the
returned buffer. A custom field encoder must write exactly one JSON value.

`encode_exit(bytes,partial)` and `decode_exit(bytes,partial)` operate on a
whole Exit. With `false`, the declared defect type `D` must accept every
defect. With `true`, defects can be arbitrary JSON, including null and
objects with additional keys. Both modes transform every domain error and
preserve reason order and duplicates up to capacity `N`. The partial codec
is useful when forwarding an opaque defect. Typed replay still requires
the full schema. See the [mixed cause example](../tests/catalog.derp).

### Operation tracking

Each turn starts with `ctx.activity_count() == 0` and a closed latch.
`ctx.wrap_activity_result(|| work(),is_suspend)` counts the operation until the callback
returns, including error returns. The first entry closes the latch and the
last release opens it. Inspect that state with `ctx.activity_latch_open()`.
After acquiring or adopting a registration, `wrap_activity_result` checks
cancellation before calling the body. Cancellation releases the registration
and returns `SqlError.Aborted` without invoking the body or its predicate.
Registered activity dispatch, projected child calls, deferred waits and
`ctx.activities` share this count. A cached batch still registers and
releases each checkpoint. Named activity bodies and held deferred bodies
start with a separate closed latch and zero operations. A race holds one
registration across the lookup, body and publication. A hit releases it
after decoding the saved exit. On a fresh turn this opens the latch even
when no arm starts.

Use
`ctx.with_activity_state` to lend the turn's `InFlight` to scoped workers.
The workers can share the counter without borrowing a database connection.
`state.arrive()` returns an owned latch ticket. Poll it, wait with a
deadline and cancellation, or register its readable interest. Dispose it
after use. A later operation cannot revoke an admitted ticket.

`state.run(deadline,stop,body)` counts the callback and releases its
registration before returning a ready step or an error. For a waiting step,
it releases first, waits for siblings to finish and rechecks the count.
Use this at a sibling boundary. Waiting inside an enclosing registration
on the same thread would prevent the enclosing operation from finishing.
The predicate on `wrap_activity_result` runs after release. Returning true
waits for the count to reach zero. For synchronous nested work use
`|value| false`. A suspended `WorkflowResult` or `ResultEncoded`
contributes its reasons even when the predicate returns false. This
leaves the failure flag unchanged. Read the accumulated reasons with
`ctx.suspension_cause::[D,N]()`. A projection error leaves them available
for a larger capacity. On an ordinary SQL suspension the journal combines
the observed reasons with paused children in join order, removing duplicate
encoded reasons. The [worker tests](../tests/operations.derp) exercise
the sibling barrier.

Use `ctx.with_pending_activity(dispatch)` to count preparation before
dispatch. The callback receives a scoped instance whose first
`wrap_activity_result`, held deferred or race adopts the reservation.
A second adoption returns
`SqlError.Invalid`. If dispatch returns without adopting, the outer scope
releases the reservation. Projected child calls count key construction
and encoding this way. Both joined and discarded children check cancellation
before dispatch. A cancellation during encoding leaves no child to
resume. The [boundary test](../tests/boundaries.derp)
covers early failure, release and cause projection.

`CaptureDefects` defaults to true. The local drivers preserve
[escaped activity exits](execution.md#local-finalizers-and-compensation)
and do not memoize cancellation. In SQL, when capture is false, an activity still returns its
defect to the caller but leaves the step uncommitted. An escaping
`Decision.Die` returns `SqlError.Aborted` and leaves the run available after
lease expiry. Handle the original cause inside the operation if it is needed
for diagnostics. `SuspendOnFailure` takes precedence over that policy.

Run `node tests/effect/workflow_activity_exit.mjs target/effect-reference/node_modules`
with optional `--miri` and `DERP_TEST_PG` to check the wire results against
Effect, including recovery on a fresh connection and a distinct worker.

### Forwarding an activity exit

When the activity and workflow share the same success type and both
failure channels use the workflow's copyable `X`, pass the checkpoint
directly to `Decision.from_exit`. For example, a handler with
`S = i64`, `X = i32` and four reason slots can finish with this match.

```derp
return match move step {
    StepStatus.Waiting => Ok(Decision::[i64,i32].Suspend),
    StepStatus.Ready(exit) => Decision::[i64,i32].from_exit::[4](move exit),
};
```

The conversion transfers an owned success. In a failure it keeps all
domain errors and defects in their original order, including duplicates.
Mixed interruptions drop out at the workflow boundary. A pure interrupt
or empty cause returns `SqlError.Aborted` and leaves the lease recoverable.
To interrupt an execution durably, use the workflow controls.
When capture is disabled, any defect in the cause can abort the turn.
Failure suspension still has priority.

The [recovery test](../tests/compound.derp) waits for an external callback
after the activity fails. A new worker reads the checkpoint on replay and
forwards its exit without repeating the activity.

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
`Activity.retry` records each completed failure before applying its policy.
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
  `Waiting`. Return `Suspend` to apply the persisted interrupt. A parked or
  queued run becomes runnable with this request pending. Keep a worker
  available for the replay and any cleanup. `ctx.interrupted()` is false
  in the body and true in cleanup for an applied interruption. Cleanup
  can start its own activities.
* `interrupt(key)` revokes the active execution, propagates to linked children
  and schedules registered cleanup. On the next ownership check, a managed
  worker signals the callback and starts a fresh scope for cleanup. An external
  call already in progress may still have side effects. `abandon(key)` skips
  pending cleanup.
