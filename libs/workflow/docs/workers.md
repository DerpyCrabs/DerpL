# Running workers

[Durable workflows](../README.md)

## In-memory execution

After registering handlers on `WorkflowEngine`, use
`engine.memory::[A,C](deadline, poll_ms, concurrency, services, program)` to
run a client with a group of workers. Each invocation installs an isolated
SQLite journal and binds both `Database` and `ExecutionDriver` on the client
thread. Pass `()` when the program needs no client services.

```derp
fn program(amount: i64, stop: Cancellation) -> Result[i64,EngineError]
    can(Database,ExecutionDriver,Alloc,Block,Ffi,LockLevel <= 65535) {
    let flow = Workflow::[i64,i64,i32] { name: "Memory", ..default };
    let _ = try flow.submit("order", amount, 0) else |e| return Err(EngineError.Store(e));
    let state = try flow.await_complete("order", Schedule::[1].spaced(2000000), None, stop);
    return match state {
        RunStatus.Succeeded(n) => Ok(n),
        _ => Err(EngineError.Store(SqlError.Invalid)),
    };
}

let result = engine.memory::[i64,i64](Some(end), 5, 1, 40, program);
```

Set `concurrency` to the number of simultaneous top-level handlers. Zero
is invalid. One runs them in sequence. If a running handler waits for
another execution in the same journal, leave a worker free to run it.
Durable suspension frees the current worker.

Worker failure requests client cancellation. Returning from the program
stops and joins all workers and heartbeats before releasing their connections.
All journal contents disappear on the last close. Reusing the registry in
another call starts with an empty journal. Use file or server storage if
pending work, deferred replies or compensations must survive scope exit.
The worker polling interval and the client's observation schedule are
independent. On a shared memory journal the client and heartbeat yield
when SQLite reports a busy lock preparing or stepping an autocommit
statement. This lets the writer release the lock even when Miri runs
all tasks on one host thread. The wait observes cancellation
and the scope deadline.
After five seconds of contention the original lock error reaches the
caller. The engine never replays a transaction or a workflow callback
to resolve contention.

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

On PostgreSQL each activity claim, result publication and retry release
locks the parent run and checks its active epoch before changing the step.
Replay after a deferred completes takes the same locks in the same order
before releasing unfinished step leases. A durable timer locks its deferred
first, then the run, then the step. Converting an interrupted short sleep
retains its first deadline. Repeated scheduling leaves that deadline intact.
The lock ends with the transaction. User activity code runs outside it.
SQLite checks the epoch in the writer statement.

When a managed worker stops through cancellation or a deadline, return `Err(SqlError.Aborted)` from the
cancelled handler after releasing its resources. Once the handler and
heartbeat have joined, the worker requeues an unfinished run it still owns.
A replacement can claim it immediately and read committed activities.
Unfinished activities keep their own deadlines. A handler that returns a
normal decision during shutdown can still commit it. Cancelling the worker
does not request a workflow interrupt or reopen a completed run.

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

The [workflow_owner_scope test](../tests/registry.derp) uses an event handle
and owned strings, transfers a lease between connections, and resumes
durable cleanup. Run
`node tests/effect/workflow_scope.mjs target/effect-reference/node_modules`
to compare close order with Effect. Add `--miri` for the interpreter
and set `DERP_TEST_PG` to include PostgreSQL.

## Registered workers and tree recovery

