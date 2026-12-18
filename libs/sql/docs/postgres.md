# PostgreSQL clients and pools

Use `PgClient.make` to acquire sessions on demand. A client owns its pool,
configuration and transaction state. Bind `client.sql()` to `Database` once
for the work that should share a transaction.

```derp
import postgres.{PgConfig};
import sql.{PgClient,PgPoolConfig,PgClientConfig,Database,SqlError,find_one};

struct Count { pub n: i64 }

fn read_count(options: PgConfig) -> Result[Count,SqlError] can(Alloc,Block,Ffi) {
    let settings = PgPoolConfig { client: PgClientConfig { ..default },max_connections: 4,..default };
    let client = try PgClient.make(options,settings);
    defer (move client).dispose();
    with Database = client.sql();
    return Ok((try find_one::[Count]("SELECT count(*) AS n FROM events",[])) ?? return Err(SqlError.NoRows));
}
```

`PgConfig` borrows the endpoint, startup options and credentials during
construction. Explicit options override URL fields. Use `PgSecret.new` for
a URL or password. Supply a socket directory as `host` or a complete Unix
socket filename as `path`. A `stream` factory receives the deadline and
cancellation token and transfers a connected `OwnedFd` to `PgWire`.
The transport handles startup, authentication and TLS. Use `PgTls.VerifyFull`
with a trusted root to require verified TLS. `PgTls.Prefer` permits a
plaintext session when the server declines TLS. `PgTls.Disabled` skips TLS.
The default `max_message_size` is 16 MiB. The transport checks backend
frame headers before forwarding to libpq and closes an oversized stream.

For `PgClient.make` and `make_client`, `PgConfig.root_cert` accepts a file
path or an inline PEM bundle starting with `-----BEGIN CERTIFICATE-----`.
Inline PEM selects `VerifyFull` even when the URL specifies optional TLS.
An explicit `PgTls.Prefer` keeps the refusal fallback. Combining inline PEM
with explicit `PgTls.Disabled` returns `SqlError.Invalid`. The client copies
the bytes into a sealed Linux memory file and keeps it open for later dials
through `/proc/self/fd`. Standalone `PgPool.make` and lower-level connections
still take a root path or `system`.

Use a `password_provider` to resolve a fresh password for each new
connection and again for the schema export. `with_config` lends the
resolved options. `config()` and `pool_config()` give the client and
pool policies.

`PgClient.make_client` opens one session immediately. Its statistics show
one used connection and no idle connections. Set `acquire_for_stream` to
open a separate session for each independent stream or listener. This
lets the same single client issue a query while the listener is open.

`layer` builds and closes a client around a named function receiving
`PgClient` and `Reactivity` with `Database` installed. `layer_config` takes
a policy loader. `layer_from` takes a client constructor. An `on_acquire`
hook receives the acquisition purpose and a service context. It may return
a cleanup function. The hook runs once per checkout, including a transaction
with many statements. Set `PgClientConfig.services` for construction-time
bindings. `client.with_services(values, body)` overlays request bindings for
the duration of the callback and restores them on exit, including failure.
The context holds up to four `ServiceName` keys with `SmallStr[128]` values.
Exceeding that capacity returns `SqlError.Parameters` before checkout.

The hook can use `Clock`, `Tracer` and `ActiveSpan`. A traced batch and an
ordinary statement both use the caller as the hook parent by default.
Enabling propagation makes the statement the parent and adds the wait
attribute to that span. A traced transaction uses its transaction span.

## Statements

Use `client.sql().statement` to compile with the client's PostgreSQL
dialect. `pg_compiler` also works offline. `PgClient.json(text)` validates
and binds JSON as a text parameter with a `::jsonb` cast. With
`transform_json` enabled, query name transforms apply recursively to JSON
keys. Plain compilation preserves the original names. Prepare is enabled
by default with 100 named statements per session. A zero capacity or
`prepare: false` disables the cache. Each key includes SQL, result format
and the ordered parameter OIDs. `query_parameters` preserves zero for
inferred types and the declared OID for typed nulls. Binding an integer
and a bigint to the same SQL creates two plans. Concurrent requests retain
the statement name through execution. Eviction skips busy statements
and a miss runs unnamed if all
entries are busy. Names include the physical session and generation.
A missing name (`26000`) is removed immediately. An obsolete plan
(`0A000`) is deallocated after its last user leaves. Outside a transaction
the idle session retries once without preparing. Inside a transaction
the caller receives the original error.

`query_text_values(command,deadline,stop)` follows the active transaction.
It skips result name transforms and type overrides. Dispose the returned
`PgResult` after reading its labels, OIDs, positional cells, command,
row count and insert OID. Duplicate labels retain their positions. NULL
and empty strings are distinct. A cursor visitor cannot issue another
query on its pinned socket.

