# Diagnostics and tracing

## Error classification

`SqlError.message()` returns an owned diagnostic. `SqlError.reason()` keeps
the native error available on the original value. `SqlReason.sqlite(code)`
classifies integer SQLite codes using the primary byte and recognizes
extended code 2067 as a unique violation. `Client.sqlite` and `Client.memory`
open with extended result codes enabled. A connection supplied by
`Client.from_sqlite` keeps its own flags. Primary code 19 and extended
primary-key code 1555 are both classified as constraint failures.

## Capturing driver failures

Use `error.diagnostic()` on a returned `SqlError` to inspect PostgreSQL
metadata after the connection has been released. Startup and query errors
retain the SQLSTATE and a bounded constraint identifier. For SQLSTATE
`23505`, the diagnostic trims whitespace and uses `unknown` for a missing
or blank name. The diagnostic also identifies pool and connection timeouts.
An SSLRequest rejection with a valid SQLSTATE preserves up to 128 bytes of
untrusted proxy text as a separate cause. Keep that text out of logs.

Bind the client with `with Database = client`. Use `diagnose` around an
operation or transaction when you need the driver text and phase.

```derp
let result = client.diagnose::[i64](|| exec("INSERT INTO names VALUES($1)", params));
```

A successful call returns the original value. On failure, the copyable
`SqlDiagnostic` retains `error` and optional `cause`, `constraint` and
`operation`. The cause is the primary driver text. Use `description()` for
the phase message, falling back to the reason tag. A local error returned
by a row visitor has no driver phase. The original `SqlError` remains
available for matching driver codes and handling interruption.

| Driver | `operation` | `name()` | Diagnostic `description()` |
| --- | --- | --- | --- |
| SQLite compilation | `SqlOperation.Prepare` | prepare | Failed to prepare statement |
| SQLite binding, stepping and transaction control | `SqlOperation.Execute` | execute | Failed to execute statement |
| PostgreSQL startup error | `SqlOperation.Connect` | connect | PgConnection: Failed to connect |
| PostgreSQL TLS negotiation error | `SqlOperation.Connect` | connect | PgConnection: Failed to negotiate TLS |
| PostgreSQL connection timeout | `SqlOperation.Connect` | connect | PgConnection: Connection timed out |
| PostgreSQL checkout timeout | `SqlOperation.AcquireConnection` | acquireConnection | PgPool: Timed out waiting for a pooled connection |
| PostgreSQL query error | `SqlOperation.Query` | query | PgConnection: Query failed |

SQLite captures text at the failing call before reset, finalization or
rollback can replace it. This includes a deferred constraint failure at
commit. PostgreSQL copies fields before freeing the result. A successful
rollback or an aborted pipeline tail leaves the original failure available.
Each nested scope has its own snapshot. The last captured driver failure
on that client supplies details if its error matches the returned value.
For `RecoveryFailed` the snapshot matches the cleanup cause. For
`Interrupted` it matches the optional driver cause. The diagnostic keeps
the full returned error in either case.
Matching uses value equality. Two failures with identical native codes can
be indistinguishable. Driver text and constraint names over 256 bytes are
omitted. PostgreSQL identifiers are limited to 63 bytes.

`diagnostic.fault(None,None)` returns an owned `SqlFault[SqlDiagnostic]`.
Supply `Some(operation)` or `Some(message)` to override a captured field.
The wire cause includes the Error name and primary driver message. A missing
unique constraint becomes `unknown`. Server text can contain sensitive data.

## Typed failures

`SqlFault::[D].new(move defect,info)` takes ownership of an application
value and copies the metadata in `SqlReasonInfo`. Unique violations require
a constraint. Failure to construct the fault releases the supplied owner.
`cause()` lends the metadata. `with_defect` lends the original value and
`into_defect()` transfers it to the caller. Dispose an unconsumed fault.

`to_json()` returns the wrapped error. `reason_json()` returns the bare
reason. Each returns a new owned buffer. A host error keeps its supplied
stack locally and exports its name, message and nested cause. For custom
types use `encode_with(wrapped,callback)` to write the defect. Supply
consistent identities to `SqlDefect.error` for repeated objects. A repeated
identity emits `[Circular]` and returns false to end the chain.
`SqlDetail.Omitted` distinguishes a missing field from `Undefined` decoded
from JSON null and `Text("")` supplied explicitly.

