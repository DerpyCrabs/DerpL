# PostgreSQL sessions

Use `PgConfig.with_connection(deadline, stop, body)` for a scoped connection.
The callback sees the caller’s original options in `PgConnection.config`.
Use `query` for text results, `pin` for an exclusive borrow, and `with_wire`
to share the session with scoped workers. The scope closes the socket and
joins its transport worker.

For an owned connection use `PgWire.open(config, deadline, stop)`. A pool can
call `resolve_wire()` once and use `PgResolved.open_wire(deadline, stop)` for
each new physical session. The earlier of the caller’s deadline and the
configured timeout applies. Dispose the linear resolved settings and each
wire separately. A wire is safe to share through an `Arc`.

The direct libpq entry points `PgConfig.open(stop)` and
`resolve().open_until(deadline, stop)` produce a `PgConn` for callers that
need to transfer ownership, for example to a dedicated listener. Direct
opens reject settings that require the wire worker.

## Startup

`PgResolved.open_wire_status(deadline, stop, inout status)` clears a
`SmallStr[5]` before opening. If the server rejects startup, it can return a
five-character SQLSTATE alongside the usual connection error. The transport
tracks the code across fragmented reads, including an ErrorResponse to
SSLRequest. For a valid SQLSTATE in an SSLRequest rejection,
`PgConnectError.TlsNegotiation` keeps the code and optional primary cause.
Only complete UTF-8 causes of at most 128 bytes are retained. The message
and span omit that untrusted text. Missing or malformed codes leave the
output empty. For a server
rejection during startup, `PgConnectError.Server` carries the SQLSTATE and
an optional trimmed constraint identifier of up to 63 UTF-8 bytes. Authentication
errors keep their separate classification. No server message enters a trace.
An unexpected command response during startup yields `PgConnectError.Protocol`.
The first ReadyForQuery ends startup tracking. Once SCRAM starts, the transport
requires the continuation, server proof and AuthenticationOk in sequence. libpq
verifies the proof.

`PgFailure` keeps the SQLSTATE, startup flag and optional constraint name
across release of the native result. `PgDiagnostic.failure.constraint`
exposes that same name alongside the bounded driver message.

`PgConfig` borrows UTF-8 inputs. Supply a URI as `PgSecret.new(bytes)` in
`url`, a literal password the same way in `password`, or both. Explicit
fields override parsed values. The supported URI keys are host, port, user,
password, dbname, application_name, options, sslmode, sslrootcert and
connect_timeout. libpq parses URI escapes and rejects unknown parameters.
Use a single TCP host or a Unix socket directory. The defaults are localhost,
port 5432, and five seconds. libpq determines the default user and database
when omitted. A zero URI timeout removes the local timeout. An explicit
zero millisecond deadline expires immediately.

The wire opens a connected duplex socket from the `stream` factory if given,
then considers a Unix socket `path`, then host and port. The factory takes
the deadline and cancellation token and transfers one fresh `OwnedFd` per
call. Its failure stops the open. It can also be called for a separate
cancellation request. The wire uses the path verbatim. Direct libpq and
schema dumps require standard absolute paths ending in `/.s.PGSQL.<port>`.

TLS is off by default. `PgTls.VerifyFull` and the URI modes require,
verify-ca and verify-full enforce certificate and host verification.
Set `root_cert` for a private CA or use the system trust store.

Only an explicit `ssl: Some(PgTls.RequireUnverified)` opts into the
Effect `rejectUnauthorized: false` policy. Startup and cancellation still
require TLS. The client skips chain and hostname checks, so it cannot
authenticate the server. An active intermediary could impersonate it.
This setting ignores `root_cert` and excludes libpq's default root and
client certificate files for direct connections and schema exports.
A URL alone cannot select this mode.

