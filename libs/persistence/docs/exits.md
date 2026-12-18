# Persisted exits and requests

[Persistence](../README.md)

## Service bindings

Bind a raw `BackingPersistence` provider, then bind `PersistenceLayer` as
`Persistence`. A consumer of typed exits only needs the second service.
The [request tests](../tests/requests.derp) run the same mixed batch and
cache operations with memory and SQLite.

```derp
let memory = try MemoryPersistence.new();
defer (move memory).dispose();
with BackingPersistence = memory, Persistence = PersistenceLayer {};
let store = try Persistence.make(StoreId.Shared("totals"),10);
defer (move store).dispose();
let key = Persistable::[i64,i64,i32,(),()].json(amount_key).request(1);
try store.set(key,(),Exit::[i64,i32,u32,1].Success(12),10,Some(5));
let reply = try store.get::[i64,i64,i32,(),(),u32,1](key,(),14);
```

For SQL, bind `with Database = client, BackingPersistence = SqlPersistence {}, Persistence = PersistenceLayer {};`.
The SQL provider accepts all four [store layouts](storage.md).
Use `SqlPersistence.provide::[I,R](client,input,run)` to lend a session
to a named function with `Database`, `BackingPersistence` and `Persistence`
bound together. The caller owns the session. A transaction opened inside
`run` covers both typed and raw writes. The [SQL comparison](../tests/effect_sql.derp)
uses the same body for shared, dedicated and key-value storage under a
different ambient database. Use `SqlPersistence.scoped` separately for
background expiry of the shared table.
`Persistence.make(id,now_ms)` opens the namespace and runs provider setup.
The returned linear `PersistenceStore` owns the address. It uses the
active service binding on each operation. Keep it and any caches within
the same binding. Direct operations on an `ExitStore` or definition use
the same service and expect an initialized namespace.

* A memory owner shares a map across handles with the same
  `StoreId.Shared(name)`. Different owners and names are independent.
  Expiry is inclusive and removes the entry on read. Dispose the owner to
  release all names. The clock uses explicit, nonnegative integer milliseconds.
