# Migrations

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

## Opening persistent journals

Use `update_journal(|| { ... })` for conditional, additive schema changes on
existing tables. It runs under a transaction-scoped PostgreSQL advisory lock
shared with `migrate`, or the SQLite write transaction. Inside it,
`column_exists(table, column)` checks the current connection's catalog using
bound names. Pass an unqualified table name. Temporary tables are respected.
Use a fixed DDL statement when a field is absent. A failing upgrade rolls back
all schema writes. The queue and workflow installers use this path on reopen.
Use a versioned migration plan for ordered application migrations.

## Versioned modules and SQL directories

Use `Migrator` when deploying versioned modules whose old sources can disappear.
The default history table is `effect_sql_migrations`. It uses Effect's
`migration_id`, `name`, and `created_at` columns. Dots in a custom `table`
separate identifiers. For example, `main.Order revisions` addresses
`"main"."Order revisions"` on SQLite. Each component must be nonempty.
The runner escapes embedded double quotes.

```derp
var loader = try MigrationLoader.directory("migrations",None);
defer (move loader).dispose();
let _ = try loader.add(MigrationKey.Record,"42_import",
    MigrationSource.Sql("INSERT INTO jobs(id) VALUES(1)"));
let _ = try loader.program(MigrationKey.Glob,"app/43_backfill.mts",backfill);
let runner = Migrator { table: "Order revisions", ..default };
let batch = try runner.run(loader,None) else |fault| {
    defer (move fault).dispose();
    return Err(fault.error);
};
defer (move batch).dispose();
```

A program is a named function returning `Result[(),SqlError]` with the
effects `can(Database,Alloc,Block,Ffi,Clock,Tracer,ActiveSpan,CurrentLog,CurrentLoggers)`.
The runner uses the caller's clock, tracer, active span and logging services.
A program inherits the migration span and the two log annotations
`migration_id` and `migration_name`.
Keep its work transactional. SQL sources contain one statement each. Use a
program for multi-statement work. Only load trusted code and SQL files.

| Input | Accepted names |
| --- | --- |
| `MigrationLoader.directory(dir,None)` | Regular `<id>_<name>.sql` files with no other dot in the filename |
| `MigrationKey.Record` | `<id>_<name>`, including dots in the name |
| `MigrationKey.Glob` | Optional path and `<id>_<name>` with a .js, .ts, .mjs or .mts extension |
| `MigrationKey.BabelGlob` | `_<id>_<name>` with an optional Js, Ts, Mjs or Mts suffix |

Keys use nonnegative decimal IDs in the signed 64-bit range. Glob and Babel
names exclude dots. A glob uses the rightmost path split that leaves a
valid numbered name. For example, `dir/1_a/b.js` names migration 1 `a/b`,
while `dir/1_a/2_b.js` names migration 2 `b`. Unmatched keys return
`Ok(false)`. The loader copies the name and SQL or path. JS-style keys
identify native programs or SQL.
For deferred loading, use `MigrationSource.Lazy(resolve)`. The resolver
receives the original key as a borrowed byte slice. For filesystem modules,
`MigrationLoader.directory(dir,Some(resolve))` uses glob keys and passes the
absolute POSIX file URL when loading the module. The application maps a direct or default export to
`MigrationExport.Program(MigrationProgram { run: backfill })`. Return
`Missing` or `Invalid` to distinguish an absent default from an unusable one.
A failed resolution returns a `SqlError`. The loader does not evaluate JavaScript.
Resolutions run again on retry for pending IDs.

`loader.visit` lends each `ResolvedMigration` in numeric order. Equal IDs
remain in declaration order until the runner validates the plan. Reading
`id` and `name` leaves the implementation unloaded. Call `load()` to acquire
a `MigrationBody` and dispose it after use. Executing a body directly bypasses
the runner's transaction, history writes and module span.

### Platform directory loaders

Use `MigrationLoader.from_file_system(dir,path,read_directory,resolve)` for a
virtual directory or a platform with different path rules. The scoped reader
receives `dir` and returns an owned `LinearVec[StrBuf]` of filenames. A read
error becomes `MigrationKind.Failed` with its original `SqlError` cause.
The loader applies the glob filter before calling `path.join(dir,filename)`.
It retains the joined path after releasing the directory listing.

`MigrationPath.posix()` supplies the path operations used by
`MigrationLoader.directory(dir,Some(resolve))`. For drive-letter paths,
provide both `join` and `to_file_url` in a `MigrationPath`. Each returns an
owned `StrBuf`. The loader calls `to_file_url` on import and passes its URL
unchanged to the resolver. Directory inspection needs no database.

Inside `visit`, use `entry.import_file::[T](|url| ...)` to read a filesystem
module with a host importer before validating its default export. The
importer returns `Result[T,SqlError]` and the caller owns the result. A URL
conversion or import error produces a defect in `Cause[(),SqlError,1]`.
`entry.load()` uses the plan's resolver through this same path and converts
the defect to `MigrationKind.ImportError` with the original diagnostic.
The [platform fixture](../tests/upstream_migrator.derp) uses Node to read
a named JavaScript export and SQLite to check failure before history writes.

