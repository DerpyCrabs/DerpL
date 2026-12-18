# Model repositories

`Repository[Create, Patch, Row, K, N]` derives the SQL from the fields of
three records and the key type. The repository owns its identifiers. It can
be reused across connections with the same dialect. Each method uses the
current transaction and the connection's statement cache.

```derp
@view
struct CreateItem { pub label: Slice[u8], pub score: i64 }
@view
struct EditItem { pub id: u32, pub label: Slice[u8] }
linear struct Item { pub id: u32, pub label: StrBuf, pub score: i64, pub removed: Option[StrBuf] }

fn add_items() -> Result[(), SqlError] can(Database, Alloc, Block, Ffi) {
    let compiler = Database.dialect().compiler();
    let repo = try Repository::[CreateItem, EditItem, Item, u32, 32].new(compiler, "items", "id", Some("removed"));
    defer (move repo).dispose();
    let inserted = try repo.insert_many([CreateItem { label: "sample", score: 2 }]);
    defer (move inserted).dispose();
    return repo.update_void(EditItem { id: inserted.items.at[0].id, label: "edited" });
}
```

Omit generated columns from `Create`. The key field must appear in both
`Patch` and `Row`. For text IDs use `Slice[u8]` on input and `StrBuf` on
output. Updates bind the key only in the predicate. `insert` and `update`
use `RETURNING *`. `find_by_id` and `update` report `SqlError.NoRows` for a
missing or hidden row. The `_void` variants skip the result projection.
With a soft-delete field, `delete` and `delete_many` set it to
`CURRENT_TIMESTAMP` once. Reads, writes and repeat deletes filter hidden
rows. Use `None` for physical deletion.

Pass slices to `insert_many`, `insert_many_void`, `find_many` or `delete_many`
for one explicitly assembled batch. Empty inputs issue no SQL. The configured
`N` bounds all bind slots including each field of every inserted record.
Oversized writes fail before dispatch. Ordered inserts require one returned
row per input. `find_many` returns a `Resolved[Row]` with one slot per ID,
including independent `Encode` and `NoRows` errors. Repeated IDs share one
owned row. A SQL window computes the first request position and only this
position fetches the payload. Dispose the returned collection once.

[sql_model.mjs](../../../tests/effect/sql_model.mjs) compares the repository,
resolver and transaction behavior with the installed Effect implementation.

## Service-aware models

`(move repo).model(prefix, schema)` builds an owned `SqlModel`.
`ModelSchema` supplies separate insert, update and key encoders, a row
decoder, the key of an edit, its trace representation and key equality.
The input, edit, ID, service snapshot and encoded inputs are copyable.
Raw rows and decoded results may own storage. A decoder borrows its raw
row and returns an independent result.

Bind the client as `Database` and pass a `SqlFiber` to `insert`,
`insert_void`, `update`, `update_void`, `find_by_id` and `delete`.
The model installs the fiber while running the codecs and SQL. Each call
opens a span such as `Item.updateVoid`, recording the application ID for
keyed operations. A missing lookup returns `SqlError.NoRows`. A returning
insert or update with no row returns `ModelFailure.Defect(SqlError.NoRows)`.
Other errors from those two operations use `ModelFailure.Failure`.
Void operations skip decoding.

For a collected transaction window pass a slice of
`SqlSubmission[SqlEntry[P,S]]` to `resolve_insert`, `resolve_insert_void`,
`resolve_find_by_id` or `resolve_delete`. Each entry captures the submitting
fiber. A rejected input keeps its own error and takes no SQL slot. Equal
lookup IDs share the first encoding and result. SQL and decoding use the
first eligible entry's services. Each span records `batchSize` before
filtering and links distinct caller spans within the tracer's capacity.
Dispose the returned `Resolved` once. The model accepts assembled windows.
The worker examples below show how to schedule independent requests.

The [SQLite example](../tests/model_spans.derp) exercises all ten operations.
Run `node tests/effect/sql_model_spans.mjs target/effect-reference/node_modules`
to compare services, results, errors and spans against Effect.

## Automatic repository reads

Use `std.linux.cache.SharedCache[K, Row, SqlError, C].batched` when independent
threads request rows by ID. One joined worker groups misses and refreshes.
Choose `C` and `Batching.batch_size` within the repository bind limit. Set a
positive `delay_ns` for the collection window. The first request in a group
starts the timer when the worker admits it. Reaching the batch limit,
filling the scheduler or returning false from `collect_while` flushes early.
The resident cache always coalesces pending reads for the same key. The
`single_flight` switch applies only to the standalone scheduler.

Bind a connection on the worker, then call `repo.resolve(inout batch, stop)`.
For example, the following loader uses a pool keyed by `()`. The open
callback creates a client when needed. The checkout receives the same
cancellation signal as the resolver.

```derp
|inout batch, stop| {
    let checked = clients.with_database::[Result[(), CacheError[SqlError]]](
        (), None, stop, |k, t| open_client(t), |client| {
            with Database = client;
            return Ok(repo.resolve(inout batch, stop));
        });
    return match checked {
        Ok(value) => value,
        Err(CheckoutError.Wait(e)) => Err(CacheError::[SqlError].Wait(e)),
        Err(CheckoutError.Sql(e)) => Err(CacheError::[SqlError].Failed(e)),
    };
}
```

The cache key must include the complete authorization and data context.
Use separate caches for distinct tenants and sessions. Thread-local
transactions do not cross a worker boundary. Use `find_many` on the bound
client for uncommitted reads. Keys must be copyable and safe to share with
the worker. Rows with owned fields must implement `dispose`. A successful
visitor pins the row even if another thread invalidates it. Concurrent
refreshes of a resident key receive independent owners.

