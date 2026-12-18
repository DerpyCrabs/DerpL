# Composable statements

`Statement[Request, Row, N]` compiles a borrowed list of `Fragment` values
into an owned plan. It copies fixed parameters and their text or binary data.
The plan keeps parameter indexes and offsets, so moving it or dropping the
original fragments is safe. Compile once per dialect and reuse it with
different requests. Execute through a matching bound `Database` client.

```derp
import sql.{Database, SqlError, Statement, Fragment};

struct Search { pub minimum: i64 }
struct Hit { pub id: i64 }

fn lookup(minimum: i64) -> Result[Option[Hit], SqlError] can(Database, Alloc, Block, Ffi) {
    let predicate = [Fragment.Identifier("d.id"), Fragment.Literal(" >= "), Fragment.Field("minimum")];
    let compiler = Database.dialect().compiler();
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
  name containing a literal dot. The session compiler generates `$N` placeholders.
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
  arbitrary lists. A singleton has no parentheses. An empty separator
  still contributes a literal between list elements. Use `Csv(None, parts)`
  for a comma-separated list or `Csv(Some("SELECT"), parts)` to prepend
  a keyword and a space. Even `Some("")` adds a space. An empty list
  emits one empty literal and skips the prefix.
  Only the selected branch of `OnDialect` compiles. Nesting is limited to 64 levels.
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
  for use with `UPDATE ... FROM` on either backend. Native PostgreSQL markers
  include casts. The prefix and suffix can bind fresh request fields.
  The alias is quoted literally. Column names use the identifier transform.

`Compiler.sqlite(rename)` provides the standalone SQLite compiler used for
[Effect comparisons](../../../tests/effect/sql_rebind.mjs). It uses anonymous
markers and emits no SQL or binds for custom segments or bulk update helpers.
Use `Dialect.Sqlite.compiler()` for execution with numbered markers and a
native VALUES relation.

`IdentifierQuote.Render` accepts a trusted renderer for a complete identifier.
Its inputs are the name, a flag disabling transformation and an output buffer.
A configured name mapper runs first for ordinary identifiers. Plain compilation
skips that mapper and passes true. A VALUES alias always passes true.
The renderer supplies the quoting and escaping for the entire name.

## Runtime templates

Use `Statement.template` when a generator supplies the trusted SQL strings
separately. Each argument field fills one gap in declaration order. Use
`Fragment` fields for identifiers, nested plans and late-bound request fields.
Other fields use the request encoder, including nullable and JSON columns.
The compiler copies their values. Braces inside a chunk are ordinary text.

```derp
@view
struct Args { pub column: Fragment, pub label: Slice[u8], pub cutoff: Fragment }

let args = Args { column: Fragment.Identifier("id"), label: label,
    cutoff: Fragment.Field("minimum") };
var stmt = try Statement::[Search,Hit,2].template::[Args](compiler,
    ["SELECT ", " FROM documents WHERE label = ", " AND id >= ", ""], args);
