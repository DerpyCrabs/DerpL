# Queries

```derp
import sql.{Client, Database, SqlError, exec, find_one, transaction};
import postgres.{PgParam};

struct Count { pub n: i64 }

fn insert(id: i64) -> Result[(), SqlError] can(Database, Alloc, Block, Ffi) {
    return transaction(|| {
        let changed = try exec("INSERT INTO documents VALUES ($1)", [PgParam.Int64(id)]);
        ensure(changed == 1, SqlError.Invalid);
        let row = (try find_one::[Count]("SELECT count(*) AS n FROM documents", []))
            ?? return Err(SqlError.Invalid);
        ensure(row.n > 0, SqlError.Invalid);
        return Ok(());
    });
}

fn example() -> Result[(), SqlError] can(Alloc, Block, Ffi) {
    let client = try Client.memory();
    let result = {
        with Database = client;
        transaction(|| {
            let _ = try exec("CREATE TABLE documents(id BIGINT PRIMARY KEY)", []);
            return insert(42);
        })
    };
    try (move client).close();
    return result;
}
```

Supply one statement and bind values separately using `$1` through `$N`.
Ordinal references can repeat and appear out of order. Avoid gaps and use explicit
PostgreSQL casts when the server cannot infer a type. The first 32 distinct
parameterized statements per connection are cached. SQLite statements
are thread-bound, so a pooled SQLite client starts a fresh statement cache
on each checkout. PostgreSQL keeps its prepared names across leases. Later
statements bypass the cache. PostgreSQL uses session-local names with the prefix `derp_sql_`. Keep the
same server session and leave these statements allocated.

* `exec` returns the number of rows changed by DML.
* `find_one::[Row]` returns `None` for zero rows and rejects multiple rows.
* `query_each::[Row]` transfers ownership of each decoded row to a scoped visitor.
  Dispose owned fields even on error. SQLite steps the statement incrementally.
  The synchronous PostgreSQL path buffers the result in libpq.
* `Database.run(query, params, preparation, visit)` lends raw driver rows to
  custom visitors. Decode the current row with `decode_row::[Row]` or inspect
  the SQLite statement or PostgreSQL result while borrowed.

Columns match struct field names exactly. Alias expressions explicitly. Additional
columns are allowed. A required name must appear exactly once. Supported fields
are integers that fit both `i64` and the target, finite floats, booleans,
`StrBuf`, and one level of `Option` for SQL NULL. SQLite checks storage classes
and accepts 0 or 1 for booleans. PostgreSQL parses libpq text results. SQL syntax
and the returned schema are checked at execution time. Unsupported field types
fail when compiling the decoder.

The integer decoder uses checked 64-bit values, including IDs above 2^53.
Declare integer fields for these. An explicit floating-point field may
round large values.

## Execution modes and names

Use `Database.dialect().compiler()` for exact names.
A compiler can also set `identifier` and `result` independently. Each takes
a plain UTF-8 name and writes another into a fresh or cleared `StrBuf`, with
signature `fn(Slice[u8], inout StrBuf) -> Result[(), SqlError] can(Alloc)`.
The identifier callback receives the whole dotted path before quoting,
including identifiers produced from insert and update fields. The result
callback maps each label to an application field once for a nonempty result.
Collisions on a required field produce `AmbiguousColumn`. Call
`compiler.without_transform()` before compilation to disable both callbacks.
Raw SQL literals remain unchanged.

Mark individual fields with `@sql(json)` to serialize typed objects, arrays
or scalars as JSON before dispatch and decode returned JSON into owned values.
Use text storage on SQLite or a JSON/JSONB column on PostgreSQL. An explicit
PostgreSQL `::jsonb` cast may be needed when the query does not infer a type.
One outer `Option` selects SQL NULL. In `@sql(json) pub value: Option[Option[i64]]`,
`None` is SQL NULL and `Some(None)` is a JSON null document. Invalid JSON
and nested payload mismatches report the enclosing column. Unmarked text
continues to use `StrBuf`.

