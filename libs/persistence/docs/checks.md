# Checks

[Persistence](../README.md)

The [database scenarios](../persistence_tests.derp) and [queue tests](../tests/queue.derp) cover restart, rollback, duplicate offers,
lease expiry, invalid payloads, retry budgets and named effects. Run
`bin/derp test --exact database:check` from the repository root for live PostgreSQL
tests, including [independent workers](../../../tests/database/two_workers.derp).
With the [Effect reference packages](../../../EFFECT_PARITY.md) and Node 22.13+
with `node:sqlite`, run
`node tests/effect/persistence.mjs target/effect-reference/node_modules`.
It runs the reference queues and stores in memory and on SQLite. The test
compares attempt numbers and the long-running job result directly, observes
the SQL lease refresh, checks deduplication, lookup and invalidation, and
exercises rate and circuit transitions. Set `DERP_TEST_PG` to a test connection
string for the two-session lease and revocation tests in DerpL.

Run `node tests/effect/kv_services.mjs target/effect-reference/node_modules`
with a Redis or Valkey server and CLI available locally. This starts an
isolated loopback server and runs the filtered `kv_services` Miri test.
Effect and DerpL exchange files and SQLite rows and compare memory,
schema, script and subscription results. Effect injects listener callbacks.
DerpL publishes to the live server and checks queue delivery and shutdown.

Run `node tests/effect/queue_memory.mjs target/effect-reference/node_modules --miri`
to compare two delivery traces against Effect 4.2.1. The first uses a
controlled clock, delays, interrupts, retry exhaustion and ID reuse. The
second opens several handles, skips a mismatched payload, varies worker
budgets, isolates names and stores, and waits for the cleanup layer.
DerpL also checks live wakeups and SQLite recovery without a polling taker.

Run `node tests/effect/queue_store.mjs target/effect-reference/node_modules`
to compare captured factories, compound causes and codec traces under Miri.
The SQLite scenario interrupts a recovered delivery, retries a failed cleanup
and compares both store error messages. The memory test checks that a
failed persistence scope drains cleanup on its own backing.
Append `--redis` with Redis or Valkey server and CLI on PATH to exchange
encoded jobs with Effect and check bounded, scheduled prefix-wide cleanup.

Run `node tests/effect/persistence_boundaries.mjs target/effect-reference/node_modules`
with Redis or Valkey server and CLI on PATH and PostgreSQL tools as below.
The comparison starts a private PostgreSQL instance and uses
one Miri invocation. It compares owned exits and cache publication races
and injects a transient poll failure and a lost acknowledgement reply
through a loopback relay. A 60-second polling interval exceeds the deadline
so a local offer must wake the waiting consumer. Effect reuses the ID before
the relay drops the first acknowledgement. A second Effect store takes the
replacement after DerpL retries. The PostgreSQL worker starts with an empty
statement cache. The first cancellable checkout prepares and executes
statements with the same libpq calls used in native builds.

Run `node tests/effect/persistence_sql.mjs target/effect-reference/node_modules`
for the [shared SQL comparison](../../../tests/effect/persistence_sql.mjs).
It needs Effect and `@effect/sql-pg` 4.2.1, Node with `node:sqlite`,
`bin/derp`, libpq and PostgreSQL server tools in `target/pg/usr/bin` or
on PATH. It creates a private SQLite file and a temporary PostgreSQL
cluster that listens only on a private Unix socket. It ignores inherited
PostgreSQL settings. Run as an unprivileged user.

One Miri invocation exchanges jobs, raw JSON and typed exits with both
drivers. It checks migration history in both directions, a DML-only worker,
a blocked PostgreSQL claim, lease refresh, takeover from a live Effect
fiber, cancellation, retry, cleanup and sequence values above 2³¹.

For focused SQL queue comparisons run

```sh
node tests/effect/queue_supervision.mjs target/effect-reference/node_modules --miri
node tests/effect/queue_contention.mjs target/effect-reference/node_modules --miri
node tests/effect/queue_wakeup.mjs target/effect-reference/node_modules
node tests/effect/queue_dispatch_lease.mjs target/effect-reference/node_modules
```

The first injects one failure per transition and compares the attempt trace.
The second holds a SQLite writer lock through a take deadline. Both produce
an expected Effect warning. With `DERP_TEST_PG` set, the second also drops
its own PostgreSQL session before polling and again before renewal.

The third uses a 60-second polling interval with a shorter deadline.
A second SQLite connection waits for an empty read, then commits two jobs.
It checks that one take and a pool limited to one call both wake and leave
the other job pending. The test also covers cancellation, independent
listeners, unrelated queue names and rollback of a nested outbox write.