defer (move stmt).dispose();
```

For a runtime number of gaps, use `Fragment.Chunks(strings, args)` with a
slice of `SqlChunk { text: ... }` and a slice of fragments. Both forms
require exactly one more string than argument. Keep user input in bound
values. Empty strings between arguments splice them directly, including
an adjacent record and `Returning`. In a record cell, an empty splice
contributes no segment. An explicit `Literal("")` counts as a literal.

## Inspecting and reusing segments

`part.segment_kind()` returns the tag of a single operation. For example,
`Array` gives `Some(SegmentKind.Array)`. A composition such as `Nested`,
`In`, a template or a borrowed query gives `None` even if it expands to
one operation. `Nested([])` contributes no segments. `Literal("")` contributes
one. Empty plans can be inspected and spliced. Sending an empty command
through a session returns `SqlError.Invalid`.

`stmt.visit_segments(request, visit)` lends each `StatementSegment` with
its rendered `sql` and ordered `params`. Concatenate these slices to recover
the bound command before execution policies. Keep sensitive values out of logs.

* Each literal retains its own `literal` text. This includes adjacent
  chunks, group punctuation, separators and prefixes. For a PostgreSQL
  empty array the compiler can shorten several preceding SQL slices and
  put the replacement in the array slice. Original literal text survives.
* `name` gives an untransformed identifier, request field or VALUES alias.
  `custom` gives the original operation and its three arguments.
* An array occupies one position. An insert, update or VALUES helper
  occupies one position with `rows`, `columns` and any attached output.
  `returning` borrows the compiled projection before a record hook rewrites
  it. The visitor sees the final bindings selected by that hook.

Use `stmt.slice_segments(start, end)` to borrow a zero-based, half-open
range for another query of the same dialect. The range follows visitor
order. A reversed range or an endpoint past the last segment returns
`SqlError.Parameters`. An empty range contributes no segments.

```derp
let test = try Statement::[Search,Hit,1].compile(compiler, [
    Fragment.Literal(" WHERE "), Fragment.Identifier("d.id"),
    Fragment.Literal(" >= "), Fragment.Field("minimum")
]);
defer (move test).dispose();
let predicate = try test.slice_segments(1,4);
let filtered = try Statement::[Search,Hit,1].compile(compiler, [
    Fragment.Literal("SELECT d.id FROM documents AS d WHERE "), predicate
]);
defer (move filtered).dispose();
```

The outer plan regenerates markers and binds each use of a field to the
new request. A slice of a record keeps its output expression and renderer
inputs. Slicing an `Unsafe` operation preserves its exact text and copies
the associated parameters into the new bind range. See [the comparison](../tests/runtime.derp) for repeated slices
and reusing an empty-array expression under a line comment.

`type_id()` identifies an individual segment or a composable fragment.
`SegmentKind.name()` returns the corresponding Effect tag. The registry keys
are symbols. JSON properties with identical spelling do not identify SQL
syntax. `primitive_kind` classifies values before encoding. Native integers
map to bigint, floating values to number and `WallTime` to Date. A byte
slice is text, while `Vec[u8]` and `PgParam.Bytes` are binary. A signed byte
vector or slice maps to Int8Array. Unit and absent options map to null.
Classification alone does not install a database codec.

`default_escape(delimiter,name)` takes a trusted compiler delimiter.
It doubles matches, then quotes every dot in the resulting text, preserving
empty components. Ordinary quotes use a literal fast path. For patterns,
the [shared ECMAScript matcher](../../../std/alloc/ecma_pattern.derp) uses UTF-16 positions,
including for zero-length matches. It supports ordered alternatives, scoped
`i`, `m` and `s` modifiers, lazy and counted repetitions, lookahead,
lookbehind, named and numeric backreferences. Replacement strings expand
captures, the match, dollar escapes, preceding text and following text.
A malformed pattern returns `SqlError.Invalid`. The nesting limit is 128.
Lone surrogate code units in the final result become U+FFFD in UTF-8.

Only supply trusted, bounded compiler patterns. Alternative branches can
backtrack. The ordinary SQL quote path never invokes that matcher.
`node tools/pack_ecma.mjs` regenerates Unicode 17 capture-name
and case tables using the reference Node runtime.
The execution compiler validates identifier components separately.

## Compiling without a session

Use `Database.dialect().compiler()` for execution. The session dialect is
either `Dialect.Sqlite` or `Dialect.Postgres`. Both clients bind numbered
`$N` parameters. A standalone `Compiler` takes a `StatementDialect`.

| StatementDialect | Identifier quotes | Default marker |
| --- | --- | --- |
| Sqlite | Double quotes | `?` |
| Postgres | Double quotes | `$1` |
| MySql | Backticks | `?` |
| MsSql | Brackets | `@p1` |
| ClickHouse | Backticks | `{p1:Int64}` for an integer |

The SQLite standalone compiler follows Effect's anonymous marker syntax.
Use `statement.with_compiled::[A](request, callback)` to inspect the SQL
and ordered `PgParam` values on any target. The `PgCommand` is borrowed for
the call. It includes freshly encoded fields and copied constants. This
requires no database and runs no client or fiber policy. Calling
`with_command` or executing checks the session dialect and rejects anonymous
SQLite plans. MySQL, SQL Server and ClickHouse support compilation only.

```derp
import sql.{Compiler, StatementDialect, DialectCases, Fragment};

