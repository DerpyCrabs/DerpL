# Redis storage, limits and queues

[Persistence](../README.md)

## Redis commands

[`Redis::[N].make`](../redis_service.derp) opens a primary socket, starts
pool maintenance, runs the callback and joins the workers on exit.
The native driver takes a host and port. Its `send` accepts a command and
an argument slice. Both primary and reserved calls return an owned
`RedisReply`. Dispose it after using its borrowed views.

```derp
try Redis::[10].make("127.0.0.1",port,PoolOptions { ..default },io,|redis| {
    return redis.reserve::[()](io,|conn| {
        let reply = try conn.send("PING",[],io);
        defer (move reply).dispose();
        assert(slice_eq(reply.item(0) ?? "","PONG"));
        return Ok(());
    });
});
```

Each reservation grants exclusive use of a connection for the callback.
Cancelling the reservation closes its handle and invalidates the lease,
even when a blocked command has a separate cancellation token. A cancellable
reservation joins its watcher before releasing the lease. The generic
`reserve` call requires `Panic` for the scoped join and the disposal
capabilities of its return type.
A failed request invalidates that connection on release even if the
callback handles the error. Choose `N` large enough for `max_connections`
(default 10). The minimum defaults to zero and the idle timeout to 60
seconds. An optional acquisition timeout bounds the caller's IO deadline.
Calling `redis.shutdown()` stops reservations and closes each registered
connection once, including a socket blocked in a command. It is safe to
call from another scoped worker. Returning from the service callback
also performs shutdown.

Use `reply.item(i)` for scalar bytes or a flat array element. For a nested
reply, start at `reply.root()` and follow `child(i)` on each array.
`ReplyView.kind()` distinguishes simple strings, bulk strings, integers,
arrays, nulls and embedded errors. A null has a view, while a missing
index returns `None`. `bytes()` includes the text of an embedded error.
One reply can have 65,536 array elements in total and nest to depth 64.
A top-level error fails the command. `is_server()` recognizes the server
category. `cause()` returns the server error line without its RESP marker
and CRLF up to 512 bytes. Longer lines retain only their category.

### Injecting a driver

`Redis::[N].make_with(move driver,options,io,body)` accepts a
`RedisDriver` that implements `Send` and `Sync`. The service owns the
driver, which must be disposable with at most `Alloc`. Use `close` for
per-handle IO cleanup. The [driver exercise](../tests/redis_driver.derp)
shows both kinds of handle.

* `send` receives `None` on the primary and the handle returned by
  `connect` on a reservation. The borrowed command has the operation at
  index zero followed by the original argument bytes. Return a parsed
  RESP2 frame with `RedisReply.parse`, or use `RedisReply.from_value`
  for a JSON-encodable result. Read the latter with `reply.value::[T]()`.
* `subscribe` returns a live handle. The scoped worker runs `listen`
  with an emitter that copies the channel and message. A failed setup
  or reader terminates the dequeue after already offered messages.
  Readers must observe their stop token. The service joins the worker
  before closing its handle.
* Use distinct live handle IDs. A reservation's `close` must wake and
  fail an outstanding send. It can run concurrently with that send.
  Driver failures constructed with `RedisError.from_cause(value)` retain
  JSON bytes in `cause()`. The copyable error holds up to 512 bytes.
  Larger encoded causes return `RedisError.Limit`. Driver values and
  causes cross this boundary by value, without JavaScript object identity.

Run `node tests/effect/redis_driver.mjs target/effect-reference/node_modules`
for the installed Effect type and runtime comparison. It starts and stops
a disposable loopback server and also checks a blocked native `BLPOP`.

### Scripts and subscriptions

Build a Lua descriptor with `script::[P,O](mapper,options)`. The mapper
appends keys and arguments to `RedisArguments`. Use `ScriptOptions[P]`
or a record with `lua: Slice[u8]`, `number_of_keys: ScriptKeys[P]` and
any additional named fields. The descriptor keeps the record in
`options`. `has_option(name)` checks its declared fields. Names such as
`__proto__` are ordinary options. Borrowed values keep their original
identity and must outlive the descriptor.

```derp
let raw = try script::[i64,ScriptOptions[i64]](mapped,ScriptOptions::[i64] {
    lua,number_of_keys: ScriptKeys::[i64].Dynamic(count),
});
let op = raw.with_return_type::[i64](integer);
let result = try redis.eval(op,2,io);
```

The default result is unit. `with_return_type::[R]` adds a reply decoder
and preserves the options and descriptor identity. Primary and reserved `eval` share a cache
of successful script loads by identity. A missing script triggers one
reload and retry. A fresh descriptor with identical source loads separately.

