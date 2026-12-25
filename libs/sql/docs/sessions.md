# Connections and transactions

## On-demand connections

Use `SqlClientOwner[Source]` for one execution flow. Bind its borrowed `SqlClient[Source]` view as the `Database`
before constructing callbacks that use it. A statement or a nonempty batch
borrows once. An empty batch skips acquisition. A cursor holds its lease
through the final visit, including early stop or failure. A reservation or
transaction pins one client for its entire callback, so the same statements,
streams and batches reuse the connection. SQL contexts captured in a
reservation or transaction become stale on exit.

```derp
import sql.{Database, SqlClient, SqliteSession, SqlError, exec};
import std.linux.reactor.{Cancellation};

fn write(sql: SqlClient[SqliteSession]) -> Result[i64,SqlError] can(Alloc,Ffi,Block) {
    with Database = sql;
    let _ = try exec("CREATE TABLE totals(n INTEGER)",[]);
    return sql.with_transaction::[i64](None,Cancellation.none(),|| {
        let _ = try exec("INSERT INTO totals VALUES(41)",[]);
        return exec("UPDATE totals SET n=n+1",[]);
    });
}
```

Construct the owner with `SqlClientOwner::[SqliteSession].new(move session)`.
Call `owner.client()` to borrow a typed client. `sql.without_transforms()`
returns a view that bypasses identifier and result-name mapping. Repeating
the operation preserves that policy. Both views share the same transaction,
savepoints and acquisition source. Each statement keeps the compiler policy
selected when it was constructed.
An identity allocation failure returns the source to the caller. Recover it
with `(move owner).into_source()` after the last operation and close it.
For a keyed pool use `PoolSource::[K,N] { pool: move pool,key,kind,open }`.
The opener is a function of the key and cancellation token. Use
`(move source).dispose()` to close the recovered pool source.
`sql.driver()` identifies the driver independently of the compiler dialect.

Each owner creates a distinct `TransactionService`. Its `key()` returns
the process-local name and `active()` returns the current transaction or
savepoint context when present. Transformed and plain views share this service.
Use `other.with_transaction_service::[A](sql.transaction_service(), body)`
to borrow it from another same-dialect client. The callback receives a view
that uses the other client's compiler and source when idle. Queries join the
service's pinned connection and nested transactions share its savepoint stack.
Explicit reservations still use the view's own source.

Effect 4.2.1 assigns the savepoint semaphore to the constructor. An independent
constructor given the same transaction key can query but fails to enter a
nested transaction through that key. DerpL shares the savepoint owner as well.
The [comparison](../../../tests/effect/sql_client_views.mjs) records the
upstream failure and compares rollback through the original constructor.

Use `sql.reserve::[A](deadline,stop,|client| ...)` for session operations,
including notifications and reconnect. A nested reservation acquires a
separate session. Bind the callback's client as `Database` to use it.
The existing transaction keeps its original session. With a one-slot source,
a nested reservation waits for a slot that the outer loan still holds.
Supply a deadline or cancellation token when capacity is uncertain.
Start an outer transaction with `sql.with_transaction`.
The free `transaction` and `transaction_result` functions need an existing
lease or physical client. Calling them on an idle provider returns
`WrongTransaction`. Nested transactions use savepoints. A nested
`with_transaction` observes both the parent's limits and its own.
A wait error at checkout becomes `SqlError.Interrupted(reason,None)`.

When the provider opens the outer transaction, it attempts release before
running committed callbacks. Callback queries borrow again, even if the
release reported an error. A failed commit or rollback discards the affected
callbacks. A successful body result is disposed if commit or release fails.

`SqlClient.with_execution(deadline, stop, use)` lends a client for one
interruption scope. Bind the callback argument as `Database` inside the
callback. Nested scopes observe both tokens and the earlier deadline.
[Admission tests](../tests/admission.derp) cover cancellation while a
borrow, stream, transaction or reservation waits. The client checks
limits before entry and again on handoff. A late handoff unwinds the
loan without running its body. A custom source must also use the supplied
limits while waiting and during driver execution.

A custom source supplies `dialect()`, `driver()` and generic
`acquire::[A](purpose,deadline,stop,body)`. Route `Acquisition.Borrow`,
`Stream`, `Transaction` and `Reserve` as appropriate. Lend an idle `Client`
of the advertised dialect exactly once on success. Keep the scope open
until the body exits, return the connection on both outcomes and dispose
any unpublished result. See the [SQLite source](../tests/acquisition.derp)
and [pool release test](../tests/loans.derp).

