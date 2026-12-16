# SQL

The `Database` effect binds one linear `Client` to an operation or worker. A call
can depend on the database without receiving a connection as an argument. Add
the `sql` and `postgres` packages for the effect and its shared `PgParam` type.
The package links SQLite and libpq. Use SQLite 3.37 or newer.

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

Use `Client.sqlite(path)` for a file and `Client.postgres(conninfo)` for a
PostgreSQL session. `from_sqlite` and `from_postgres` transfer ownership of a
configured, idle connection. Closing the client finalizes its statements and
closes the connection. Keep a client per worker or borrow one from a pool.
Re-entry on the same connection while handling a row is rejected.

A managed transaction checks the actual driver state before issuing a
statement, batch, cursor or savepoint and before accepting another hook.
For example, `INSERT OR ROLLBACK` in SQLite can end the transaction inside
a callback. Subsequent requests return `SqlError.Aborted` until the callback
unwinds. This prevents a write from silently running in autocommit. The
integer decoder uses checked 64-bit values, including IDs above 2^53.
Declare integer fields for these. An explicit floating-point field may
round large values.

## PostgreSQL notifications

On a dedicated PostgreSQL session, issue `LISTEN` with a trusted channel
identifier, then call `Database.await_notify(channel, deadline, stop)`
outside a transaction. It consumes unrelated messages and returns
`ReactiveError.Wait` on cancellation or deadline expiry. Issue `UNLISTEN`
when the scope ends. For all channels and payloads, use `PgConn.next_notify`
on a raw session. Both paths check queued notifications before waiting on
the socket. Treat notifications as hints and read the authoritative row
after each wake.

## Session recovery

`Database.disconnected()` reads libpq's local status. A network break may
only become visible when the next operation fails. Call
`Database.reconnect()` after the active transaction and all savepoints have
unwound. It returns `WrongTransaction` inside a managed transaction.
A working connection or SQLite returns `Ok(false)`. A disconnected
PostgreSQL connection uses `PQreset` with its original connection options.
Successful replacement returns `Ok(true)`, clears the statement cache,
drops pending hooks and creates a new context identity. Previously captured
requests fail with `WrongTransaction`. Temporary tables, search paths set
at runtime and other session state must be initialized again. Prefer startup
connection options for settings required by durable workers.

No SQL statement is automatically replayed. A lost commit response may
represent a successful commit. Inspect a durable key before retrying.
Use a bounded libpq `connect_timeout` since reset is synchronous. Run
`--filter session_reconnect` with `DERP_TEST_PG` to exercise a real
disconnect, rollback failure, session replacement and prepared statement
reuse.

## Retaining one SQLite connection

Use `SqliteSession.new(move db)` with an idle `SqliteDb` when the identity
of the connection matters across requests, for example for an in-memory
database or temporary tables. `session.reserve(deadline, stop, |client| ...)`
hands one worker a client for the body. Bind `with Database = client` inside
it. Another borrower waits for that scope to finish and may time out or
cancel while waiting. The permit covers SQL execution and cleanup. The
session keeps the physical handle while each lease gets a fresh context
identity and local statements. Close it with `(move session).close()`.

A failed commit attempts rollback immediately. If cleanup leaves the handle
in a transaction, each later checkout first retries rollback once. Failure
rejects that checkout, retaining the handle for the next attempt. An
unfinished raw or managed transaction also rejects the return of a
successful body, disposes its output and rolls back. A body error stays
primary. This policy differs from `ClientPool`, which evicts dirty handles
and can open replacements.

## Pooled sessions

`ClientPool[K, N]` uses `std.linux.pool.Config` with `concurrency = 1`.
`max` limits active connections across all keys and `per_key` bounds one
key. Use a single `()` key for a homogeneous pool. Use distinct keys for
different databases, credentials, roles or tenants. The opener receives the
requested key and the caller's cancellation token. It runs only on a miss.

```derp
import sql.{Client, ClientPool, Database, CheckoutError, exec};
import std.core.time.{Instant};
import std.linux.reactor.{Cancellation};

fn visit(pool: ClientPool[u64, 8], tenant: u64, path: Slice[u8],
    end: Instant, stop: Cancellation) -> Result[i64, CheckoutError] can(Alloc, Block, Ffi) {
    return pool.with_database::[i64](tenant, Some(end), stop,
        |key, signal| Client.sqlite(path),
        |client| {
            with Database = client;
            return exec("UPDATE counters SET n = n + 1", []);
        });
}
```

A checkout creates a fresh transaction identity. Returning from the callback
releases the connection even when the callback fails. The pool rejects a
poisoned session or an unfinished transaction, including raw `BEGIN`, and
preserves the original callback error. A successful callback may return
an owned result. If the session is dirty, the pool disposes that result before
reporting the failure. Session settings and temporary tables persist on a reused connection. Use `invalidate_key` to rotate a configuration.
Active users finish with their original connection. A pending opener cannot
publish a stale session after invalidation.

`warm` explicitly fills the configured minimum for a homogeneous pool.
A shared pool uses a global warm target and the supplied key. TTL maintenance
runs at checkout. Deadlines and cancellation interrupt admission and prevent
publication after a slow open. A blocking database call must return before
the pool can finalize its result. `shutdown` stops admission, and the pool
owner must call `dispose` after workers have joined.

## Queries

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

## Statement tracing

Inside a function with an existing `Database`, `Tracer`, `ActiveSpan` and
`Clock`, scope a tracing provider around an existing repository or statement.