`subscribe(channel,io,body)` lends the callback a `RedisSubscription`
backed by an unbounded queue. Read with `queue.take(io.deadline,io.stop)`
or borrow the full read endpoint with `queue.with_dequeue::[R](read)`.
Dispose each owned `RedisMessage` after using its channel and message.
Setup and listener errors fail the queue after pending messages.

`queue.clone()` retains a read endpoint. Dispose the clone when finished.
Returning from the callback shuts down the queue, stops and joins the
reader and releases its handle even if a clone is still live. On a
healthy subscription a later take observes `ReadError.Failed` with an
interrupt cause. See the [release test](../tests/redis_upstream.derp)
and [live socket exercise](../tests/kv_services.derp).

## Redis persistence service

Use a [RedisPersistence](../redis_layer.derp) owner for named raw stores,
typed requests and caches. It takes ownership of a connected client and a
positive per-operation timeout in milliseconds.

```derp
let provider = try RedisPersistence.new(move client,5000);
defer (move provider).dispose();
with BackingPersistence = provider, Persistence = PersistenceLayer {};
let store = try Persistence.make(StoreId.Shared("issued"),0);
defer (move store).dispose();
```

The owner serializes access to its socket and releases it before calling
request codecs or cache loaders. Redis computes deadlines on the server.
Typed writes skip nonpositive lifetimes. Raw single writes use Redis SET
with PX for any supplied TTL, so Redis rejects a nonpositive value. Raw
batches use SET followed by PEXPIRE. A zero or negative expiry deletes the
entry. A batch read treats malformed JSON as a miss and leaves the original
bytes in place. Schema cleanup compares the observed bytes before deletion.

The service exposes `SqlError` like the other providers. A wait failure
becomes `Interrupted`, codec errors are preserved and transport, server
and protocol failures use `System` codes. The direct client API below
exposes `RedisError` and accepts a caller cancellation handle. A partially
sent command can leave the connection unusable. Dispose that owner and
open another connection before retrying.

## Redis persistence and rate limits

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
  `consume` uses the same fractional charges and policy as the SQL
  limiter, with a client Unix timestamp in milliseconds for token refill.
  Fixed windows use Redis TTL. The scripts return fractional counts and
  bucket refill progress as decimal strings. Redis rounds expirations and
  adaptive delays up to whole milliseconds. Bucket delay and reset times
  retain fractional milliseconds. `adaptive_consume` and `feedback` use
  server time and the shared `:adaptive` hash. Stale feedback never resets
  a newer epoch.
* RESP2 requests and replies are capped at 16 MiB each, batches at 65,536
  entries and Redis Lua inputs at 2^53-1. The transport is plain TCP for a
  trusted standalone endpoint. It does not negotiate TLS, authentication,
  Redis Cluster redirection or failover. Each socket serializes commands.
  Preflight cancellation leaves it reusable. Interrupted I/O, framing errors
  or a disconnect invalidate the socket. Dispose it and open another one.
  A write may already have taken effect. The client retries an explicit
  NOSCRIPT response with EVAL. The managed queue provider also retries
  token-guarded settlement as described below.

Run `node tests/effect/store_redis.mjs target/effect-reference/node_modules`
with `redis-server` and `redis-cli` or their Valkey counterparts on PATH.
The test owns an isolated loopback server and exchanges actual values,
exits and rate state with Effect 4.2.1. Add `--miri` for the interpreter.

## Guard providers