One statement returns a positional result for each requested ID. Missing
or hidden rows yield `SqlError.NoRows`. Encoding failures affect individual
positions. Driver and decode errors fail all unanswered positions. Set the
TTL policy to `Some(0u64)` for failures that should retry immediately.
`None` retains values until eviction or invalidation. Invalidate affected
keys after successful writes or use a finite TTL.

Cancelling a reader detaches only that reader. A queued key with no readers
is removed. The active loader receives cancellation after its last live
request leaves, or when `cache.shutdown()` closes admission. Shutdown
completes waiting callers with `WaitError.Closed` and scope exit joins the
worker. Pass the loader token to `pool.with_database` to cover admission
and running SQL, or to [client.with_execution](sessions.md#interrupting-statements)
on a dedicated client. The default worker executes groups sequentially. Saturation can return
`WaitError.WouldBlock`. A loader must not wait on another miss in the same
cache. No spans or caller services are installed implicitly.

See [repository_windows](../tests/repository.derp) for cancellation during pool
checkout and duplicate refreshes. Run
`node tests/effect/automatic_batch.mjs target/effect-reference/node_modules`
to compare with `RequestResolver.asCache` and `SqlModel.makeResolvers`.
Set `DERP_TEST_PG` to include a live
PostgreSQL connection alongside SQLite.

## Automatic repository writes

Use `std.linux.cache.RequestResolver[K, V, SqlError, C].scoped` to admit
independent commands. Each call to `resolver.request` gets its own slot,
including two identical inserts submitted at the same time. Bind the worker
connection as in [automatic reads](#automatic-repository-reads). This mode
rejects the cache-only `single_flight` and `fifo` switches.

| Command | Input K | Output V | Worker callback after checkout |
| --- | --- | --- | --- |
| Insert | Create | Row | `repo.resolve_insert(inout batch, stop)` |
| Insert without projection | Create | () | `repo.resolve_insert_void(inout batch, stop)` |
| Delete or soft delete | ID | () | `repo.resolve_delete(inout batch, stop)` |

For an insert with three columns and 24 bind slots, cap the window at eight
items. Use copyable command records with fields such as `u64`, `bool` and
`std.core.text.SmallStr[64]`. The SQL encoder accepts inline text via
`as_slice()`, validates UTF-8 and rejects embedded NUL. Optional inline
values use temporary storage for the driver callback. A borrowed slice
cannot cross a worker boundary. A returned row can own a `StrBuf`.

Each batch performs one SQL statement for valid inputs. The resolver
compacts valid positions before binding, reports `SqlError.Encode(field)`
for each invalid command and routes returned rows back by input position.
If all commands were invalid or cancelled, no statement runs. A database
constraint error fails all commands sent in that statement. Repeated and
missing delete IDs receive successful acknowledgements when SQL succeeds.
The single SQL command has the usual database atomicity. A projection
failure after execution does not roll back an autocommitted write.

Pass the worker token into pool checkout. Each resolver rechecks individual
requests after checkout, so a caller leaving a blocked window does not
submit its write. After dispatch a cancellation can race with commit.
Use a durable idempotency key before retrying an ambiguous write. Avoid
racing side effects. Keep cache invalidation outside transactions until
commit, using `after_commit` when needed.

## Controlling request windows

`request_checked` runs a caller-side precheck before admission. A returned
answer bypasses the scheduler. `outstanding()` counts unanswered live jobs.
For a window controlled by another operation, set `delay_ns` to `u64.MAX`
and call `flush()` upon its completion. This queues a FIFO marker separating
earlier requests from subsequent work. It returns after admission of the
marker. The regular size and capacity cutoffs still apply. The marker can
return `WouldBlock`. Both batched modes support it. Scalar workers return
`System(EINVAL)`.

`RequestBatch.around` passes an acquired resource to the loader and transfers
ownership to a finalizer after success or failure. `resolve_each` processes
remaining live entries. `with_span` records the size and links distinct
parent spans projected from the keys. Bind `Tracer`,
`ActiveSpan` and `Clock` on the worker, and choose a tracer with suitable
link capacity.

Use [`resolve_values`](../../../tests/pass/resolver_values.derp) to read
ordered results incrementally. Its callback receives the remaining keys
and an emitter. Each `emit(move value)` immediately answers the next key.
Stop on false. The emitter has already consumed that value.

`resolve_tagged(tag, handler)` runs one tag inline or starts one joined
worker per distinct tag in a mixed window. The handler receives
`(category, keys, cancellation, inout values)`. Supply one owned value
per key in input order. A handler failure releases partial values.
Each successful group publishes as soon as it finishes.

Both operations preserve earlier replies. On a short result the unanswered
suffix gets the resolver error or `System(EINVAL)` when the run succeeds.
An extra value fails the run with `System(EOVERFLOW)` and interrupts
unfinished tags. Claims survive caller detachment. Closing the resolver
signals the tagged handlers through `cancellation`.

Use `RequestResolver.from_effect` for independent per-request operations
on a bounded worker pool. For idempotent lookups only,
`primary.race(secondary, key, deadline, stop, visit)` submits to both
resolvers. The first published answer, including a domain error, wins.
If one rejects admission the other can still answer. The reactor detaches
the losing observer before the visitor runs. Each worker retains independent
batching and cancellation, and work shared with other callers continues.

[request_resolver.mjs](../../../tests/effect/request_resolver.mjs) compares
these paths to Effect on SQLite. Run it with
`node tests/effect/request_resolver.mjs target/effect-reference/node_modules`.
Set `DERP_TEST_PG` for PostgreSQL.
[repository_write_cancel](../tests/repository.derp) holds the only pool connection,
cancels a request and checks the contents of the resulting table.