## Working with Effect data

`SqlReport.from_json(doc,node)` returns the structured reason inside a
`SqlError`. `from_reason` accepts a bare reason. Both require a known tag,
a JSON cause and a string constraint for `UniqueViolation`. The JSON codec
accepts omitted or null operation and message fields. `description()` uses
a nonempty message or the reason tag. `retryable()` delegates to the reason.
The report borrows the document. Its `cause` is the original defect node.
`reason_node()` identifies the reason object in that same document. Raw
driver classifications have no reason node and return `None`.
Pass the same document to `to_json(doc)` for the wrapper or
`reason_json(doc)` for the bare reason. An omitted message becomes the
empty string on a decoded reason. An omitted operation stays absent.
Explicit nulls survive encoding.

Use `SqlFailure.from_json` or `SqlFailure.from_reason_json` to keep the
validated error after releasing the input buffer. To wrap a reason from
an existing document, pass `SqlFailure.from_reason(move doc,node)`.
The failure owns the document and preserves the original node on every
call to `cause()`. The owner exposes
`description()`, `retryable()`, `cause()`, `to_json()` and `reason_json()`.
`with_cause` lends the document and its validated report together. Dispose
the failure after the last inspection.

A decoded defect with a string message represents an Error. Use
`SqlCause.from_json(doc,report.cause)` to read its name, message, optional
stack and nested cause. Encoding retains the name, message and nested cause.
Stacks and extra fields remain available for local inspection. Ordinary
records and arrays pass through intact. The direct driver classifiers below
retain the original defect even when it contains a string message.
[The comparison](../tests/sql_values.derp) exercises all eleven reason types.

`SqlFault` and `SqlFailure` carry `SqlTypeId.Error`. Their borrowed reasons
carry `SqlTypeId.Reason`. The native `SqlError.type_id()` returns an
`Option[SqlTypeId]` because the error channel also carries schema and
cardinality failures. `ResultLength`, `NoRows`, `Encode`, `Decode` and
`SchemaError` return `None`. Other variants return `Some(SqlTypeId.Error)`.

`SqlReport.is_sql_error` and `is_sql_error_reason` check for the corresponding
Effect brand key on a JSON object. The value of the key is immaterial.
`SqlTypeId.present` accepts additional keys supplied by a bridge for
prototype or symbol properties. `from_key` distinguishes symbol registry
keys from string properties. Encoded schema values normally omit both brands. Use the schema decoders
above to validate untrusted input.

`SqlReport.classify_sqlite(doc,node)` accepts symbolic and numeric codes or
a numeric `errno`. Exact unique code 2067 in either numeric field takes
priority. Recognized symbolic families precede numeric primary-byte lookup.
An explicit constraint takes priority over the suffix of
`UNIQUE constraint failed:` in the driver message. Names use ECMAScript
whitespace trimming. Empty or invalid names become `unknown`.

`SqlReport.classify_postgres(doc,node)` reads PostgreSQL ErrorResponse
fields `code` and `constraint`. Both classifiers retain the original node.
Supply application metadata with
`report.with_metadata::[()](Some("insert"),Some("Duplicate name"),|item| ...)`.
The callback borrows the metadata and the original document together.

## PostgreSQL and retries

`PgFailure` carries result status and optional five-byte SQLSTATE through
`PgErr.QueryFailed` and `PgEvent.Failed`. The following table describes
the Effect PostgreSQL classifier.

| SQLSTATE | Classification |
| --- | --- |
| 08xxx | Connection |
| 28xxx | Authentication |
| 42501 | Authorization |
| other 42xxx | SqlSyntax |
| 23505 | UniqueViolation |
| other 23xxx | Constraint |
| 40001, 40P01 | Serialization, Deadlock |
| 55P03 | LockTimeout, including NOWAIT |
| 57014 | StatementTimeout |
| other or missing | Unknown |

For native `SqlReason.postgres`, SQLSTATE 57014 requires an additional
check because it also represents cancellation. Only a primary diagnostic
containing the English phrase `statement timeout` sets the timeout flag.
Unconfirmed cancellation remains Unknown. An explicit local interruption
stays `SqlError.Interrupted`. Initial connection failure can occur before
libpq receives a result and is classified as Connection.