On the wire, a nonempty `server_name` overrides the DNS name or IP used for
verification. An empty override omits SNI and still verifies the original
host. IP addresses omit SNI. Startup and cancellation use the same identity.
The wire can negotiate TLS on any of its socket types. `PgTls.Prefer` and
the URI modes allow and prefer send SSLRequest first and continue in clear
text only on an explicit N. Certificate failures and invalid responses
close the connection. With required TLS an explicit N yields
`PgConnectError.TlsRefused`. The error's `message()` reports the refusal.
Direct libpq supports required TLS on TCP only.

`keep_alive_ms` enables keepalive on the primary TCP socket before TLS
negotiation. It leaves injected streams, Unix sockets and cancellation
sockets unchanged. The idle delay uses whole seconds. Durations below
one second or above the signed 32-bit seconds range fail.

`startup_parameters` is a slice of `PgSetting` records. Names accept letters,
digits, dots and underscores and are folded to lowercase. User, database,
replication and options are reserved. Client encoding is UTF8. Explicit
`application_name` overrides the named setting, the URI, and the default
`@effect/sql-pg` in that order. The wire inserts other settings as named
fields in the startup message and forwards `startup_options` as a separate
opaque field. Direct libpq connections and schema dumps use escaped `-c`
assignments following those options. Keep settings unique.
Do not put secrets in startup settings, application names or other metadata.

## Authentication and lifetime

`PgAuth.Negotiated` permits password authentication and passwordless startup.
Without a configured password the client requires passwordless startup.
`PgAuth.ScramSha256` and `PgAuth.Md5` require the specified method and an
explicit password. Use SCRAM for new deployments. Use verified TLS on TCP.
libpq handles authentication and cancellation keys. The wire uses one
joined Linux worker and a private abstract Unix socket with a peer PID check
to connect libpq to the negotiated transport. When a verified TLS server
offers both SCRAM-SHA-256-PLUS and SCRAM-SHA-256 the worker exposes the
latter to libpq. Channel binding is unavailable. A PLUS-only offer fails.
The live session keeps intermediate SCRAM states, cached derivation bytes
and cancellation keys private. See [the standalone helpers](auth.md) for
explicit transcript handling.

Borrowed inputs belong to the caller. The resolver clears its temporary
URI buffer and wipes the owned password on disposal. A `password_provider`
overrides the URI password and cannot be combined with a literal `password`.
Each physical open calls it once with the deadline and cancellation token.
At the earlier of the connection and caller deadlines the token wakes
a provider waiting on cancellation, even when it waits without a timeout.
The provider runs on the calling thread and must honor cancellation.
It returns an owned nonempty `StrBuf` on success.
The client wipes that buffer after use. Existing sessions keep their login.

Declare the provider with `can(Alloc,Ffi,Block,Clock,Tracer,ActiveSpan)`.
`PgWire.open_traced` starts a client span named `sql.connect` under the
current span. The attempt stays active while the provider runs. A provider
that calls `open_traced` inside its own span gets a child connection span.
The caller's context is restored on success and failure. Plain opens and
schema exports supply a local context and a null tracer.

For schema dumps, check `is_dumpable()` first. `dump_info()` excludes the
password and returns an empty slice for custom streams, nonstandard paths,
TLS over Unix sockets or an explicit server name. TCP options that permit
fallback (`Prefer`, `allow` or `prefer`) export as `sslmode=verify-full`.
The dump requires verified TLS even if the session used plaintext.
`with_current_password` resolves a fresh credential for a scoped callback.
`with_password` only exposes a stored literal. Never retain or log those
slices. `PgConnectError.message()` gives a sanitized description. libpq lacks a
structured code for some local auth
failures, so an unrecognized or localized diagnostic can surface as
`Connection`. DNS lookup and work within a libpq poll call cannot be
preempted by the reactor.

## Results and ownership

* `query_until` takes a `PgOperation` for a parameterized query, preparation
  or prepared execution. Its `PgResult` owns text rows and field metadata.
  `text` borrows the exact bytes, distinguishing SQL NULL, empty text and an
  invalid index. `column_index` finds the last matching label. `row_count`
  includes SELECT rows. `oid` preserves zero on INSERT.
