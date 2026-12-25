# Reference checks

Run `bin/derp miri --test libs/sql --filter sql_upstream_` for the focused
Effect 4.2.1 statement, schema and error cases. These use SQLite in memory,
offline PostgreSQL compilation and a controlled clock for connection waits.
The [case ledger](../../../tests/effect/upstream/sql-statements.json) links
each upstream declaration to its assertions. The checks compare constructor
identities and verify that each error retains its original reason node.
JSON rows contain only own properties, so these projection tests cannot
exercise inherited JavaScript keys.

The [migration loader ledger](../../../tests/effect/upstream/migrator.json)
covers the root `effect/test/Migrator.test.ts` suite. Run its standalone
fixture from the checkout root with Node 22.13+ on `PATH`. Only the
file URL test invokes Node to import the JavaScript fixture.

```sh
bin/derp miri --test libs/sql/tests/upstream_migrator.derp -I libs/sql -I libs/sqlite -I libs/postgres -lsqlite3 -lpq
```

The [SQLite ledger](../../../tests/effect/upstream/sqlite.json) maps the
SQLite Node declarations to standalone tests. Run a file from the project
root, for example

```sh
bin/derp miri --test libs/sql/tests/sqlite_upstream_client.derp -I libs/sql -I libs/sqlite -I libs/postgres -lsqlite3 -lpq
```

Use the same command with the other `sqlite_upstream_*.derp` files.
Add `-I libs/persistence` for `persistence`, `persistence_kv` and `queue`.
Replace `miri --test` with `test` for `native` and `cleanup`. These use
SQLite backup, extension loading, concurrent WAL initialization and an
authorizer callback. The key-value suite runs with default and custom tables.
Its upstream file invokes shared tests and declares no new cases.

The isolation fixture submits each outside request once, before the inner
batch finishes. The persistence fixture inspects the bound key array for
both table layouts. The [queue fixture](../tests/sqlite_upstream_queue.derp)
backdates a held lock twice from a second connection. It checks live
renewals and counts refresh waits across two idle virtual days. The first
update returns eight seconds late, leaving 22 seconds until the next
update. Run `node tests/effect/sqlite_queue_refresh.mjs` to check the same
30- and 60-second boundaries with Effect 4.2.1 and its SQLite Node client.

With the [Effect reference packages](../../../EFFECT_PARITY.md) installed and
Node 22.13+ with `node:sqlite`, run
`node tests/effect/sql.mjs target/effect-reference/node_modules`. The reference
client runs against SQLite. The sanitized DerpL suite consumes the reference
resolver results and commit log and checks the corresponding schema,
savepoint, batch and migration scenarios. Set `DERP_TEST_PG` to a test
connection string for PostgreSQL.

Run `node tests/effect/sql_active.mjs target/effect-reference/node_modules --miri`
for transaction identity, nested driver rollback, deferred foreign keys,
callback settings and a failed savepoint rollback. With `DERP_TEST_PG` set,
both SQLite and PostgreSQL must match the Effect trace for row values and
commit hooks. The PostgreSQL case checks the unique violation and the
missing savepoint (SQLSTATE `3B001`) using session-local tables. Run
`node tests/effect/sql_migrator.mjs target/effect-reference/node_modules --miri`
for module keys, pending imports, history write order, conflicts and schema
exports inside and outside an enclosing transaction. The deliberate rejected
dump produces an informational log from Effect.

Run `node tests/effect/sql_schema.mjs target/effect-reference/node_modules`
for the focused codec, resolver, schema path and transaction partition
comparison. It runs `schema_resolver` under ASan. For the interpreter use
`bin/derp miri --test libs/sql --filter schema_resolver`. Both exercise
PostgreSQL when `DERP_TEST_PG` is set.

Run `node tests/effect/sql_dispatch.mjs target/effect-reference/node_modules`
for the concurrent `sql_dispatch` comparison. It checks client and savepoint
routing, duplicate keys, missing and invalid inputs, cancellation, commit
hooks and rollback. Set `DERP_TEST_PG`
to exercise two PostgreSQL sessions as well.

Run `node libs/sql/tests/bindings.mjs target/effect-reference/node_modules`
to compare independent transaction bindings on two SQLite connections with
Effect 4.2.1 and Miri. Both windows must start before either can finish.
The test submits equal ordered payloads with different encoding services,
rolls back one transaction, replays its saved requests and checks the
other transaction can still resolve and commit. Run
`node libs/sql/tests/pg_bindings.mjs target/effect-reference/node_modules`
to compare ordered requests on disposable PostgreSQL. Miri sends prepared
statements asynchronously through libpq. Both drivers use the regular
cached insert and typed row collection paths. An expired binding retains its dialect and identity.
An encoder or decoder that accesses SQL reports the ended transaction
through its schema error. Execution reports `TransactionEnded` directly.
An unregistered context fails before encoding with `WrongTransaction`.

Run `node tests/effect/sql_cursor.mjs target/effect-reference/node_modules`
on Node with `node:sqlite` and `StatementSync.setReturnArrays` to compare
the prepared and unprepared paths, positional rows, early stream termination,
mapped identifiers and the no-transform mode. The `statement_cursor` test
also forces a failure on the next page, checks cleanup in a savepoint and
queries PostgreSQL's prepared statement and cursor views on a live server.
Use `bin/derp miri --test libs/sql --filter statement_cursor` for the
interpreter.

Run `node tests/effect/sql_services.mjs target/effect-reference/node_modules`
to compare query spans, scoped transformers, batch rejection and caller
services in a concurrent resolver transaction. This uses SQLite and Miri.