Named reads apply `Compiler.result` to nested JSON keys by default. Use
`nested: false` for top-level columns only. Positional reads leave nested
names intact. For an existing JSON document call
`compiler.transform_json(move doc, mode)`. Choose `JsonProjection.Rows`
for row arrays and nested result sets. `Value` visits plain objects and
arrays whose first item is a plain object. A JSON member named `constructor`
prevents that plain-object match. `Object` explicitly maps the root object and
visits child values even with shallow row mapping. Source and mapped keys
enumerate canonical decimal indices from 0 to 4294967294 first, then other
names in insertion order. If two keys map to the same name, the later value
wins at the original position. See `tests/effect/sql_json.mjs` for the differential
check against `Statement.defaultTransforms`.

Pass a `Fetch` to `stmt.all(request, options)` to choose three independent
settings. For example, a positional query without caching can use
`Fetch { cardinality: Cardinality.Any, preparation: Preparation.Unprepared, projection: Projection.Values }`.

* `Projection.Named` resolves field indexes on the first row and reuses them
  across the whole result. `Projection.Values` decodes fields in declaration
  order, ignoring labels and result transforms. It accepts duplicate labels
  and checks that every delivered row has exactly the expected width.
  Both projections check types, NULL and numeric bounds.
* `Preparation.Cached` uses the connection's ordinary preparation policy.
  `Preparation.Unprepared` bypasses lookup and insertion, including for
  previously cached SQL. SQLite prepares a one-use statement. PostgreSQL uses
  the unnamed parameterized operation. A compiled DerpL plan can still be
  reused in either mode.
