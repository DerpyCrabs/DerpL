# Requests and batches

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

For a [compiled statement](statements.md#nesting-compiled-queries), the
plan already specifies the request and row types. Use `first(request)` or
`first_option(request)` for a first match. Only `one(request)` rejects a
second row. Use `mapped::[Payload,T](payload, fetch, encode, decode)` to
choose cardinality, preparation and projection while mapping rows.
`execute_mapped::[Payload](payload, encode)` returns the changed row count.
A client transformer sees the encoded command once, before SQL execution.
A rejected command never reaches the driver. This also applies to
`SqlSchema` and to one complete `SqlResolver` batch.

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
and `try context.check()` before delayed work. A different client or
savepoint returns `WrongTransaction`. A native SQLite auto-rollback returns
`TransactionEnded`. An aborted PostgreSQL transaction or a connection
poisoned by failed cleanup returns `Aborted`. In either failure state
capturing new requests also fails until cleanup finishes.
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

For explicit batches, collect requests and dispatch once per active context. Each
dispatch runs only its own inputs and returns `WrongTransaction` in other
slots. Dispatching the same input again in a matching context executes it
again. Plain requests use the effects at dispatch. To carry per-request
services, use [captured entries](#caller-services). For manual routing across two active clients, use `item.under(inner)` with the innermost transaction’s captured context. The selected
client still executes the request. Automatic windows partition by both
identities. An idle context or the selected transaction itself adds no
partition. For explicit batches, use `same_batch` to group inputs. Only the
first matching group runs, and other groups retain `WrongTransaction`.
The [comparison](../../../tests/effect/sql_dispatch.mjs) exercises two
simultaneously active clients and a nested savepoint.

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

### Caller services

Use `fiber.capture::[P](payload)` as the request payload to carry a
`SqlEntry[P,S]` with the caller's services, transformer and trace snapshot.
For an explicit group call `SqlEntry::[P,S].dispatch::[T](items, execute)`
on the underlying database. The first matching entry supplies the execution
and decoding context, even if its own encoding fails. A group with no
matching entry returns `WrongTransaction`.

For a query whose execution depends on services, define a
`SqlCodec[P,Wire,Raw,T,S]`. Its `encode(payload,services)` returns an owned
wire record. Its `decode(row,services)` borrows a raw row and returns a
result. Bind the underlying database, tracer, active span and clock at the
call site. The service operations install their own fiber over that database.

* `SqlSchema::[Wire].find(fiber,payload,cardinality,codec,execute)` calls
  `execute(wire,services)` with a borrowed record. Return a `RowSet[Raw]`
  from the callback. `First` and `FirstOption` only apply the result codec
  to the first row. The callback has already materialized the raw rows.
  A driver failure still fails the entire query.
* `SqlSchema::[Wire].write(fiber,payload,encode,execute)` runs the encoder
  first and disposes the callback's result, including returned rows.
* `SqlResolver::[Wire].ordered_entries(items,codec,execute)` takes captured
  requests. The callback borrows a nonempty `RowSet[Wire]` containing
  successful encodings and receives the first matching caller's services.
  The result count is checked before invoking the decoder.
* `keyed_entries(items,mode,keys,codec,execute)` applies `SqlKeys.input`
  to the original payload. In `ById` the earliest caller for each key
  supplies its encoding context, even when encoding fails. In `Grouped`
  every caller supplies its own encoding context. Both share owned result
  ranges for repeated keys.
* `write_entries(items,encode,execute)` runs one callback for all valid
  entries and discards its result. Encoding failures retain their slots.
  All three resolver operations skip execution when no input succeeds.

The callback decides how to execute SQL. It can use `find_all`, a compiled
statement or an application driver. Build custom results with
`RowSet::[Raw].empty()` and `push(move row)`. Wire records and row owners
use field-wise JSON disposal. See the [complete call signatures and SQLite
example](../tests/callbacks.derp).

For a [concurrent window](#concurrent-requests), use `SqlEntry[P,S]` as
the payload type and call `session.resolve_entries::[P,S,T,N](inout batch,
stop, execute)`. It selects the first live entry after checkout. Bind the
shared tracer and clock on the worker. The library binds the client and a
fresh local fiber, then calls `execute(fiber, items)`. Use
`|entry| entry.encode::[Wire](fiber, encode)` for the request codec. The
encoder receives the payload and that caller's service values. Read
`fiber.services().values` in the decoder. See the
[ordered resolver](../tests/services.derp).

Differences in services do not split a batch. Keep separate resolvers for
different authorization or tenant boundaries.

### Payload identity and routing

Construct `SqlRequest::[P].new(payload)` outside any database scope. Its
`equivalent` and `hash_u64` operations use the structural rules of
`std.core.request.Request`. Public record fields can appear in different
orders. The order of array elements matters. Import `std.core.hash.Hash`
for hashing. Use structural, copyable data as the payload.

`lookup.bind(context)` produces a `SqlSubmission[P]`. Bind the same lookup
to a different context to submit it there. The submission retains the payload
and the selected client and transaction identities. `request(payload)`
captures the current database directly. `context.request(payload)` works
with a saved identity and can also carry service snapshots that have no
structural hash. Neither operation shares a connection.

### Concurrent requests

When transactions start and finish independently, use
`SqlBindings.batched::[P,T,N](fill,delay_ns,batch_size,workers,execute,body)`.
The resolver lives for the duration of `body(bindings,resolver)`. Choose
between one and `N` workers. Two workers can run windows on two connections
at once. Access to each connection remains exclusive.

Inside each transaction, call
`sql.transaction_service().with_resolver(bindings,|session| ...)`.
For a direct `Client`, use `bindings.with_client(client,|session| ...)`.
Share the session and resolver with that transaction's callers. Use
`session.request` to attach the transaction and its execution limits.
The resolver picks the loan from the first live request in each window.
Callers need no slot numbers or transaction comparisons.

To [share one SQLite connection](../tests/sqlite_upstream_isolation.derp)
with callers outside a transaction, register its idle client using
`bindings.with_client`. Keep that registration open until every caller
finishes. Use `idle.borrow_session(deadline,stop,body)` for the whole
transaction and register the active client inside it. Requests addressed
to the idle context wait for the exclusive loan to return. The transaction
can then commit or roll back before the outside batch runs. Leave a worker
available for the active batch when another worker waits for the idle loan.

The shared `execute(client,items)` callback can capture a tracer and clock.
Bind `with Database = client;` there. For service-aware requests use
`P = SqlEntry[Payload,Services]` and pass `fiber.capture(payload)` to
`session.request`. Equal ordered inputs retain separate encoding services.
SQL and decoding use the first live entry's services.

The binding lends the client until the callback returns. It removes the
route and waits for any SQL holding the connection before handing it back.
The resolver retains the identity and dialect of each registered transaction
until its scope ends. An idle route expires when its binding closes.
A saved submission for a retired transaction runs the callbacks
with that identity and no connection. It cannot borrow another transaction
or fall back to autocommit. Code that needs no SQL can still run.

* An encoder that queries the retired binding fails its own slot with
  `SqlError.SchemaError(None,TransactionCause.Ended)`. If every encoder fails,
  the resolver skips execution.
* SQL in the execution callback returns `SqlError.TransactionEnded` for the
  remaining slots. Earlier encoding failures keep their original errors.
* SQL in a result decoder fails the remaining slots with
  `SqlError.SchemaError(Some(row),TransactionCause.Ended)`. The row index
  starts at zero.

A transaction that never joined this resolver gets `WrongTransaction`
before any callback runs, even at the same depth on a reused connection.
Direct `context.check()` also rejects a different active transaction.
See the [two-transaction example](../tests/bindings.derp) and the
[isolated PostgreSQL comparison](../tests/pg_bindings.mjs). Run
`node libs/sql/tests/pg_bindings.mjs target/effect-reference/node_modules`
from the project root with Effect and `@effect/sql-pg` 4.2.1 installed.
The test uses a temporary Unix socket and bound, unprepared statements
under Miri.

Use `SqlSessions` for several clients in one lexical transaction hierarchy.
Transfer each client to `add` and retain its stable slot. Each
`with_client` lends one client for setup, a transaction or a savepoint.
Inside the nested callbacks, `sessions.request(slot,payload)` captures
the selected level and the most recently opened active level across
these clients. Closing a savepoint restores its parent's identity.

`sessions.batched` lends all connections until the resolver joins.
It can run one worker per connection, up to the outstanding request limit.
Idle callers share one window. With only one active transaction, all
callers in that context share its key. When the selected and innermost
transactions differ, their ordered pair identifies the window. The
first live caller selects the connection. Each request retains its
payload and encoding services. A missing target rejects the window.
The resolver restores each connection to its own slot even when
acquiring another loan fails. See [routed_sessions](../tests/dispatch.derp).

Use `client.with_dispatch(|session| ...)` to lend a live client to a joined
resolver worker. The original client is unavailable for SQL until the scope
returns. Uncommitted rows, savepoints and commit hooks stay with the
connection. Each handoff finalizes thread-local SQLite statements on the
thread that prepared them.

Inside that scope call `SqlSubmission::[P].batched::[T,N](fill, delay_ns,
batch_size, resolve, body)`. Use a sample request as `fill` for fixed storage.
`N` bounds outstanding jobs. The scheduler collects independent requests by
client and transaction identity up to the size, time or capacity cutoff.
See the [working example](../tests/dispatch.derp) for all four operations.

- In `body`, share the resolver with callers. Submit through
  `session.request::[P,T,N,R](resolver, payload, deadline, stop, visit)`.
  This attaches the session context and applies the earlier deadline and
  both tokens while waiting for the window and reply. Use copyable,
  thread-safe payloads.
- In `resolve`, call `session.resolve::[P,T,N](inout batch, stop,
  |client, items| ...)`. Bind `with Database = client;` in that callback
  and return `ordered`, `keyed` or `execute_requests` for the supplied
  items in order. A stale or misrouted window fails with `WrongTransaction`.
  The first live item can supply shared decoding options. Use separate
  resolvers for callers that require isolation beyond the SQL context.
- In `visit`, use `reply.len()` and `reply.with::[R](index, read)` to borrow
  a row. An invalid index returns `None`. Equal keys can share owned text
  without copying. For writes use `T = ()` and expect zero rows.

The worker observes the shared execution scope and batch token while
waiting for the session and running SQL. It excludes departed callers
before invoking the callback. Pass the batch token to custom waits.
After checkout, `batch.claim_live()` selects and retains the remaining
requests under one lock. A caller can still stop waiting. The SQL can
finish after every caller has left. The session deadline, session
cancellation and dispatcher shutdown continue to interrupt running SQL.
Cancellation may race with commit. Propagate errors from the enclosing
transaction to roll back writes and discard hooks.

The lower-level `resolver.request` accepts a captured `SqlSubmission` for
explicit routing, including stale-context checks. Its wait uses only the
arguments supplied to that method. The worker still observes the loan's
execution scope.

## Statement batches

For a fixed group of reusable statements, declare three records with the same
field names in the same order. Each field pairs a `Statement[Request,Row,K]`
with a request of type `Request` and an output of type `RowSet[Row]`.

```derp
linear struct Results { pub put: RowSet[()], pub size: RowSet[Count] }
let batch = try StatementBatch::[Results,2].execute(plans,inputs,BatchMode.Driver);
defer (move batch).dispose();
let count = batch.results.size.items.at[0].n;
```

The second type argument bounds the total number of input binds. A request
encoding error or insufficient space stops the entire operation before driver
dispatch. Each statement keeps its own compiler and result mapping. The batch
stages fresh owned command bytes on every call. All fiber transformations must
succeed before the first command executes. An acquiring client lends one
connection for the group. See the [complete example](../tests/plan_batch.derp)
and the [invalid row type](../tests/invalid/batch_result.derp).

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

A [custom connection](sessions.md#application-drivers) can handle `Driver`
and `Atomic` through `execute_batch` or decline before execution to use
sequential calls. The client always manages the `Atomic` transaction.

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
[the driver test](../../postgres/postgres_tests.derp) and
[the Effect comparison](../../../tests/effect/sql_batch.mjs).