### Discovering migrations at runtime

For an on-demand provider, use `run_with` with a scoped loader and exporter.
The loader can use the caller's services and query the leased database.
It returns an owned plan or a `MigrationError`.

```derp
with Database = sql;
let runner = Migrator { schema_directory: Some("schema"),..default };
let batch = try runner.run_with::[SqliteSession](sql,None,Cancellation.none(),
    || MigrationLoader.directory(directory,None),
    |path,table| export_schema(path,table)) else |fault| {
    defer (move fault).dispose();
    return Err(fault.error);
};
defer (move batch).dispose();
```

The runner ensures history before checkout of the transaction, then locks
and reads the installed version before calling the loader. Its deadline and
cancellation token govern the transaction loan. A loader error rolls back
its own writes. Retrying calls the loader again, including when all modules
are already installed. An outer transaction releases its lease before the
exporter runs, so a one-connection source can serve the exporter's query.
A nested run uses the parent's connection and a savepoint. Both paths use
the same plan validation and export rules as `run`.

### Applying a batch

The runner ensures the history table exists before starting its transaction.
PostgreSQL checks for a concurrent creator and takes an exclusive table lock
during the run. SQLite uses the client's transaction start policy, which
defaults to `BEGIN IMMEDIATE`. Duplicate IDs invalidate the plan even below
the latest installed version. The runner resolves all pending sources above
that version in numeric order before running any program.

The runner inserts all pending history rows in one statement, reads their
timestamps in ID order and then executes the programs. The insert uses one
bound JSON array and requires SQLite JSON functions or PostgreSQL JSONB.
Set `Migrator.transform_writes` to a function accepting a `PgCommand` and
returning `Result[(),SqlError]` with `can(Database,Alloc,Ffi,Block)`. It
executes only the history creation and insertion commands. To forward a
command inside the callback, use `let _ = try exec(command.sql,command.params);`.
History reads, locks and migration programs bypass this callback.

A constraint or uniqueness conflict on the history insert rolls back the
batch and returns an empty success. No migration runs and no dump occurs.
A constraint failure in a program is a failed migration. Driver lock
timeouts also surface to the caller. A cleanup failure always escapes,
including after a history conflict.

### Nontransactional drivers

An application connection can select `StatementDialect.ClickHouse` in the
client compiler. The runner creates a MergeTree history table, skips locks
and transaction commands, and inserts one history row after each successful
module. The history write runs under the module span. A later failed module
leaves earlier rows visible. On restart only unrecorded steps run again.
Make each step safe to repeat if its history write fails. The application
driver must support the named ClickHouse parameters sent by the runner.
The [driver comparison](../tests/merge_tree.derp) models persistence across runs.

### Owning a failure

Both `run` and `run_with` return a `MigrationFault[SqlError]` on failure.
Inspect the owned `message` and optional `cause` before disposal. The
examples above keep just the copyable `error` status. It records the
kind, optional ID, native diagnostic and any rollback failure in `cleanup`.
Import diagnostics stay separate from the public cause. The message includes
the complete module name even after the plan has been released. If allocating
the diagnostic fails, the status and cause remain available.
`tag()` returns `MigrationError`.

Use `runner.run_programs::[D,S](loader,exporter,inout executor)` for a
domain-specific failure. The executor implements
`execute(inout self, entry: ResolvedMigration, program: MigrationBody) -> Result[(),D]`.
It receives the transaction, module span and log annotations. It can call
`program.execute()` and reject the change after running the body.
The first rejection rolls back the batch and transfers its cause to
`MigrationFault[D]`. Consume the fault with `into_cause()` to take that
owner, or call `dispose()` to release both fields. The
[example](../tests/migrations.derp) rejects a successful insert and recovers
the application message after disposing the loader.

### Applied rows and export

`MigrationBatch.applied` owns the ordered ID, name and database timestamp
as a `WallTime` with millisecond precision for each new module. For a nonempty batch with a nonempty
`schema_directory`, the exporter passed to `run` receives
`<directory>/_schema.sql` and the table name. Its error is recorded in
`schema_error`. At top level the exporter runs after commit. Inside another
transaction it runs after savepoint release while the parent remains open.
The parent can still roll back SQL changes. Files already written by the
exporter survive that rollback.

`Migrator.run` starts a span with the table name. Each applied module runs
in a child span. A final Debug record identifies the latest installed migration
even on an empty run. A rejected schema export produces an Info record and
leaves the committed history intact.

Run `node tests/effect/sql_migrator.mjs target/effect-reference/node_modules --miri`
for the focused SQLite comparison. Set `DERP_TEST_PG` to run the module and
file scenarios against PostgreSQL as well.