`retryable()` marks connection errors, serialization failures, deadlocks,
lock conflicts and statement timeouts. Check transaction state and whether
repeating the operation is safe. Roll back a failed transaction before
retrying the whole unit of work. See the [focused checks](checks.md#sql-diagnostics).

## SQLite integer reads

Physical clients preserve signed integers. When `SqlFiber` is installed,
`SqlServices.safe_integers` selects SQLite conversion for each operation.
The default false checks every integer in a row before delivery and returns
`SqlError.UnsafeInteger` outside the inclusive range ±9,007,199,254,740,991.
Dynamic results expose these values as `PgParam.Float64`. Set the flag to
true for `PgParam.Int64` and the full signed range. Typed fields keep their
declared types and range checks. `fiber.locally` restores the previous
policy on return, including errors and reuse of a prepared statement.

## Statement tracing

Inside a function with an existing `Database`, `Tracer`, `ActiveSpan` and
`Clock`, scope a tracing provider around an existing repository or statement.

```derp
var fields = Attributes.new();
let _ = fields.text("db.namespace","sales");
let trace = StatementTrace { attributes: fields, propagate: true, ..default };
let fiber = SqlFiber::[()].new(SqlServices::[()] { values: (), trace, ..default });
with Database = fiber;
return lookup(minimum);
```

Create a fresh `SqlFiber[S]` per execution flow. Its copyable `SqlServices[S]`
record holds application values, a trace configuration and an optional
[statement transformer](statements.md#execution-time-transformers).
The provider forwards to the same SQL client. It preserves session identity,
transaction nesting and reconnect behavior. Each driver call creates a client
span. A cursor includes all fetched rows, even when the visitor stops early.
A batch gets one span for the entire call, including an atomic batch's commit
or rollback. An empty batch emits none. Errors from the driver or row
visitor mark the span as failed.

`span_target()` prefers the namespace to the server address and optional
port. Boolean, numeric and text ports use their scalar spelling. String lists join with commas. `span_name()` falls back to the database system name
and then `sql.execute`. A `name` callback overrides individual statement names.
Multi-command batches use `BATCH` and the target when present. They record
the operation and batch size. A single-command batch uses the default name.

Propagation defaults to off. With propagation enabled, the active parent is
the SQL span during connection acquisition and driver execution. The transformer sees the original
parent and receives the new client span separately. Timed traces record
`db.client.connection.wait_time_ms` from the beginning of the span to the
connection handoff. This includes fiber transformation and any per-operation
checkout. A previously acquired scope contributes no prior wait time. A
failed transformation keeps its own span annotations and skips checkout,
client metadata and the wait attribute. The [clock comparison](../../../tests/effect/sql_statement_batch.mjs)
moves the wall clock forward by 7 ms on a borrow and back by 9 ms on a
stream loan. Waits retain the sign of that interval. Deadline checks use
monotonic time. A replayable
stream binds the current execution limits on each run. Its transformer runs
before a new lease is requested. Rejected transformations leave the stream
available for a later run. A custom Database decorator forwards stream_scope
to its enclosing provider and reinstalls itself inside the cursor callback.
`effect.sql.method` distinguishes `execute`, `executeUnprepared`,
`executeValues`, `executeValuesUnprepared`, `executeRaw`,
`executeWithoutTransform`, `executeStream` and `executeBatch`.

After successful transformation, `db.query.text` records the compiled SQL by
default, independently of propagation. Batch commands join with `; `. The
value must fit in 128 UTF-8 bytes. Longer or invalid text is omitted in full.
Bound arguments remain placeholders. SQL literals can contain sensitive
data, so use `query_text: false` for those statements. This also suppresses
the same key in SQL client attributes. Applications must keep sensitive
values out of their own annotations, span names and transformers.

A cancelled driver wait ends its statement span with an interrupt reason.
The caller still receives `SqlError.Interrupted(WaitError.Cancelled, ...)`.
Timeouts and driver failures retain error status. See
[statement_tracing](../tests/diagnostics.derp) and the
[PostgreSQL comparison](../tests/pg_trace.mjs).