let compiler = Compiler { dialect: StatementDialect.MySql, ..default };
let suffix = Fragment.OnDialect(DialectCases {
    postgres: Some([Fragment.Literal("::bigint")]),
    or_else: Some([]), ..default
});
```

Set `sqlite`, `postgres`, `mysql`, `mssql` or `clickhouse` to select a
branch. `Some([])` emits nothing. An absent branch uses `or_else` or
returns `SqlError.Invalid`. Selection also applies to record cells.

For an application result of type `A`, use
`compiler.dialect.on_dialect::[A](sqlite, postgres, mysql, mssql, clickhouse)`.
Only the selected zero-argument callback runs. For partial selection use
`compiler.dialect.on_dialect_or_else::[A](select, fallback)`. The selector
receives a `StatementDialect`. Only `None` evaluates the fallback.
All callbacks can return owned values and use scoped effects.

The identifier callback transforms the whole path before escaping.
`Compiler.quote` overrides the delimiter with `IdentifierQuote.Double`,
`Backtick` or `Bracket`. Each part doubles its closing delimiter. Empty
parts and NUL bytes fail compilation. ClickHouse placeholders derive the
type from a fixed parameter or the declared request field. A fixed NULL
uses `Nullable(String)`. Use a placeholder callback for other types.

For SQL Server, `Returning` immediately after a single update emits
`OUTPUT`. A single literal `*` becomes `INSERTED.*`. Other projections
keep their expressions and binds. Effect's default insert helper emits
`RETURNING` even for SQL Server. Supply a record renderer when a target
requires different syntax. The compiler does not validate server grammar.

## Record cells

Use `Fragment.Record` for a flat grid of cells or `Fragment.Rows(mode, rows)`
when each row has its own columns. Each `RecordRow` pairs distinct
`Identifier` columns with equally many cells. The first row fixes the
output order. Later rows match by original name, bind NULL for missing
keys and skip extra cells without evaluating them. In `compile_records`,
an `@view` row can mix ordinary columns and `Fragment` fields.

Only the first segment counts, including in `Nested`, templates and
`child.fragment()`. A parameter supplies its value, a field reads the outer
request and a custom renderer supplies its first bind. Other heads and
custom renderers with no binds give SQL NULL. For example, `{} + 1` with
a parameter binds that parameter unchanged, while `ABS({})` binds NULL.
Use ordinary fragments outside the record for SQL calculations. A
`Returning` expression keeps its full SQL and all its binds.

```derp
let patch = Fragment.Record(Records.Update,
    [Fragment.Identifier("name"), Fragment.Identifier("modified")],
    [Fragment.Field("title"), Fragment.Parameter(PgParam.Int64(now_ms))]);
```

The plan copies fixed data and custom arguments. A PostgreSQL VALUES column
needs a typed entry for non-text inference. Native markers derive casts from
the current bind or the declared field type. Typed records preserve that
type even when an optional value is null. A custom `placeholder` supplies
the entire marker, including any desired cast. Replaying a fragment with
native markers restores the automatic casts.

See [statement_composition](../tests/statements.derp) for executable queries and
`node tests/effect/sql_statement.mjs target/effect-reference/node_modules`
for the Effect 4.2.1 differential check. Set `DERP_TEST_PG` to include a real
PostgreSQL connection. The reference runs SQLite and compiles PostgreSQL.
It normalizes SQLite anonymous placeholders to the shared `$N` convention.
`node tests/effect/sql_fields.mjs target/effect-reference/node_modules --miri`
compares typed and runtime cells, nested RETURNING binds and the portable
VALUES renderer on both compilers. For sparse rows and record hooks run
`node tests/effect/sql_records.mjs target/effect-reference/node_modules`.
It compares SQL, binds and returned totals under Miri.

## Nesting compiled queries

Use `child.fragment()` where a fragment is expected. Write the surrounding
SQL, including parentheses, at the use site. The outer statement owns the
result, so the child can be disposed as soon as compilation returns.

```derp
let child = try Statement::[Search,Hit,1].compile(compiler,[
    Fragment.Template("SELECT id FROM documents WHERE id >= {}",[Fragment.Field("minimum")])]);
defer (move child).dispose();
let page = try Statement::[Search,Hit,2].compile(compiler,[
    Fragment.Template("SELECT id FROM ({}) AS d ORDER BY id LIMIT {}",[
        child.fragment(),Fragment.Parameter(PgParam.Int64(20))])]);