```derp
var fields = Attributes.new();
let _ = fields.text("db.namespace","sales");
let trace = StatementTrace { attributes: fields, propagate: true, ..default };
with Database = trace;
return lookup(minimum);
```

The provider forwards to the same SQL client. It preserves session identity,
transaction nesting and reconnect behavior. Each driver call creates a client
span. A cursor includes all fetched rows, even when the visitor stops early.
A batch gets one span for the entire call, including an atomic batch's commit
or rollback. An empty batch emits none. Errors from the driver or row
visitor mark the span as failed.

`span_target()` prefers the namespace to the server address and optional
integer or text port. `span_name()` falls back to the database system name
and then `sql.execute`. A `name` callback overrides individual statement names.
Multi-command batches use `BATCH` and the target when present. They record
the operation and batch size. A single-command batch uses the default name.

Propagation defaults to off. With propagation enabled, the active parent is
the SQL span during the call. Timed traces record
`db.client.connection.wait_time_ms` from span creation to dispatch on the
already leased client. Checkout from a pool occurs outside that interval.
`effect.sql.method` describes driver execution. Named and positional row
projection share one driver method. Query logging is opt-in. When enabled
with `query_text: true`, `db.query.text` contains SQL up to 128 UTF-8 bytes.
Longer text is omitted. Parameters remain placeholders, but SQL literals
can still contain sensitive data. See [statement_tracing](sql_tests.derp).

## Composable statements

`Statement[Request, Row, N]` compiles a borrowed list of `Fragment` values
into an owned plan. It copies fixed parameters and their text or binary data.
The plan keeps parameter indexes and offsets, so moving it or dropping the
original fragments is safe. Compile once per dialect and reuse it with
different requests. Execute through a matching bound `Database` client.

```derp
import sql.{Database, SqlError, Compiler, Statement, Fragment};

struct Search { pub minimum: i64 }
struct Hit { pub id: i64 }

fn lookup(minimum: i64) -> Result[Option[Hit], SqlError] can(Database, Alloc, Block, Ffi) {
    let predicate = [Fragment.Identifier("d.id"), Fragment.Literal(" >= "), Fragment.Field("minimum")];
    let compiler = Compiler { dialect: Database.dialect(), ..default };
    let stmt = try Statement::[Search,Hit,1].compile(compiler, [
        Fragment.Literal("SELECT d.id FROM documents AS d WHERE "),
        Fragment.Nested(predicate[..]), Fragment.Literal(" ORDER BY d.id LIMIT 1")
    ]);
    defer (move stmt).dispose();
    return stmt.one(Search { minimum: minimum });
}
```

* Use literals, join separators, fallbacks and CSV prefixes only for trusted
  SQL syntax. Never pass user data as SQL text. Use `Identifier` for names,
  `Parameter(PgParam.Text(value))` for fixed values and `Field("minimum")`
  for a request field by name. `Identifier` splits dotted paths, doubles
  embedded quotes and rejects empty parts. Use `quote_identifier` for a single
  name containing a literal dot. The builder generates all `$N` placeholders.
  Literal fragments containing `$` followed by a digit are rejected.
* `N` is the maximum total bind count, including repeated fields and constants.
  Exceeding it or naming an unknown field returns `Parameters` at compilation.
  A scoped stack array of `N` parameter descriptors is used per execution.
  Choose a tight bound and split large batches. Use `()` for a statement
  without a request or for the row type of an execute-only command. A row
  operation on an execute-only command returns `TypeMismatch` before execution.
* `sql()` borrows the compiled SQL. `execute`, `one` and `each` use the
  ordinary statement cache. `all` accepts explicit execution options. `with_command` passes a borrowed
  `PgCommand` to a scoped callback for raw row access or `batch`. Multiple
  commands may be bound in nested callbacks. A visitor cannot re-enter an
  active driver operation on the same connection.
* Pass a slice such as `Fragment.And(clauses[..])` or construct a nested
  expression inline with `Fragment.And([first, second])`. `And` and `Or` parenthesize multiple clauses
  and use `1=1` when empty. `Join(parts, separator, parens, fallback)` handles
  arbitrary lists. `Csv(prefix, parts)` skips its prefix for an empty list.
  `OnDialect(sqlite, postgres)` compiles only the selected branch. Nesting
  is limited to 64 levels.
* `Template(pattern, slots)` interleaves trusted SQL and typed fragments.
  Each `{}` takes one slot. Write `{{` and `}}` for literal braces. Place
  slots outside quotes and comments. Never use application input as the
  pattern. Bind it through `Field` or `Parameter`.
* `In(column, values)` compiles to `1=0` for an empty set. `Array(values)`
  binds a parenthesized sequence. For example, use
  `Fragment.Template("SELECT id FROM products WHERE id NOT IN {}", [Fragment.Array(ids)])`.
  Empty arrays after a trailing `IN` or `NOT IN` use an empty subquery on
  SQLite and `= ANY('{}')` or `<> ALL('{}')` on PostgreSQL. Other contexts
  emit `()`. The keyword check ignores case and skips line comments. It
  follows Effect's suffix check and does not parse a complete SQL grammar.
* `Insert` emits columns and one tuple from the request fields. `Update(omit)`
  emits assignments for every field except the listed `Identifier` fragments.
  Supply the table, `SET` and `WHERE` explicitly. `Returning(parts)` accepts
  further parameters and fields using the same numbering.