## Concurrent transactions

A service name selects the client, and a captured context selects a live
transaction level. For example, an application can install `Orders` and
`Reports` simultaneously and borrow the orders transaction from inside
a report handler.

```derp
import sql.{TransactionConnection, Database, SqlContext, SqlError, exec, transaction};
import std.linux.reactor.{Cancellation};

effect Orders = TransactionConnection;

fn confirm(order: SqlContext, stop: Cancellation) -> Result[(),SqlError] can(Orders,Alloc,Block,Ffi) {
    return Orders.with_active(order,None,stop,|client| {
        with Database = client;
        return transaction(|| {
            let _ = try exec("UPDATE orders SET confirmed=1 WHERE confirmed=0",[]);
            return Ok(());
        });
    });
}
```

Use `with Orders = sql` for one execution flow. Capture the context inside
the transaction with `try Database.context()`. A stale savepoint or a
different session returns `WrongTransaction` before entering the callback.
A resolver worker can still identify a retired binding for error reporting.
On that binding, `with_active`, SQL and hook registration return
`TransactionEnded`. The context never extends the lifetime of the transaction.

To run sibling savepoints, use `sql.with_dispatch` inside the transaction
and bind the lent dispatcher as `Orders` in each joined worker. Each
`with_active` call holds the session through savepoint cleanup. Queued
callers observe cancellation and the earlier of the session and caller
deadlines. Use the lent client for deeper nesting. Re-entering the dispatcher
while holding the same loan would wait for that loan to end.

When a transaction and its caller each supply one cancellation descriptor,
the loan checks both directly before every statement. Cancelling either
scope leaves the other source untouched. Additional independent descriptors
use a relay joined at scope exit. The [interruption test](../tests/interruption.derp)
checks cancellation immediately before a query and reuse after rollback
on SQLite and PostgreSQL.

`sql.transaction_traced::[A,X](trace,deadline,stop,body)` uses `StatementTrace`
and preserves `TransactionError[X]`. The internal `sql.transaction` span
contains separate client spans for each control that runs. A rejected
commit and its recovery each retain their own status. Propagation and
timing enable the connection wait attribute on the outer transaction.

Install `with Database = sql;` followed by `with Database = fiber;` before
declaring the transaction callback to trace its statements. Use the same
trace in `SqlServices` and `transaction_traced`. The callback captures this
provider and reuses the pinned session. The active transaction parents
statement and control spans even with statement propagation disabled.
A cancelled SQL body with successful rollback interrupts both the statement
and the transaction span. The rollback span records its own success.
See the [SQLite comparison](../../../tests/effect/sql_transaction_services.mjs)
and the [PostgreSQL example](../tests/pg_trace.derp).

## Transactions over an application resource

Use [`TransactionProgram[S]`](../transactions.derp) when the leased value
does not implement SQL. The program owns neither the source nor a global
service. Its `run` operation acquires one `S` under the caller's deadline
and cancellation token, issues the selected begin command and lends a
`TransactionScope[S]`. The release callback consumes the resource once
and receives the commit outcome. Acquisition errors leave cleanup of
partially acquired values to the acquiring function.

Use `scope.with_connection` to borrow the value. It returns
`Err(SqlError.TransactionEnded)` without invoking the borrower if this
level or an ancestor has ended. `scope.savepoint` gates siblings at the
current depth. A child uses its own gate and buffers
`after_commit` actions until it succeeds. The parent reserves space for the
child's actions before releasing the savepoint. If reservation fails,
the child rolls back. A rollback or failed savepoint release discards
the child actions. The outer level attempts release before running committed actions
in registration order, including when release itself fails.

The program uses `ControlSpan` for its control operations. Bind
`PlainControl {}` for untraced work. For a traced level, call
`StatementTrace.transaction` and bind the supplied observer as `ControlSpan`
before entering `run` or `savepoint`. The [transaction fixture](../tests/transactions.derp)
shows nested spans and recovery. Each control span records its own result.
SQL errors use the bounded `SpanError` name and message. A transaction
span preserves typed body values supported by the tracer and distinguishes
failures, defects and interrupts. The returned cause keeps the original
payloads even when the tracer cannot represent them.