`RedisGuardStore` owns one client and serializes individual commands.
Bind it to either or both [guard services](guards.md#rate-limiter-service).

```derp
let store = try RedisGuardStore.new(move client, RedisGuardOptions { ..default });
defer (move store).dispose();
with RateLimiterStore = store, RateLimiter = RateLayer {};
with CircuitBreakerStore = store, CircuitBreaker = layer;
```

`RedisGuardStore.from_config(move client, || RedisGuardSettings.read(settings))`
evaluates its resolver once. The resolver can build an owned settings record
directly or transform individual fields from a `LayeredConfig`. Use
`RedisGuardSettings.duration_ms` to round a duration up to at least one
millisecond. A resolver failure releases the client before returning.

`rate.prefix` defaults to `ratelimiter:` and `circuit.prefix` to
`circuitbreaker:`. The store copies both prefixes. `circuit.idle_ms` defaults
to 3600000 and `circuit.probe_ms` to 10000. Both accept integer milliseconds
with a minimum of one. A malformed integer returns
`RedisGuardConfigError.Config` during construction. The store supplies the
Redis probe lease for every breaker policy. Circuit operations check the
Redis duration bounds before sending a command. An unrepresentable idle
period or lease fails strict admission with `CircuitBreakerStoreError` and
the underlying `RedisError.Limit`, leaving the key absent. An out-of-range
opening fails recording before any hash fields change.

The default command timeout is five seconds. Override `timeout_ms` in
`RedisGuardOptions` when constructing the store directly. A rate request
uses the earlier of the command timeout and its admission deadline.
`sleep_rate` waits outside the socket lock. Cancellation during that wait
preserves the charge and leaves the connection usable. Feedback and
circuit settlement get fresh I/O deadlines.

## Redis circuit breakers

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
A bound `CircuitLayer` publishes local transitions and diagnostics.
Opening events retain fractional delays. Redis rounds the stored delay
up to a whole millisecond. An interrupted probe is settled as ignored
before `execute_circuit` returns if the socket remains usable.

## Redis queues

Bind `RedisQueueStore.new(move client, "effectq:", 5000, None)` to
[`PersistedQueueStore`](queues.md#interchangeable-stores) after checking
the result. The store owns the connection. Call `(move store).dispose()`
when finished. The third argument bounds offers and cleanup in milliseconds.
The optional fourth argument sets the refresh interval in milliseconds.
`None` refreshes every third of the lease. To match Effect defaults,
use a 90,000 ms lease and 1,000 ms polling interval.
Takes use `TakeOptions` and settlement gets a fresh lease-length deadline.
Use a dedicated store per independent worker to avoid socket contention.

The store and direct queue wake local waiters on a successful offer,
including a duplicate. Each waiter registers before polling and removes
its event on exit. The prefix and name together select the event. A hash
collision or another server using the same key can cause an extra poll.
Other processes and delayed jobs still rely on the poll interval. Each
waiting take claims at most one job, so cancellation leaves no prefetched
batch. The store retries a failed transport or server poll after 500 ms.
A lost claim reply leaves the job for normal lease recovery.

The store settles once per acquisition. A server or transport failure
retries the same token, timestamp and outcome within one lease duration.
Backoff starts at 200 ms, grows by a factor of 1.5 and caps at five seconds.
A broken socket is reopened on the next attempt. The mutex is released
during backoff. The settlement script records a temporary
`<lock>:settled` key for one lease duration. A repeated request can
acknowledge a lost reply using that receipt. A superseded worker without
a receipt gets `LostLease`. The user callback runs once. Offers and the
direct delivery API do not replay uncertain writes.

`PersistedQueueStore.cleanup` scans all names under the literal prefix,
uses inclusive cutoffs and limits the combined count of completed IDs and
failed records. For scheduled sweeps use
`make_factory::[RedisQueueStore](store)` and
[`factory.with_cleanup`](queues.md#scoped-cleanup). The direct `RedisQueue` methods
below operate on one name and use an explicit connection.

```derp
let jobs = RedisQueue::[Job] { name: "uploads", max_attempts: 3, ..default };
let retry = Schedule::[1].exponential(1000000000,2.0f64,300000000000);
let result = jobs.process::[i64,i32,1](inout db,100,io,retry,|job,stop| {
    return Ok(job.item.size);
});
```

`process` needs `Clock` and `Rng`. It waits for one delivery, renews the
lease, joins the handler and acknowledges success. A handler failure
replays the schedule from the persisted attempt count. The final failure
stores the JSON error as text in `lastFailure`. `RedisProcessError.Settlement`
retains both errors if that transition fails. Cancellation wins a race
with handler completion and refunds the live claim. Settlement gets a
fresh I/O deadline one lease duration away and ignores caller cancellation.
A broken socket can still prevent settlement. For explicit control use
`take`, `run_renewing` and `settle` with a separate live I/O budget.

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
  even on I/O failure. The direct API returns the I/O error to its caller.
* `cleanup` takes exclusive cutoffs for completed IDs and optional failed
  records, plus a failed-list batch limit from 1 through 1,000. It preserves
  a replacement job's dedupe ID when removing an older failure. Use Unix
  milliseconds below 10^15 to keep timestamps separate from ID markers.

Run `node tests/effect/circuit_redis.mjs target/effect-reference/node_modules`
and `node tests/effect/queue_redis.mjs target/effect-reference/node_modules`
with the same prerequisites as the store comparison. These tests transfer
rolling histories and lease state between real Effect and DerpL, including
an abandoned delivery recovered in a different process.