* Use [KvsPersistence](storage.md#injected-key-value-storage) with a text
  provider and `StoreId.KeyValue(name)`. Use [RedisPersistence](redis.md#redis-persistence-service)
  with a connected client and `StoreId.Shared(name)`.
* `store.set(key,enc,exit,now_ms,ttl_ms)` and `store.get(key,dec,now_ms)`
  use a bound request's own schema. `store.remove(key)` needs no codec.
  `store.clear()` affects just this namespace. They report whether a key
  existed and how many entries were cleared, respectively.
* Custom providers implement [BackingPersistence](../backing.derp).
  A single read transfers an optional owned buffer. A batch transfers a
  `LinearVec[BackingSlot]` with one position per input, including duplicates.
  Use `bytes: None` for a miss. For wrapped storage, retain the exact stored
  bytes in `original` and return the unwrapped exit in `bytes`. Otherwise
  leave `original` empty. The layer checks the complete result length before
  calling a decoder or scheduling any schema cleanup. A mismatch returns
  `SqlError.ResultLength(expected,received)` with the full count.
  Implement `discard(id,key,observed)` as a conditional removal comparing
  the stored value against `original` when supplied or `bytes` otherwise.
  A write borrows JSON bytes and a relative lifetime. A batch borrows
  all selected `BackingEntry` values together. The typed layer filters
  nonpositive lifetimes and suppresses empty backing calls.

## Raw stores

`BackingPersistenceStore.make(id,now_ms)` needs the raw provider only.
Dispose the handle before leaving its binding. Use `get(key,now_ms)` and
`get_many(keys,now_ms)` to take ownership of an optional JSON buffer or a
vector of slots. Use `set(key,bytes,now_ms,ttl_ms)` and
`set_many(entries,now_ms)` to borrow JSON or a vector of `BackingEntry`
values. Both `set` and `BackingEntry.new(key,bytes,ttl_ms)` accept optional
fractional milliseconds and round up once before calling the provider.
They reject non-finite values and magnitudes above 2^53 − 1 milliseconds.
Raw batches must be nonempty. The memory and SQL providers validate
JSON before publication. Memory, SQL and injected key-value stores
overwrite an earlier value with an already expired one for nonpositive
TTLs. Redis rejects such a single write and expires a batched write.
Typed writes skip those entries across providers.

`remove(key)` and `clear()` affect only this store. All six operations return
a [PersistenceError](../raw_store.derp) on failure. Its `operation` identifies
the failed call and `cause` retains the original `SqlError`. Use
`error.message(key)` for an owned diagnostic, passing the original key for
single-key calls and an empty string for other operations. The lower-level
provider and typed store continue to report `SqlError` directly.

In the shared and dedicated SQL layouts invalid JSON in storage fails a
single read before schema decoding. A batch treats that position as missing
and leaves the bytes untouched. A valid JSON value rejected by an exit
schema follows the cleanup rule below. The key-value wrapper has its own
[decoding rules](storage.md#effect-sql-key-value-storage).

### Asynchronous conditional cleanup

For a thread-safe provider, `PersistenceLayer.capture::[MemoryPersistence](memory)`
borrows one owner for both foreground work and cleanup. Call
`layer.scoped::[I](input,run)` with a named function taking `I` and returning
`Result[(),i32]`. It runs with `BackingPersistence` and `Persistence` bound
to the captured provider and its cleanup worker. The named function takes
these bindings at invocation even inside a different persistence scope.
Separate scopes can share the owner. Each joins its own worker, including
on failure. See the [isolation test](../tests/queue_layers.derp).

Use `PersistenceLayer.scoped` to return a decoded batch while a worker
reclaims rejected entries. The [scope tests](../tests/services.derp) show
both memory and independent SQL connections. For a memory owner use

```derp
let result = PersistenceLayer.scoped::[MemoryPersistence](memory,|provider,entry| {
    with BackingPersistence = provider;
    return entry.discard();
},|layer| {
    with BackingPersistence = memory, Persistence = layer;
    // Open stores and use their typed batch operations here.
    return Ok(());
});
```

The worker gets an owned copy of the namespace, key and observed bytes.
It compares the stored payload before deleting, including the complete
wrapper for key-value storage. Different replacement bytes survive. Identical
bytes cannot distinguish two writes. Cleanup is best effort. A failed
delete leaves later jobs runnable and preserves the decoded batch.
A single worker drains accepted jobs before scope exit, including when the
body returns an error. Give blocking worker operations a deadline if needed.
Use a separate SQL connection to the same database in the cleanup callback.
Scoped reads inside a transaction skip dispatch so uncommitted observations
cannot cause an independent delete. The direct `PersistenceLayer {}` binding
does conditional cleanup inline on the caller’s provider.

## Persisted exits

Use `ExitStore::[A,E,D,(),(),N] { id: StoreId.Shared("receipts"), schema }`
for a store with a single schema. For standard JSON use
`let schema = ExitSchema::[A,E,(),()] { ..default };`. Supply primary keys as bytes. The success value can be linear. Errors
and defects are copyable. The cause holds up to `N` ordered reasons.
`serialize_exit` and `deserialize_exit` use the JSON envelope produced by
Effect 4.2.1 `Persistable.serializeExit`. Failures preserve duplicate reasons,
defects, typed errors and both named and anonymous interruptions. Unit uses
JSON null. Choose interoperable payload schemas and JavaScript-safe integers
when exchanging JSON.

For heterogeneous defects use `JsonDefect[B]` as `D`. The [codec](../defect.derp)
accepts arbitrary JSON values, including arrays and objects. An object with
a string message round-trips as an Effect Error. Encoding preserves its name
(default `Error`), message and recursive cause, dropping the stack and other
fields. Use `JsonDefect::[B].parse(bytes)` to construct a defect and
`as_slice()` to borrow its normalized JSON. A defect exceeding `B` encoded
bytes or a cause exceeding `N` reasons fails with `SqlError.InvalidPayload`.
Schemas select the success and error types. JavaScript values that cannot
be represented as JSON must first go through Effect's defect encoder.

When the number of reasons or the size of a defect is unknown, use the
same field codecs with an owned wire exit.

```derp
let schema = ExitSchema::[StrBuf,StrBuf,(),()] { ..default };
let exit = try schema.deserialize_owned((),input);
defer (move exit).dispose();
let encoded = try schema.serialize_owned((),exit);
defer (move encoded).dispose();
```

`OwnedExit[A,E]` holds a success or a `LinearVec[OwnedReason[E]]`. Both
schema fields can own JSON values. A reason is a typed failure, an
`OwnedDefect` or an interrupt with an optional finite number. Construct
defects with `OwnedDefect.parse(bytes)`. The codec normalizes errors as
above, preserves duplicate reasons and accepts an empty cause. Disposal
also releases previously decoded reasons when a later field fails. The
normal JSON depth and allocation limits apply. Typed stores and runtime
`Exit` still use a fixed capacity and copyable errors and defects.

For a nested envelope use `write_exit` or `write_cause` with the enclosing
`StrBuf`, and `read_exit` or `read_cause` with the existing `JsonDoc` and
the subtree node. The same payload codecs and reason limits apply. Discard
the partial buffer if writing fails. The [workflow result codec](../../workflow/docs/execution.md#execution-results)
uses these operations to avoid a second parse of a nested Exit.

* `put(enc, key, exit, now_ms, ttl_ms)` computes expiry from a relative duration.
  `None` keeps the entry forever. A nonpositive duration skips the write and
  leaves any existing record untouched. Overflow returns `SqlError.Invalid`.
* `put_many(enc, keys, exits, now_ms, ttl)` evaluates `ttl(key, exit)` for each pair.
  Encoding completes before the backing call. Memory and SQL publish the
  batch atomically. Custom providers determine their own write guarantees.
* `get(dec, key, now_ms)` distinguishes missing or expired values, stored failures
  and invalid payloads. `get_many(dec, keys, now_ms)` preserves order and duplicate
  positions with one backing read. A malformed exit becomes a miss. After
  the read, memory and SQL compare the stored payload with the bad data,
  protecting concurrent replacements with a different value. The
  [layer binding](#asynchronous-conditional-cleanup) selects inline or
  asynchronous cleanup after decoding completes. A failed cleanup leaves the
  batch result intact. Explicit removal still propagates errors. Dispose
  the returned vector or consume values with
  `into_each`. The cause capacity must cover all reasons in a stored failure.
* `remove` and `clear` apply only to the same namespace. Keep these records
  separate from plain `Store[T]` values.

## Persistable requests

`Persistable[K,A,E,Enc,Dec]` pairs a request type with a primary key function and
an `ExitSchema[A,E,Enc,Dec]`. Use `Persistable::[K,A,E,(),()].json(primary_key)` for the
standard JSON representation. For the default Effect class with unit success
and no typed error, `persistable_void::[K](primary_key)` encodes success as
JSON null. Its error type `NoPersistedError` has no public constructor.
The codec rejects every typed failure. Defects and interrupts remain valid.
The key function borrows a request and
returns an owned `Result[StrBuf,SqlError]`. Include every field that
identifies the durable result. For example, a quote can use `quote/<id>`
even if its local request also carries a revision number.

For a tagged request family, define a `PersistableClass[Tag,K,A,E,Enc,Dec]`
with a tag and a definition for `Tagged[Tag,K]`. Calling `request(input)`
includes the tag and payload in local request identity. The primary key
function can use either field. The [exchange test](../tests/services.derp)
uses two tags sharing a durable key. `PERSISTABLE_SYMBOL` names the Effect
schema property. The typed equivalent is `request.definition.schema`,
which holds the success and error codecs for the lifetime of the request.

`Enc` groups the services needed by both field encoders. `Dec` groups
the services needed by both decoders. Each is a copyable value. Use `()`
where no services are needed. Writes take only `enc: Enc` and reads take
only `dec: Dec`. Removal only needs the ID and the request.

* `definition.put::[D,N](id, enc, request, exit, now_ms, ttl)` evaluates
  `ttl(request, exit)` before deriving a key or encoding a result. A duration
  of zero or less skips the entry. `None` persists it indefinitely.
  `put_many` accepts parallel slices of requests and exits. It validates
  all selected entries before submitting the batch.
* `definition.get::[D,N](id, dec, request, now_ms)` and `get_many` share the
  single and batch semantics of `ExitStore`. Batch reads derive keys once
  and retain their bytes through conditional cleanup. Use
  `definition.remove(id, request)` to delete a result.
* For transformed fields, set `schema.success` or `schema.error` to
  `Some(ExitField::[T,Enc,Dec] { encode: write, decode: read })`. The encoder
  writes one JSON value into an empty buffer. Invalid JSON prevents the
  backing write. The decoder borrows a `JsonDoc` and the field node and
  returns an owned value. Report schema mismatches as
  `SqlError.InvalidPayload`. Each typed failure uses the error codec.
  Defects and interruption IDs keep their standard representation.
  Both callbacks receive services first and can allocate, block and call
  foreign functions. Batch decoding runs after the SQL cursor closes or
  the memory provider releases its mutex. Use JSON-compatible domain types and the normal JSON
  ownership rules. Outside SQL use `schema.serialize::[D,N](enc, exit)`
  and `schema.deserialize::[D,N](dec, bytes)`.

The [quote scenario](../tests/storage.derp) exchanges string-encoded
numbers and an ordered mixed cause with Effect in a shared SQLite file.
Run `node tests/effect/persistable.mjs target/effect-reference/node_modules`
for ASan or append `--miri` for the interpreter. With `DERP_TEST_PG` set
to a test connection string, the same command also checks the typed batch,
rollback, TTL and cache scenario in a PostgreSQL temporary schema.

## Mixed request batches

`definition.request(input)` binds the payload and result schema in a
`PersistedRequest[K,A,E,Enc,Dec]`. Its `request` field is a typed
`Request[K,A,RequestFailure[E,SqlError],(Enc,Dec)]` and `key()` derives the
durable key. Use `request_with::[F,R]()` to select a custom request error
and additional requirements. The resulting resolver entry takes
`(enc,dec,extra)` and can fail with `RequestFailure.Domain(E)` or
`RequestFailure.Request(F)`. Only the domain error belongs to the stored
schema. Neither the service context nor the extra error type changes key
identity. See [the tagged request example](../tests/providers.derp).
`is_persistable[T]()` recognizes bound requests at compile time.

Group requests in a record with public fields. Each field can have different
input, success, failure and service types. Use the same field names for
the service, result and lifetime records. The order of the request fields
determines backing positions. Assign compatible codecs to requests that share
a durable key.

* `store.set_many(requests, writers, values, now_ms, lifetimes)` borrows
  a record of typed exits and one `Option[i64]` lifetime per field. It
  skips nonpositive lifetimes before deriving keys or encoding, then
  submits the whole batch in one call. The last selected duplicate wins.
* `store.get_many::[Requests,Readers,Replies](requests, readers, now_ms)`
  issues one ordered backing read. Each reply field is an `Option[Exit[A,E,D,N]]`.
  Malformed values become misses and use the same conditional cleanup as
  `get_many`. A service failure releases all earlier owned results. The
  caller owns the returned record on success.

The [mixed example](../tests/requests.derp) combines an owned title, a
numeric total and a typed failure. It also checks that a later decoder
error releases the title and that a rejected write preserves earlier rows.

## Persisted request batches

For a live `RequestResolver`, bind the provider and layer inside the dispatcher and
call [`resolve_requests`](../tests/resolver.derp) on its `RequestBatch`.
Supply the `Persistable` definition, store, clock reading, a projection
from the request context to `(Enc,Dec)`, storage error mapping, refresh
predicate and TTL policy. One ordered read publishes hits
before calling the loader. The loader receives only misses and stale entries,
their original contexts, a cancellation token and a reply callback.
The first request's context supplies services for decoding and encoding
the entire batch, even when that request is a fresh hit.

Reply by index within this smaller batch. Each reply consumes an owned
`Exit`. An out-of-range index returns false and releases the value. The
first answer reaches waiting callers immediately, including a stale hit.
Later valid answers update the retained result. The first loader response
sets the write position. Repeated responses replace its value and lifetime.
A final zero lifetime skips the write. Loader failure fills only unanswered
positions. The dispatcher encodes one final answer per position after the
loader returns. It borrows first answers from the batch and shares refreshed
owners with the resident cache.

Independent resolvers may refresh the same durable key. The last committed
write wins. The [cross-process comparison](../../../tests/effect/persisted_resolver.mjs)
holds an Effect refresh while DerpL replaces a stale value in SQLite, then
resumes the earlier refresh and reads back the later commit.
A write error invokes the storage error mapping and leaves received answers
intact. The TTL is a duration in milliseconds, relative to the batch timestamp.

The [live comparison](../../../tests/effect/persisted_resolver.mjs) checks
the order of replies against Effect with both memory and SQLite storage.
The DerpL worker uses SQLite by default. Set `DERP_TEST_PG` to exercise
the same replies and owned result cleanup on PostgreSQL.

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
See [the resolver checks](../tests/storage.derp).

## Two-level cache

`PersistedCache::[K,A,E,D,Enc,Dec,C,N].new(id, now_ms, definition, (enc,dec), fill, hash, same, ttl)`
combines an `N`-entry in-process LRU with an `ExitStore[A,E,D,Enc,Dec,C]`.
The constructor opens the store at `now_ms` and supplies the default pair of
service values. The
`Persistable[K,A,E,Enc,Dec]` definition supplies the durable key and result schema
for reads, writes and invalidation. Local keys are copyable. Their hash
and equality must agree. Distinct local keys can share a durable key.
Invalidating one leaves other local entries intact until eviction or expiry.
`with(key, now_ms, load, visit)` checks the LRU, then the store, and calls
`load` on a miss or a rejected exit schema. A backing read error propagates
without calling the loader. The loader returns
`Result[Exit[A,E,D,C], SqlError]`. An outer error leaves the entry uncached.
The inner exit can persist a failure and replay it to a different process.
For a synchronous lookup defect, return `Ok(Exit::[A,E,D,C].die(defect))`.
Even a [void request](../tests/requests.derp) can persist this exit. A new
cache reads the defect until the original storage deadline. A cache hit
does not renew that deadline.
The visitor borrows the exit. The cache owns and releases any linear values.

Use `with_services(key, now_ms, (enc,dec), load, visit)` to override the
pair for a single lookup. A local hit returns the original decoded value.
A durable hit uses the current decoder. Only a fresh fill can invoke the
encoder. The loader can capture its own services. Include any context that
must isolate cached values in the relevant keys.

To keep a lookup and its services together, consume the cache with
`(move cache).bind(base,codecs,lookup)`. The resulting `CacheLookup` owns
the local cache. Call `bound.get(key,now_ms,caller,visit)` with `None` for
construction defaults or `Some(context)` to overlay individual bindings.
Only a local miss merges contexts. `codecs(defaults,merged)` selects the two
codec environments and `lookup(key,merged)` runs only on a durable miss.
An overlay exceeding context capacity returns `SqlError.Parameters`.
Use `bound.cache` for eviction and invalidation. Dispose the binding once.
See [the service example](../tests/requests.derp).

Backing read failures and publication failures, including rejected encodings,
occupy the same local LRU for ten seconds by default. Change the policy for
future errors with `cache.set_failure_ttl(|key,error| Some(0i64))` to retry
immediately. A driver interruption bypasses retention. Use `peek_result`
to inspect a live `Result[Exit[A,E,D,C],SqlError]`. The ordinary `peek`
visits domain exits only. Neither operation changes recency. An invalidation
that fails in storage preserves both kinds of local entries.

Supply a pure `ttl(key, exit)` function returning `CacheTtl`.
`CacheTtl.new(storage_ms)` uses the ten-second local default. The two levels
expire independently. For a memory-only result return
`CacheTtl { memory_ms: Some(10000), storage_ms: Some(0) }`. Use zero local
TTL for failures that should always consult storage. A local entry can outlive
the backing record. Interrupted exits bypass the local cache. `peek` inspects one
live local entry without touching the database or changing LRU order. `evict`
drops only the local copy. `set_local(key,move value,now_ms)` consumes a
successful value, applies its memory TTL and leaves the backing record
untouched. `evict_all()` releases all local exits. `invalidate` removes the
backing record first. A failed removal leaves the local copy in place. Other
instances retain local hits until expiry.
Concurrent loaders can duplicate work. Run lookups, refresh and invalidation
outside transactions, then consume the cache with `dispose`.

### Local reads and refresh

* `has(key,now_ms)` checks expiry without promoting the key. `size()` counts
  physical slots, including expired entries until a read or traversal removes
  them. `get_option(key,now_ms,visit)` promotes a hit and visits the domain
  exit. A retained provider error propagates. `get_success` promotes either
  kind of hit and visits just the successful payload. Neither call loads.
* `keys(now_ms,visit)` includes all live keys. `entries(now_ms,visit)` and
  `values(now_ms,visit)` borrow successful payloads only. All three traverse
  from least to most recently used. `invalidate_when(key,now_ms,predicate)`
  removes a local success only when the predicate accepts it.
* `refresh(key,now_ms,load,visit)` bypasses memory and checks the durable
  exit before loading. `bound.refresh(key,now_ms,caller,visit)` selects the
  same service overlay as `bound.get`. A refresh or local set replaces a
  resident key in place. A zero local lifetime evicts the old entry.
  Interruption preserves an existing live entry.

### Concurrent readers

Open a `PersistenceStore` with `Persistence.make` and keep it alive for
the scope. Choose the worker binding that matches the store.

* `model.shared::[D,C,N,B](target,services,backing,workers,fill,hash,same,ttl,failure_ttl,lookup,body)`
  borrows a thread-safe `BackingPersistence` owner such as `MemoryPersistence`.
  Each worker binds it through `PersistenceLayer`. See the [memory and custom
  provider examples](../tests/requests.derp).
* `model.shared_sql::[D,C,N,P](target,services,pool,open,workers,fill,hash,same,ttl,failure_ttl,lookup,body)`
  checks out a session separately for each read and write. The lookup can
  borrow that same [one-session pool](../tests/shared_cache.derp).

The body borrows a `SharedCache`. Its visitor reads `item.value` while the
cache pins the exit, even if another reader invalidates the key. A typed
failure is an exit. A backing read or publication failure returns
`CacheError.Failed(SharedFailure)`. The `cause` field holds the original
`SqlError`. The same LRU stores that failure for `memory_ms` milliseconds.

Pass `None` for `failure_ttl` to use ten seconds. With `Some(policy)`,
`policy(key,error)` returns a local lifetime in milliseconds. A nonpositive
duration retries on the next access and `None` retains until eviction.
Key construction failures, outer lookup errors and SQL interruptions have
zero lifetime. Cancelled waits return `CacheError.Wait` and leave no failed
entry. A failed durable removal preserves a retained failure just as it
preserves a resident exit.

The initiating request supplies `services(key) -> (Enc,Dec)` and the input to
the cancellable lookup. Use `|key| ((),())` for plain JSON. Callers can carry
different service values in their requests. Choose `hash` and `same` to
include any fields that must isolate local entries. Equal requests join
the pending read and lookup. Local hits retain the decoded result. After
local eviction the next caller supplies the decoder for the durable value.
Durable expiry uses wall time. Memory lifetime starts at completion on the
monotonic clock.

A departing reader signals the loader only when it was the last observer.
Scope exit joins all workers. Use `cache.invalidate(key)` for local eviction
or `model.invalidate_shared(target,cache,key)` under the same `Persistence`
binding for both levels. A failed durable removal preserves the local entry.
A pending lookup detached by invalidation still answers its existing
readers. Its later publication can repopulate durable storage while memory
stays empty. A cancelled last reader waiting for a SQL checkout releases
its place and leaves no failed entry. See the [one-session race](../tests/shared_cache.derp).
A pending write can also finish after invalidation. The writing reader
gets its result and the next read can observe the durable write. SQL
workers carry the last reader's cancellation through active statements.
An interrupted PostgreSQL write rolls back and the next lookup can reuse the
session. See the [publication races](../tests/boundaries.derp).
Separate scopes do not share pending lookups.