Use `run_with_context` to bind a transaction service in a
`std.core.context.Environment`. Pass the service key, its binding and a
BEGIN handler that takes the environment. The body sees the caller's
snapshot with the transaction binding, plus new services installed by
BEGIN. The snapshot wins on collisions. After either body exit the
environment returns to its state immediately after BEGIN. The transaction
span restores its own caller independently.

`scope.invalidate(bus, keys)` registers a notification alongside committed
actions. `scope.mutation(bus, keys, body)` registers it only on success.
The bus and selected keys survive until publication or rollback.
`bus.with_watch(keys, body)` lends a scoped subscription. `pending()` checks
readiness and `take(deadline, stop)` waits and drains coalesced changes.

`run::[A,X,N]` and `savepoint::[A,X,N]` take bodies returning
`Result[A,TransactionFailure[X,N]]`. Use `TransactionFailure::[X,1].body(x)`
for a single application error. Pass a nested savepoint result through
directly to retain the original failure channel. A savepoint adds one
cause slot for cleanup. The outer program adds two for cleanup and
connection release. For example, a body with capacity one inside a
savepoint returns capacity two to the outer program, which returns four.

`TransactionFailure[X,N].cause` retains ordered `Body(X)` and
`Control(SqlError)` reasons. Failed rollback or recovery promotes the
original error to a defect. Failed release appends a further defect.
Any unreturned success is disposed. See the [linear resource example](../tests/transactions.derp)
and [reference comparison](../../../tests/effect/sql_transaction_program.mjs).

### Workers that outlive a transaction

For a driver that supports concurrent control calls, use
`TransactionProgram[Arc[T]]` with `T: Send + Sync`.
`TransactionWorker::[T].capture(scope)` takes an owned reference to that
driver and the current level. Transfer the worker to a thread and use
`worker.with_scope` there. Dispose the worker when done. The outer release
callback consumes its own reference and can run while a control is still
in flight. Keep the driver's storage alive until its last reference drops.
An [exclusive loan](../tests/invalid/transaction_worker.derp) cannot become
a worker.

Each level closes admission before its final controls. A waiting sibling
checks the parent again after obtaining the permit. If an ancestor ends,
an outstanding child drops its hooks, skips further controls and preserves
any body failure. A successful body instead returns `TransactionEnded`.
Rollback checks the ancestors again before issuing RELEASE.
`scope.after_commit::[X,T]` reports late registration as a
`Die(Control(TransactionEnded))` defect. See the
[concurrent worker tests](../tests/transaction_workers.derp) for both
holder outcomes, a queued sibling and rollback across release.

## Application drivers

Implement [`SqlConnection`](../driver.derp) on a `Send` value. Transfer it
to `Client.from_connection::[D](move driver)` and lend the resulting
client from the source. Keep the handle idle until the first request.
The boxed state must be disposable with at most `Alloc`, including if
boxing fails. Keep any external resource that needs separate failure cleanup
in the source until construction succeeds. On normal close the client calls
`driver.close()` before disposing the state.

* Return the supported session dialect from `dialect()`. Report `Idle`,
  `Active`, `Failed` or `Disconnected` from `status()`. A failed transaction
  still needs rollback. After automatic rollback report `Idle`.
* `execute` receives the compiled command and requested `Preparation`
  including raw, named and positional modes. Return the affected row count.
* `execute_batch` receives the compiled commands for `Driver` and `Atomic`
  batches. Visit rows with the zero-based command index and return
  `Ok(Some(affected_rows))`. Return `Ok(None)` before executing any command
  to use ordered `execute` calls on the same connection. Errors stop the
  batch without replay. `Bound` always uses individual calls.
* `stream` receives a positive window and returns the number of visits.
  Stop when the visitor returns false or fails. All three execution methods receive the
  deadline and cancellation view for blocking work.
* For driver-owned buffers, build `Rows.record(labels,values)`, call
  `visit(rows,0)` and dispose the row on either outcome. The constructor
  copies labels, text and bytes. Values use `PgParam` types. The statement
  handles field mapping and decoding. Keep result columns consistent.

### Configuring a provider

```derp
let controls = TransactionControls { prepare: true,..default };
let options = ClientOptions { compiler: Dialect.Sqlite.compiler(),controls };
let owner = try SqlClientOwner::[SqliteSession].make(move session,options)
    else |unused| { let _ = (move unused).close(); return Err(SqlError.Invalid); };
defer { let used = (move owner).into_source(); let _ = (move used).close(); }
let sql = owner.client();
with Database = sql;
let read = try sql.statement::[(),Count,1]([Fragment.Literal("SELECT 42 AS n")]);
defer (move read).dispose();
return read.first(());
```

