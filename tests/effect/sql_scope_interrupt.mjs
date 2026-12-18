// SQLite owns the data. A suspended driver operation makes interruption
// deterministic without running a blocking SQLite call on the JS thread.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Deferred, Effect, Exit, Fiber, RequestResolver, Schema, Semaphore, Stream } = await import(req.resolve('effect'))
const { SqlClient, SqlResolver, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const db = new DatabaseSync(':memory:')
const start = effect => Effect.forkChild(effect, { startImmediately: true })
const main = Effect.gen(function* () {
  const pulling = yield* Deferred.make()
  let stopped = 0
  const suspend = Effect.andThen(Deferred.succeed(pulling, undefined), Effect.never).pipe(
    Effect.onInterrupt(() => Effect.sync(() => { stopped++ })))
  const execute = (text, args) => Effect.sync(() => db.prepare(text).all(...args))
  const connection = {
    execute, executeUnprepared: execute,
    executeStream: (text, args) => text === 'SELECT slow()'
      ? Stream.fromEffect(suspend)
      : Stream.fromIterableEffect(execute(text, args))
  }
  const sql = yield* SqlClient.make({
    ...SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(connection), semaphore: yield* Semaphore.make(1), isTransaction: () => db.isTransaction
    }),
    driver: 'node:sqlite', compiler: Statement.makeCompilerSqlite(), spanAttributes: []
  })
  yield* sql`CREATE TEMP TABLE events(n INTEGER)`
  yield* sql`INSERT INTO events VALUES(11)`
  const written = yield* Deferred.make()
  const txn = yield* start(sql.withTransaction(Effect.gen(function* () {
    yield* sql`INSERT INTO events VALUES(100)`
    yield* Deferred.succeed(written, undefined)
    yield* Effect.never
  })))
  yield* Deferred.await(written)
  const waiting = yield* start(Effect.scoped(sql.reserve))
  yield* Fiber.interrupt(waiting)
  assert(Exit.isFailure(yield* Fiber.await(waiting)))
  yield* Fiber.interrupt(txn)
  const trace = [(yield* sql`SELECT sum(n) AS n FROM events`)[0].n]
  const rows = yield* start(Stream.runCollect(sql`SELECT slow()`.stream))
  yield* Deferred.await(pulling)
  yield* Fiber.interrupt(rows)
  assert.equal(stopped, 1)
  trace.push((yield* sql`SELECT 13 AS n`)[0].n)
  trace.push((yield* sql`SELECT 1 AS n UNION ALL SELECT 2`.stream.pipe(Stream.take(1),Stream.runCollect)).length)

  // Before cutoff a request can be removed. After cutoff runAll is no
  // longer in the pending map, even if its final observer is interrupted.
  for (const all of [false,true]) {
    const gate = yield* Deferred.make()
    const started = yield* Deferred.make()
    const release = yield* Deferred.make()
    const complete = yield* Deferred.make()
    const resolver = SqlResolver.ordered({
      Request: Schema.Int, Result: Schema.Struct({ n: Schema.Int }),
      execute: ids => Effect.gen(function* () {
        assert.deepEqual(ids,[5,7])
        yield* Deferred.succeed(started,undefined)
        yield* Deferred.await(release)
        const out = yield* sql`SELECT value AS n FROM json_each(${JSON.stringify(ids)}) ORDER BY key`
        yield* Deferred.succeed(complete,undefined)
        return out
      })
    }).pipe(RequestResolver.setDelayEffect(Deferred.await(gate)))
    const queued = yield* start(SqlResolver.request(3,resolver))
    const first = yield* start(SqlResolver.request(5,resolver))
    const last = yield* start(SqlResolver.request(7,resolver))
    yield* Fiber.interrupt(queued)
    yield* Deferred.succeed(gate,undefined)
    yield* Deferred.await(started)
    yield* Fiber.interrupt(first)
    if (all) yield* Fiber.interrupt(last)
    yield* Deferred.succeed(release,undefined)
    yield* Deferred.await(complete)
    if (!all) trace.push((yield* Fiber.join(last)).n)
  }
  trace.push((yield* sql`SELECT 23 AS n`)[0].n)
  return trace.join('/')
})
let trace
try {
  trace = await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(8000)))
} finally { db.close() }
assert.equal(trace,'11/13/1/7/23')
// The consumer must be able to interrupt a concurrent sqlite3_step.
const miri = process.argv.includes('--miri')
if (miri) console.error('sql_scope_interrupt requires native threads for SQLite cancellation')
const target = miri
  ? ['libs/sql/tests/interruption.derp','-I','libs/sql','-I','libs/postgres','-I','libs/sqlite','-lpq','-lsqlite3']
  : ['libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'test',...target,'--filter','sql_scope_interrupt'
], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SQL_SCOPE: trace }
})
assert.match(output,/^PASS sql_scope_interrupt$/m)
process.stdout.write(output)
