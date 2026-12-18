# Callbacks and races

[Durable workflows](../README.md)

## External callbacks

Create a `DurableDeferred[V,F]` with a stable name. After `install()` a producer
can resolve it **before submission**, even if no worker is running. The callback
does not create an execution. Submit the same workflow and business key to
run it later. The [producer and consumer tests](../tests/replay.derp) exercise
both orders of delivery. For protocol inspection, `type_id()` on the gate,
its `DeferredKey` and its `DeferredExit` returns the same deferred type ID.
The parsed `DeferredToken` exposes its distinct token type ID.

* `gate.token_from_key(flow, key)` derives the same execution ID as `submit`.
  Use `gate.token_from_payload(flow, payload, derive)` when the key comes
  from a typed input. The callback returns an owned key. Inside a handler
  use `gate.token(ctx.workflow, ctx.id)`. The unpadded base64url token
  encodes a JSON array of workflow name, execution ID and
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
  when a callback arrives just before suspension. The first external
  delivery for any name at this workflow and execution ID requests replay.
  This also wakes a plain suspension after a read-only lookup. Preemption
  of active work requires a matching live watch. Duplicate deliveries,
  completed runs and failure pauses produce no automatic replay.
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

## Typed exits

Use `let reply = gate.exits::[D,N]();` for standard Effect Exit JSON or
construct a `DeferredExit[V,F,D,Enc,Dec,N]` with the gate and a
`persistence.ExitSchema`. The [example](../tests/deferred.derp) uses
different services to encode and decode successes and each typed failure.
Use `()` for the default services.

* `reply.done(writer, flow.name, token, exit)` checks the route and encodes
  before the first-write decision. An encoding error leaves storage untouched.
* `reply.result(reader, ctx)` reads without registering a wait.
  `reply.wait(reader, ctx)` counts the await before lookup and installs a
  durable watch on a miss. Each read decodes afresh.
  The caller owns the success. Errors and defects are copyable. A bad field
  or more than N reasons returns `InvalidPayload` without changing the row.
* `reply.gate.key()` gives a name-only view for reading the stored bytes.
  Use `dyn DeferredCodec[Enc,Dec]` to transcode different payload types
  between ordinary Exit JSON and their storage representation.
* Use one codec per address. The two-channel `Outcome` representation used
  by `gate.resolve` and `gate.wait` has a different wire format.

With a bound execution driver, use `reply.deferred_result(reader, ctx, wait)`
for a passive read or an await. `ctx.awaited_deferreds(name)` counts repeated
awaits in this turn, including hits. A passive read leaves the count unchanged.
`ctx.mark_completed(name)` records a name in the turn's explicit completion
set and returns whether it was new. `ctx.completed_deferred(name)` tests that
set. A leased SQL turn records the name when it publishes a held deferred
or race exit. Reading an existing exit on replay leaves the set unchanged.
A named SQL activity has its own wait log and completion set. Its waits
remain durable even after its local log is released.

`reply.into_driver(writer, inout ctx, body)` holds the enclosing operation
while the body runs and publishes its exit through the driver. On a leased
turn it uses the SQL hold and lease fence. The first publication wins and
every invocation returns its own result. The inner body shares the enclosing
waits and completion set. When it finishes, only its own waits are released.
If it parks, they remain visible until the enclosing hold finishes or the
turn ends. Replay starts with fresh counts and an empty set.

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
  are omitted. If the continuation suspends on another deferred, the first
  delivery of a late loser wakes the workflow. Replay reads the saved winner
  even when the loser comes first in declaration order. Duplicate delivery
  requests no further replay.