`sql.statement` uses the supplied compiler, including identifier and result
mapping. Use `sql.compiler().without_transform()` to compile plain statements.
A loan installs the provider's control policy and restores the previous
one before returning the client.

For a reusable statement that keeps its source, call
`sql.with_statement::[Request,Row,N,A](parts, |bound| ...)`. The callback
borrows a [BoundStatement](../acquisition.derp). Its `first`, `all`,
`execute`, `materialize` and `stream` methods use the original client and
transaction tag, even when called under another database provider.
Compiling the statement does not acquire a connection. Each execution
checks out its own connection or reuses the captured tag's active one.
A recursive call on the same statement returns `SqlError.Invalid` while the
previous execution still holds its plan. A failed stream returns the plan
to the scope. The [two-source example](../tests/client_views.derp) reads
one in-memory database while updating another inside a transaction.

`prepare` permits cached execution of fixed starts, savepoints and commits.
Cleanup and scoped start overrides always run unprepared. Pass a trusted
UTF-8 statement of up to 512 bytes as `BeginTransaction.Sql(text)` to
`sql.with_begin` or `client.with_begin`. The override applies only to
top-level starts. Set `release_savepoint` to false for a driver without
release support. Nested rollbacks still roll back to the savepoint.

A `TransactionControls.handle` function receives an operation, the proposed
SQL, the preparation mode and a scoped `send` callback. Forward the SQL,
replace it or issue multiple commands through `send`. The callback always
uses the current connection with interruption masked. Savepoint operations
carry the nesting index starting at one. `CommitFailure` runs on a rejected
commit even when the driver ended the transaction. Choose a recovery command
appropriate for that driver. A failed cleanup poisons the connection.

Use `sql.with_transaction_result::[A,X]` to retain typed body errors and any
rollback error across release. `sql.after_commit_with::[S](services,action,report)`
copies a sendable service record at registration. The action receives it with
an idle database binding. A returned SQL error goes to `report` and later
actions still run. The service record must remain valid until the outer
transaction exits. DerpL does not capture arbitrary contextual effects or
recover a panic. See the [driver and control test](../tests/driver.derp).

For actions that return an effect exit, use
[`CommitEffect.register`](../tests/committed.derp) with the client and a
sendable `Environment`. Registration captures the current runtime policy.
Outside a transaction the action runs immediately in the caller's runtime.
After a commit it runs with a fresh scope and the idle database. A typed
failure or defect is logged at the captured unhandled log level. Later
actions still run. The report callback handles runtime or logging errors.

## Named SQLite memory connections

`Client.sqlite_shared_memory(name, deadline, stop)` opens a named memdb
connection with cooperative lock waits. On `SQLITE_BUSY` outside an
explicit transaction it retries preparation or resumes the same prepared
statement after a short reactor wait. The wait lasts up to five seconds
per SQLite call. Cancellation and earlier connection or statement
deadlines cut it short. A busy step inside a transaction returns the
SQLite error to the transaction owner. Raw transaction commands do
not retry. `Client.from_sqlite` keeps the supplied connection's native
busy timeout.

## SQLite service

[`SqliteClient.make`](../sqlite_service.derp) owns the filename and one
connection. `filename()` borrows the path and `config()` returns its options.
Use `sql()` for an ordinary client, including `with_transaction`. A writable
client uses an immediate transaction. A read-only client uses a deferred one.
The scoped `layer` and `layer_from` forms install the database service, pass
the client and its invalidation service to the body and close on return.

Use `client.raw(command)` for SQLite write metadata. The owned result contains
the untransformed `rows`, their `changed` count and the connection’s
`last_insert_rowid` sampled before the loan ends. SQLite retains the last
successful insert ID across reads. Dispose the result after use.

Linking another client's transaction service redirects queries only while
the service is pinned. A delayed request captured outside the transaction
keeps its original database identity. Each reservation gets a fresh context.
The physical loan covers cleanup too. Reentrant backup and extension loading
return `Invalid` immediately. Waiting for the same lexical borrower to return
would deadlock. A cleanup failure leaves the connection unavailable until
rollback and an idle driver state have been confirmed.