* `query_values` requests binary results. Read `PgValues.value` by position
  or `named` by label, supplying a `PgRegistry` for decoding. Each non-null
  cell returns an independent `PgDecoded` owner. Dispose it after use.
  Decoding is lazy and a codec failure leaves the session synchronized.
* `query_parameters` accepts typed `PgParameter` values and a registry.
  OID zero sends text for PostgreSQL to infer. Other OIDs select binary
  encoders. `PgResult.decode` reads a binary cell using its column metadata.
  `PgValueError` distinguishes codec errors from `PgIoError`.
* To infer a session parameter, call `registry.infer_oid(value)` and bind
  `PgParameter { oid, value }` with the same borrowed `PgValue`. Native
  integers use int4 when they fit and int8 otherwise. BigInt always uses
  int8 and Float64 always uses float8. Dates use timestamptz. Text and
  SQL NULL keep OID zero. One-dimensional arrays use the registry’s array
  type for their common non-null element type. Untyped text and NULL
  arrays travel as quoted PostgreSQL literals. Mixed types, nested arrays
  and missing elements fail inference. Supply explicit types for JSON,
  ranges and other ambiguous values.
* `PgOperation.Prepare(name,sql,oids)` sends the parameter OIDs in order.
  An empty slice lets PostgreSQL infer every type. For typed execution,
  `PgBindings.encode` owns the SQL and encoded values. Prepare with its
  `signature()`, then call `execute` with the matching name or `None` for
  an unnamed query. Dispose the bindings after the last execution.
* `stream_values` holds an exclusive borrow and delivers one binary row per
  callback. A codec error stops delivery and drains the remaining rows.
* `batch_until` sends ordered unnamed commands through one pipeline sync.
  `collect_batch` also accepts an explicit result format.
  `stream` transfers the connection to a single-row `PgExchange`.
  Drain through `Done` and call `finish` to take the connection back.
  `cancel_until` sends a separate cancel request and retires the stream.
  When interrupted with work outstanding, a collected query or batch has
  10 ms to finish before the client sends a CancelRequest. If it drains
  in that interval the caller sees interruption and the session is reusable.
  After dispatch, reuse requires a fresh cancellation response and a complete
  drain within the two-second cleanup budget. An unconfirmed request retires
  the session.
* A deferred batch uses `std.core.effect.Computation`. Own the statements
  and parameter data in its state. In `evaluate`, build the borrowed
  `PgCommand` slice and call `PgBatchSession.execute_batch(commands, stop)`.
  Bind `with PgBatchSession = db` when running the computation, using
  the shared `PgWire` or the already pinned `PgConn`. Each run sees the
  current list and parameters. An empty list sends no messages. Dispose
  each returned deque and the computation independently.
* `pin` takes an exclusive lexical borrow. Reentrant borrows share the outer
  release boundary. An unfinished transaction started during the outer pin
  makes the session unusable. Dispose it promptly to release backend locks.
  An earlier transaction remains the caller's responsibility. A LISTEN
  command completed on the pin also retires the session unless `unlisten`
  verifies that no registrations remain outside a transaction. Use matched
  subscription calls on the borrowed connection.
* `PgListener.start` takes ownership of a dedicated idle session. `next`
  delivers channel, payload and sender PID. `finish` waits up to five seconds
  for UNLISTEN and returns the owner only on success. Use `dispose` to close
  outright. For manual subscriptions use matched `listen` and `unlisten`
  calls and dispatch `next_notify` by channel.

## Sharing and allocation limits

