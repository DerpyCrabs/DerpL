# Queues and SQL outbox

[Persistence](../README.md)

Use `store_failure()` on SQL or Redis processing errors to extract the
backend cause from a lease or settlement failure. A handler failure alone
returns `None`. Settlement failures also retain the handler error.

## Interchangeable stores

Create a factory from a `MemoryQueueStore`, a `SqlQueueLayer`, an
[`EffectQueueStore`](#sharing-a-queue-with-effect), a
[RedisQueueStore](redis.md#redis-queues) or an application implementation
of `PersistedQueueStore`. The factory borrows that provider. A later binding
of the same service cannot redirect the queue. Multiple factories over one
provider share the same named queues. The name and the provider stay
borrowed until the callback returns.

```derp
let factory = make_factory::[MemoryQueueStore](store);
let index = NamedQueue::[i64] { name: "index", ..default };
let receipt = factory.make::[i64,Result[Offered,OfferError]](index,|jobs| {
    return jobs.offer(7,OfferOptions { id: Some("document"), delay_ms: Some(0), ..default });
});
let sent = try move receipt;
defer (move sent).dispose();
```

For the native SQL outbox use `SqlQueueLayer.open(move client)` to install the journal before
use. With an already migrated database, construct `SqlQueueLayer { client: move client }`.
The layer owns the session. Check `(move layer).close()` after the last
operation. The low-level `SqlQueueStore {}` uses the current `Database`
binding for callers that manage their own transactions and sessions.

`factory.provide::[I,R](input,run)` calls a named function with the factory
and input, binding the same provider as the low-level `PersistedQueueStore`.
The [capture test](../tests/queue_layers.derp) mixes typed and raw publication
under a different ambient SQL session and store.

An offer reports local validation and encoding errors as `OfferError.Encoding`.
`OfferError.Store` carries a `PersistedQueueError`. This error identifies an
offer or cleanup failure and exposes `tag()`, `type_id()`, `message()` and
the original `TakeError` through `cause()`.

`jobs.take::[A,E](options, stop, handler)` borrows a `QueueDelivery[T]` and
passes the handler a cancellation view. Bind `Clock` for offers and takes,
and `Rng` for retries. The default schedule doubles from one second to five
minutes. Use `StoredQueue::[S,T,N] { factory, queue, policy }` for a custom
schedule, where `S` is the provider type and `queue` is a `NamedQueue[T]`.
The worker's descriptor controls the decoder and attempt budget.

For [service-dependent JSON](../tests/queue_store.derp), construct
`QueueCodec::[S,T,Writer,Reader,N,M] { queue: jobs, encode, decode }`.
Pass a writer to `offer(writer, item, options)` and a reader to
`take::[A,E](reader, options, stop, handler)`. The encoder must write one JSON
value. An absent delay skips encoding. An encoding error leaves the ID free.
The decoder borrows a document and root node and returns
`Exit[T,SqlError,SqlError,M]`. Interruptions alone refund the attempt and
return cancellation. Before treating a decoder rejection as a dead letter,
the worker checks the caller's cancellation signal and deadline. If either
has fired, the worker refunds a live attempt and returns the wait error.
Otherwise a rejected job becomes a dead letter and the take continues.
`M` bounds decoder reasons and `N` sizes the schedule.

Both typed take paths use `QueueElement.decode`. A scoped worker decodes
an owned copy of the encoded bytes while the taking thread runs the
provider's `watch` with its original clock and session. The decoder borrows
a `Sync` reader, which may own resources. The decoded item must be
`Send + Sync`. The worker joins before dispatch or settlement. Cancellation,
timeout or lease loss discards a late result. A blocking codec must return
before the take can finish.

After decoding, the taking thread synchronously calls
`PersistedQueueStore.renew(element, options, stop)` before starting the
handler. It checks cancellation and the deadline on both sides of that
call. A peer can still take over if a refresh is delayed past expiry.
A failed check prevents stale dispatch and the old token cannot undo the
peer's work. Ownership can change after renewal, so handlers need
idempotent external writes.

A [custom store](../tests/queue_store.derp) receives encoded JSON. Its
`take` calls the supplied callback once per reservation and settles the
returned `QueueExit` before returning. Implement `renew` by checking and
extending the same acquisition atomically. An exclusive reservation that
cannot expire or be reassigned can return `Ok(())`. If renewal fails,
the typed callback returns `QueueExit.Interrupted` for guarded settlement.
Raw callbacks that prepare work themselves must call `renew` before
dispatch. The store can receive separate `watch` calls for decoding and
handling the same reservation. Each waits for its own completion signal or
cancellation and renews the lease on the calling thread. An interrupted
handler joins before refund. A dead letter skips the handler and the take
continues.
`exit.cause()` projects the outcome for composition. `is_dead_letter_cause`
checks all typed failures for `QueueFailure.DeadLetter`. A defect carrying
the same value does not count.
A retry or final failure carries JSON error bytes. An empty buffer means
encoding failed. The attempt stays charged and the caller receives both errors.
`cleanup(done, dead, limit)` sweeps terminal IDs across names using inclusive
Unix millisecond cutoffs. Pass `None` for `dead` to keep failures.

## Sharing a queue with Effect

Use `EffectQueueStore` when an Effect 4.2.1 process shares the database.
The default table is `effect_queue`. Each custom table has its own indexes
and `<table>_migrations` history. Supply one unqualified UTF-8 identifier
of 1 to 52 bytes, without dots or NULs. Both clients must use the same
time zone on PostgreSQL because the queue stores local timestamps.

The [exchange test](../tests/effect_sql.derp) defines `bound`, which
publishes both typed and raw offers through the same provider.

```derp
let schema = QueueSqlSchema { ..default };
let owner = try EffectQueueStore.open(move client,schema,Some(30000));
{
    let factory = make_factory::[EffectQueueStore](owner);
    factory.provide::[i64,()](27,bound);
}
try (move owner).close();
```

* `open` runs pending migrations before returning the provider. Both
  constructors consume the session and close it on failure.
* For separate deployment, bind the schema owner's `Database` and call
  `schema.install()`. It serializes upgrades, retains old attempts and
  acquisitions, and widens the PostgreSQL sequence. An application migrator
  can enumerate `schema.name(version)` starting at 1 and run
  `schema.apply(version)` in its transaction. Record each applied version
  and name in the same history table.
* `EffectQueueStore.storage(move client,schema,refresh_ms)` skips all schema
  queries. PostgreSQL workers need SELECT, INSERT, UPDATE and DELETE on the
  queue plus USAGE on its sequence. Use a separate session per worker.
  `factory.provide` binds both the typed factory and the raw store.

Supply polling and lock expiration with `TakeOptions`. To match Effect's
defaults, set `poll_ms: 1000`, `lease_ms: 120000` and constructor refresh
`Some(30000)`. A refresh of `None` uses one third of the lease. The
database clock controls visibility and acquisition. Positive offer and
retry delays and lock expiration round up to whole seconds. A duplicate
custom ID with `UntilExecuted` gets a new sequence only after completion
or failure. Pending rows retain their payload.

Each decoder or handler watch starts a fixed refresh schedule on the
taking thread's monotonic `Clock`. A 30-second interval gives updates
at 30 and 60 seconds even if the first update takes eight seconds to
return. A missed interval allows one immediate catch-up. The timer stops
when the worker finishes. An idle store schedules no refresh waits.

Use `SystemClock` with the default reactor waiter. For a virtual clock,
set `store.refresh_wait` before borrowing the store. The waiter receives
the relative delay, worker completion interest, host deadline and
cancellation token. Return `Selection.Timer` at expiry, `Selection.Source(0)`
on completion or `Selection.Cancelled` on cancellation. Advance the same
clock that the watch reads. The take deadline and SQL retry budget stay
on host monotonic time. The [SQLite test](../../sql/tests/sqlite_upstream_queue.derp)
delays the first refresh inside a trigger and checks the next 22-second wait.

A worker claims one visible row at a time in visibility and sequence order.
PostgreSQL skips locked rows. A pending row keeps its acquisition until a
matching UUID settles it or a peer takes over. A lapsed owner can still
settle before takeover. A superseded owner receives `SqlError.LostLease`.

For overlapping work on a single session, `store.with_claim(request,stop,body)`
lends the callback a `QueueElement` and a scoped `finish` function.
Call `finish(move exit)` to settle the exact acquisition while a nested
take is still active. The first result also becomes the result of
`with_claim`. A second call consumes its exit and reports `LostLease`
without writing. Returning without calling `finish` interrupts the claim
and refunds its attempt if the token is still current. The session stays
on its owning thread. See the [overlapping claim tests](../tests/sql_upstream.derp).

A crashed attempt stays charged. A waiting taker checks its queue for
exhausted rows at startup and on the lock refresh interval. If the lock
is absent or expired, recovery marks the row failed, clears the acquisition
and preserves any previous failure. When no diagnostic exists it records
`Lock expired after final attempt` as the failure. Cooperative interruption
joins the active decoder or handler and refunds the live attempt. The SQL
store checks JSON syntax before the typed decode watch starts. Invalid
JSON and schema failures mark the row failed and the take continues.
Handler diagnostics use DerpL's JSON error text. Success retains the latest
diagnostic.

Run `node tests/effect/queue_dispatch_pg.mjs` to compare
[Effect 4.2.1](../../../tests/effect/queue_dispatch_pg.mjs) and
[Miri](../tests/queue_dispatch_pg.derp) on a disposable PostgreSQL cluster.
A separate session checks that suspended decoders in Effect and DerpL
still hold attempt one beyond a one-second lease. With a refresh interval
longer than the lease, Effect can still invoke the first handler after a
peer completes attempt two. DerpL detects the takeover before dispatch on
the shared table. A trigger rejects native outbox renewal during decoding.
The original taker joins the decoder while a peer waits for expiry and
completes attempt two. If cancellation arrives while a peer holds the new
acquisition, the stale refund returns `LostLease` and leaves that
acquisition intact.

`owner.cleanup_ttl(completed_ms,failed_ms,stop)` uses database time and
rounds positive lifetimes up to seconds. It drains completed rows first,
then failures if requested, pausing 10 ms after each 1,000 deletions.
The factory's `cleanup` accepts absolute cutoffs and one combined limit.
A custom store that cannot enumerate its entries can return
`TakeError.Storage(SqlError.System(EOPNOTSUPP))`. The factory reports
“Persisted queue cleanup is unsupported” and keeps the original cause.
The [custom store test](../tests/queue_store.derp) checks both cleanup policies.
The [exchange test](../tests/effect_sql.derp) exercises both forms.

## Memory queues

Create a `MemoryQueueStore.new()` and open a handle for each producer or
worker with `store.make::[T](descriptor)`. The descriptor is a
`NamedQueue[T]` with a nonempty name and a positive attempt budget, default
10. Opening the same name twice in one store shares the pending sequence,
ID index and wakeups. Different names and different stores are independent.

```derp
let store = try MemoryQueueStore.new();
defer (move store).dispose();
let jobs = NamedQueue::[i64] { name: "index", max_attempts: 3 };
let producer = try store.make::[i64](jobs);
defer (move producer).dispose();
let worker = try store.make::[i64](jobs);
defer (move worker).dispose();
```

The store keeps each backlog even after its last handle closes. An open
handle also keeps its own backlog alive if the store is disposed. For a
single isolated queue, use `MemoryQueue::[T].new(max_attempts)`. All state
disappears on process exit.

The taking handle supplies the decoder and attempt budget. A worker skips
pending items that have already used its budget. A worker with a larger
budget can still claim them. Use a consistent payload type for a name.
An incompatible payload becomes dead immediately and the worker continues
to the next ready item.

`queue.enqueue(item, options)` borrows a JSON payload and returns an owned
`Offered`. The [delay and deduplication options](#delays-and-deduplication)
also apply here. Omitted IDs generate a UUID. The first visible entry in
pending order wins. A delayed entry cannot block ready siblings. Offers,
refunds and retries wake waiting consumers. A timer covers the earliest
future delivery.

`queue.process(deadline, stop, policy, handler)` uses `Clock` and `Rng`.
The scoped handler borrows a `MemoryDelivery[T]` with `id()`, `item` and
one-based `attempts`. Success completes the job. A failure moves it to the
pending tail with the replayed schedule delay, repeating the last delay
after exhaustion. The final failure marks it dead. Cancellation or timeout
joins the handler, refunds the attempt and returns the entry to the tail.
Use a cooperative handler and pass its cancellation view into blocking
waits. For a live worker use `SystemClock`.

If the clock or retry schedule fails after a handler error,
`ProcessError.Settlement` preserves both errors. The failed attempt stays
charged. A remaining attempt becomes eligible immediately. A terminal
transition without a readable timestamp retains its ID until cleanup with
an explicit `i64.MAX` cutoff or reuse with `UntilExecuted`.

`status(id)` reads the current state. `cleanup(completed_before_ms,
failed_before_ms)` removes terminal IDs at or before the supplied Unix
millisecond cutoffs and returns the number removed. `None` retains failed
IDs. For a store-wide sweep pass a third argument for the batch limit. Terminal
entries retain only state and time alongside the ID. See the
[memory queue tests](../tests/memory_queue.derp) for a scheduled retry,
independent worker handles and a concurrent publisher.

### JavaScript strings in memory queues

Use `JsString` for a whole payload or a direct field of a JSON object when
the producer can send isolated UTF-16 surrogates. This works with
`MemoryQueue` and the default typed factory codec over `MemoryQueueStore`.
`JsString.from_units` copies a slice of UTF-16 units. `from_utf8` reads
literal text. `from_json` parses one quoted JSON string, so `"\ud83d"`
decodes to one unit and `"\\ud83d"` to six. Read the borrowed slice with
`units()` or write a quoted JSON string with `to_json()`. Dispose owned
strings and buffers after use. Ordinary `StrBuf` fields keep strict UTF-8
decoding. The [wire test](../tests/memory_queue.derp) checks the string
against JSON produced by Effect.

For a JavaScript custom ID use `queue.enqueue_js_id(item, id, delay_ms,
deduplicate)`. A nonempty ID that fits the ordinary key rules shares its
deduplication entry with `enqueue`. The memory index uses a reversible
NUL escape for other IDs. Pass the receipt's opaque ID bytes to `status`.
Use `JsString.from_memory_id` on those bytes or on `job.id()` to recover
the exact units. Ordinary `OfferOptions.id` still requires nonempty UTF-8
without NUL.

## Scoped cleanup

For any captured provider use
`factory.with_cleanup(shared, policy, stop, observe, use)`. Maintenance runs
on the calling thread, keeping the session on its owner. The scoped worker
borrows `shared` and receives a cancellation view. The observer sees the
count or `PersistedQueueError` for each batch. Full batches continue at the
same cutoffs. A failure waits for the next interval. Scope exit wakes the
wait, and cancellation signals and joins the worker. An in-flight provider
call can delay shutdown. Use a separate SQL session for the worker.

Use `store.with_cleanup(policy, stop, use)` for a memory store. The callback
receives the store and a cancellation view to pass into `process`. A joined
worker sweeps all names immediately and at spaced intervals, even while
no worker is taking jobs. It uses system wall time. Use `SystemClock` for
live delivery and explicit `cleanup` cutoffs with a simulated clock.

For the native SQL outbox, bind a dedicated idle connection and call
`with_queue_cleanup(shared, policy, stop, observe, use)`. The caller runs
maintenance across every queue in that database. The scoped callback
borrows `shared` and receives a cancellation view. It runs on another thread
and needs its own connections for SQL work. The observer receives each
deletion count or storage error. A failed sweep retries at the next
interval. Returning from the callback wakes the maintenance loop.
Cancellation or a deadline signals the callback and waits for it to join.

Before deletion, native outbox maintenance clears expired lease tokens. Remaining
attempts become pending at their previous visibility time. An expired
final attempt becomes dead at detection time, preserving any earlier
diagnostic. These transitions do not count as deletions. A late owner
cannot settle a recovered job. The [idle recovery test](../tests/queue_cleanup.derp)
covers a failed delete, live and expired leases, redelivery and cancellation.

All cleanup scopes take a `Retention` policy. By default they keep completed IDs
for 30 days and failed IDs indefinitely. They delete up to 1,000 terminal
records per batch with a fixed cutoff for the sweep, then wait an hour.
Set `failed_ms` to `Some(ttl)` to expire failures. Choose `interval_ms`
for the desired idle recovery cadence. An active SQL taker also checks
expiry when it claims work.

## Publish in a transaction

Use the same database binding as the business write. The queue record is the
outbox entry. `NamedQueue.outbox(id, item, visible_ms, write)` reserves the
event ID first, then executes the SQL callback only for a fresh reservation.
A duplicate returns `Ok(false)` without running the callback. A callback error
rolls back both changes. An outer transaction, when present, controls final
visibility. Keep external effects outside this callback.

Inside [`TransactionConnection.with_active`](../../sql/docs/sessions.md#concurrent-transactions),
bind the borrowed client as `Database` before calling `outbox`. Its savepoint
can succeed even if the outer transaction later rolls back. After commit,
a producer can exit before waking a worker or returning to its caller.
Polling still finds the durable job. Retry with the same event ID while
the row is retained to avoid repeating the business write.

```derp
import sql.{Database, SqlError, exec};
import persistence.{NamedQueue};
import postgres.{PgParam};

struct IndexDocument { pub document_id: i64 }

fn create_document(id: i64, event_id: Slice[u8], now_ms: i64)
    -> Result[bool, SqlError] can(Database, Alloc, Block, Ffi) {
    let queue = NamedQueue::[IndexDocument] { name: "index", max_attempts: 5 };
    return queue.outbox(event_id, IndexDocument { document_id: id }, now_ms, || {
        let _ = try exec("INSERT INTO documents VALUES ($1)", [PgParam.Int64(id)]);
        return Ok(());
    });
}
```

`offer` borrows the payload and encodes it with the standard JSON codec. Pick one
payload type per queue. The pair of queue name and event ID is unique. Duplicate
publication returns `Ok(false)` without replacing the stored payload, even when
the job is complete or dead. `prune_completed(queue, before_ms)` deletes older
completed records and releases their keys. Choose retention to cover the
publisher's retry window.

Call `install_queue()` on every open before processing work. It upgrades
existing SQL tables in one transaction, including live leases, preserved IDs
and terminal rows. Concurrent installers serialize using the SQL journal lock.
`bin/derp test tests/database/recovery.derp -I libs/testing --filter outbox_journal` exercises the upgrade
from independent processes on file SQLite and PostgreSQL.

`last_failure::[E](name, id)` returns an optional owned `JobFailure[E]`.
The handler error type must round-trip through the standard JSON codec. Pick
one per queue and avoid private data in it. The failure and lease transition
are one fenced write. `Handler(e)` retains a domain error across interruption,
manual redrive and eventual success. `DeadLetter(message)` identifies a
permanent rejection such as a malformed payload or invalid callback address.
Only this variant passes `is_dead_letter()`. A worker that dies on its last
attempt leaves `Expired` unless an earlier failure is already available.
Reaping timestamps the terminal transition at detection time. Replacing a
terminal row via `UntilExecuted` clears the diagnostic. Consume an owned
failure with `(move reason).dispose()`.

For dependency injection declare an effect such as
`effect Indexing = PersistedQueue[IndexDocument]`. Inside the database scope bind
`NamedQueue::[IndexDocument] { name: "index", max_attempts: 5 }` to it. Then
`Indexing.publish(id, item, visible_ms)` and `Indexing.take(now_ms, lease_ms)`
select that queue. Separate effects can use the same payload type.
Using `..default` for `max_attempts` sets a budget of ten attempts.
Named workers skip jobs that have spent their budget. Each successful claim
records that worker's limit for lease recovery. The low-level `claim` and
`claim_batch` functions use the row's stored limit, including any extra
attempts granted by `requeue_dead`.

### Delays and deduplication

Use `NamedQueue.enqueue(item, options)` with `Clock` for relative delays.
Set `OfferOptions.delay_ms` to `Some(0)` for immediate delivery. A positive
delay moves visibility forward. Negative delays are immediate. `None` skips
publication entirely and leaves the ID available. Omit the ID to generate one.
Read the returned `Offered.id` and `inserted` flag before calling
`(move offered).dispose()`.

* The default `Deduplicate.UntilRemoved` retains an ID until its row is deleted.
* `UntilExecuted` allows a fresh publication after completion or terminal
  failure. It resets the attempt count and replaces the previous terminal
  record with a new sequence. Pending and leased jobs keep their payload.
* `cleanup(completed_before_ms, failed_before_ms, limit)` deletes at most
  `limit` terminal rows at or before the respective cutoffs. Set the failed
  cutoff to `None` to keep failures indefinitely.
* `run_cleanup(retention, stop, observe)` sweeps this queue immediately,
  continuing full batches at one fixed cutoff, then sleeps between sweeps.
  Each sweep first marks expired final attempts dead, even with no active
  taker. The observed count includes only deleted rows. The sweep interval
  bounds how often this worker checks for expiry.
  `Retention { ..default }` keeps completed rows for 30 days and failed rows
  indefinitely, with 1,000-row batches and an hourly interval. The callback
  receives the row count or storage error after each batch. Returning false
  stops the loop. A true result after an error waits for the next sweep.
  Cancellation and deadlines interrupt waits. Use a dedicated connection
  outside transactions for this worker.

## Claim, retry and settle

Pass absolute Unix milliseconds for visibility and current time. Workers need a
consistent clock. Use durations in milliseconds for leases and retry delays.

* `claim::[T](queue, now_ms, lease_ms)` returns one optional delivery.
  `claim_batch::[T](queue, now_ms, lease_ms, limit)` returns a linear vector
  with at most `limit` deliveries. The selection favors the earliest visible
  jobs. Concurrent workers and SQL RETURNING have no strict completion order.
  SQLite serializes writers with an immediate transaction. PostgreSQL skips
  locked rows. Decoding and dead-letter writes share the reservation
  transaction. If either fails, rollback restores the attempts of every
  sibling. Finish the claim transaction before calling external services.
* Each delivery owns its `id`, `item` and a private lease token. Use the event
  ID as an idempotency key downstream. Delivery is at least once within the
  configured attempt budget. A crash between an external write and acknowledgment
  can cause the write to be repeated. `attempts` starts at one.
* Call `delivery.renew(now_ms, lease_ms)` before expiry for longer work.
  `delivery.matches(queue)` verifies the stored queue, ID and current token.
  Settlement additionally checks that the lease is still valid. An expired,
  replaced or rolled-back lease yields `SqlError.LostLease` on settlement.
* Consume the delivery with `(move delivery).ack(now_ms)` after success.
  For results in the same database use `(move delivery).ack_with(now_ms, write)`.
  This checks the lease and locks the row before passing the borrowed delivery
  to the SQL callback. A stale owner never reaches the callback. A callback
  error or process crash rolls back both the result and the acknowledgement.
  The original claim stays charged until expiry.
* `retry(now_ms, delay_ms, error)` uses a fixed delay. `retry_scheduled(now_ms, policy, error)`
  rebuilds a `Schedule[N]` from the saved attempt number with `Rng` and elapsed
  time simulated by summing previous delays. Workers must use the same policy.
  Jitter draws new samples during each replay. The final delay of an exhausted
  schedule repeats, with zero used when it produced no delay. Durations round
  up to milliseconds. The last failed attempt skips the schedule and moves
  the job to the dead state, as does explicit `dead_letter(now_ms, message)`. A malformed
  payload is dead-lettered during decoding. `requeue_dead` grants extra attempts.
* `abandon()` releases local ownership and leaves storage untouched. The next
  claim after expiry can lease the job again or mark an exhausted job dead.
  `status` reads stored state. It does not expire leases by itself.

### Waiting and scoped processing

`NamedQueue.take_until(options, stop)` waits for a job outside a transaction.
It needs `Clock` for Unix time and a Linux reactor `Cancellation`. Use
`Cancellation.none()` when no caller can cancel. `TakeOptions` defaults to
a 30-second lease and 100 ms maximum polling interval. The optional
`deadline` is a monotonic `Instant`. A waiting worker checks for cancellation
and deadlines before claiming and after acquiring a job. A cancelled wait
after acquisition refunds the attempt via `interrupt(now_ms)`. In-flight
synchronous database calls run to completion.

Local SQL offers wake `take_until`, `process` and `consume` after the outer
transaction commits. Rolling back a savepoint discards its notifications.
A duplicate offer can prompt a poll without changing the existing row.
A successful `requeue_dead` also wakes local waiters. Each waiter registers
its own event before polling and removes it on exit. Notifications coalesce.
An offer that commits during the query remains visible to the next wait.

The notification carries only a hash of the queue name. Separate databases
with the same name or a hash collision can trigger an extra poll. Each
consumer checks visibility and claims work using its own SQL connection.
Delayed jobs use the earlier of the next known visibility time and the
poll interval. Other processes and direct SQL writes rely on polling.
Notifications cannot shorten a transient SQL error's retry delay. A full
worker pool waits for completion or renewal before polling for more work.

`NamedQueue.process(options, stop, policy, handler)` runs a scoped worker
and renews its lease automatically. Bind a real wall clock such as
`std.linux.effect.SystemClock` for live workers. Success acknowledges the job.
A handler error schedules a retry. Interrupts and deadlines refund the attempt.
`ProcessError.Settlement` preserves both a handler error and the failure to
settle it. A crash consumes the attempt.

```derp
import persistence.{NamedQueue, ProcessError, TakeOptions};
import sql.{Database};
import std.core.effect.{Clock, Rng};
import std.core.retry.{Schedule};
import std.linux.reactor.{Cancellation};

fn compute(stop: Cancellation) -> Result[i64, ProcessError[i32]]
    can(Database, Clock, Rng, Alloc, Block, Ffi, Panic) {
    let queue = NamedQueue::[i64] { name: "compute", max_attempts: 3 };
    let options = TakeOptions { lease_ms: 30000, ..default };
    let retry = Schedule::[1].exponential(1000000000, 2.0f64, 300000000000);
    return queue.process::[i64,i32,1](options, stop, retry, |job, cancelled| {
        return Ok(checked_mul(job.item, 2i64) ?? return Err(1i32));
    });
}
```

The `sync scoped` handler borrows a delivery and receives a cancellation
view. Its payload must be `Sync`, its success type `Send`, and its error
type `Send + Sync`. The caller holds the database connection, renews before
starting the handler and then waits on its completion event, the deadline,
cancellation and a timer set to one third of the lease. A failed renewal,
lost lease, deadline or cancellation signals the worker. Pass its cancellation
view into reactor waits and check it between long operations. The caller
joins the worker before returning. A blocking call or a handler ignoring the
signal can delay cancellation beyond the deadline. Size the lease to allow
for database latency and scheduling pauses. External writes still need
idempotency keys.

For [workflow](../../workflow/README.md) activities use `take_until` and
`delivery.run_renewing(lease_ms, deadline, stop, handler)`. This lower-level
operation leaves the caller in possession of the delivery. Immediately pass
it to `workflow.complete(move delivery, output, now_ms)` on success to commit
the result and acknowledgment together. On error, consume it with `retry`,
`interrupt` or `abandon` as appropriate. Automatic renewal ends when the
handler returns. Each settlement still checks the lease. The
[queue tests](../tests/queue.derp) cover interruption, handler failure,
success, extended processing and theft of the lease by another connection.

### SQL worker recovery

A failed poll in `take_until`, `process` or `consume` waits 500 ms before
trying again. Cancellation and the deadline interrupt that wait. Lock
contention, deadlocks, serialization conflicts and confirmed statement
timeouts qualify. A pool can still handle other workers during poll backoff.
A broken PostgreSQL session can reconnect outside a transaction. Keep
required session settings in the connection parameters. Temporary tables
and session-local settings disappear on reconnect.

Lease renewal and automatic settlement retry with the same token and fresh
wall time. Backoff starts at 200 ms or one sixth of a short lease, grows
by 1.5 and caps at 5 s. A monotonic lease-length budget bounds retries.
Expiry or reassignment stops the write. Once the outcome is chosen, its
settlement has a separate budget so cancellation can still refund the job.
A synchronous driver call can outlast either budget.

Direct calls such as `claim`, `ack` and `interrupt` return errors immediately.
Business callbacks in `outbox`, `ack_with` and `consume` run at most once
per call or delivery. The pool may retry starting its result transaction.
After the callback starts, a failed write or uncertain commit reaches the
caller. Check the durable ID and business result before resubmitting.

### Concurrent consumers

`queue.consume::[A,E](config, stop, validate, handler, commit)` borrows a
single database connection on the calling thread. Supply
`Consumers { take: options, concurrency: 4, retry_ms: 500, ..default }`
with a `TakeOptions` value. The pool supports 1 to 64 workers, claims
only as many jobs as there are empty slots, and replaces a finished job
without waiting for slower ones. A completion event wakes the coordinator.
It renews all active leases together at one third of the lease duration.
Set `config.limit` to `Some(n)` to drain exactly n handler calls, including
retries. With the default `None`, the pool runs until cancellation, deadline
or infrastructure failure.

* `validate(job)` runs on the coordinator before dispatch. Returning
  `SqlError.InvalidPayload` dead-letters a malformed route without invoking
  a handler. Other errors stop the pool. After validation the coordinator
  renews that job before submitting it. Losing the lease stops the pool
  without dispatching the stale job.
* `handler(job, cancellation)` borrows the delivery on a worker and
  returns `Result[A,E]`. Payloads and results must be `Send + Sync`.
  A handler error persists the JSON diagnostic and follows the attempt
  budget. Failed jobs retry after `retry_ms` or enter the dead-letter state.
* `commit(job, answer)` borrows the success value on the coordinator.
  Its SQL writes and acknowledgement share one transaction. The lease is
  checked after those writes. A callback error or expired lease rolls
  them back. Keep external effects out of this callback. The result is
  released automatically after use.

The coordinator signals cancellation, joins every handler and refunds
the remaining live claims before returning. The claim that failed to
commit stays charged until lease expiry. A lost heartbeat cancels
the entire pool. Already reassigned rows retain their new owners. A failed
refund cannot mask a handler settlement or commit failure. Previously
committed rows remain committed. Synchronous SQL calls and callbacks must fit within the lease.
Use `--filter queue_consumers` in the persistence tests for slot reuse,
renewal, retry, rollback, takeover and simultaneous cancellation on SQLite and
PostgreSQL. See [durable workflows](../../workflow/docs/queues.md#full-exits-and-scoped-workers)
for processing complete exits with a scoped program.