Run `node tests/effect/sql_callbacks.mjs target/effect-reference/node_modules`
to compare service-aware callback execution against Effect 4.2.1. The
focused Miri test checks cardinality, per-caller encoding, a rejected first
caller, duplicate keys, ordered length errors, writes, replaying a stream
after changing the database, and default and custom reactive queues.

## Connection acquisition and owned rows

Run `node tests/effect/sql_driver.mjs target/effect-reference/node_modules`
for application connections, command preparation, optional savepoint release,
typed callbacks and failed commit recovery. The same comparison runs a
migration loader on SQLite, rolls back a failed discovery write, retries and
checks the export after release. Effect logs the intentional callback defect
and export failure. The script runs only `sql_driver_contract` under Miri.

Run `node tests/effect/sql_acquisition.mjs target/effect-reference/node_modules`
to compare a rejected checkout, statement borrowing, reservation, nested
rollback, cursor termination, batch acquisition, typed custom dispatch and
SQLite values across six result methods. Raw rows are read after close.
Run `node tests/effect/sql_loans.mjs target/effect-reference/node_modules`
for a one-connection pool, nested commit hooks, rolled-back callbacks and
queries issued after a failed release. Both scripts run focused Miri tests.

## Runtime statements

Run `node tests/effect/sql_runtime.mjs target/effect-reference/node_modules`.
The focused Miri comparison uses Effect 4.2.1 and Node SQLite. It checks
runtime templates, all eight segment kinds, literal boundaries, sliced
records, joins and CSV prefixes. It compares PostgreSQL empty-array rewrites
across literal boundaries, repeated compilation, fresh binds, record cells,
SQL and bind order on five dialects, and the results and trace methods of
seven SQLite execution modes.

Run `node tests/effect/sql_values.mjs target/effect-reference/node_modules --miri`
for runtime type IDs, nested error encodings, escaped paths, segment tags
and bind positions after slicing. This comparison also executes a subtraction
on SQLite with literal and generated markers in reverse order.

## Statement dialects

Run `node tests/effect/sql_dialects.mjs target/effect-reference/node_modules`.
The focused Miri check compares complete SQL and ordered binds for the five
Effect dialects, including anonymous SQLite markers, fallback branches,
escaped names, sparse records, SQL Server OUTPUT and nested plans with
transforms disabled. It uses Effect's SQLite compiler and configures the
other targets with `Statement.makeCompiler`. Only SQLite executes SQL in
this check.

## SQL diagnostics

Add the two driver packages to the existing Effect 4.2.1 reference installation.

```sh
npm install --prefix target/effect-reference --ignore-scripts --legacy-peer-deps --save-exact \
  @effect/sql-sqlite-node@4.2.1 @effect/sql-pg@4.2.1
node tests/effect/sql_diagnostic.mjs target/effect-reference/node_modules --miri
```

This runs only `sql_diagnostic`. It compares the eleven reason classes,
metadata, guards, codecs and driver classifiers. The SQLite check uses
`SqliteClient` with an in-memory database. To compare live PostgreSQL
errors with `PgConnection`, use the test setup from
[the database suite](../../../tests/database/database_check_tests.derp) with `DERP_TEST_PG=dbname=postgres`,
`PGHOST` set to the absolute test socket directory, `PGUSER` and `PGPORT`.
Other `DERP_TEST_PG` connection strings exercise only the DerpL live PostgreSQL path.

`node tests/effect/sql_state.mjs target/effect-reference/node_modules` compares
native retry decisions with reference reason classes. Set `DERP_TEST_PG` for
the live serialization conflict, lock wait, timeout and cancellation checks.
The native `tests/database/async.derp` scenario forces a two-session deadlock.

## SQL traces

Run `node tests/effect/sql_trace.mjs target/effect-reference/node_modules --miri`
for statement names, propagation, query text and explicit redaction.
Run `node tests/effect/sql_transaction_services.mjs target/effect-reference/node_modules`
for transaction parents, savepoints and commit recovery under Miri.

Run `node libs/sql/tests/pg_trace.mjs target/effect-reference/node_modules`
for a private Unix-socket cluster with Effect and sql-pg 4.2.1. The native
test uses libpq connection setup and cancellation. It compares typed
and text queries, a division error, interrupted sleep, rollback and
session reuse with propagation off and on. It also checks startup rejection
with SQLSTATE `3D000`, an idle prewarmed connection and a successful retry
whose checkout links to the second attempt. PostgreSQL utilities must
be installed in `target/pg/usr/bin` or available on `PATH`.

## Statement interruption

Run `node tests/effect/sql_interrupt.mjs target/effect-reference/node_modules`.
Effect interrupts a suspended driver effect inside a savepoint. The native
sanitized test interrupts real SQLite VM work and, with `DERP_TEST_PG` set,
PostgreSQL sleeps. It checks rollback, hook isolation, prepared plan reuse,
typed batches, cursor cleanup and execution on a resolver worker. This check
uses native SQLite callbacks and libpq 17+ cancellation.

Run `node tests/effect/sql_scope_interrupt.mjs target/effect-reference/node_modules`
to compare interrupted acquisition, rollback, stream release, shared
resolver work and connection reuse. Set `DERP_TEST_PG` to exercise live
PostgreSQL cursor and resolver cancellation. The native test also checks
that the session deadline applies during collection. The last departure
interrupts a contended session wait. The dispatched query runs after both
observers have left, while the resolver scope remains open.
The interpreter supports SQLite VM progress callbacks. Use
`bin/derp miri --test libs/sqlite --filter scoped_sqlite_progress` for
interruption and reuse or `bin/derp miri --test libs/sql --filter repository_write_cancel`
for queued work. Use native execution for concurrent driver interruption
and libpq cancellation.