New writable clients request WAL unless `disable_wal` is set. Read-only
clients leave the journal mode alone. The default busy timeout is five
seconds. It is rounded to milliseconds and capped at 2,147,483,647.
WAL initialization retries both busy and locked results within that budget.
The statement cache retains up to 200 successful preparations for ten
minutes after preparation succeeds, including SQL without parameters. Hits
update recency without extending expiry. Zero capacity or zero TTL disables
caching. Query and result names have separate transforms.
Use `trace()` to obtain statement attributes for the SQLite client.

[Native checks](../../../tests/effect/sqlite_service.mjs) cover backup
page counts, copied data, failed destinations, and extension loading.
`load_extension` accepts a trusted local library and enables only the C API
around the driver operation. SQL `load_extension()` stays disabled.
The connection is exclusively borrowed during
both backup and extension loading. `migrate` returns the applied batch and
`migrate_layer` disposes it. Both accept the shared directory loader.
If history access or transaction setup fails before loading, both report
`SqliteMigrationError.Sql` with the original driver error. A loader or
migration failure retains its owned message, cause and cleanup details in
`SqliteMigrationError.Migration`.

## Transforming results

`Compiler.transform_rows` borrows the named result and fills a new
`SqlResult` through `push_row`. Each appended row must match the width of
the result. The callback runs before cardinality checks. A statement stream
presents one row per invocation. [Result comparisons](../../../tests/effect/sql_options.mjs)
cover empty batches, first-row selection and stream termination. Values,
raw results and clients with transforms disabled bypass the callback.

## Retaining one SQLite connection

Use `SqliteSession.new(move db)` with an idle `SqliteDb` when the identity
of the connection matters across requests, for example for an in-memory
database or temporary tables. `session.reserve(deadline, stop, |client| ...)`
hands one worker a client for the body. Bind `with Database = client` inside
it. Another borrower waits for that scope to finish and may time out or
cancel while waiting. The same deadline and token apply to SQL inside
the reservation. The permit covers SQL execution and cleanup. The
session keeps the physical handle while each lease gets a fresh context
identity and local statements. Close it with `(move session).close()`.

For a custom SQLite driver, `SqliteSession.from_connection(move driver)`
checks the dialect and requires an idle connection. Its `status()` must
reflect the actual transaction state. The session retries cleanup with
an unprepared `ROLLBACK` and verifies the state again before lending the
handle. A disconnected driver or one that still reports a transaction
cannot enter the next borrower. The [reservation comparison](../../../tests/effect/sql_reservation.mjs)
rejects two rollback commands in succession.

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
publication after a slow open. The lease inherits both limits, including
time already spent waiting. An admission failure is `CheckoutError.Wait`.
Interrupted SQL returns `CheckoutError.Sql(SqlError.Interrupted(...))`.
Lease cleanup runs before reuse even after cancellation. `shutdown` stops
admission, and the pool owner must call `dispose` after workers have joined.

## Interrupting statements

Bind the database and pass a monotonic deadline, a cancellation token, or
both. A worker can pass its runtime token. The same scope covers typed
queries, cursors, batches and resolver workers lent the connection through
`with_dispatch`.

```derp
with Database = client;
return client.with_execution::[()](Some(end), stop, || transaction(|| {
    let _ = try exec("UPDATE records SET revision = revision + 1", []);
    return Ok(());
}));
```

An expired scope rejects entry. Nested scopes replace the settings and
restore them on either exit. This includes an explicit override inside
a pool lease or SQLite reservation. Cursor options, resolver waits and
notification waits use the earlier of the two deadlines and observe both
cancellation sources. The client checks before starting or committing a
transaction and between rows. Transaction control, rollback and committed hooks run with
statement interruption masked. Propagate errors to roll back the scope.
Cancellation can race with a completed write. No operation is replayed.

`SqlError.Interrupted(reason, driver)` distinguishes `WaitError.Cancelled`
and `WaitError.Timeout`. The optional driver cause preserves SQLite code 9
or the PostgreSQL failure with SQLSTATE 57014. Unrelated failures, including
a server statement timeout, keep their driver error.

* SQLite checks every 1,000 virtual machine instructions and removes the
  progress handler before returning. A busy wait or blocking user function
  may still delay cancellation. SQLite can roll back a whole transaction
  on an interrupted write.
* PostgreSQL uses nonblocking libpq, including for named plans and cursor
  fetches. Cancellation dispatch and draining share a separate two-second
  cleanup deadline. Reuse after dispatch requires a cancellation response
  and a complete drain through the final result or pipeline sync. An uncertain
  session reports disconnected and requires reconnect or pool eviction.