Use a `WorkflowEngine` to run multiple workflow types on one worker. Register
each versioned name, including children that normally run inline. Installing
a replacement disposes the previous binding and updates the heartbeat
interval. The next SQL claim uses the latest handler, including on recovery.
Keep wire formats compatible within a name. The
registry owns a copy of the name and a typed function pointer. The handler
borrows its payload, just as in `Workflow.run`. It can use `Database`, `Alloc`,
`Block`, `Ffi` and `Panic`. The process supplies the bound database at dispatch.
For a handler with dependencies, use
`engine.register_with(flow,move services,handler)`. The first handler argument
borrows the service record. Its other arguments are the instance and payload.
Service handlers also receive the registry as `ExecutionDriver`. Use a
[registration layer](execution.md#registration-layers) to assemble several
definitions with a common service environment.

Call `activity.make::[D,N,R,Enc,Dec](exhausted,elect,move services,handler,schema,writer,reader)`
to create an owned `ActivityRegistration`. The service record must be
`Send + Sync` with infallible disposal using at most Alloc. Construction
consumes it on every return. The writer encodes new checkpoints and the
reader validates replayed data and decodes typed driver results. The schema
documents from `describe` reflect the static application types.

Use `entry.run_encoded(inout ctx)` to run a fresh body, or transfer ownership
with `catalog.install(move entry)`. Installation consumes the registration
even on a duplicate name. Use `catalog.with_registration(name,body)` to
borrow an installed entry and its [codecs](activities.md#activity-codecs)
inside a callback. An unknown name returns `None`. Each replacement process
builds its own registry.

A workflow can own an entire activity registry. Construct it once at worker
startup. A suspended workflow then reuses the same handlers on every replay
in the process. The [registry example](../tests/registry.derp) also binds a
string to one activity and reads it through the captured service record.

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
defect and maximum number of reasons in a cause. Both `execute` and `poll`
retain every ordered terminal reason. An undersized client reports
`EngineError.Store(SqlError.InvalidPayload)`. Errors and defects must be
copyable. Dispose any owned success value returned in an exit.

Custom drivers receive a borrowed `DriverOperation`. `Submit` and `Control`
must return `None`. `Execute` and `Poll` return optional owned JSON result
envelopes checked against the client's codecs. An absent response triggers
a cancellable probe after 10 ms. Only `Suspended` requests a retry delay.
`Wait` may wake early or wait until its deadline. The next `Execute` repeats the same bytes and address with the
observation flag set. This permits transports to retransmit idempotently.
The SQL implementation submits only on the first observation, checks the
key against the address before writing, and uses PostgreSQL notifications
with a read after subscribing. On SQLite a long driver wait checks for a
terminal result every 25 ms. These checks do not advance the schedule.
Waiting requires a connection outside a
transaction. A driver's `child` method receives the parent instance, address,
key, encoded input and optional discard link. A pending join registers the
wake before returning `None` or an owned `Suspended` envelope. Both become
`StepStatus.Waiting`. A completed join returns an owned `Complete` envelope.
Discard always returns `None`. The built-in worker commits admission and
linkage together. See [custom execution drivers](execution.md#custom-execution-drivers)
for registration, activities, deferred exits and clocks. The
[driver comparison](../../../tests/effect/workflow_driver.mjs) covers retry
and exhaustion.

A caller that does not know the generic arguments can work by name.

* `worker.describe(name)` returns a `Definition` with an owned name, a copy
  of annotations and JSON Schema documents for the payload, success and
  error. Dispose the definition after use. A definition remains valid if the
  registry is dropped. Workflows may use scalar payloads.
* For [definitions with projected keys](execution.md#definitions-with-projected-keys),
  `worker.idempotency_key(name,bytes)` and
  `worker.execution_id_from_payload(name,bytes)` decode wire JSON through
  the worker service. Both return owned strings without submitting work.
  `worker.submit_payload(name,bytes,now_ms)` derives the address and admits
  the first input. A later valid payload with the same key joins that run.
  These operations require a projection. Supplying an explicit key to
  `submit_encoded` on such a registration checks it against the projection.
* `worker.execute_payload(name,bytes,deadline,stop)` joins the projected run
  under the registered retry schedule. Use a separate dispatcher, such as
  the one started by `memory` or `scoped`. Dispose the returned JSON
  `Complete` envelope, including when its exit is a failure. A deadline or
  exhausted schedule ends only this wait.
* `worker.recover_encoded(name,id,options,stop)` drives the stored execution
  and its linked graph. It verifies the name and ID before claiming work.
  An unknown registration returns `Unregistered`. A missing run or a run
  belonging to another name returns `Store(SqlError.NoRows)`. Recovery
  returns the owned terminal envelope without projecting a new payload.
* For explicit-key registrations, `worker.execution_id(name, key)` hashes the same idempotency key
  as the typed client. `worker.submit_encoded(name, key, bytes, now_ms)`
  decodes the JSON on every submission. A valid retry returns the original
  execution ID even when the decoded payload changes. Malformed input
  returns `EngineError.Store(SqlError.InvalidPayload)` even for an existing ID.
* `worker.poll_encoded(name, id)` returns an owned JSON `Workflow.Result`
  or `None` before a result is available. Timed waits count as suspended. The registered codec validates
  each terminal error and defect, including later reasons in a compound
  cause. A paused activity can have a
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

Use `ActivityRegistry.register::[V,F,D,N](activity, exhausted, elect, handler)` to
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

* `worker.tick(name, id, now_ms)` runs at most one due turn for that name
  and ID. A malformed ID or unknown name is an error. When another worker
  holds the lease or no matching turn is due, it returns false. The caller
  supplies UTC milliseconds and renews long operations. This entry point
  can resume an existing registration after reopening the journal. Run it
  for each child separately or use `recover` to drive a linked graph.
* `worker.run(options, stop)` serves all registered names by earliest due
  time, including unfinished finalizers and expired claims. Unknown names
  remain available for other workers. An empty registry is invalid.
* `worker.scoped::[A,C](options, concurrency, services, program)` runs the registry for
  the lifetime of a cooperating client. The callback starts on a scoped
  thread after the monitor can read the journal. A plain function takes
  the borrowed Sync services and a cancellation view and returns
  `Result[A,EngineError]` with a Send result. It receives a separate
  connection as `Database` and the registry as `ExecutionDriver`. It can
  submit work, read results and send callbacks. The registry drives
  recovery on the caller's connection and opens one more for each additional
  worker. Each worker also opens a heartbeat connection. With N workers,
  budget 2N + 1 journal connections including the client. A limit of one
  uses the caller as the sole dispatcher. Zero fails before client startup.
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
* Each worker owns a heartbeat connection for its lifetime. The
  shortest registered lease bounds the heartbeat interval. Each claim uses
  the policy and lease duration of its workflow. Selection gives no ownership.
  The guarded update and epoch checks decide which worker may publish.
  Each worker invokes one top-level handler at a time. On PostgreSQL a
  competing row lock skips that claim. The worker looks for another due
  execution before sleeping. Targeted recovery checks the whole linked
  graph again before reporting completion. Other synchronous SQL can
  still wait on a transaction.
* During an interrupted child's cleanup, handle `ctx.finalizer` before
  ordinary work. The cleanup can suspend on a durable callback, survive
  process death and resume in another worker. A crash after an external
  write but before `Finalized` can repeat the action. Deduplicate it by
  execution ID and cleanup name. The [process test](../workflow_tests.derp)
  kills the owner after a refund, then recovers through two terminal ancestors.
