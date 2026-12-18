# SQL storage

[Persistence](../README.md)

For `ExitStore`, `Persistable` and `PersistedCache`, use the
[SQL service bindings](exits.md#service-bindings) inside the current
`Database` scope. The plain `Store[T]` API takes the SQL session directly.

## Key-value services

Bind a provider as `MakeOptions` in the scope that uses the store. A
[`KeyValue`](../key_value.derp) owns its prefix and resolves the provider on
each call. Keep the binding in scope when passing a view to another function.

```derp
let memory = try layer_memory() else |e| panic("memory");
defer (move memory).dispose();
with MakeOptions = memory;
let root = KeyValue.make(KeyOverrides { ..default });
defer (move root).dispose();
let view = try root.prefix("uploads/");
defer (move view).dispose();
try view.set("raw",[0u8,255u8],true);
if let Some(value) = try view.get("raw") {
    defer (move value).dispose();
    assert(value.eq_slice("AP8="));
}
```

The last argument to `set` is true for bytes and false for text. Reads
return an owned buffer or `None`. A prefix is literal, including any
separator. Nested prefixes concatenate. Views strip their prefix from
`keys`, count matching entries and limit `clear` to those entries.
`modify` and `modify_uint8_array` edit a present value in place, write it
back and return the new owner. The default read and write are separate
operations. Providers can override both edits, presence, emptiness and
prefix deletion with `KeyOverrides`. Overrides receive physical keys.

`KeyValueStoreError` owns its key and message. The `cause` field exposes
native `SqlError` values. A custom provider can call
`KeyValueStoreError.with_cause::[D](method,key,message,move owner,project)`
to retain its own value. The owner's destructor may require up to `Alloc`.
`cause_detail()` returns an owned buffer for either kind of cause or
`None` if absent. For a provider value, it calls
`project(value,inout out) -> Result[(),SqlError]` on demand. A projection
can preserve structured details such as an explicit JSON null. Dispose
the result and the error separately. Releasing the error frees the owner.

* [Memory](../kv_memory.derp) keeps insertion order. Memory and
  [SQL](../kv_sql.derp) distinguish text from binary. Reading bytes as
  text gives Base64 and reading text as bytes gives its UTF-8 bytes.
  Bind the same owner as `KeyValueStore` to use `KvsPersistence` with
  conditional removal of stale entries. `layer_sql(LayerSqlOptions {
  ..default })` uses `effect_key_value_store` in the active SQLite or
  PostgreSQL session. Set `table` to use a different quoted identifier.
  Direct queries use the physical column names and bypass client name
  and result transforms. Unprepared upserts replace both bytes and type.
  A stored tag other than 0 (text) or 1 (bytes) fails either read.
* Bind a text host as `MakeStringOptions` and use `make_string_only()`
  for `MakeOptions`. Binary writes use Base64. Byte reads try Base64 first,
  including for text like `QQ==`, and fall back to UTF-8 on invalid input.
  `layer_storage` evaluates its host factory once, binds both interfaces
  during the callback and releases the host on return.
* [Files](../kv_files.derp) use one URI-encoded name per key under a
  dedicated directory. Empty keys, `.` and `..` fail. Files hold raw bytes.
  Text reads replace malformed UTF-8. Malformed names count toward size,
  fail listing and are skipped by prefix deletion. Prefix deletion only
  removes matching entries at the top level and fails on a matching
  directory. **Root `clear()` recursively removes the whole directory
  and creates it again.** Give the store exclusive use of a named
  directory. Root, `.` and `..` are rejected as final components.
  Cleanup unlinks nested symlinks without descending into their targets.

Consume a view with `(move view).to_schema_store::[T]()` to read and write
JSON using the standard schema for `T`. `SchemaStoreError.Schema` reports
malformed JSON or an incompatible value. `SchemaStoreError.Storage` holds
the provider error. Presence, listing and deletion work on keys even if
the payload is invalid.

Use `(move view).to_schema_store_with::[T,S](schema)` for a custom JSON
codec. The store keeps the copyable codec `S`. Its methods can use separate
services bound at the call site.

* `decode(self,doc: JsonDoc,node: u32) -> Result[T,SchemaErr]` borrows the
  parsed document and returns an owned value. A miss skips decoding.
* `encode(self,value: T,inout out: StrBuf) -> Result[(),SchemaErr]` borrows
  the value and writes one complete JSON value. The store checks JSON syntax
  before writing. The encoder is responsible for schema constraints.
* `modify` requires both sets of services. A failed read skips the edit.
  A failed encoding leaves the previous entry untouched. Metadata and
  deletion require only the storage provider.

The [codec example](../tests/kv_adapters.derp) maps an object on disk to an
integer in the application. The [Effect comparison](../../../tests/effect/kv_adapters.mjs)
uses a disposable SQLite file, a private PostgreSQL socket and separate
temporary file trees. Run it with
`node tests/effect/kv_adapters.mjs target/effect-reference/node_modules`.

## Typed key-value store

`Store::[T] { id: StoreId.Shared("uploads") }` uses string keys and the standard JSON codec.
Choose a unique namespace per encoded type. Reserve `derp.rate`, `derp.rate.fixed`,
`derp.adaptive` and `derp.circuit` for the shared controls below. Use `put(key, value, expires_ms)`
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

### Effect shared SQL storage

Use `StoreId.Effect(name)` for Effect 4.2.1 `layerBackingSql` and `layerSql`.
The table is `effect_persistence(store_id,id,value,expires)` with a composite
primary key and an index on non-null deadlines. Names are bound text, so
`one` and `One` are separate stores and dots, colons and SQL wildcards
have no special meaning. Use nonempty UTF-8 names and text keys without NUL.
The internal `StoreId.Shared(name)` uses `derp_store` independently.

Run `SqlPersistence.scoped::[S,A,P](pool,shared,open,policy,observe,body)`
once around users of the shared table. It installs the table and index
before entering the body and starts a cleanup worker immediately.
An installation error skips the body. The caller owns the
`ClientPool[(),P]`. Supply a thread-safe state `shared` and an
`open(shared,stop)` function that connects to the same database on each
pool miss. For an isolated in-memory SQLite database, use one session.

* `SqlCleanup { ..default }` schedules a sweep every five minutes after the
  previous attempt finishes. Set a positive `interval_ms` to change the delay.
  Each sweep samples the system wall clock once and removes rows whose
  non-null deadline is at or before that time across **all** namespaces.
  Use absolute Unix milliseconds in this table. A full batch of 1,000
  deletions schedules another batch with the same cutoff after 10 ms.
* `observe(shared,result)` receives a row count or a `CheckoutError` after
  the worker releases its session. A failed checkout or delete ends the
  current sweep. The worker retries at the next interval. Keep the
  observer brief because it runs on the worker.
* `body(stop)` can borrow the same pool. Bind the usual SQL services on
  each checkout. The body receives a cancellation signal if the worker
  fails outside a sweep, such as a timer failure. Success and error exits
  both cancel the worker's waits and SQL execution and join it before
  releasing the borrow. An opener must cooperate with cancellation.

Open namespaces with `Persistence.make` or `BackingPersistenceStore.make`.
Use `id.install(now_ms)` for direct access through `Store[T]`. These operations
alone start no worker. Reads always filter expired rows. For explicit
cleanup of one namespace use `store.expire(now_ms,limit)`.

The [storage comparison](../../../tests/effect/persistable.mjs) exchanges
typed exits in a single SQLite file. The [cleanup comparison](../../../tests/effect/shared_persisted_cache.mjs)
checks physical rows before and after a failed sweep and scope exit.
See the [one-session example](../tests/sql_cleanup.derp). PostgreSQL
execution of the shared Effect layout remains unverified.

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

### Injected key-value storage

An application can implement [KeyValueStore](../kvs.derp) on its own text
store. Both the raw and typed layers use that provider.

```derp
with KeyValueStore = provider, BackingPersistence = KvsPersistence {}, Persistence = PersistenceLayer {};
let store = try Persistence.make(StoreId.KeyValue("A:%_"),0);
defer (move store).dispose();
```

The provider receives the same escaped names and JSON pairs as the SQL
layout below. It returns an owned copy from `get`, borrows strings during
`set`, and clears only a literal prefix with `clear_prefix`. For
`remove(key,Some(observed))`, atomically compare the complete stored pair
before deleting. An explicit `remove(key,None)` is unconditional.
Read-time expiry is inclusive. A failed cleanup still yields a miss.
Explicit deletes and prefix clears propagate failures.

Reads preserve order and duplicate positions. Each operation runs once
per key in input order. A malformed wrapper fails the whole read. A valid
wrapper with a rejected exit becomes a miss on a typed batch read.
The typed layer encodes all selected values before the first write.
An injected provider can fail after publishing a prefix of that batch.
See [the map implementation and fault tests](../tests/providers.derp).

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
  only if the stored bytes still match. Cleanup errors leave the entry
  invisible to that read. An explicit `expire(now_ms, limit)`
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