See the [native interruption check](checks.md#statement-interruption).

## Transactions

A managed transaction checks the actual driver state before issuing a
statement, batch, cursor or savepoint and before accepting another hook.
For example, `INSERT OR ROLLBACK` in SQLite can end the transaction inside
a callback. Subsequent requests and new savepoints return
`SqlError.TransactionEnded` until that callback unwinds. The client drops
pending hooks and skips rollback of levels that SQLite already removed.
If the callback suppresses the conflict and reports success, the default
outer `COMMIT` reaches SQLite. It fails with code 1 and a diagnostic
containing `no transaction is active`. Custom controls skip that commit.
The client can start a fresh transaction once the outer level exits.
An aborted PostgreSQL transaction or a connection poisoned by failed
cleanup rejects requests with `SqlError.Aborted`.

`transaction` begins a transaction on the bound client. Nested calls use
savepoints, including calls from other libraries using the same binding.
SQLite uses `BEGIN IMMEDIATE`. A returned error rolls back the scope.
`Database.begin()` and `Database.finish(commit)` are the low-level pair.
Keep them balanced and leave transaction control to the library. Reconnect after
a failed rollback. A failed connection during commit can leave the outcome
unknown to the client.

Use `transaction_result::[A,X](body)` for a body returning `Result[A,X]`.
The client transfers the value to the caller only after commit or savepoint
release. If that step fails, the client disposes the value. Application
errors `X` must be copyable. Match the error to decide how to recover.

| `TransactionError[X]` | Outcome |
| --- | --- |
| `Control(sql)` | Starting or committing the level failed, including any failed commit recovery. |
| `Body(error)` | The body failed and the level unwound successfully. |
| `Rollback(error, cleanup)` | The body failed and rollback or subsequent release also failed. Retain both errors and retire the failed session. |

For a unit body returning `SqlError`, `transaction` and atomic batches
report simultaneous failures as `SqlError.RecoveryFailed`. This form
preserves native driver causes and represents other errors as `Aborted`.
Use `transaction_result` when you need the exact body error.
`error.failure().cause` exposes the same ordered reasons as the transaction
tracer. A rollback failure promotes both the original body failure and the
cleanup error to defects. A handler for recoverable errors cannot swallow
either one. Use `sql_failure(error)` to project a `TransactionError[SqlError]`
back to the compact SQL error after inspecting the full cause.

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
PostgreSQL. SQLite interruption uses the native progress callback.

`Database.after_commit(action, value)` accepts a
`fn(u64) can(Database, Alloc, Ffi, Block)` and a `u64`. Outside a transaction
it runs immediately. The outer commit runs retained functions in registration
order. A physical client restores the idle connection first, so each callback
can start a new transaction. It applies the `with_begin` and `with_transformer`
settings from registration and restores the surrounding settings after each
callback. An [on-demand provider](#on-demand-connections) releases the
transaction lease first. A rollback discards the functions registered in
that scope. A failed commit suppresses callbacks. They are process-local and
cannot roll back committed changes. For durable publication use an outbox
entry in the same transaction, as described in the
[queue package](../../persistence/README.md).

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

## PostgreSQL notifications

On a dedicated PostgreSQL session, issue `LISTEN` with a trusted channel
identifier, then call `Database.await_notify(channel, deadline, stop)`
outside a transaction. The wait honors both the session and call limits.
It consumes unrelated messages and returns `ReactiveError.Wait` on
cancellation or deadline expiry. Issue `UNLISTEN`
when the scope ends. For all channels and payloads, use `PgConn.next_notify`
on a raw session. Both paths check queued notifications before waiting on
the socket. Treat notifications as hints and read the authoritative row
after each wake.

## Nonblocking PostgreSQL

Use an already connected `postgres.PgConn` with `stream` or `pipeline` for
native nonblocking query I/O. Connection establishment itself is synchronous.
A pipeline takes a bounded slice of `PgCommand` and sends one synchronization
boundary. All commands are submitted before reads, so bound the total input size.
The [executable example](../../../tests/database/async.derp) exercises row decoding,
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
requires libpq 17 or newer. Run `bin/derp test --exact database:check` from the repository
root with PostgreSQL tools available. Native tests exercise the asynchronous
protocol. The synchronous SQL tests also run under Miri.