* `cardinality` follows the [materialized query contract](requests.md#batches-and-keyed-reads).
  The same controls work with DML that returns rows.

## Raw and positional access

Use `stmt.values(request, preparation, visit)` for a runtime column count.
It keeps identifier transformations and skips result transformations.
`stmt.raw(request, visit)` also disables identifier transformations. Both
lend `Rows` and a driver row index and return the affected-row count.
Within the callback, use `rows.width()` and `try rows.value::[i64](row, 0)`
for a zero-based typed read. Duplicate labels are allowed. A missing column
returns `MissingColumn`. Use `Option[T]` for nullable cells and dispose owned
results such as `StrBuf`. A visitor error ends the call and releases the driver.

For typed rows using the original labels, call
`stmt.untransformed::[Raw](request, cardinality)`. This shares the
[untransformed plan](statements.md#nesting-compiled-queries) with `raw`.
Declare the statement with `var` for these operations. Only `Cached` and
`Unprepared` are valid preparation choices for `Fetch` and `values`.
Database decorators forward the selected method to the driver unchanged.

## Owned results

Use a mutable statement and `materialize` when column types or width are
unknown and the rows must survive cursor reset or connection release.

```derp
let rows = try stmt.materialize(request,Preparation.Values);
defer (move rows).dispose();
for index in 0usize..rows.len() {
    if let PgParam.Int64(n) = try rows.cell(index,0) { total += n; }
}
```

`Preparation.Cached` and `Unprepared` apply both identifier and column-name
transforms. `Values` and `ValuesUnprepared` preserve the driver labels and
every column position. `Raw` and `WithoutTransform` also disable identifier
transforms through the cached plain layout. For already compiled SQL use
`SqlResult.execute(command,method)` with a `PgCommand`.

`SqlResult` owns its labels, cells and affected-row count (`changed`).
`width()` and `label(index)` describe the first row. Empty results have
width zero. `column(name)` returns the last matching position, including
after renaming. `cell(row,index)` uses zero-based coordinates and returns
`NoRows` or `MissingColumn` outside the result. A returned `PgParam` borrows
its text or bytes from the result. SQLite preserves integer, real, text,
blob and NULL separately for every cell. PostgreSQL returns its wire text
or NULL. Use a typed projection to decode PostgreSQL numbers and booleans.
The snapshot holds all rows in memory. Use the visitor API for direct
access to native result handles.

## Bounded reads

`stmt.stream(request, projection, window, visit)` delivers owned rows to a
scoped visitor. Return `Ok(true)` to read on, `Ok(false)` for a successful
early stop or `Err(e)` to abort. Dispose any owned fields on every path.
The returned count includes the last visited row. Windows range from 1 to
`i32.MAX`. A decoding error includes the zero-based row index across pages.
The connection remains reserved until the method returns.

Use `stmt.stream_query(request, projection, window)` to keep a query for
later execution. It copies the SQL and binds, including borrowed text and
bytes, into an owned `SqlStream[Row,N]`. Dispose the original statement
and input when convenient. Each `stream.run(deadline, stop, visit)` opens
a fresh cursor on the currently bound database. It applies the execution
policy at run time, observes changes between runs and releases the cursor
on stop, failure or completion. Consume the stream with
`(move stream).dispose()` after the final run.

PostgreSQL opens a forward-only server cursor and fetches at most `window`
rows into each libpq result. The driver releases the page before requesting
another. It closes the cursor on success or early stop. A transaction or a
nested savepoint rolls back on failure, leaving an outer transaction usable
unless recovery itself fails. Keep the name `derp_sql_stream` reserved.
SQLite steps one row at a time and finalizes on exit. It wraps the query in
a subquery to reject writes, so use a single read query without a trailing
semicolon. Give selected columns unique aliases for named reads.

`Database.cursor(query, params, window, visit)` exposes borrowed `Rows` and
the page-local row index. The callback decides when to stop. Neither API
fetches the next page while the consumer is processing rows. SQL calls can
block and a later page can fail after earlier rows were delivered. The
window limits client row buffering. It does not bound the server's query
plan, the byte size of a row or data retained by the application.


## Overlapping fetch and consumption

`stmt.stream_async(request, options, pressure, visit)` keeps the cursor on
the caller's session and delivers rows on one joined worker. `CursorOptions`
takes a projection, cancellation view, optional absolute deadline, fetch
window and queue capacity. The window and capacity default to 128 each.
Zero capacity is a rendezvous. A consumer that returns `Ok(false)` ends the
stream early. The returned count includes that row. The consumer owns each
row and receives a cancellation view for its own blocking calls. Its captures
must be Sync. Never use the active session from the visiting worker.

`async_pause_resume(capacity, deadline, stop, pressure, source, visit)`
adapts a callback producer. Its borrowed `RowEmitter` accepts
`single(move row)` and `array(move row_set)`. Calls transfer ownership
immediately. Empty batches have no effect. If a batch starts with the buffer
full, the producer receives one `Pressure.Pause`. The first blocked batch
determines when `Resume` fires, even if subsequent callbacks submit more
rows. The capacity limits the admitted prefix. A source that ignores pause
can grow the pending suffix until memory runs out. The pressure callback
may run on either thread and must use thread-safe captures.

`end()` and `fail(error)` close admission. The first terminal result wins.
Returning from the source supplies a terminal result if none was sent.
The sink sees the accepted rows first. A false offer result signals rejection.
Early stop frees unread owners and resumes a paused source.
If the visitor stops with `Ok(false)`, a source callback that returns
`Err` still fails the joined stream, even when its error was queued
behind unread rows. A visitor error takes precedence over that source error.
`SqlStreamError[E]` distinguishes source, consumer and wait errors.

For `stream_async`, the earlier cursor or client
deadline applies to queue waits and driver calls, including the first
fetch. Either cancellation token wakes both sides. If a visitor stops or
fails, SQLite interrupts a concurrent step. PostgreSQL waits for the visitor
to accept the last row of each page before issuing another `FETCH`. This
avoids racing a cancellation request with an already completed page.
A cleanup failure can still fail the stream.
The standalone push adapter applies limits to queue waits. Arbitrary
blocking callbacks must cooperate before the two sides can join.

`node tests/effect/sql_stream.mjs target/effect-reference/node_modules`
compares a gated, one-slot producer against Effect, including a partial
batch and the order of failure delivery. Set `DERP_TEST_PG` to exercise the server cursor.

## Reactive queries

Share a `Reactivity.new()` registry between the writer and its subscriptions.
`changes.invalidate([ChangeKey.Key("ledger:1")])` marks an exact key.
`ChangeKey.Row("ledger","1")` marks both `ledger` and `ledger:1`. The same
expansion applies to subscription keys. Pass the exact key for a single row.
Each expanded key must be valid UTF-8 of at most 128 bytes.

### Process-local invalidation

`Reactivity.layer` creates a fresh registry, binds `CurrentReactivity` for
a function and disposes the owner on exit. For an existing registry use
`with CurrentReactivity = changes.service()`. The service view also works
directly without a database. `service.invalidate(keys)` publishes changes
and `service.mutation(keys, body)` publishes only after a successful body.

Use `KeysInput[Keys].record(selection)` with an application record of names
and ID types. A selection field of type `()` names a key directly. An array
field adds the key and every `name:id` pair, including the name when the
array is empty. A declaration of type `()` allows only the direct form.
`accepts_keys[Keys,Selection]()` checks this contract at compile time. Use
`open_keys` for dynamic names. The owned input exposes `invalidate`,
`mutation`, `query` and `stream` through the bound service. Its `group()`
borrows the expanded names for use with any raw service or SQL operation.

`changes.register_unsafe(keys, handler)` returns a linear registration.
Reuse a `ReactiveHandler` to share callback identity across registrations.
Disposing or cancelling a registration removes that handler from its keys,
including duplicate bindings. A publication calls each matching handler
once, in key order and then registration order, outside the registry lock.

`service.with_batch(body)` lends a new service view. Use that view directly
or write `with CurrentReactivity = batch;` inside the callback before
calling typed accessors. Scoped closures otherwise retain their original
binding. Changes accumulate until the body returns, including on an error.
Nested batches flush independently. `changes.invalidate_now(keys)` bypasses
both batching and transactions. The service query and stream use unbounded
mailboxes. See the [service test](../tests/reactivity_service.derp) and run
`node tests/effect/reactivity.mjs target/effect-reference/node_modules` to
compare against Effect.

### SQL commit notifications

Use the writer's bound `Database` for `changes.mutation(keys, body)`.
The call validates keys before the write and invalidates only on success.
Both mutation and explicit invalidation participate in `after_commit`
ordering. A failed savepoint discards its changes. A successful one defers
them until outer commit. Each retained notification runs individually.
When a read or a result offer is still in progress, further matching
notifications request one more read. No polling or database triggers are
installed. Other processes must explicitly relay changes.

`changes.reactive_mailbox(keys, capacity, query, body)` registers a watcher,
starts a worker for the first read and lends `body` a read-only queue.
Capacity zero gives rendezvous, a finite capacity bounds pending results
and `usize.MAX` removes the bound. Read failures unregister the watcher and
fail the queue with `SqlError` after buffered results. Leaving the body
cancels the worker, joins it and disposes unconsumed values. Pass the
worker token to `pool.with_database` or `client.with_execution` to interrupt
a running query.

`changes.reactive(keys, deadline, stop, query, visit)` delivers owned values
one at a time through the same protocol and returns the number visited.
Returning `Ok(false)` ends the subscription. Supply a separate reader
connection, for example through a `ClientPool`. The query is a synchronous
shareable callback on a worker thread. The visitor runs on the caller and
may write through the original connection.

### Client-managed subscriptions

For a `SqlClient` with a thread-safe source, call
`sql.reactive_mailbox(bus, keys, capacity, services, query, body)` or
`sql.reactive(bus, keys, deadline, stop, services, query, visit)`.
The query receives a copyable, shareable service record and a cancellation
token. With an idle source each run borrows a session, applies the client's
transaction controls and start mode, and releases it before delivery. This
allows writes between reads even with one pool slot.

Inside a transaction or reservation the worker borrows the pinned session.
The consumer can use it between reads. Nested subscriptions share the same
dispatcher. A read observes uncommitted changes and the current savepoint.
Use `invalidate_now` for immediate notification, including inside a transaction.
Ordinary transaction notifications remain buffered until commit.
Scope exit joins the worker before returning the session to its owner.

Both operations use the supplied queue provider. The default `Reactivity`
registry uses a joined worker. Client stream consumption requests an unbounded
mailbox. An application provider can implement the same scoped
`reactive_mailbox` method and end its queue after a finite number of results.
The [SQLite example](../tests/callbacks.derp) uses one session, a registry
and a custom provider that runs the supplied query twice.

See [sql_reactive](../tests/reactivity.derp) for a working SQLite/PostgreSQL example
including independent reader and writer sessions, nested savepoints,
coalesced reads, cancellation and ownership of unread results. Run
`node tests/effect/sql_reactive.mjs target/effect-reference/node_modules`
with `DERP_TEST_PG` set to include PostgreSQL. Pass `--miri` for the
interpreter.
