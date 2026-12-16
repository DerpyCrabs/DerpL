# Persistent queues, typed storage and shared limits

Bind a [SQL client](../sql/README.md) with `with Database = client`. Use
`Client.memory()` for an isolated in-process SQLite database, `Client.sqlite(path)`
for a file, or `Client.postgres(conninfo)` for multiple workers. PostgreSQL 13+
provides `gen_random_uuid()`. Call `install_queue()` during setup. It creates
`derp_jobs` and partial indexes for available jobs, final leased attempts and
terminal records. Call `install_store()` once during setup for the shared store,
shared rate limiter or circuit breaker. These services use the `derp_store`
table and do not require a queue. Dedicated and key-value tables use `StoreId.install`.

## Publish in a transaction

Use the same database binding as the business write. The queue record is the
outbox entry. `NamedQueue.outbox(id, item, visible_ms, write)` reserves the
event ID first, then executes the SQL callback only for a fresh reservation.
A duplicate returns `Ok(false)` without running the callback. A callback error
rolls back both changes. An outer transaction, when present, controls final
visibility. Keep external effects outside this callback.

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
`bash libs/persistence/check_processes.sh --journal` exercises the upgrade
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
Using `..default` for `max_attempts` sets a budget of ten attempts. Each
job retains the budget used when it was published.

### Delays and deduplication

Use `NamedQueue.enqueue(item, options)` with `Clock` for relative delays.
Set `OfferOptions.delay_ms` to `Some(0)` for immediate delivery. A positive
delay moves visibility forward. Negative delays are immediate. `None` skips
publication entirely and leaves the ID available. Omit the ID to generate one.
Read the returned `Offered.id` and `inserted` flag before calling
`(move offered).dispose()`.

* `Deduplicate.UntilRemoved` retains an ID until its row is deleted.
* `UntilExecuted` allows a fresh publication after completion or terminal
  failure. It resets the attempt count and replaces the previous terminal
  record with a new sequence. Pending and leased jobs keep their payload.
* `cleanup(completed_before_ms, failed_before_ms, limit)` deletes at most
  `limit` terminal rows at or before the respective cutoffs. Set the failed
  cutoff to `None` to keep failures indefinitely.
* `run_cleanup(retention, stop, observe)` sweeps this queue immediately,
  continuing full batches at one fixed cutoff, then sleeps between sweeps.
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
  locked rows. Finish the claim transaction before calling external services.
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
    let retry = Schedule::[1].exponential(1000000000, 2, 300000000000);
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

