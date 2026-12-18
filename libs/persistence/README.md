# Persistent queues, typed storage and shared limits

For typed request results and local caches, bind a
[backing provider and persistence layer](docs/exits.md#service-bindings).
`MemoryPersistence` owns named maps and needs no database.
`SqlPersistence` uses the current SQL session. Bind an application’s
[KeyValueStore](docs/storage.md#injected-key-value-storage) with `KvsPersistence`
or give [RedisPersistence](docs/redis.md#redis-persistence-service) a connected
client. Applications can also implement `BackingPersistence` directly.

For SQL storage, bind a [SQL client](../sql/README.md) with `with Database = client`. Use
`Client.memory()` for an isolated in-process SQLite database, `Client.sqlite(path)`
for a file, or `Client.postgres(conninfo)` for multiple workers. PostgreSQL 13+
provides `gen_random_uuid()`. Call `install_queue()` during setup. It creates
`derp_jobs` and partial indexes for available jobs, final leased attempts and
terminal records. Call `install_store()` once during setup for the shared store,
shared rate limiter or circuit breaker. These SQL services use the `derp_store`
table and do not require a queue. Use [`StoreId.Effect(name)`](docs/storage.md#effect-shared-sql-storage)
to exchange rows with Effect’s shared SQL table. Dedicated, Effect and
key-value tables use `StoreId.install`. Run `SqlPersistence.scoped` once per
shared Effect database for automatic expiry across namespaces.

For a queue shared with Effect 4.2.1, use
[`EffectQueueStore`](docs/queues.md#sharing-a-queue-with-effect).
It reads and writes Effect's queue rows and migration history on SQLite and
PostgreSQL. The native transactional outbox stays in `derp_jobs`.

## Guides

* [Key-value services](docs/storage.md#key-value-services) cover text, bytes,
  prefixed views and typed JSON across memory, host storage, files and SQL.
* [Redis commands](docs/redis.md#redis-commands) cover scoped reservations,
  cached Lua scripts and channel subscriptions.
* [Interchangeable queue stores](docs/queues.md#interchangeable-stores) share
  one typed producer and worker API across memory, SQL, Redis and custom stores.
* The [memory queue guide](docs/queues.md#memory-queues) covers named stores,
  shared workers, cancellation and scheduled retries without a database.
* [Scoped cleanup](docs/queues.md#scoped-cleanup) covers retention across names
  and recovery of expired SQL leases while consumers are idle.
* [SQL queues and outbox](docs/queues.md) covers publication, deduplication,
  retries, lease renewal and concurrent consumers.
* [SQL storage](docs/storage.md) explains shared, dedicated and key-value tables.
* [Raw stores and asynchronous cleanup](docs/exits.md#raw-stores) covers
  backing errors, rejected data and conditional removal in a worker scope.
* [Persisted exits and requests](docs/exits.md) covers `Persistable`, custom
  codecs, batched resolution and the two-level cache.
* [Rate limits and circuit breakers](docs/guards.md) covers local and shared
  budgets, adaptive feedback and guarded calls.
* [Redis](docs/redis.md) covers typed storage, rate limits, circuits and queues.
* [Checks](docs/checks.md) includes process recovery and throughput measurements.

See [the quote example](tests/storage.derp) for derived keys and
[the mixed batch example](tests/requests.derp) for independent read and
write services, owned results and per-lookup cache overrides.
[Concurrent readers](docs/exits.md#concurrent-readers) share a lookup using
a memory owner, a custom backing service or a SQL session pool.

```sh
node tests/effect/persistable.mjs target/effect-reference/node_modules --miri
node tests/effect/shared_persisted_cache.mjs target/effect-reference/node_modules --miri
```