* `race.activities(inout ctx, names, lease_ms, handler)` starts up to N
  concurrent calls. The handler takes `(index, attempt, stop)` and returns
  `Result[StepStatus[Outcome[V,F]],SqlError]`. The caller owns the database
  session. Arrange a callback, [clock](replay.md#clocks) or explicit resume
  for arms that return `Waiting`. They keep their logical attempt.
* The first success cancels and joins its siblings. If no arm succeeds,
  domain failures retain completion order. With `SuspendOnFailure`, a
  failing arm parks for retry. If all arms park, return `Decision.Suspend`.
  An outstanding lease delays a failure decision until takeover. A storage
  error cancels the group and leaves unfinished leases recoverable.
* The winner, completed checkpoints and release of parked or cancelled
  leases commit together. An unfinished arm can run again individually.
  Keep external effects idempotent and observe cancellation during I/O.
* Both races return `StepStatus.Ready(exit)` or `StepStatus.Waiting`.
  Saving the race exit requests one replay if the continuation parks.
  Reading it again requests none. Reserve `raceAll/<name>` for callback
  races and `raceAll/Activity/<name>` for activity races.

## Racing workflow operations

Use `ctx.race::[V,F,D,N](name, count, elect, body)` for a nonempty race
whose arms need the workflow session. The callback receives a zero-based
index and a borrowed `inout Instance`. It can run a sequence of operations,
including other races. Each arm returns a
`Result[StepStatus[std.core.cause.Exit[V,F,D,N]],SqlError]`.

```derp
import workflow.{DurableClock, DurableDeferred, Instance, StepStatus};
import std.core.cause.{Exit};
import sql.{Database, SqlError};

fn as_defect(code: i32) -> i32 { return code; }

fn quote(inout ctx: Instance)
    -> Result[StepStatus[Exit[i64,i32,i32,2]],SqlError] can(Database,Alloc,Block,Ffi) {
    return ctx.race::[i64,i32,i32,2]("quote",2,as_defect,|index,inout arm| {
        if index == 0 {
            let price = DurableDeferred::[i64,i32] { name: "price" };
            return price.exits::[i32,2]().wait((),arm);
        }
        let limit = DurableClock { name: "limit", duration_ms: 2000, ..default };
        if !(try arm.sleep(limit)) { return Ok(StepStatus::[Exit[i64,i32,i32,2]].Waiting); }
        return Ok(StepStatus::[Exit[i64,i32,i32,2]].Ready(Exit::[i64,i32,i32,2].Success(100)));
    });
}
```

Deliver `price` through `price.exits::[i32,2]().done`. The timer supplies
a fallback quote of 100. If both arms park, return `Decision.Suspend`. A later turn
tries both arms again until one succeeds. The engine saves the first success
under `raceAll/quote` and skips the body on every subsequent call. Keep the
race key separate from the keys of all its inputs. Changing any wire type
requires a new key.

For service-dependent checkpoints use `race_with` or `race_concurrent_with`.
Pass the schema, writer and reader after `elect`. The first call returns
the original exit. Replay decodes the saved exit with the current reader.

* Arms run in index order on one session. Each must return promptly on
  `Waiting`. A blocking operation delays later arms. Inside `ctx.race`, `sleep`
  journals even a short delay so other arms can start. A ready success skips
  all later arms. Use `DurableRace.activities` for concurrent blocking calls
  which only need a cancellation view. For SQL access in each arm, use
  [concurrent workflow operations](#concurrent-workflow-operations).
* A parked race keeps its watches and the earliest retry, lease or child
  deadline. Settling releases only the live watches installed inside the race.
  An enclosing wait on the same address stays active. Independently submitted
  children, queue jobs, timers and saved checkpoints survive a losing arm.
  A late notification can schedule replay but cannot replace the saved exit.
* Map different activity types into a common tagged enum for each channel.
  The winner can own its value. Errors and defects must be copyable.
  The [order example](../tests/effects.derp) races an owned receipt against
  a numeric code and combines failures from two different activity schemas.
* If no success is available, failures retain arm order and duplicates.
  A defect promotes domain errors using `elect`. The caller sees explicit
  interrupt reasons, while the journal drops them and never saves an
  interrupt-only exit. Parked arms contribute no reason. The positive
  capacity `N` bounds accumulated reasons. Overflow returns `InvalidPayload`
  without saving a partial failure. A later successful arm can still win.
* Storage errors abort the call. A completed inner checkpoint can survive
  even if saving the enclosing race fails. Use idempotent operations and a
  stable name for each checkpoint. The first publication requests one
  replay if the continuation parks.

## Concurrent workflow operations

A managed handler can call `ctx.race_concurrent::[V,F,D,N]` when one arm
may block while another uses the journal. Use it with `execute`, `run` or
a registered worker. A manual `tick` has no worker source and returns
`SqlError.Invalid` for this operation. Budget one thread and SQL connection
per arm in addition to the worker and monitor connections.

The callback receives an index, a mutable workflow instance and its own
borrowed client. Bind that client inside the callback. For example, these
two arms each run a typed activity waiting for a different external reply.

```derp
fn first_reply(inout ctx: Instance)
    -> Result[StepStatus[Exit[i64,i32,i32,2]],SqlError] can(Database,Alloc,Block,Ffi,Panic) {
    return ctx.race_concurrent::[i64,i32,i32,2]("first",2,as_defect,|index,inout arm,db| {
        with Database = db;
        let op = Activity::[i64,i32] { name: if index == 0 { "east" } else { "west" }, ..default };
        return op.execute_exit::[i32,2](inout arm,99,as_defect,|inout local| {
            let gate = DurableDeferred::[i64,i32] { name: if index == 0 { "a" } else { "b" } };
            return gate.exits::[i32,2]().wait((),local);
        });
    });
}
```

Import `Activity` from `workflow` alongside the types in the previous
example. The worker callback is `sync scoped`. It can capture shared
`Sync` values and use the worker's allocation, blocking and FFI capabilities.
The winning value must be `Send` and may own storage. Errors and defects
are copyable and `Send`. Keep transactions local to each callback and
close them before returning. Use distinct checkpoint names across arms.
An arm can call `race_concurrent`, `execute_child` and `execute_child_exit`.
Each nested arm binds its own client. An inline child uses the calling
arm's session and a separate heartbeat thread and connection. The worker
deadline applies at every level. The callback has `Panic` for thread joins.

* A success or storage error cancels siblings. Observe `arm.cancellation`
  during blocking calls. The coordinator joins the workers before it
  returns. Synchronous SQL and uncooperative operations can delay the join.
  Short managed sleeps can use the interruptible local path in these arms.
* Each activity publishes its own checkpoint. A committed inner effect
  survives cancellation and restart. Settlement releases unfinished claims
  for the exact arm and step epochs. An interrupted worker that cannot
  finish cleanup leaves the claim recoverable after lease expiry.
* A parked inner group transfers its watches to its enclosing arm.
  A completed child, runnable inline child, retry deadline or callback
  can preempt a blocked sibling and restart the turn. Settlement drops
  that group's watches. Return `Decision.Suspend` if the group parks.
  Waits inside an activity do not preempt a running sibling.
* Cancelling an inline driver joins its monitor and handler. A child still
  leased by that driver returns to the queue with its checkpoints intact.
  Another caller can claim it immediately. If the winning branch skips
  this child on replay, register a worker to finish it independently.
* The durable key, bounded failure codec and replay behavior match
  `ctx.race`. Failures accumulate in completion order. If a race settles
  successfully, a replay reads its value without starting more workers.

See the [session test](../tests/sessions.derp) for a callback competing
with a blocking activity and the [nested race test](../tests/nested.derp)
for child recovery and replay across SQLite reopen.