The [dispatch comparison](../../../tests/effect/queue_dispatch_lease.mjs)
uses temporary SQLite files and Miri. A trigger observes Effect 4.2.1
refreshing a claim while a schema decoder yields. With a long refresh
interval and a backdated acquisition, a peer takes and completes attempt
two inside the decoder. Effect still invokes the first handler. DerpL
reports `LostLease` before that handler starts. The
[native tests](../tests/queue_dispatch.derp) advance a second connection's
clock to expiry during decoding and pool validation.

For focused guard comparisons with Effect 4.2.1, run

```sh
export DERP=bin/derp
node tests/effect/persistence_guards.mjs target/effect-reference/node_modules --miri
node tests/effect/persistence_memory_rate.mjs target/effect-reference/node_modules --miri
node tests/effect/rate_precision.mjs target/effect-reference/node_modules --miri
node tests/effect/circuit_redis.mjs target/effect-reference/node_modules --miri
```

The first two compare shared and isolated stores, keyed transitions,
fractional retry hints, cancellation and memory cleanup. They also check
SQLite outage diagnostics and joining the live memory sweeper. The last two
need a Redis or Valkey server and CLI on PATH. The tests exchange state
through a temporary loopback server and check provider configuration,
nanosecond receipts, stale feedback, wrong-type errors and probe settlement.

For focused queue and cache comparisons, run
`node tests/effect/persistence_exit.mjs target/effect-reference/node_modules`.
It compares the Effect retry schedule and serialized cause, exercises mixed
success and failure batches, cache invalidation and independent TTLs. Run
`bin/derp test tests/database/recovery.derp -I libs/testing --filter outbox_` to exercise two real publishers,
a stale lease owner and process death inside both outbox publication and
result acknowledgement. The surviving cleanup worker also checks a
separate queue with an expired final attempt and no taker. This creates a temporary PostgreSQL cluster and a
file-backed SQLite database, using independent ASan-instrumented workers.
Put PostgreSQL binaries on PATH, for example with
`export PATH="$PWD/target/pg/usr/bin:$PATH"` from the repository root.

Run `node libs/persistence/tests/outbox.mjs target/effect-reference/node_modules`
with the same prerequisites as the shared SQL comparison. The
[outbox comparison](../tests/outbox.mjs) checks outer rollback after a
successful savepoint. It kills each Effect and [Miri producer](../tests/outbox.derp)
in the first commit hook, before the queue wakeup. Fresh connections recover
the business row and the original job on file SQLite and private PostgreSQL.
Both workers observe attempts one and two. A late acknowledgement leaves
the second lease intact. Effect ignores the stale update. The native outbox
reports `LostLease` and skips the result callback.

The [provider comparison](../../../tests/effect/persistence_providers.mjs)
needs Redis or Valkey with its CLI on PATH. It runs one Miri filter,
compares injected key-value and local cache traces, exercises invalidation
during lookup and cancellation during SQL checkout, and exchanges mixed
causes and batched exits through a temporary loopback server.

```sh
node tests/effect/persistence_providers.mjs target/effect-reference/node_modules --miri
```

For typed persistence and shared caches, run

```sh
node tests/effect/persistable.mjs target/effect-reference/node_modules --miri
node tests/effect/shared_persisted_cache.mjs target/effect-reference/node_modules --miri
```

The first compares raw and typed batches on memory and SQLite, exchanges
exits with Effect in a shared SQLite file, and checks result lengths before
decoding. It holds cleanup until the batch returns, then tests replacement
writes, one failed delete and scope shutdown. Aborting SQL triggers and a
renamed table exercise diagnostics, failure retention and recovery. The
cache checks include construction defaults and per-call service overrides.

The second checks shared SQL reads, detached observers, typed failure replay, and the
service values used on memory hits and after eviction. A custom provider
exercises failed reads, writes and invalidation with default and zero
failure lifetimes. The SQL comparison seeds 1,001 expired rows across two
namespaces, adds another during cleanup and rejects one delete with a
trigger. It compares physical row counts through retry and scope exit.
Effect uses its test clock. DerpL uses the system clock and a five-millisecond
interval for the retry, then checks shutdown with the default interval.

## Throughput check

From the repository root run `bun bench/persistent_queue/run.ts`. This builds
the release binary, uses fresh SQLite files under `target` with WAL and NORMAL
synchronization, and checks delivery counts and a payload checksum. It publishes
2,048 JSON jobs in one transaction. Timed consumption includes claiming a batch,
decoding the payloads and acknowledging each job separately. The script compares
batch sizes 1 and 32 with direct prepared statements in `bun:sqlite`. Both sides
take their SQL from the queue implementation. Reported times are medians of
five runs after two warm-ups. Bun's embedded SQLite version can differ from the
system library. The test excludes downstream work such as sending a request.
