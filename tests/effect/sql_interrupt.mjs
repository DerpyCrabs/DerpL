// The reference adapter holds one statement open until its fiber is
// interrupted. DerpL interrupts actual SQLite VM and libpq operations.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Deferred, Effect, Fiber } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const db = new DatabaseSync(':memory:')
const main = Effect.gen(function* () {
  const started = yield* Deferred.make()
  let cancelled = false
  const execute = (text, args) => text === 'SELECT slow()'
    ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never).pipe(
      Effect.onInterrupt(() => Effect.sync(() => { cancelled = true })))
    : Effect.sync(() => db.prepare(text).all(...args))
  const connection = { execute, executeUnprepared: execute }
  const sql = yield* SqlClient.make({
    driver: 'node:sqlite', acquirer: Effect.succeed(connection), compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [], releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id
  })
  yield* sql`CREATE TEMP TABLE events(n BIGINT PRIMARY KEY)`
  yield* sql`INSERT INTO events VALUES(1)`
  const total = Effect.map(sql`SELECT sum(n) AS n FROM events`, ([row]) => row.n)
  const before = yield* sql.withTransaction(Effect.gen(function* () {
    yield* sql.afterCommit(sql`INSERT INTO events VALUES(10)`)
    const inner = yield* Effect.forkChild(sql.withTransaction(Effect.gen(function* () {
      yield* sql.afterCommit(sql`INSERT INTO events VALUES(100)`)
      yield* sql`INSERT INTO events VALUES(20)`
      yield* sql`SELECT slow()`
    })))
    yield* Deferred.await(started)
    yield* Fiber.interrupt(inner)
    assert(cancelled)
    const n = yield* total
    yield* sql`INSERT INTO events VALUES(2)`
    return n
  }))
  const committed = yield* total
  yield* sql.withTransaction(sql.batch([sql`INSERT INTO events VALUES(4)`, sql`SELECT 1`, sql`SELECT 3`]))
  return [before, committed, yield* total].join('/')
})

let trace
try {
  trace = await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(8000)))
} finally { db.close() }
assert.equal(trace,'1/13/17')
// Miri cannot run the cancelling thread while sqlite3_step is in progress.
const miri = process.argv.includes('--miri')
if (miri) console.error('sql_interrupt requires native threads for SQLite cancellation')
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'test','tests/database/sql_interrupt.derp','-I','libs/postgres','-I','libs/sqlite','-I','libs/sql',
  '-lpq','-lsqlite3',...(miri ? [] : ['--sanitize']),'--filter','sql_interrupt'
], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SQL_INTERRUPT: trace }
})
assert.match(output,/^PASS sql_interrupt$/m)
process.stdout.write(output)