The SQL client manages prepared statements and pool checkout. On a
`PgWire`, `multiplex` defaults to false. Enabling it allows up to 128
unpinned operations in flight. Each has a separate Sync, so one query
error leaves the next operation runnable. Callers queued at admission
share a libpq flush up to that limit. The last queued caller, a full
pipeline or a pin waiting to drain it triggers the flush. The native
queue has no JavaScript microtask delay. A later arrival can start a
new write, and large frames or backpressure can split a flush across
writes. This path uses `PQsendPipelineSync` from libpq 17 or newer. `query_format` takes a command.
`operation_format` also accepts named preparation and prepared execution.
Use format 0 for text and 1 for binary. `batch_format(commands, format, stop)`
submits a group of unnamed commands with one Sync. The results are returned
in order only if the whole group succeeds. `pipeline_depth()` takes the
pipeline lock and returns the number of submitted cycles awaiting Sync,
counting each batch once. Call it outside exclusive callbacks.
`pipeline_pending()` counts callers waiting for admission, including
those queued behind a pin. It can be read inside a pin.

`pin` blocks new submissions while outstanding work drains. `with_session` provides the
same exclusive access without transaction cleanup for a pool that checks
session state itself. Use the borrowed `PgConn` inside either callback.
Re-entering the same wire there would wait on the caller’s lock.
`operation_cancellable` and `batch_format` check for cancellation before
submission. Once submitted, a multiplexed operation drains through its own Sync before
reporting cancellation. Exclusive queries send a backend CancelRequest
using the original endpoint and preserving verified TLS. `PgWire.closed()`
reports that the transport worker stopped forwarding, even while an idle
libpq handle still reports success. It never waits for a pipeline ticket.
An invalid or oversized backend frame closes the transport. Its
`terminal_error()` returns `PgErr.InvalidFrame` with a static `message()`.
Replace a failed wire by opening a new one.

`PgWire.close()` ends admission and wakes the transport while workers
still borrow the connection. A blocked notification take sees cancellation.
The call is terminal and idempotent. After borrowers finish, the owner
must still dispose the wire to join its worker and free the handle.

`PgWire.listen(channel,deadline,stop,body)` lends a `PgListenerPin` to
the callback and its joined workers. Use the pin for `query`, `stream_values`
and `take`. Each operation holds the wire exclusively. `close()` wakes pending
consumers, waits for an active query, then allows five seconds for
UNLISTEN. A clean pin still accepts queries after the listener closes.
The callback boundary closes the listener and releases the pin.

An explicit `release()` rejects queued and new queries and streams.
It waits for an active UNLISTEN and takes over pending cleanup before
handoff so the next owner inherits no registration. Closing the wire
itself removes the registration by disconnecting. Releasing a live
subscription without starting cleanup, releasing during an active query
or stream, or failing cleanup retires the wire.
Release reports an error in those cases. A retired wire cannot be reused.

### Deferred pin operations

Use `wire.pin` for a lexical borrow. If work outlives the call that schedules it,
`wire.reserve_pin` lends a copyable `PgPinKey`. Submit each operation through
`wire.use_pin(key, body)` on the same wire. The callback receives the exclusive
connection. Calling an ordinary wire operation from inside the reservation
would wait for its own admission slot.

The reservation revokes its key when its body returns. A late or foreign
key fails with `PgIoError.Protocol` before entering the callback.
`wire.interrupt_pin(key)` ignores those keys. Release waits for admitted work
and cancellation dispatch before handing the wire on. The key owns no
connection or worker. See [the next-owner tests](../session_query_tests.derp).

A wire-level maximum message size applies from startup onward. The worker
validates each five-byte header before sending it to libpq and relays the
body in bounded chunks. `max_message_size` defaults to 16 MiB and counts
the four length bytes and payload, excluding the message tag. A violation
closes the session. A result containing many small rows can still be large.
Direct libpq opens have no worker and reject an explicit wire limit.

Run `node tests/effect/pg_connection.mjs` from the repository root with the
installed Effect 4.2.1 packages, libpq, PostgreSQL tools and OpenSSL. The
test uses a private cluster and generated credentials. It compares the
installed JavaScript and TypeScript connection implementations with native
DerpL because the Miri libpq adapter lacks the connection polling API.


Run `node tests/effect/pg_sessions.mjs` for the pinned connection and
startup scenarios. The optional argument `peer`, `queries` or `pool`
selects the scripted wire, native session or SQL pool fixtures. Each run
starts and removes a private Unix-socket PostgreSQL cluster.
