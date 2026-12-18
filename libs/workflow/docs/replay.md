# Replay, clocks and children

[Durable workflows](../README.md)

## Replay

The engine re-enters the handler from the beginning with the persisted input.
Keep decisions deterministic. Use a unique name per checkpoint. Give a changed
protocol or codec a new name. Repeating a checkpoint reads its recorded result.

* `ctx.sleep(clock)` returns false while a [clock](#clocks) is pending.
  Return `Suspend` on false. The earliest pending timer schedules the next run.
* `ctx.activity` records a result. `ctx.retry` distinguishes a typed failed
  outcome from a storage error. The [delay policy](activities.md#retry-and-replay)
  receives `RetryMetadata` and the borrowed error. Return a delay in
  milliseconds or `None` to stop. The logical attempt advances after its wait
  completes. Reclaiming a lost attempt preserves its number. On `Waiting`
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
  [slow_activity](../tests/replay.derp) for a job running past its initial
  lease on SQLite and PostgreSQL. Queue delivery renewal and workflow
  heartbeats are independent. Bind `Clock` for the queue API.
* `DurableDeferred[V,F].wait` reads a typed external result. See
  [external callbacks](callbacks.md#external-callbacks) for addressing and delivery.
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
  runs on every exit. `OnExit.Failure` compensates a domain failure, defect
  or interruption. Handle `ctx.finalizer` **before** the ordinary workflow body.
  Each invocation receives the next pending action, last registered first.
  Read its `name`, `exit`, saved `value` and, on success or failure, `result`.
  For a failure, `result` returns the first domain error or first defect.
  Use `action.cause::[X,N]()` to inspect the full initiating cause, including
  an interruption. This read fails on success or if the capacity is too small.
  Return `Finalized` to acknowledge success, or `Die` to acknowledge a
  failed release. A compound failure may contain only defects. Each
  subsequent action still observes the original exit. The last action
  combines nonempty causes in order, removing duplicate encoded entries.
  A lone failed release after success keeps every reason, including repeats.
  A captured defect replaces a successful result. With capture disabled,
  a defect aborts the turn and leaves the action pending for the next
  lease. Cleanup may itself suspend. The final
  outcome is published after all required acknowledgements. Make cleanup
  idempotent. A crash can repeat the last unacknowledged action. When a
  registration and a local business write must be atomic, put both inside one
  SQL transaction.

The application owns journal retention. Remote services, other worker loops and
process supervision remain external.

## Clocks

Use `ctx.schedule_clock(clock)` to start a durable timer and continue working.
It ignores the local sleep threshold. Scheduling the same name again keeps
the first deadline. A zero delay publishes the marker immediately. Scheduling
alone installs no live watch. Use the clock's deferred to wait for it.
Every ordinary suspension retains the earliest unresolved deadline, even
after an early replay that skips scheduling. A failure pause still requires
explicit resumption.

Pass `DurableClock { name: "retry", duration_ms: 500, ..default }` to
`ctx.sleep`. Zero duration completes immediately without writing a checkpoint.
In a driver-bound handler use `clock.sleep(inout ctx)`. A zero duration
completes immediately. In `WorkflowRuntime`, a short sleep checkpoints a
unit activity at the current attempt. A longer sleep schedules the clock
and waits on its deferred. The timer captures the scoped threshold for
the automatic replay it triggers. An explicit limit on that clock only
selects its sleep mode. Inspect the active default with
`ctx.in_memory_threshold()`. See the [timer replay test](../tests/policy.derp).

Managed workers use an interruptible activity for durations up to and including
`WorkerOptions.in_memory_threshold_ms` (default 60000). Set it to zero on
workers which must release their lease for all positive sleeps.
`ctx.with_in_memory_threshold(ms,body)` changes the default for the body
and nested activities. The enclosing policy returns on success or error.
A per-clock `in_memory_threshold_ms: Some(limit)` takes precedence. A completed activity
replays without sleeping. A process that dies during a local wait may repeat
the delay. If the replacement worker requires durable waits, it fences the
old attempt and retains the original due time. An explicitly released
attempt without a deadline starts a new delay.

Set `in_memory_threshold_ms: Some(0)` for a durable sleep. Manual `tick` always
uses this mode because it only advances logical time. Inside `ctx.race`,
every positive sleep uses the durable path so that the arm can yield
the session to its siblings. A persisted timer stays
durable on workers with a higher threshold. Its first call journals the
deadline in Unix milliseconds. Early
explicit resumes preserve it. At or after that time the worker records a
successful deferred and continues. No worker needs to stay alive during the
delay. `clock.deferred()` owns the typed address `DurableClock/<name>`.
Reserve it for the clock in both the checkpoint and deferred namespaces.
Borrow `alarm.gate().exits::[(),1]()` to read the void success Exit, then
dispose the address. A client can call `clock.schedule(workflow_name,id)`
through the bound driver before submission or while the execution is parked.
Scheduling alone leaves the execution unsubmitted. The first deadline wins
for a given workflow, execution ID and clock name. An elapsed early clock
is available to the first handler invocation. Its token has the same address as the Effect clock. On a new lease the
engine publishes elapsed clock markers before entering the handler, including
when a restarted handler reads the deferred directly. A managed live wait
also sees the deadline through its heartbeat. A worker must be running for
the journal to advance.

## Child workflows

Use the child's workflow definition to choose how it runs.

* `child.execute_child(inout ctx, key, input, handler)` claims one due turn
  of exactly that key. The caller handles `RunStatus.Succeeded(value)`,
  `Failed(error)`, `Defected(error)` or `Interrupted`. For `Running`,
  `Queued`, `Suspended` or `SuspendedFailure`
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

For full results use `child.child_exit::[N](ctx,key,input,interrupted)` or
`child.execute_child_exit::[N](inout ctx,key,input,interrupted,handler)`.
Return `Decision.Suspend` on `Waiting`. Pass a ready exit to
[`Decision.from_exit`](activities.md#forwarding-an-activity-exit).
The copyable error type also represents defects. A pure child interruption
becomes the supplied defect. An undersized reader gets `InvalidPayload`.

A parked body inherits defects from children it awaited in that turn, in
join order. Duplicate encoded reasons appear once. Discarded starts do
not contribute. Only the child's own failure sets its `failed` flag. Resume
that child explicitly. Completion wakes the parent after durable cleanup.
See the [restart and proxy comparison](../../../tests/effect/workflow_inheritance.mjs).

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
be private. A later parent joins the first input and receives the same
child result even if it supplies different input. Self links and cycles
are rejected. An interrupted child is observable by its other parents.
An immediate parent interrupt revokes pending linked descendants. Graceful
interruption reaches direct linked children when the parent actually
stops. An active child can finish. A parked child replays under a pending
request, even after restart. Each child that suspends again propagates
the request one level further. A child that finishes keeps its own result.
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
the enclosing live operation. `DurableDeferred.into` releases the watches
created inside the completed body. A concurrent sibling waiting on that same
deferred keeps its watch. Publishing either a success or a typed failure
can therefore interrupt the producer and trigger replay after cleanup.
Use `resolve` for a producer outside the tracked body.

A wait set coalesces repeated registrations of the same name in one epoch.
Nested races and held bodies release the watches they installed on
completion. The caller retains earlier registrations. A different name, an
old epoch or an unrelated workflow cannot interrupt the current operation.
Manual `tick` has no monitor. Its handler needs to return `Suspend` and the
caller must arrange subsequent turns.

See `workflow_background` and `workflow_wake` in the
[workflow tests](../tests/workers.derp). Run
`bin/derp test tests/database/recovery.derp -I libs/testing --filter workflow_wake` for independent SQLite and
PostgreSQL processes, or
`node tests/effect/workflow_wake.mjs target/effect-reference/node_modules`
with optional `--miri` for a comparison against Effect's deferred state and
compensation order.