The SQL driver uses text results by default. Supply a `types` function
to configure a `PgRegistry` once per physical session. Ordinary queries
and cursor fetches then request binary results and decode each cell by
OID. The SQL row interface represents scalar `PgParam` values and NULL.
For composite values, decode the result directly with `PgRegistry`.
Inputs retain the common `PgCommand` parameter encoding. For typed binary
parameters use `client.query_parameters(sql,params,types,deadline,stop)`.
It follows the active transaction and takes exclusive access to the wire.
An unnamed retry reuses the encoded values and signature. Decode the owned
binary `PgResult` with the same registry and dispose it after reading.
A batch sends one Sync.

For a `TIMESTAMPTZ` model field, import `sql.pg_client.{PgTimestamptz}`.
In the `ModelSchema` insert or update encoder, use `PgTimestamptz.encode(date)`
to build a `PgTimestamptz` field for the repository. It binds a UTC string
with three fractional digits and a trailing `Z`. The encoder accepts valid
`std.core.datetime.DateTime` values in years 1 through 9999. Enable binary
results with `PgClientConfig.types`, declare the storage row field as `i64`,
and call `PgTimestamptz.decode(ms)` in the model decoder. The registry returns
Unix milliseconds independently of the session time zone. The decoder
handles negative fractions and checks the ±8.64e15 millisecond Date range.
See the [repository round trip](../tests/pg_verified.derp).