For [workflow](../workflow/README.md) activities use `take_until` and
`delivery.run_renewing(lease_ms, deadline, stop, handler)`. This lower-level
operation leaves the caller in possession of the delivery. Immediately pass
it to `workflow.complete(move delivery, output, now_ms)` on success to commit
the result and acknowledgment together. On error, consume it with `retry`,
`interrupt` or `abandon` as appropriate. Automatic renewal ends when the
handler returns. Each settlement still checks the lease. The
[queue tests](persistence_tests.derp) cover interruption, handler failure,
success, extended processing and theft of the lease by another connection.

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
  a handler. Other errors stop the pool.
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
PostgreSQL. See [durable workflows](../workflow/README.md#full-exits-and-scoped-workers)
for processing complete exits with a scoped program.

## Typed key-value store

`Store::[T] { id: StoreId.Shared("uploads") }` uses string keys and the standard JSON codec.
Choose a unique namespace per encoded type. Reserve `derp.rate` and
`derp.circuit` for the shared controls below. Use `put(key, value, expires_ms)`
with an absolute Unix millisecond deadline or `None` to disable expiry.
`get(key, now_ms)` returns `None` for missing and expired entries. Invalid
stored JSON or a schema mismatch returns `SqlError.InvalidPayload`.

* `put_many(keys, values, expires_ms)` verifies equal lengths, serializes the
  batch and executes one atomic upsert. For duplicate keys the last value
  wins on both databases. `get_many(keys, now_ms)` runs one ordered SQL join
  using a JSON array, preserving duplicate keys and missing positions.
  SQLite needs its JSON functions enabled. Consume the returned linear vector
  with `into_each` and release any owned values.
* `remove(key)`, `clear()` and `expire(now_ms, limit)` operate within the
  store namespace. Expiry is enforced on read even before physical deletion.
  Store calls participate in the current transaction.

### Dedicated tables

`Store`, `ExitStore` and `PersistedCache` take a `StoreId`. For arbitrary
names use `StoreId.Shared(name)`. For an existing Effect 4.2.1
`layerBackingSqlMultiTable` or `layerSqlMultiTable` database use
`StoreId.Table(name)`. This selects the quoted table
`effect_persistence_<name>` with columns `id`, `value` and `expires`.
The two layouts have separate data even for the same name.

```derp
let id = StoreId.Table("receipts");
try id.install(now_ms);
let store = Store::[i64] { id: id };
try store.put_many(["a","b"], [11,23], None);
```

`id.install(now_ms)` creates its table if needed and removes already
expired rows from that store. Call it when opening a dedicated store.
Dedicated names must contain 1 to 44 UTF-8 bytes with no NUL or dot. This
avoids PostgreSQL identifier truncation and schema qualification. Do not
use names differing only in ASCII case on SQLite, which folds identifiers.
Both layouts take text keys without NUL. The stored JSON uses the same
codec on both paths. Exit batches resolve TTLs before issuing the upsert.
Skipped writes do not participate in duplicate resolution.

`node tests/effect/store_tables.mjs target/effect-reference/node_modules`
writes values and exits from Effect, opens the same SQLite file from
DerpL, and reads back the new values from Effect after DerpL closes.
Add `--miri` to use the interpreter. With `DERP_TEST_PG` the same test
also checks the two layouts in a temporary PostgreSQL schema.

### Redis persistence and rate limits

Keep one linear client per in-flight operation. Pass the caller's absolute
deadline and cancellation handle separately to each operation.

```derp
let io = RedisIo { deadline: Some(end), stop: stop };
var db = try RedisClient.connect("127.0.0.1",6379,io);
defer (move db).dispose();
let receipts = redis_exits::[i64,i32,u32,1]("issued");
try receipts.put(inout db,"key",Exit::[i64,i32,u32,1].Success(17),Some(60000),io);
let hit = try receipts.get(inout db,"key",io);
```

* `redis_json::[T](namespace)` reads and writes JSON values. `redis_exits`
  uses Effect's success and failure wire format. Both use a percent-escaped
  namespace followed by a colon and the unmodified key. Keys and names use
  UTF-8 without NUL. The namespace must be nonempty. Use distinct prefixes
  for different schemas. Redis manages relative expiration in milliseconds.
  `None` keeps a value indefinitely and nonpositive TTL skips a write.
* `put_many` pre-encodes all values and submits one Lua script. Repeated keys
  retain the last value and last specified positive TTL in that batch.
  `get_many` makes one MGET, preserves positions and treats malformed JSON
  as a miss. An invalid typed exit encoded as valid JSON is removed only if
  the stored bytes still match. Single reads expose decode errors.
  `clear` uses an escaped KEYS pattern and deletes matches atomically. It
  scans the whole Redis keyspace, so reserve it for bounded deployments.
* `RedisRateStore { ..default }` uses the Effect prefix `ratelimiter:`.
  The configurable prefix is literal, with percent and colon escaped in the
  key. Select distinct keys for fixed-window and token-bucket policies.
  `consume` takes the same integral policy and overflow mode as the SQL
  limiter, with a client Unix timestamp in milliseconds for token refill.
  Fixed windows use Redis TTL. `adaptive_consume` and `feedback` use server
  time and the shared `:adaptive` hash. Stale feedback never resets a newer
  epoch. Responses round up to whole milliseconds.
* RESP2 requests and replies are capped at 16 MiB each, batches at 65,536
  entries and Redis Lua inputs at 2^53-1. The transport is plain TCP for a
  trusted standalone endpoint. It does not negotiate TLS, authentication,
  Redis Cluster redirection or failover. Each socket serializes commands.
  Preflight cancellation leaves it reusable. Interrupted I/O, framing errors
  or a disconnect invalidate the socket. Dispose it and open another one.
  A write may already have taken effect. Only an explicit NOSCRIPT response
  permits automatic retry, using EVAL to load and execute the missing script.

Run `node tests/effect/store_redis.mjs target/effect-reference/node_modules`
with `redis-server` and `redis-cli` or their Valkey counterparts on PATH.
The test owns an isolated loopback server and exchanges actual values,
exits and rate state with Effect 4.2.1. Add `--miri` for the interpreter.

### Redis circuit breakers

`RedisCircuit { config, ..default }` uses the literal `circuitbreaker:`
prefix plus the key. Its `SharedBreaker` configuration supplies the probe
lease and trip policy. Every participant on that key must agree on the
policy. The default `idle_ms` is one hour. Redis TIME timestamps the
state transitions and generation changes. Admission and reporting set
expiry to the idle interval plus any current open or probe interval.
A read-only `state` does not refresh expiry.

Call `circuit.admit(inout db,key,io)` before sending the request.
`RedisAdmission.Blocked` contains the current open or probing state.
`Run` transfers a linear `RedisPermit`. Use `permit.run_renewing` to hold
the probe while the handler runs. The caller retains the client for
renewals and the worker observes cancellation. The handler must return
cooperatively. Always consume the permit with
`(move permit).report(inout db,outcome,options,io)`, including
`Outcome.Ignored` on interruption. Use a fresh deadline for settlement
if the operation deadline expired. Losing a generation returns
`CircuitReport.Stale` and cannot close a new owner's circuit. The lower
level `renew` returns false once another generation has taken over.
The Redis store has no transition feed. Use the admission and report
values for local events.

### Redis queues

```derp
let jobs = RedisQueue::[Job] { name: "uploads", max_attempts: 3, ..default };
let job = try jobs.take(inout db,100,io);
let outcome = job.run_renewing::[i64,i32](inout db,io,process);
let result = match outcome {
    Ok(_) => RedisSettlement.Ack,
    Err(RedisProcessError.Handler(_)) => RedisSettlement.Retry(500,"worker failed"),
    Err(RedisProcessError.Lease(_)) => RedisSettlement.Interrupt,
};
try (move job).settle(inout db,result,now_ms,settlement_io);
```

* `RedisQueue[T]` shares Effect's list, sorted sets, lease keys and owner,
  attempt and pending hashes. Default prefix is `effectq:`. Reserve the
  prefix and all auxiliary suffixes for these queues. Names and prefixes
  are literal. A queue named `work:failed`, for example, conflicts with
  the failed list of `work`. Workers must use the same schema and attempt
  limit. The store is standalone. It cannot participate in SQL outbox
  transactions. Configure Redis persistence and replication separately.
* `enqueue(inout db,item,options,io)` uses `OfferOptions`, including
  generated UUIDs, relative delay, custom ID deduplication and
  `UntilExecuted` reuse. An absent delay skips the offer. With a fixed
  ID the response says whether the offer inserted a job. `claim` takes
  caller Unix milliseconds. `take` polls with the bound Clock until it
  acquires one job, the deadline expires or cancellation is requested.
  Each poll promotes at most 100 delayed records and advances a shared
  HSCAN recovery cursor over pending jobs. The cursor expires after an
  hour without polls. There is no background prefetch.
* A fresh UUID fences each acquisition. The default lease is 90 seconds.
  Renewal is permitted while the owner hash still identifies this claim,
  even after lock expiry. Recovery replaces ownership. A superseded
  delivery cannot settle the replacement. `run_renewing` refreshes once
  before dispatch and every third of the lease. A renewal error signals
  the handler and the caller waits for it to leave. Use a separate client
  for Redis calls from the worker.
* `Ack` completes, `Interrupt` refunds the attempt and requeues,
  `Retry(delay_ms,message)` delays the next acquisition or dead-letters
  the final failure. `DeadLetter(message)` skips the remaining budget.
  Malformed typed items go to the failed list before the next item is read.
  `abandon` leaves the attempt charged. A later poll recovers an expired
  claim or dead-letters an exhausted job. Settlement consumes the delivery
  even on I/O failure. Unknown outcomes are never retried automatically.
* `cleanup` takes exclusive cutoffs for completed IDs and optional failed
  records, plus a failed-list batch limit from 1 through 1,000. It preserves
  a replacement job's dedupe ID when removing an older failure. Use Unix
  milliseconds below 10^15 to keep timestamps separate from ID markers.

Run `node tests/effect/circuit_redis.mjs target/effect-reference/node_modules`
and `node tests/effect/queue_redis.mjs target/effect-reference/node_modules`
with the same prerequisites as the store comparison. These tests transfer
rolling histories and lease state between real Effect and DerpL, including
an abandoned delivery recovered in a different process.

### Effect SQL key-value storage

Use `StoreId.KeyValue("A:%_")` for stores created by
`Persistence.layerBackingKvs` or `Persistence.layerKvs` on top of
`KeyValueStore.layerSql()`. Call `id.install(now_ms)` once per database.
The default `effect_key_value_store` table holds UTF-8 bytes in a SQLite
BLOB or PostgreSQL BYTEA with `value_type=0`. The string is a JSON pair
`[value,expires]` with absolute Unix milliseconds or `null`.
`Store`, `ExitStore` and `PersistedCache` share this format.

The namespace is a nonempty UTF-8 string without NUL. Percent signs become
`%25`, colons become `%3A`, and the final colon separates the unchanged
key. For example, `x:y` in the store above becomes `A%3A%25_:x:y`.
`clear` compares this exact case-sensitive prefix, including literal
percent signs and underscores. Reserve the entire prefix for this store.

* Installation leaves existing entries intact. Reads remove expired data
  only if the stored bytes still match. An explicit `expire(now_ms, limit)`
  scans the namespace because expiration is embedded in the string. The
  limit bounds the number removed. Prefer the indexed shared layout for
  large stores that need frequent reclamation.
* A non-array JSON value is a miss. Malformed JSON, binary KVS values and
  invalid timestamps fail the read. An invalid typed exit inside a valid
  pair is handled like other `ExitStore` entries.
* Batches use one ordered SQL join or one atomic upsert. Expired and
  malformed entries are reclaimed after closing the read statement.
  A caller transaction also covers cleanup.

`node tests/effect/store_kvs.mjs target/effect-reference/node_modules`
round-trips an SQLite file between real Effect and DerpL. Use `--miri`
for the interpreter and `DERP_TEST_PG` for the PostgreSQL scenario.

## Persisted exits

Use `ExitStore::[A,E,D,N] { id: StoreId.Shared("receipts") }` with one schema per namespace.
The primary key is supplied as bytes. The success value can be linear. Errors
and defects are copyable. The cause holds up to `N` ordered reasons.
`serialize_exit` and `deserialize_exit` use the JSON envelope produced by
Effect 4.2.1 `Persistable.serializeExit`. Failures preserve duplicate reasons,
defects, typed errors and both named and anonymous interruptions. Unit uses
JSON null. Choose interoperable payload schemas and JavaScript-safe integers
when exchanging JSON. Arbitrary JS defects, service-dependent schema transforms
and runtime schema discovery are outside this codec.

For a nested envelope use `write_exit` or `write_cause` with the enclosing
`StrBuf`, and `read_exit` or `read_cause` with the existing `JsonDoc` and
the subtree node. The same payload codecs and reason limits apply. Discard
the partial buffer if writing fails. The [workflow result codec](../workflow/README.md#execution-results)
uses these operations to avoid a second parse of a nested Exit.

* `put(key, exit, now_ms, ttl_ms)` computes expiry from a relative duration.
  `None` keeps the entry forever. A nonpositive duration skips the write and
  leaves any existing record untouched. Overflow returns `SqlError.Invalid`.
* `put_many(keys, exits, now_ms, ttl)` evaluates `ttl(key, exit)` for each pair.
  Encoding or storage failures roll back every write in the batch.
* `get(key, now_ms)` distinguishes missing or expired values, stored failures
  and invalid payloads. `get_many(keys, now_ms)` preserves order and duplicate
  positions with one SQL read. A malformed exit becomes a miss. After the
  statement closes, deletion compares the stored payload with the bad data,
  protecting concurrent replacements with a different value. Errors during
  removal propagate. Dispose the returned vector or consume values with
  `into_each`. The cause capacity must cover all reasons in a stored failure.
* `remove` and `clear` apply only to the same namespace. Keep these records
  separate from plain `Store[T]` values.

## Persisted request batches

Use `resolve_persisted` with a `Resolver[K,V,N,0]` and a `Store[V]`. Include
all relevant context in the JSON-encoded key. Keys and results are copyable.
Pass a monotonic time in nanoseconds for dispatch and Unix milliseconds for
stored expiry. A single ordered read resolves hits. The refresh predicate can
also send a hit to the loader. Its previous value is available for polling
before the loader starts. Fill the output positions for the supplied requests.
On failure, filled positions retain their values and unfinished requests get
the error. A successful loader that omits an entry supplies the configured
missing-result error to that ticket. Only filled positions are persisted.
The expiry function supplies an absolute deadline per exit. Write failure
rolls back the batch of writes and leaves delivered results available.
See [the resolver checks](persistence_tests.derp).

## Two-level cache

`PersistedCache::[K,A,E,D,C,N].new(id, fill, hash, same, ttl)` combines an
`N`-entry in-process LRU with an `ExitStore[A,E,D,C]`. Keys must be copyable
and JSON encodable. Use consistent LRU equality and serialized keys.
`with(key, now_ms, load, visit)` checks the LRU, then the store, and calls
`load` on a miss or malformed payload. The loader returns
`Result[Exit[A,E,D,C], SqlError]`. An outer error leaves the entry uncached.
The inner exit can persist a failure and replay it to a different process.
The visitor borrows the exit. The cache owns and releases any linear values.

Supply a pure `ttl(key, exit)` function returning `CacheTtl`. The two levels
expire independently. For a memory-only result return
`CacheTtl { memory_ms: Some(10000), storage_ms: Some(0) }`. Use zero local
TTL for failures that should always consult SQL. A local entry can outlive
the SQL row. Interrupted exits bypass the local cache. `peek` inspects one
live local entry without touching the database or changing LRU order. `evict`
drops only the local copy. `invalidate` deletes the durable record and the
current instance's local copy. Other instances retain local hits until expiry.
Concurrent loaders can duplicate work. Call `with` and `invalidate` outside
transactions, then consume the cache with `dispose`.

## In-process rate limits

Use `MemoryRateStore.new()` and `(move store).dispose()` for an explicitly
owned, thread-safe store. It keeps separate maps for fixed windows, token
buckets and adaptive feedback. The same key can use all three policies.
No database, serialization or network access is required. Values are local
to this store and disappear on close.

```derp
let store = try MemoryRateStore.new();
defer (move store).dispose();
let policy = RateLimiter { algorithm: Algorithm.TokenBucket, limit: 3, window_ms: 10 };
let admission = try store.consume(policy, "search", 1, now_ms, Overflow.Reject);
```

* `store.consume`, `sleep`, `execute` and `adaptive_consume` take a
  `RateLimiter` as the first argument and follow the contracts below.
  Deliver response feedback to the same store using
  `store.feedback(receipt, key, status, retry_after_ms, now_ms)`.
  Keep the limit and window stable until a budget expires. Updates are
  serialized under a mutex. The lock is released before sleeping or
  calling application code.
* `store.size()` counts physically stored entries. A lookup treats a fully
  replenished budget as absent. `store.sweep(now_ms)` also removes expired
  entries that have had no further traffic and returns their count.
* `MemoryRateStore.scoped::[A](interval_ms, use)` runs a live sweeper
  alongside `use(store, stop)`. Use a 60000 ms interval for Effect's
  cadence. The sweeper reads system wall time. Use explicit sweeps when
  simulating a logical clock. Scope exit wakes and joins the sweeper and
  releases all keys, including on failure.

`node tests/effect/persistence_memory_rate.mjs target/effect-reference/node_modules`
compares the two algorithms, adaptive state and idle cleanup with an Effect
test clock. The DerpL test also exercises a contended key, cancellation
and a real scoped sweeper. Add `--miri` for the interpreter.

## Shared rate limits and circuit breakers

Use the same database, stable key, policy and shared wall clock across workers.
Each update runs in its own short transaction. On PostgreSQL a transaction
advisory lock serializes changes even for a missing key. SQLite takes an
immediate write transaction. Perform the external call after admission.

* `RateLimiter.consume(key, tokens, now_ms, overflow)` supports
  `Algorithm.FixedWindow` and `Algorithm.TokenBucket`. A fixed window begins
  on the first admission. A bucket replenishes continuously, preserving
  fractional progress in integer arithmetic. `Overflow.Reject` leaves capacity
  untouched on rejection. A rejected request includes a retry delay in
  milliseconds. A charge larger than the limit fails with a full window of
  delay on every retry. A zero-token request reads the current budget.
  `Overflow.Reserve` immediately charges future capacity. The
  `Consumption` in `RateDecision.Admitted` includes the configured limit,
  signed remaining capacity, the delay before work may begin and the time
  until full reset. Delays round up to whole milliseconds. A nonpositive
  limit cannot refill and gives `Rejected(None)` on a positive reservation.
* `RateLimiter.sleep(key, tokens, deadline, stop)` reserves using the bound
  wall clock and waits outside the transaction. An already cancelled caller
  spends nothing. Cancellation or timeout after reservation leaves the
  charge in force. A non-refilling budget waits for cancellation or timeout.
* `RateLimiter.adaptive_consume(key, tokens, now_ms)` tracks a separate
  budget. Wait for the returned delay before sending the request. Pass its
  response to `decision.feedback(key, status, retry_after_ms, now_ms)` with
  the same key and the response timestamp. An inactive key has no delay.
  Enforce any static quota separately. Only HTTP 429 with a known retry
  delay changes the estimate. The delay is clamped to 1 ms through one hour.
  The first admission after cooldown starts a new learning epoch. The next
  429 estimates capacity from the tokens observed before the rejected
  charge. With no accepted tokens, the limiter returns to cooldown.
  Feedback from an older epoch cannot replace a newer estimate. Learning
  expires after `window_ms` plus one minute. A learned estimate expires one
  minute after its estimated window, measured from the feedback timestamp.
* `SharedBreaker.admit(key, now_ms)` returns `CircuitAdmission.Blocked(state)`
  or a linear `Permit`. Use `TripPolicy.Consecutive(n)` or
  `Rolling(window, minimum_calls, threshold)` with a failure fraction from
  0 through 1. A rolling window must contain a failure to trip, even at zero.
  The stored ring grows to the chosen window size in completion order.
  Ignored calls leave counters unchanged. Settle the permit with
  `(move permit).report(outcome, now_ms, OpenOptions { ..default })`.
  `CircuitReport` distinguishes a stale result, an accepted result without
  a transition, an initial trip, a failed probe that reopened the circuit
  and a successful probe that closed it. Opening reports include the delay
  and number of consecutive openings.
* `state` keeps an elapsed cooldown at `Open(0, openings)` until admission.
  The first probe has `entered_half_open` set. A replacement probe starts a
  new generation without repeating that transition. An ignored probe frees
  the slot. Use `permit.run_renewing` for long calls. It monitors the
  cancellation token and deadline, renews a probe every third of its lease
  and joins the handler before returning. Report the result separately.
  `permit.renew(now_ms)` and `report` are fenced by generation. Once the
  lease expires, another worker can take over. Until takeover the current
  generation can still renew or finish. There is no automatic idle eviction.
* The default delay doubles from `open_ms` up to `max_open_ms`. To supply a
  schedule, pass `Some(try permit.scheduled(policy))` as `OpenOptions.delay_ms`.
  Replay measures time spent open and repeats the last delay on exhaustion.
  Failure can extend the delay with `retry_after_ms`. Only the hint is
  capped by `max_hint_ms` (default one hour). A stable closed period equal
  to the last actual delay resets the opening count at the next admission.
  An older call still uses its own admission count for backoff.

## Guarded calls

Use `RateLimiter.execute` to charge and wait before invoking a callback.
The callback receives the quota receipt, an optional adaptive decision
and the cancellation handle. A rejected call returns
`GuardError.Exceeded` with the limit, remaining capacity and retry delay.
A failed callback returns `GuardError.Call` and keeps its charge. A
deadline here bounds admission. The callback owns its own time budget.

Pass `None` as the inspector to enforce just the configured quota. Passing
a function from the borrowed callback result to `RateFeedback` also
enables adaptive throttling. The limiter charges the configured quota once,
checks the learned budget after each cooldown and delays a learned
reservation only once. The inspector can extract a 429 and a retry delay
from either channel. A feedback write failure returns
`GuardError.Feedback` with the SQL error and any original callback error.
The call has already run. The limiter never retries a request on its own.

`CircuitBreaker::[S].new(key, config)` binds one `SharedBreaker` key to
a local feed supporting up to S simultaneous subscriptions. Subscribe
with `transitions()` before calling `execute`. Each subscription has an
independent cursor on the latest 128 events. A slow reader misses older
events. Other processes share the SQL state and get their own local feed.
Unsubscribe before disposing the breaker.

The default `CircuitOptions` reject open circuits and busy probes. Set
`allow_rejected` to bypass these decisions. A driver outage during
admission runs the callback unrecorded unless `fail_on_store_error` is
set. Invalid configuration, bad stored data and nested SQL transactions
fail before invoking the callback. A bypass receives `None` as its permit
and skips classification. A recording failure emits
`CircuitEvent.StoreFailure` and preserves the completed result.

The handler borrows an optional permit and receives a cancellation handle.
Probe calls and calls with a deadline run on a scoped worker. Renewals and
classification use the caller's database. Other calls run inline.
Cancellation or a deadline releases a probe as ignored and skips the
classifier. The classifier receives the borrowed result and a probe flag.
Return `Ok(None)` for the default success or failure, or
`Ok(Some(Classification { outcome, options }))` to override the verdict,
including a retry hint or an explicit open duration. If the classifier
fails, the permit is released as ignored and `GuardError.Classifier`
preserves the classifier error and any original callback error.
A classified 503 response can trip the circuit while still reaching
the caller as a successful response.

The [tests](persistence_tests.derp) cover restart, rollback, duplicate offers,
lease expiry, invalid payloads, retry budgets and named effects. Run
`bash tests/database/check.sh` from the repository root for live PostgreSQL
tests, including [independent workers](../../tests/database/two_workers.derp).
With the [Effect reference packages](../../EFFECT_PARITY.md) and Node 22.13+
with `node:sqlite`, run
`node tests/effect/persistence.mjs target/effect-reference/node_modules`.
It runs the reference queues and stores in memory and on SQLite. The test
compares attempt numbers and the long-running job result directly, observes
the SQL lease refresh, checks deduplication, lookup and invalidation, and
exercises rate and circuit transitions. Set `DERP_TEST_PG` to a test connection
string for the two-session lease and revocation tests in DerpL.

Run `node tests/effect/persistence_guards.mjs target/effect-reference/node_modules`
for the guarded calls. It compares rejection messages, remaining budget,
transition order, retry hints, cancellation and store failure behavior with
Effect. The simulated Effect store outage produces two expected log entries.

For focused queue and cache comparisons, run
`node tests/effect/persistence_exit.mjs target/effect-reference/node_modules`.
It compares the Effect retry schedule and serialized cause, exercises mixed
success and failure batches, cache invalidation and independent TTLs. Run
`bash libs/persistence/check_processes.sh` to exercise two real publishers,
a stale lease owner and process death inside both outbox publication and
result acknowledgement. This creates a temporary PostgreSQL cluster and a
file-backed SQLite database, using independent ASan-instrumented workers.

## Throughput check

From the repository root run `bun bench/persistent_queue/run.ts`. This builds
the release binary, uses fresh SQLite files under `target` with WAL and NORMAL
synchronization, and checks delivery counts and a payload checksum. It publishes
2,048 JSON jobs in one transaction. Timed consumption includes claiming a batch,
decoding the payloads and acknowledging each job separately. The script compares
batch sizes 1 and 32 with direct prepared statements in `bun:sqlite`. Both sides
take their SQL from the queue implementation. Reported times are medians of
five runs after two warm-ups. Bun's embedded SQLite version can differ from the
system library. The test excludes downstream work such as sending a request.