* `compile_records::[T](compiler, prefix, mode, rows, suffix)` binds a nonempty
  batch at compile time. `Records.Insert` emits one column list and multiple
  tuples. `Records.Update` emits assignments and requires exactly one row.
  `Records.Values("incoming")` emits a typed relation after a `WITH ` prefix
  for use with `UPDATE ... FROM` on either backend. PostgreSQL values have
  explicit casts. The prefix and suffix can bind fresh request fields.
  The alias is quoted literally. Column names use the identifier transform.

For a runtime-selected column set, pass a `Fragment.Record` with the same mode,
a list of distinct `Identifier` fragments, and a flat list of cells in row
order. A cell can be a `Parameter`, `Field`, or a `Custom` segment that binds
exactly one value. A nested single value works as well. A custom cell extracts
the bound primitive and discards the surrounding expression. The ordinary
placeholder hook still applies. Literal SQL, empty rows and partial rows fail
at compilation. The query owns any fixed text or bytes after compilation.

```derp
let patch = Fragment.Record(Records.Update,
    [Fragment.Identifier("name"), Fragment.Identifier("modified")],
    [Fragment.Field("title"), Fragment.Parameter(PgParam.Int64(now_ms))]);
```

A dynamic PostgreSQL VALUES column needs at least one typed entry when
non-text inference matters. A request field with an optional numeric type
retains its numeric cast even when that request contains NULL.

See [statement_composition](sql_tests.derp) for executable queries and
`node tests/effect/sql_statement.mjs target/effect-reference/node_modules`
for the Effect 4.2.1 differential check. Set `DERP_TEST_PG` to include a real
PostgreSQL connection. The reference runs SQLite and compiles PostgreSQL.
It normalizes SQLite anonymous placeholders to the shared `$N` convention.
`node tests/effect/sql_fields.mjs target/effect-reference/node_modules`
compares SQL and binds for runtime columns, including a custom value, UPDATE,
RETURNING, and the same portable CTE renderer on both compilers. Add `--miri`
for the interpreter.

### Statement extensions

Use `Fragment.Custom(Custom { kind, a, b, c })` for driver or application
syntax. Each argument is a PgParam. Pass PgParam.Null for unused slots.
`Fragment.is_custom(kind)` checks the tag and `primitive_kind` distinguishes
integer, float, boolean, string, bytes and null. Dates have to be encoded
explicitly. Unknown handlers and empty kinds are rejected. The callback
controls which kinds it recognizes.

```derp
fn fallback(value: Custom, inout writer: StatementWriter) -> Result[(),SqlError] can(Alloc) {
    ensure(slice_eq(value.kind,"fallback"),SqlError.Invalid);
    try writer.literal("COALESCE(");
    try writer.parameter(value.a);
    try writer.literal(", ");
    try writer.parameter(value.b);
    return writer.literal(")");
}
```

Install it as `Compiler { dialect, custom: Some(fallback), ..default }`.
The borrowed writer extends the enclosing plan. Its identifier and parameter
methods use the same quoting, copied bytes, parameter budget and numbering as
ordinary fragments. Dialect and transform state are available through
`dialect()` and `transforms_disabled()`. The custom callback runs at compile
time. Use `Compiler.without_transform()` to disable identifier and result
projection while retaining custom syntax, marker, record and execution hooks.

Additional hooks operate on trusted SQL syntax. Never concatenate request
values into their output.

* `placeholder` appends a marker to the current SQL buffer. It receives the
  one-based bind position and either a fixed PgParam or a zero-based request
  field index. Both drivers require numbered `$N` markers. Casts or wrappers
  around markers can specialize SQL without changing the bind order.
* `records` renders into a fresh buffer. RecordShape contains the default SQL,
  Insert, Update or Values kind, input row and column counts, first marker
  and bind count. Keep the generated binds in order. The suffix, including
  any returning clause, is compiled separately. The test uses this hook for
  upserts, assignments and VALUES relations.
* `client.with_transformer(Some(render), body)` installs a policy on that
  client for the duration of the callback. Each binding passes the final
  `PgCommand` and a fresh `StatementWriter` to the policy. Use `command` to
  copy the original SQL and binds before appending clauses, or reject the
  request before execution. The compiled statement stays reusable. Passing
  `None` temporarily disables an outer policy. Returning restores it even
  on error.
* `Fragment.Unsafe(sql,params)` accepts trusted raw text with explicit binds.
  It copies and validates all parameter values and counts them against N.
  It does not parse or renumber handwritten markers. Use absolute `$N`
  positions in the enclosing statement. Keep ordinary literals for trusted
  syntax with no manual markers.

`node tests/effect/sql_extensions.mjs target/effect-reference/node_modules`
compares compiler callbacks and runtime transformations with the Effect client.

### Execution modes and names

