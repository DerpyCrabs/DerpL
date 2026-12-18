# SQL

Bind the `Database` effect to a physical `Client` or to a
[`SqlClient` that acquires connections on demand](docs/sessions.md#on-demand-connections).
Queries can depend on the database without taking a connection argument.

From the DerpL checkout, install the drivers before the SQL package so the
installed manifest can pin their exact versions.

```sh
bin/derp pkg install libs/sqlite
bin/derp pkg install libs/postgres
bin/derp pkg install libs/sql
```

In the application's `derp.toml`, one dependency makes both `sql` and
`postgres` available, including `postgres.PgParam` and `postgres.PgWire`.

```toml
[dependencies]
sql = "0.2.0"
```

Run `bin/derp build path/to/derp.toml` from the checkout. The drivers use
`pkg-config` for `sqlite3` (3.37 or newer), `libpq`, `libssl` and `libcrypto`.
The [native consumer](../../tests/database/package/main.derp) uses both
drivers without extra include paths or linker flags.

```derp
import sql.{Client, Database, SqlError, find_one};

struct Count { pub n: i64 }

fn example() -> Result[Count, SqlError] can(Alloc, Block, Ffi) {
    let client = try Client.memory();
    let result = {
        with Database = client;
        find_one::[Count]("SELECT 42 AS n", [])
    };
    try (move client).close();
    return Ok((try result) ?? return Err(SqlError.NoRows));
}
```

Use `Client.sqlite(path)` for a file and `Client.postgres(conninfo)` for a
PostgreSQL session. `from_sqlite` and `from_postgres` transfer ownership of a
configured, idle connection. Closing the client finalizes its statements and
closes the connection. Keep a client per worker or borrow one from a pool.
Re-entry on the same connection while handling a row is rejected.

## Guides

- [Use the PostgreSQL client](docs/postgres.md) for pooled queries, text results, notifications and schema dumps.
- [Supply a driver and configure transaction controls](docs/sessions.md#application-drivers).
- [Manage sessions and transactions](docs/sessions.md), including pooling, savepoints and reconnects.
- [Interrupt running statements](docs/sessions.md#interrupting-statements) with a deadline or cancellation token.
- [Read rows](docs/queries.md) with typed projections, [owned SQL values](docs/queries.md#owned-results), JSON fields, cursors and reactive subscriptions.
- [Compile statements](docs/statements.md) for [five SQL dialects](docs/statements.md#compiling-without-a-session) from [runtime templates](docs/statements.md#runtime-templates), [nested queries](docs/statements.md#nesting-compiled-queries) and bound records.
- [Resolve requests and batches](docs/requests.md) by key or position, including [concurrent requests](docs/requests.md#concurrent-requests) across independent transactions.
- [Build model repositories](docs/repositories.md) with [batched reads](docs/repositories.md#automatic-repository-reads) and [writes](docs/repositories.md#automatic-repository-writes).
- [Diagnose failures and trace statements](docs/diagnostics.md).
- [Transform queries](docs/statements.md#execution-time-transformers) and [carry caller services into resolvers](docs/requests.md#caller-services).
- [Apply migrations](docs/migrations.md) with persistent journals or versioned modules.
- [Compare results with Effect](docs/checks.md).