Provide `Clock`, `Tracer` and `ActiveSpan` for `query_text_values`. Its
client span records `executeTextValues` and omits the connection wait
attribute. For typed statements, install a `SqlFiber` with `client.trace()`
as shown in [statement tracing](diagnostics.md#statement-tracing). Pass
that trace to `client.sql().transaction_traced` for transaction and
control spans.

Both paths use the resolved database, server address and port and
`db.system.name=postgresql`. Client `span_attributes` override defaults
and can add custom fields. Set `PgClientConfig.span_name` for a custom
statement name. Bound values stay out of query text. Use
`query_text: false` to suppress the default SQL text for sensitive literals.

`span_propagation` defaults to false. Set `PgClientConfig.connect_tracer`
to `Some(runtime.tracer())` to trace the pool's physical opens. The shared
recorder can run on a maintenance worker after the statement returns.
The pool starts a root `sql.connect` client span for prewarming, retries
and replacement unless all pending borrowers have tracing disabled.
The pool counts a borrower through expiry checks and stops counting before
the callback. A traced waiter keeps the replacement visible. Untraced
callbacks leave background refills visible. Raw `get`, `use` and `reserve`
request tracing. Raw `checkout(exclusive, traced, deadline, stop, body)`
lets a caller supply both settings. A rejected startup records `error.type` and the server's
five-character SQLSTATE when available. Interruptions retain interrupted
status. No server error text enters the span. Explicit socket paths and
custom transports omit the server address and port.

The password provider runs inside the attempt with `Clock`, `Tracer` and
`ActiveSpan` available. A provider can install its own tracer even when
pool tracing is disabled. A nested `PgWire.open_traced` inherits the
provider's current span. Only the pool starts a fresh root for each retry.

With propagation and timing enabled, the first borrower that waited for
the open records a child `db.connect` linked to the successful attempt.
The child covers the overlap with checkout. Its
`db.client.connection.connect_time_ms` attribute covers the full attempt.
Reusing a session or borrowing one warmed before checkout adds no child.
`PgPoolConfig.clock` can supply a `PgPoolClock` for age checks and span
timestamps across workers. Use the same clock for statement spans. Socket
and checkout deadlines stay on the system monotonic clock.
Without a shared recorder the statement's local tracer can report only a
successful synchronous open at handoff. Its measured interval can include
retries and session setup. See the [native example](../tests/pg_trace.derp).

## Loans and notifications

Use `PgPool.make` for raw session access. Both `get` and `use` lend a
`PgLease` inside a callback. Call `lease.query` for a text result or
`lease.with_connection` to pin the socket for a scoped `PgConn` callback.
Never wait on the same socket inside that callback. Use `reserve` to drain
shared loans and exclude new ones for the whole callback. Transactions
and listeners use exclusive reservations. Call `pool.invalidate(lease.id)`
to retire a generation. Failed callbacks release their loans. The pool
checks transaction status on exclusive release and retires dirty sessions.

A lease can be shared with workers joined inside the callback.
`lease.interrupt()` sends a separate CancelRequest on exclusive loans.
It leaves a shared pipeline alone. A fresh `57014` confirms cancellation
and permits reuse. Without that confirmation the completed operation
keeps its result, the reservation rejects further commands and the
pool charges the slot until the transport worker has joined.
A fatal listener error retains its SQLSTATE for the next command.
Startup and query failures keep their SQLSTATE and optional constraint
identifier in `PgErr.QueryFailed`. Use `error.diagnostic()` after the loan
ends to inspect the operation and normalized unique constraint name.
An oversized frame fails the active query
with `PgErr.InvalidFrame` and retires the session.

The default pool opens up to ten sessions, with a minimum of zero and a
60-second idle timeout. Capacity is bounded by 64. The pool maintains the
minimum and expires idle sessions in the background. Disposing the pool
cancels and joins its worker before releasing the sessions.
`connection_ttl_ms` checks age after the first checkout. The acquisition
deadline covers connection attempts, retry delays and waiting for
exclusive use. Reaching `acquire_timeout_ms` yields `SqlError.AcquireTimeout`
with operation `acquireConnection`. Expiring `connect_timeout_ms` during
an open yields `SqlError.ConnectTimeout` with operation `connect`. Both are
retryable connection failures. Earlier caller deadlines remain
`SqlError.Interrupted`. The pool consults the retry schedule only for
retryable open failures. It returns a delay in milliseconds or `None` to
stop. A query failure never replays the callback.

Set `PgConfig.multiplex` to admit several shared loans per session.
`PgClientConfig.multiplex_concurrency` defaults to 32. Independent commands
can share the wire pipeline, with separate synchronization per request.
The transport admits up to 128 outstanding cycles. Pinned operations and
queries with explicit deadlines take exclusive access to the socket.
A cancellation token alone allows shared queries and batches to use the
pipeline. Cancellation while waiting for the statement cache is checked
before allocating a name. Once submitted, a shared operation waits for its
own Sync before reporting cancellation. Use a deadline for bounded waits.
On exclusive sessions a collected operation gets 10 ms to drain before
a backend CancelRequest is sent.

`client.listen` reserves a session around a callback. `listener.take`
waits for one matching notification and returns an owned channel,
payload and backend PID. Cleanup attempts UNLISTEN on success or error
and retires the session if cleanup fails. The five-second cleanup budget
starts when UNLISTEN acquires the wire. `notify` takes its own loan,
so allow a second session for sending while listening. Channel names
are limited to 63 UTF-8 bytes.

## Migrations and checks

Use `PgMigrator.from_file_system` with a directory and module resolver.
`PgMigrator.run` applies pending [migrations](migrations.md) and returns
the batch. `layer` disposes it after applying the same work. Setting
`schema_directory` requests a post-commit `_schema.sql` containing schema
DDL and column inserts for the history table. This requires `pg_dump`
on PATH. The exporter passes a temporary mode-0600 password file in a
clean environment and removes it on exit. The resolved endpoint must
be accessible to libpq through `pg_dump`. A custom stream, nonstandard
socket name, TLS over a Unix socket or an overridden server name prevents
export. TCP sessions using optional TLS export with `sslmode=verify-full`,
so a plaintext-only endpoint cannot serve such a dump.
The explicit `PgConfig.ssl = Some(PgTls.RequireUnverified)` option matches
Effect's `ssl: { rejectUnauthorized: false }`. Both the schema and migration
history commands use `sslmode=require` with no root file. This requires
encryption but leaves the server unauthenticated. A URI containing
`sslmode=require` alone still selects verified TLS.

For an inline CA in a verified mode, the exporter gives both processes the same mode-0600
`sslrootcert` inside a private temporary directory. It points `sslcert` and
`sslkey` at absent files there to prevent implicit client credentials.
The directory and root file are removed after success or failure.
Check `PgResolved.is_dumpable()` before requesting it. A dump error is
logged and retained in `schema_error` after successful migration.

Run `node libs/sql/tests/pg_verified.mjs target/effect-reference/node_modules`
to compare typed dates and both dump verification policies with Effect 4.2.1. This test
uses OpenSSL, a temporary loopback-only PostgreSQL cluster with SCRAM
over TLS, a private Unix socket, and real `pg_dump` processes. It checks
hostname and CA failures, cleanup and preservation of the prior schema.

Run `node tests/effect/pg_client.mjs target/effect-reference/node_modules`.
The [comparison](../../../tests/effect/pg_client.mjs) starts a temporary
PostgreSQL cluster with TCP disabled and runs the
[focused native test](../tests/pg_services.derp). It needs `initdb` and
`pg_ctl` in `target/pg/usr/bin` or on PATH, plus `pg_dump` on PATH. The
Miri libpq bridge lacks the startup and column OID calls used here.
For applications, follow the [SQL package setup](../README.md). The
`postgres` manifest supplies libpq and OpenSSL for `PgWire`.
