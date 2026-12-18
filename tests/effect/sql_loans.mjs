// The transaction and all its callbacks compete for a single permit.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Exit, Semaphore } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const expected = []
const db = new DatabaseSync(':memory:')
const execute = (text,params) => Effect.sync(() => db.prepare(text).all(...params))
const connection = {
  execute, executeUnprepared: execute, executeRaw: execute,
  executeValuesUnprepared: (text,params) => Effect.sync(() => {
    const stmt = db.prepare(text)
    stmt.setReturnArrays(true)
    return stmt.all(...params)
  })
}
const main = Effect.gen(function* () {
  const permit = yield* Semaphore.make(1)
  let first = true
  const transactionAcquirer = Effect.acquireRelease(Effect.gen(function* () {
    yield* permit.take(1)
    expected.push('transaction')
    return connection
  }),() => Effect.gen(function* () {
    yield* permit.release(1)
    if (first) {
      first = false
      expected.push('release-error')
      return yield* Effect.die('failed release')
    }
    expected.push('release')
  }))
  const borrower = run => permit.withPermit(Effect.gen(function* () {
    expected.push('borrow')
    return yield* Effect.ensuring(run(connection),Effect.sync(() => { expected.push('release') }))
  }))
  const sql = yield* SqlClient.make({
    driver: 'sqlite3', acquirer: transactionAcquirer, transactionAcquirer, borrower,
    compiler: Statement.makeCompilerSqlite(), spanAttributes: [],
    releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id
  })
  const later = n => sql.afterCommit(sql`INSERT INTO events VALUES(${n})`)
  yield* sql`CREATE TABLE events(n INTEGER)`
  const lost = yield* Effect.exit(sql.withTransaction(Effect.gen(function* () {
    yield* later(2)
    yield* sql.withTransaction(later(3))
    yield* Effect.flip(sql.withTransaction(Effect.andThen(later(9),Effect.fail('rollback'))))
    return yield* sql`INSERT INTO events VALUES(1) RETURNING 'owned'`.raw
  })))
  assert(Exit.isFailure(lost))
  const rows = yield* sql.withTransaction(Effect.gen(function* () {
    yield* later(5)
    return yield* sql`INSERT INTO events VALUES(4) RETURNING n,'saved' AS label`.raw
  }))
  expected.push(rows[0].label)
  yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    yield* later(7)
    yield* sql`INSERT INTO events VALUES(6)`
    return yield* Effect.fail('rollback')
  })))
  const values = yield* sql`SELECT n FROM events ORDER BY rowid`.valuesUnprepared
  assert.deepEqual(values,[[1],[2],[3],[4],[5]])
  expected.push(values.flat().join(''))
})
try {
  await Effect.runPromise(main.pipe(Effect.scoped,Effect.provide(Reactivity.layer),Effect.timeout(5000)))
} finally { db.close() }
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','libs/sql/tests/loans.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_pool_loans'
], { cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8',timeout: 20000 })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_pool_loans$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS sql_pool_loans (' + expected.length + ' matching lease, callback and result traces)')