Use `Compiler { dialect: Database.dialect(), ..default }` for exact names.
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
`compiler.transform_json(move doc, rows)`. Set `rows` for arrays of driver rows.
Value arrays transform when the first item is an object. Row arrays also
descend into arrays of result sets. If two JSON keys map to the same name,
the later value wins. See `tests/effect/sql_json.mjs` for the differential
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
* `cardinality` follows the [materialized query contract](#batches-and-keyed-reads).
  The same controls work with DML that returns rows.

### Bounded reads

`stmt.stream(request, projection, window, visit)` delivers owned rows to a
scoped visitor. Return `Ok(true)` to read on, `Ok(false)` for a successful
early stop or `Err(e)` to abort. Dispose any owned fields on every path.
The returned count includes the last visited row. Windows range from 1 to
`i32.MAX`. A decoding error includes the zero-based row index across pages.
The connection remains reserved until the method returns.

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


### Overlapping fetch and consumption

`stmt.stream_async(request, options, pressure, visit)` keeps the cursor on
the caller's session and delivers rows on one joined worker. `CursorOptions`
takes a projection, cancellation view, optional absolute deadline, fetch
window and queue capacity. The window and capacity default to 128 each.
Zero capacity is a rendezvous. A consumer that returns `Ok(false)` ends the
stream early. The returned count includes that row. The consumer owns each
row and receives a cancellation view for its own blocking calls. Its captures
must be Sync. Never use the active session from the visiting worker.

`async_pause_resume(capacity, deadline, stop, source, visit)` adapts a push
source without a SQL cursor. The source receives a borrowed `RowEmitter`.
Call `single(move row, pressure)` or `array(move row_set, pressure)` from the
producer in order. An empty batch does nothing. If the buffer is full at
entry, the pressure callback receives `Pause` before the offer and `Resume`
when it returns, including interruption. A batch that starts with space may
still wait for room. Stop on a false return. A successful source return ends
the stream and a SQL error fails it after accepted rows. `SqlStreamError[E]`
distinguishes source, consumer and wait errors.

This adapter blocks one producer during backpressure. It does not enqueue
extra asynchronous offers. Early stops close the queue, free unread rows
and unblock the producer. Cancellation and deadlines apply to queue waits.
An active database call or a blocking visitor still has to return before
the two sides can join.

`node tests/effect/sql_stream.mjs target/effect-reference/node_modules`
compares a gated, one-slot producer against Effect, including a partial
batch and the order of failure delivery. Add `--miri` for the interpreter
and set `DERP_TEST_PG` to exercise the server cursor.

## Batches and keyed reads

Use `find_all::[Row](query, params, expected)` for a materialized result.
`Cardinality.Any` accepts an empty result, `NonEmpty` returns `SqlError.NoRows`
on an empty result and `Exact(n)` reports `ResultLength(expected, actual)` for
a mismatch. `First` returns the first row or `NoRows`. `FirstOption` allows zero
or one row. Both skip decoding later rows. Read `rows.items.at[i]` and consume the owner with
`(move rows).dispose()`. The decoder releases partial rows on failure.

### Typed requests

`SqlSchema::[Request] { statement: ... }` borrows a record. In declaration
order its fields supply `$1`, `$2`, and so on. The encoder runs before the
driver. It rejects unsigned integers above `i64.MAX`, non-finite floats,
invalid UTF-8 and embedded NULs with `SqlError.Encode(field)`. The field index
is zero-based in declaration order. The same encoding applies to `Statement`
request records. Use `()` for a query with no parameters. Text may be
`StrBuf` or `Slice[u8]`. A single level of `Option` maps `None` to SQL NULL.
Unsupported types fail at compile time. Use explicit `PgParam` values for
binary data. SQL remains a trusted string checked at execution time.

* `execute(request)` returns the number of rows changed.
* `first::[Row](request)` decodes the first row or returns `SqlError.NoRows`.
  `first_option::[Row](request)` returns `None` for no match. Both ignore
  additional rows. Use the low-level `find_one` to reject duplicates.
* `all::[Row](request, cardinality)` returns a linear `RowSet[Row]`.
* `mapped::[Payload,Raw,T](payload, cardinality, encode, decode)` maps an
  application payload to a wire record, then maps selected wire rows to
  `RowSet[T]`. `execute_mapped::[Payload](payload, encode)` runs a write.
  Both scoped callbacks may use effects. The encoder returns an owned record.
  The decoder borrows a materialized row after the driver releases the
  connection, so a transformation may perform a second query. Mapped reads
  keep the wire rows until decoding finishes. Use `query_each` for incremental
  processing without nested SQL.

`SqlSchema`, `find_all` and resolver reads report
`SqlError.Decode(row, field, issue)`. Row and field indexes start at zero.
`Some(field)` identifies a wire field in declaration order, even when its
column was absent or ambiguous. `None` indicates a failure of the application
decoder for the row. The issue distinguishes NULL, a missing or ambiguous
column, a type mismatch and an invalid payload. Low-level `decode_row`,
`query_each` and `find_one` report the underlying error directly.

### Request resolution

`SqlResolver[Request]` runs an explicit batch in the current transaction.
It encodes valid requests in one JSON parameter and exposes a typed SQL
relation named `derp_requests`. Its columns are the request field names and
`derp_slot`, the zero-based input position. Reserve the names `derp_slot`,
`derp_first`, `derp_order` and `derp_position`. Use a trusted statement without placeholders
or a trailing semicolon. SQLite needs its JSON functions enabled.
`quote_identifier` escapes one name and treats dots as literal characters.

```derp
import sql.{Database, SqlError, Matches, SqlResolver, SqlSchema};

struct UserId { pub id: i64 }

fn lookup() -> Result[(), SqlError] can(Database, Alloc, Block, Ffi) {
    let ids = [UserId { id: 4 }, UserId { id: 9 }, UserId { id: 4 }];
    let query = SqlSchema::[UserId] { statement: "SELECT id FROM users WHERE id=$1" };
    let found = try query.first::[UserId](ids[0]);
    let users = SqlResolver::[UserId] {
        statement: "SELECT r.derp_slot, u.id FROM derp_requests r JOIN users u ON u.id=r.id",
    };
    let result = try users.resolve::[UserId](ids[..], Matches.ById);
    defer (move result).dispose();
    let repeated = try result.groups.at[2];
    ensure(result.rows.items.at[repeated.start].id == found.id, SqlError.Invalid);
    return Ok(());
}
```

A successful batch returns one `Result[Group, SqlError]` per input.
`group.start` and `group.count` identify a contiguous range in `rows.items`.
An invalid record gets `Err(SqlError.Encode(field))`. A missing key gets
`Err(SqlError.NoRows)`. Neither prevents other slots from succeeding. Empty
or entirely invalid batches skip SQL execution. Driver and result decoding
errors fail the batch.

* `Matches.ById` groups equal encoded records by all fields in SQL. The
  statement sees only the first slot of each key. Select `derp_slot` and
  the row columns. Each original slot gets the first matching result.
* `Matches.Grouped` supplies all valid inputs and collects every matching
  row per `derp_slot`. Supply an explicit ORDER BY in the inner SELECT to
  define row order within each group. Unmatched rows must also decode.
* `Matches.Ordered` maps rows in result order to valid slots. Include an
  explicit ORDER BY. A row count mismatch takes precedence over decoding
  errors and reports `ResultLength(expected, actual)`.
* `execute(requests)` runs one write such as
  `INSERT INTO users SELECT id FROM derp_requests`. Read `changed` and the
  rejected slot indexes in `invalid`, then consume the result with `dispose`.

### Requests across transaction levels

`request::[P](payload)` captures a copyable payload and the current
`Database.context()` value. This is a copyable `SqlContext` containing an
opaque identity and the nesting depth. Use `context.depth()` for diagnostics
and `try context.check()` before delayed work. The latter reports
`WrongTransaction` if a different client or savepoint is active and
`Aborted` if the database ended the current transaction independently.
In that state capturing new requests also fails until cleanup finishes.
The same client is used for statement construction and parameterized
execution. Effect's `.safe` property is the client itself and requires no
second handle here.

A client has an idle identity. Each transaction and each savepoint gets a
fresh identity. Finishing a level
restores its parent, including on rollback. Moving the client preserves
identity. A request cannot escape its level to execute in a later savepoint
at the same depth.

```derp
import sql.{Database, SqlError, SqlResolver, request};

struct Id { pub id: i64 }
struct Hit { pub n: i64 }

fn load() -> Result[i64, SqlError] can(Database, Alloc, Block, Ffi) {
    let ids = [try request::[i64](5), try request::[i64](6)];
    let lookup = SqlResolver::[Id] {
        statement: "SELECT id AS n FROM derp_requests ORDER BY derp_slot",
    };
    let result = try lookup.ordered::[i64,Hit,i64](ids[..],
        |id| Ok(Id { id: id }), |row| Ok(row.n));
    defer (move result).dispose();
    try result.check();
    return Ok(result.rows.items.at[0]);
}
```

The caller collects requests and dispatches once per active context. Each
dispatch runs only its own inputs and returns `WrongTransaction` in other
slots. Dispatching the same input again in a matching context executes it
again. No background fiber schedules requests. Effects used by the scoped
codecs come from the dispatch site. Carry any per-request transformation
data in the payload. The SQL context is one lexical binding, so nested
bindings of different clients do not implicitly combine their identities.

* `ordered` matches one output to each valid input. A length mismatch wins
  over an invalid result, and the application decoder never runs on a
  mismatched batch.
* `keyed` takes `Matches.ById` or `Matches.Grouped` and a `SqlKeys` record.
  `input(payload)` defines the application key. `output(decoded, raw)` can
  read columns omitted by the decoder. Supply stable `hash` and `equal`
  functions for copyable keys. The SQL may return rows in arbitrary key
  order and need not return `derp_slot`. ById deduplicates before encoding
  and takes the first match. Grouped submits every valid request and keeps
  every match in result order. Unmatched and duplicate rows still pass
  through the decoder. Requests with equal keys share one contiguous range
  in `rows.items`, including for results with owned text.
* `execute_requests` executes a write, returning empty groups for successes.

The outer `Result` reports batch construction failures. Inspect each
`Resolved.groups` entry for the request outcome. Invalid inputs retain their
own errors when SQL or decoding fails for the other entries. The driver
runs once for the valid inputs and is skipped if there are none. Use
`try result.check()` in `transaction` to roll back on the first failed slot.
Without a transaction a successful subset of writes can already be durable.

### Error classification

`SqlError.message()` returns an owned diagnostic. `SqlError.reason()` keeps
the native error available on the original value. `SqlReason.sqlite(code)`
classifies integer SQLite codes using the primary byte and recognizes
extended code 2067 as a unique violation. `Client.sqlite` and `Client.memory`
open with extended result codes enabled. A connection supplied by
`Client.from_sqlite` keeps its own flags. Primary code 19 and extended
primary-key code 1555 are both classified as constraint failures.

After binding `with Database = client`, wrap an operation in
`client.diagnose::[()](|| transaction(...))` to retain driver details through
rollback. Success returns the original value. A failure returns a copyable
`SqlDiagnostic` with the original error and optional driver cause and constraint.
Nested scopes are independent. The snapshot describes the last matching
failure on that client. If the callback replaces the error, or another client
fails, only the returned error is available. The snapshot omits fields over
256 bytes. PostgreSQL constraint identifiers are bounded to 63 bytes.

`diagnostic.to_json(operation, message)` encodes Effect's SQL error schema.
The caller supplies optional strings for the operation and application message.
Server text may contain sensitive data. Export it only to trusted consumers.
`SqlReport.from_json(doc, node)` and `from_reason` validate the envelope or
bare reason, including the required unique constraint. A report borrows the
document and retains its arbitrary JSON cause as a node id. `description()`
uses a nonempty application message or the reason tag. For raw driver defects
use `SqlReport.classify_sqlite(doc, node)`. It recognizes SQLite code names,
numeric codes, errno, explicit constraint names and the unique-message suffix.

The libpq driver copies the server SQLSTATE and result status into
`PgFailure` before releasing each failed result. The same payload is used
for `PgErr.QueryFailed` and `PgEvent.Failed`. It survives subsequent queries.
A client error or an aborted pipeline tail can lack a server SQLSTATE.
`SqlReason.postgres` distinguishes the following failures.

| SQLSTATE | Classification |
| --- | --- |
| 23505 | UniqueViolation |
| other 23xxx | Constraint |
| 28xxx, 42501 | Authentication, Authorization |
| 42601 | SqlSyntax |
| 40001, 40P01 | Serialization, Deadlock |
| 55P03 | LockTimeout, including NOWAIT |
| 57014 with a confirmed statement timeout | StatementTimeout |
| 08xxx, 57P01, 57P02, 57P03, 53300 | Connection |

PostgreSQL also uses 57014 for user cancellation. Only a primary diagnostic
containing the English phrase `statement timeout` sets the timeout flag.
Unrecognized localized messages, explicit cancellation and unclassified codes
remain Unknown. The initial libpq connection may fail before a result exists.

`retryable()` marks connection errors, serialization failures, deadlocks,
lock conflicts and confirmed statement timeouts. Retry only after checking
transaction state and whether repeating the operation is safe. Roll back a
failed transaction before retrying the whole unit of work. The native
`tests/database/async.derp` scenario forces a two-session deadlock. With
DERP_TEST_PG set, `node tests/effect/sql_state.mjs target/effect-reference/node_modules`
compares typed reasons and retry policy with Effect, including real driver
failures, a serialization conflict and timeout handling.

### Statement batches

Use `batch(commands, mode, visitor)` to run a slice of `PgCommand` in order
on one connection. It sums affected rows. A scoped visitor sees a zero-based
command index and the two arguments for `decode_row`. The latter index
addresses the current driver result and is always zero for SQLite. An empty
batch needs no transaction, pipeline or span.

| Mode | PostgreSQL | SQLite |
| --- | --- | --- |
| `Driver` | One pipeline with one sync. Outside an explicit transaction, a SQL error rolls back all commands. Successful commands commit before visitors run. | Sequential. Earlier autocommit writes survive a later error. |
| `Atomic` | Pipeline inside a transaction or nested savepoint. Command, visitor and decoding failures roll back the batch. | Same rollback contract with sequential execution. |
| `Bound` | Execute each command and visitor before sending the next. Join the current transaction or use sequential autocommit. | Same sequential contract. |

For typed, heterogeneous output, declare one field per command in order.

```derp
linear struct Page { pub people: RowSet[User], pub count: RowSet[Count] }

let page = try batch_as::[Page](commands, BatchMode.Driver, []);
defer (move page).dispose();
let total = page.results.count.items.at[0].n;
```

`RowSet[()]` rejects returned rows. The last argument can instead supply a
`BatchProjection` per command to mix positional and named decoding with
different result transforms. Submit commands from `Statement.with_command`
inside its callback so bound views remain valid. Statement transforms run
at binding time. Field counts and dialects are checked before dispatch.
On a decode error previously collected rows are released, including owned
strings. Use `Atomic` if a decode failure must roll back writes. Defer external
side effects until commit.

The PostgreSQL driver also exposes `PgConn.batch` directly. Pop an owned
`PgResult` per command from the returned deque. Dispose the deque to free
any unread results. A server error drains the pipeline and retains the first
SQLSTATE. Losing synchronization or disconnecting requires a reset or a new
connection. No command is replayed. A batch buffers all its results, so use
the streaming exchange for unbounded reads. See
[the driver test](../postgres/postgres_tests.derp) and
[the Effect comparison](../../tests/effect/sql_batch.mjs).

## Model repositories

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
    let compiler = Compiler { dialect: Database.dialect(), ..default };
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

[sql_model.mjs](../../tests/effect/sql_model.mjs) compares the repository,
resolver and transaction behavior with the installed Effect implementation.

### Automatic repository reads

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
worker. Pool waits observe the token. Synchronous SQL checks it before and
after execution and cannot interrupt a running driver call. The single
worker executes groups sequentially. Saturation can return
`WaitError.WouldBlock`. A loader must not wait on another miss in the same
cache. No spans or caller services are installed implicitly.

See [repository_windows](sql_tests.derp) for cancellation during pool
checkout and duplicate refreshes. Run
`node tests/effect/automatic_batch.mjs target/effect-reference/node_modules`
to compare with `RequestResolver.asCache` and `SqlModel.makeResolvers`.
Append `--miri` for the interpreter. Set `DERP_TEST_PG` to include a live
PostgreSQL connection alongside SQLite.

### Automatic repository writes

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

### Controlling request windows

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
remaining live entries. `resolve_tagged` partitions a mixed window in
first-seen order and isolates errors by tag. Supply exactly one owned output
per input in a successful group. A wrong count reports `System(EINVAL)` to
the group. Tag handlers run sequentially. `with_span` records the size and
links distinct parent spans projected from the keys. Bind `Tracer`,
`ActiveSpan` and `Clock` on the worker, and choose a tracer with suitable
link capacity.

Use `RequestResolver.from_effect` for independent per-request operations
on a bounded worker pool. For idempotent lookups only,
`primary.race(secondary, key, deadline, stop, visit)` submits to both
resolvers. The first published answer, including a domain error, wins.
If one rejects admission the other can still answer. The reactor detaches
the losing observer before the visitor runs. Each worker retains independent
batching and cancellation, and work shared with other callers continues.

[request_resolver.mjs](../../tests/effect/request_resolver.mjs) compares
these paths to Effect on SQLite. Run it with
`node tests/effect/request_resolver.mjs target/effect-reference/node_modules`.
Use `--miri` for the interpreter and `DERP_TEST_PG` for PostgreSQL.
[repository_write_cancel](sql_tests.derp) holds the only pool connection,
cancels a request and checks the contents of the resulting table.

## Transactions

`transaction` begins a transaction on the bound client. Nested calls use
savepoints, including calls from other libraries using the same binding.
SQLite uses `BEGIN IMMEDIATE`. A returned error rolls back the scope.
`Database.begin()` and `Database.finish(commit)` are the low-level pair.
Keep them balanced and leave transaction control to the library. Reconnect after
a failed rollback. A failed connection during commit can leave the outcome
unknown to the client.

Use `client.with_begin(mode, || transaction(...))` on the bound client to
override top-level transaction starts within a callback. The previous mode
returns on success and error. Nested transactions keep their savepoints.
SQLite accepts `BeginTransaction.Deferred`, `Immediate` and `Exclusive`.
On PostgreSQL, for example, use
`BeginTransaction.Postgres(Isolation.Serializable, Access.Deferrable)`
for a serializable, read-only deferrable snapshot.
`Isolation` accepts `Default`, `ReadUncommitted`, `ReadCommitted`,
`RepeatableRead` and `Serializable`. `Access` also offers `Default`,
`ReadOnly` and `ReadWrite`. Invalid combinations fail before the body.
The client sends a single unprepared start statement from these typed
choices. Run `node tests/effect/sql_reservation.mjs target/effect-reference/node_modules`
to check modes and recovery against Effect. Set `DERP_TEST_PG` to include
PostgreSQL and pass `--miri` for the interpreter.

`Database.after_commit(action, value)` accepts a
`fn(u64) can(Database, Alloc, Ffi, Block)` and a `u64`. Outside a transaction
it runs immediately. The outer commit runs retained functions in registration
order after returning the idle connection to the effect. Each callback can
start a new transaction. A rollback discards the functions registered in
that scope. A failed commit suppresses callbacks. They are process-local and
cannot roll back committed changes. For durable publication use an outbox
entry in the same transaction, as described in the
[queue package](../persistence/README.md).

## Reactive queries

Share a `Reactivity.new()` registry between the writer and its subscriptions.
`changes.invalidate([ChangeKey.Key("ledger:1")])` marks an exact key.
`ChangeKey.Row("ledger","1")` marks both `ledger` and `ledger:1`. The same
expansion applies to subscription keys. Pass the exact key for a single row.
Each expanded key must be valid UTF-8 of at most 128 bytes.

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
cancels the worker, joins it and disposes unconsumed values. A query should
honor its cancellation token. Blocking driver calls have to return first.

`changes.reactive(keys, deadline, stop, query, visit)` delivers owned values
one at a time through the same protocol and returns the number visited.
Returning `Ok(false)` ends the subscription. Supply a separate reader
connection, for example through a `ClientPool`. The query is a synchronous
shareable callback on a worker thread. The visitor runs on the caller and
may write through the original connection.

See [sql_reactive](sql_tests.derp) for a working SQLite/PostgreSQL example
including independent reader and writer sessions, nested savepoints,
coalesced reads, cancellation and ownership of unread results. Run
`node tests/effect/sql_reactive.mjs target/effect-reference/node_modules`
with `DERP_TEST_PG` set to include PostgreSQL. Pass `--miri` for the
interpreter.

## Migrations

Pass the complete plan to `migrate(namespace, plan)`. Each `Migration` has a
positive, strictly increasing `version`, a nonempty `name` and one SQL statement
in `sql`. Use a separate version for each statement. Migrations must be safe to
run inside a transaction. The function returns the number of newly applied
steps. Replaying a fully applied plan returns zero.

The `derp_migrations` table records exact SQL and names. Editing or removing
an applied step returns `SqlError.MigrationConflict`. Append a new step for
a correction. A failed suffix rolls back as a unit, including its ledger
writes. SQLite serializes writers and PostgreSQL serializes migration callers
using a transaction-scoped advisory lock.

### Opening persistent journals

Use `update_journal(|| { ... })` for conditional, additive schema changes on
existing tables. It runs under a transaction-scoped PostgreSQL advisory lock
shared with `migrate`, or the SQLite write transaction. Inside it,
`column_exists(table, column)` checks the current connection's catalog using
bound names. Pass an unqualified table name. Temporary tables are respected.
Use a fixed DDL statement when a field is absent. A failing upgrade rolls back
all schema writes. The queue and workflow installers use this path on reopen.
Use a versioned migration plan for ordered application migrations.

### Versioned modules and SQL directories

Use `Migrator` when deploying versioned modules whose old sources can disappear.
The default history table is `effect_sql_migrations`. It uses Effect's
`migration_id`, `name`, and `created_at` columns. A custom `table` is quoted
as one identifier, including spaces, dots and embedded double quotes.

```derp
var loader = try MigrationLoader.directory("migrations");
defer (move loader).dispose();
let _ = try loader.add(MigrationKey.Record,"42_import",
    MigrationSource.Sql("INSERT INTO jobs(id) VALUES(1)"));
let _ = try loader.program(MigrationKey.Glob,"app/43_backfill.mts",backfill);
let runner = Migrator { table: "Order revisions", ..default };
let batch = try runner.run(loader,None);
defer (move batch).dispose();
```

A program is a named `fn() -> Result[(),SqlError] can(Database,Alloc,Block,Ffi)`.
Keep its work transactional. SQL sources contain one statement each. Use a
program for multi-statement work. Only load trusted code and SQL files.
Directory discovery accepts regular `<id>_<name>.sql` files. Explicit records
accept `<id>_<name>`. Glob keys allow paths and the suffixes .sql, .js, .ts,
.mjs and .mts. Babel keys such as `_5_programMjs` map to version 5 named
program. For JS-style keys supply a native program or SQL source. The loader
never executes JavaScript. Unmatched keys return `Ok(false)`. Matching keys
copy their SQL or paths. Reuse the loader to retry after fixing a file.

Versions are nonnegative signed 64-bit integers. The runner rejects duplicate
IDs even below the current version. It locks the history table on PostgreSQL
and uses the SQLite immediate writer transaction. Only versions above the
largest recorded ID are loaded, in numeric order. The runner resolves all
pending files first, inserts the whole pending history, then runs the programs.
A failure rolls back history and transactional writes together. The history
table itself is provisioned separately. An empty successful batch means no
pending module. Errors carry a MigrationKind, optional ID, original SqlError
and a printable message. Driver lock timeouts are surfaced to the caller.

`MigrationBatch.applied` owns the ordered ID, name and database timestamp text
for each newly installed module. With `schema_directory` and an exporter passed
to `run`, a nonempty committed batch calls the exporter once with
`<directory>/_schema.sql` and the table name. The exporter supplies the actual
schema dump. Its failure is reported in `schema_error` and cannot undo a
successful commit. This mode requires an outermost transaction boundary.

`node tests/effect/sql_migrator.mjs target/effect-reference/node_modules`
compares the real Effect loaders and runner against SQLite and the PostgreSQL
connection specified by DERP_TEST_PG. Append `--miri` for interpretation.

## Nonblocking PostgreSQL

Use an already connected `postgres.PgConn` with `stream` or `pipeline` for
native nonblocking query I/O. Connection establishment itself is synchronous.
A pipeline takes a bounded slice of `PgCommand` and sends one synchronization
boundary. All commands are submitted before reads, so bound the total input size.
The [executable example](../../tests/database/async.derp) exercises row decoding,
pipeline failure, connection reuse, deadlines and cancellation.

1. Move the connection into a `PgExchange`. Drive `poll()` until `Pending(write)`.
   Wait for readability on `socket()` and also for writability if `write` is true.
   Alternatively `next_until(deadline, cancellation)` waits via the Linux reactor.
2. Handle `Row(index, result)` with `decode_pg_row::[Row](move result)` or dispose
   it manually. Dispose every `Complete` result. `Failed` reports the command
   index and libpq status, including commands skipped after an earlier failure.
   A row can precede a failure. Wait for the final outcome before publishing
   effects that depend on success. COPY is unsupported.
3. Drain through `Done` and consume the exchange with `finish()` to recover the
   connection. A cancelled wait or deadline leaves the exchange available.
   `cancel_until` sends a separate cancel request and closes the original
   connection. Dispatch does not guarantee rollback. `dispose` abandons the
   connection without sending a cancel request.

Pipeline mode requires libpq 14 or newer and asynchronous cancel dispatch
requires libpq 17 or newer. Run `bash tests/database/check.sh` from the repository
root with PostgreSQL tools available. Native tests exercise the asynchronous
protocol. The synchronous SQL tests also run under Miri.

## Reference checks

With the [Effect reference packages](../../EFFECT_PARITY.md) installed and
Node 22.13+ with `node:sqlite`, run
`node tests/effect/sql.mjs target/effect-reference/node_modules`. The reference
client runs against SQLite. The sanitized DerpL suite consumes the reference
resolver results and commit log and checks the corresponding schema,
savepoint, batch and migration scenarios. Set `DERP_TEST_PG` to a test
connection string for PostgreSQL.

Run `node tests/effect/sql_schema.mjs target/effect-reference/node_modules`
for the focused codec, resolver, schema path and transaction partition
comparison. It runs `schema_resolver` under ASan. For the interpreter use
`bin/derp miri --test libs/sql --filter schema_resolver`. Both exercise
PostgreSQL when `DERP_TEST_PG` is set. The package supports SQLite and
PostgreSQL. Reactive query subscriptions are unavailable.


Run `node tests/effect/sql_cursor.mjs target/effect-reference/node_modules`
on Node with `node:sqlite` and `StatementSync.setReturnArrays` to compare
the prepared and unprepared paths, positional rows, early stream termination,
mapped identifiers and the no-transform mode. The `statement_cursor` test
also forces a failure on the next page, checks cleanup in a savepoint and
queries PostgreSQL's prepared statement and cursor views on a live server.
Use `bin/derp miri --test libs/sql --filter statement_cursor` for the
interpreter.