defer (move page).dispose();
```

The example uses `Search` and `Hit` above and `PgParam` from `postgres`.
The compiler resolves each child field by name in the outer request. Fields
may move in declaration order. The outer record determines how those values
are encoded. Keep compatible field types, especially for PostgreSQL casts in
VALUES relations. The outer bind budget includes every use of a child.

A compiled query retains its dialect. Mixing dialects returns `Invalid`.
The outer compiler replays generated identifiers, placeholders, custom
segments and record hooks at their new positions. SQL text inside quoted
identifiers is never scanned for markers. A missing request field
returns `Parameters`. A moved `Unsafe` segment keeps its original marker
text. Check the final positions before executing a recomposed query.

`query.without_transform::[Raw]()` builds an independent plan using the
original compiler with identifier and result transforms disabled. Supply
the row type matching the raw labels. Custom hooks see the new transform
mode. Client execution policies apply to either plan.

For repeated access through the same mutable statement,
`with_plain_compiled(request, callback)`, `raw(request, visit)` and
`untransformed::[Raw](request, cardinality)` share one untransformed plan.
The first successful compilation fills that cache. It retains SQL and binding
instructions until disposal. Every call binds the current request. The
inspection callback runs offline. Both execution methods run the usual
client and fiber policies. See [row access](queries.md#raw-and-positional-access)
and the [runtime comparison](../tests/runtime.derp).

For an executable comparison of nested queries, repeated fields, record
hooks, custom values and execution policies, run
`node tests/effect/sql_nested.mjs target/effect-reference/node_modules --miri`.

## Application values during compilation

`compiler.compile_host::[Row,N]` lends a writer for an application-specific
command. The returned `Statement[(),Row,N]` owns its SQL and fixed bindings.
Use `Dialect.Sqlite.compiler()` and numbered `$N` markers for a live SQLite
session. The standalone `Compiler.sqlite` generates anonymous markers.

* `host_custom` passes the original three `CustomArgs` fields to the
  renderer. They can include functions and private records.
* `host_marker` receives the next one-based index and a borrowed value.
  It writes a marker independently of binding.
* `host_array` visits values for marker generation, then passes the same
  values in order to the binding callback. A fragment in this array is
  opaque. The binding callback chooses its database representation.
  Empty lists use the compiler's ordinary empty-set rules.

The resulting statement contains one materialized SQL segment. To render
a different transformation mode, run the application renderer with the
new compiler. The statement cannot retain borrowed closures. The
[example](../tests/host_values.derp) executes both modes on SQLite.

For repeated rendering, move an application owner into
`HostStatement::[T,N].new(compiler, move values, slots, render)`.
`with_compiled(plain, visit)` caches the first successful render in each
mode. The visitor borrows the owner and a `HostCommand`. Its
`parameter(i)` returns a fixed parameter or `Field(slot)` referring to the
owner. Use `host_bind(slot)` to retain that index without serializing the
application value. `command.materialize::[Row,N](lower)` calls `lower`
once per selected slot in final bind order. Each call must bind one SQL
value. Selecting a slot twice calls `lower` twice. Omitted slots never
reach it. The resulting statement owns the converted data and SQL. Once
materialized, even plain replay preserves those names and values after
the application owner is disposed. To change the names or select different
slots, choose the mode on `HostStatement` before materialization.

`writer.host_record` takes columns and a rectangular row-major slice of
cells. Its marker sees the whole cell, including the tail of a nested
fragment. Use `writer.extract_fragment(cell)` in the extractor for the
ordinary first-segment rule. A custom head supplies the first bind or
NULL. Later segments do not execute. INSERT and VALUES extract before
calling the marker. Ordinary UPDATE generates the marker first.
During extraction, `host_array` visits each marker at the current index
without advancing it. The array punctuation and marker text stay out of
the enclosing SQL. A custom head can also use `writer.fragments` to
compile a nested expression whose first bind refers to the same owner's
slot. Only that first bind reaches the record hook.

The [host record comparison](../tests/host_records.derp) retains functions
across both renders, selects slots through a record hook and executes all
three forms on SQLite. Run `node tests/effect/sql_host_composition.mjs`
to compare marker order, reordered slots and replay after disposal with
Effect.

## Statement extensions

For typed custom syntax use `CustomArgs::[i64,i64,()] { kind: "fallback",
a: 1, b: 2, c: () }` and call `try args.fragment()`. Each slot accepts a
copyable SQL scalar, a `PgParam` or `()` for NULL. The compiler passes
the encoded values to the handler as a `Custom` segment.
`Fragment.is_custom(kind)` checks the tag and `primitive_kind` distinguishes
integer, float, boolean, string, bytes and null. Dates have to be encoded
explicitly. Unknown handlers and empty kinds are rejected. The callback
controls which kinds it recognizes.

`value.dispatch::[A,B,C](kind,handler)` checks the kind before decoding
arguments. A different kind returns `Ok(false)`. A matching signature calls
the handler once, propagates its errors and returns `Ok(true)` on success.
The typed slots accept integers in range, finite floats, booleans, text as
`Slice[u8]`, SQL NULL as `()` or an unchanged `PgParam` for any value,
including bytes. A mismatch returns `TypeMismatch` before the handler runs.

Use `args.with_fragment` for copyable records, enums and optional fields.
The callback receives the fragment while its encoded argument buffers are
live. Compilation copies the argument data into the plan. Nested plans and
untransformed compilation can therefore invoke the renderer again after
the callback returns. Structured arguments use the JSON codec and carry a
separate tag per slot. Dispatching a record as a raw binary parameter fails,
even if the binary data contains equivalent JSON. The
[acquisition test](../tests/acquisition.derp) combines a nested configuration,
a second record and an enum in the same segment.

```derp
fn fallback(value: Custom, inout writer: StatementWriter) -> Result[(),SqlError] can(Alloc) {
    let handled = try value.dispatch::[i64,i64,()]("fallback",|args| {
        try writer.literal("COALESCE(");
        try writer.parameter(PgParam.Int64(args.a));
        try writer.literal(", ");
        try writer.parameter(PgParam.Int64(args.b));
        return writer.literal(")");
    });
    ensure(handled,SqlError.Invalid);
    return Ok(());
}
```

Set `compiler.custom = Some(fallback)` on a mutable compiler.
The borrowed writer extends the enclosing plan. Its identifier and parameter
methods use the same quoting, copied bytes, parameter budget and numbering as
ordinary fragments. A custom operation may call `marker(value)` to
emit one marker and `bind(value)` to register one value independently.
Inside a record, explicit marker calls use the current counter without
advancing it. Only the first supplied value becomes the cell. Dialect and transform state are available through
`dialect()` and `transforms_disabled()`. The custom callback runs at compile
time. It can call `writer.fragments(parts)` with concrete parameters and
other custom segments. Recursion is bounded at 64 levels. Use
`Compiler.without_transform()` to disable identifier and result
projection while retaining custom syntax, marker, record and execution hooks.

Additional hooks operate on trusted SQL syntax. Never concatenate request
values into their output.

* `placeholder` appends a marker to the current SQL buffer. It receives the
  generated marker number and a `ParameterSlot`. A slot is a fixed `PgParam`,
  a zero-based request field index or a custom record cell's original
  `Custom` head. An ordinary update emits the cell marker before running
  the renderer. Inserts and bulk values run the renderer first. Markers
  inside extraction use the current count, possibly zero, without advancing
  it. Only the outer marker enters the generated SQL. The first bind or
  SQL NULL supplies its value. Both drivers require numbered `$N` markers.
* `update_single` replaces a single update. It receives escaped column
  names, input cells and the compiled output projection. Its `generated`
  field is empty. The renderer controls the entire assignment list.
  Only output expressions and surrounding fragments allocate markers.
  A SQL Server wildcard reaches the callback as `*`.
* `records` receives the generated SQL, kind, emitted dimensions and first
  bind position. `shape.dialect` identifies the compilation target. `shape.column(i)`
  borrows a quoted name by position, including for single updates. Insert
  and VALUES renderers can use `shape.layout.columns` (parenthesized) and
  `shape.layout.placeholders` (the tuple list exactly as emitted by the
  selected marker policy).
  `shape.layout.alias` holds the escaped, untransformed VALUES alias.
  `shape.parameter(i)` reads zero-based row binds followed by output
  binds. The third argument, `inout RecordBinds`, preserves that order
  until you call `select(index)`, `parameter(value)` or `clear()`. The
  first selection or supplied parameter starts a replacement list.
  Select an input more than once to duplicate it. Clear the list to
  omit all binds. Both the original and the replacement list must fit
  the statement budget. The renderer must emit matching SQL. In a
  single update without an `update_single` replacement, the default markers have already advanced
  the placeholder counter. Nested compilation under another compiler
  still sees the original inputs, including omitted ones.
  An immediately adjacent `Returning` supplies
  `shape.returning` without the keyword and `shape.returning_parameters`
  separately from `parameter_count`. Call `shape.append_returning(inout out)`
  after writing the statement. A VALUES renderer must add the UPDATE first.
  After an intervening WHERE, the clause compiles independently.
* `client.with_transformer(Some(render), body)` installs a policy on that
  client for the duration of the callback. Each binding passes the final
  `PgCommand` and a fresh `StatementWriter` to the policy. Use `command` to
  copy the original SQL and binds before appending clauses, or reject the
  request before execution. Use `writer.fragments(parts)` to compose a
  clause with the active compiler and fresh concrete parameters. A policy
  runs after request encoding, so `Field` is unavailable in added clauses.
  The compiled statement stays reusable. Passing `None` temporarily disables an outer policy. Returning restores it even
  on error.
  The transformer runs once for the outer statement, including a cursor or
  a command borrowed for a batch. It can consult `Database.depth()`. The
  transaction identity is checked again after the callback. Keep enough
  space in N for added binds. A `SqlSchema` policy has the request field
  count as its budget. A `SqlResolver` policy receives the whole batch
  with one JSON parameter and one slot. Direct driver calls and raw SQL
  helpers bypass this binding step.
* `Fragment.Unsafe(sql,params)` accepts trusted raw text with explicit binds.
  It copies and validates all parameter values and counts them against N.
  Handwritten markers do not advance the placeholder counter. For example,
  `Fragment.Unsafe("$2 - ",[PgParam.Int64(6)])` followed by a generated
  integer parameter of 9 compiles to `$2 - $1` with binds `[6,9]`. The result
  is 3. Handwritten `$1` in the same position would collide with the generated
  marker. This rule also applies across nested queries and RETURNING clauses.
  See [the executable examples](../tests/sql_values.derp).

`node tests/effect/sql_extensions.mjs target/effect-reference/node_modules`
compares compiler callbacks and runtime transformations with the Effect client.

## Execution-time transformers

Bind a [SqlFiber](diagnostics.md#statement-tracing) over the client. Set
`SqlServices[S].transformer` to a function taking a borrowed
`StatementSource`, an `inout StatementWriter`, the current service values
and the query `SpanId`. Call `span.attribute` through the bound tracer to
annotate that span. The writer uses the source compiler. Use
`writer.command(source.command)` to copy the SQL and its binds verbatim.

For plans built with `client.statement` or `client.with_statement`,
`source.client_id()` returns `Some(client.identity())`. This opaque
`SqlClientId` distinguishes the source owner, transaction service and
transform policy, so the transformer can recognize `without_transforms()`
even when both views share a transaction. The ID grants no connection
access. A standalone compiler or a raw driver command has no constructor
ID. Recompiling a plan for raw projection preserves its original ID.

`source.visit_segments` exposes the bound statement operations.
Compose `source.fragment()` with other fragments to regenerate markers
in the enclosing order. The [source comparison](../tests/transform_sources.derp)
adds a parameter and embeds the source twice, including in a stream
and a batch. A field omitted by a record hook has no bound value and
cannot be reconstructed when replay requires it. Raw commands, materialized
host commands and replacements from a client binding policy expose one
literal with its binds. Handwritten markers keep their original numbers.

This runs at dispatch, after any client binding policy, including for raw
SQL, typed queries, cursors and resolver SQL. A batch transforms every
command under one span before executing any of them. A rejection fails
that span. The transaction identity is rechecked after each callback.
Transformed calls allow 128 commands and 1,024 binds in total. Overflow
returns `SqlError.Parameters`. With tracing disabled the transformer still
runs and receives a disabled span.

Use `fiber.locally::[R](services, body)` for a nested override. Setting
`transformer` to `None` suspends the fiber policy. Returning restores the
previous record, including on failure. See the [SQLite test](../tests/services.derp).
