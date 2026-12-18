// SQLite can roll a transaction back while Effect still holds its service.
// Check that the callback cannot subsequently write through that connection.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules','../package.json'))
const { Effect, Exit } = await import(req.resolve('effect'))
const { SqlClient, SqlError, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const db = new DatabaseSync(':memory:')
const execute = (text,params) => Effect.flatMap(SqlClient.SafeIntegers, big => Effect.try({
  try() {
    const query = db.prepare(text)
    query.setReadBigInts(big)
    return query.all(...params)
  },
  catch: cause => new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { operation: text }) })
}))
const connection = { execute, executeUnprepared: execute }
const main = Effect.gen(function* () {
  const sql = yield* SqlClient.make({
    driver: 'node:sqlite', acquirer: Effect.succeed(connection), compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [], isTransaction: () => db.isTransaction,
    releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id,
    onCommitFailure: () => execute('ROLLBACK', [])
  })
  assert.equal(sql.safe,sql)
  assert.equal(sql['~effect/sql/SqlClient'],'~effect/sql/SqlClient')
  const other = yield* SqlClient.make({
    driver: 'node:sqlite', acquirer: Effect.succeed(connection), compiler: Statement.makeCompilerSqlite(), spanAttributes: []
  })
  assert.notEqual(sql.transactionService.key,other.transactionService.key)
  let ended
  yield* sql.safe.withTransaction(Effect.gen(function* () {
    const outer = yield* sql.transactionService
    assert.deepEqual(outer,[connection,0])
    assert.equal((yield* Effect.serviceOption(other.transactionService))._tag,'None')
    yield* sql.withTransaction(Effect.gen(function* () {
      ended = yield* sql.safe.transactionService
      assert.deepEqual(ended,[connection,1])
      assert.equal(yield* SqlClient.activeTransactionConnection(ended),connection)
    }))
    assert.equal(yield* sql.transactionService,outer)
    assert.equal((yield* Effect.flip(SqlClient.activeTransactionConnection(ended))).reason._tag,'UnknownError')
  }))
  yield* sql`CREATE TEMP TABLE active_ids(n BIGINT PRIMARY KEY)`
  yield* sql`INSERT INTO active_ids VALUES(1)`
  let hooks = 0
  const result = yield* Effect.exit(sql.withTransaction(Effect.gen(function* () {
    yield* sql.afterCommit(Effect.sync(() => hooks++))
    yield* sql.safe`INSERT INTO active_ids VALUES(2)`
    yield* Effect.flip(sql`INSERT OR ROLLBACK INTO active_ids VALUES(1)`)
    assert.equal(db.isTransaction,false)
    const error = yield* Effect.flip(sql`INSERT INTO active_ids VALUES(4)`)
    assert.equal(error.reason._tag,'UnknownError')
    assert.match(error.message,/already ended/)
    yield* Effect.flip(sql.batch([sql`INSERT INTO active_ids VALUES(3)`]))
    yield* Effect.flip(sql.withTransaction(Effect.void))
    return yield* Effect.fail('rolled back')
  })))
  assert(Exit.isFailure(result))
  assert.equal(hooks,0)
  yield* sql.withTransaction(sql`INSERT INTO active_ids VALUES (9007199254740993),(9223372036854775807),(-9223372036854775808)`)
  const rows = yield* sql`SELECT n FROM active_ids ORDER BY n`.pipe(Effect.provideService(SqlClient.SafeIntegers,true))
  assert(rows.every(row => typeof row.n === 'bigint'))
  yield* sql`CREATE TABLE commit_values(n INTEGER)`
  const hook = n => sql.afterCommit(sql.withTransaction(sql`INSERT INTO commit_values SELECT ${n}`))
  const increment = (statement, make) => Effect.succeed(make`${statement} + 1`)
  const value = yield* sql.withTransaction(Effect.gen(function* () {
    yield* sql.withTransaction(hook(40)).pipe(Effect.provideService(Statement.CurrentTransformer, increment))
    const dropped = yield* Effect.flip(sql.withTransaction(Effect.andThen(hook(77), Effect.fail(11))))
    assert.equal(dropped, 11)
    yield* hook(42)
    return 'owned'
  }))
  assert.equal(value, 'owned')
  yield* sql`PRAGMA foreign_keys=ON`
  yield* sql`CREATE TABLE parents(id INTEGER PRIMARY KEY)`
  yield* sql`CREATE TABLE children(id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)`
  const failure = yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    yield* hook(99)
    yield* sql`INSERT INTO children VALUES(9)`
    return 'discard'
  })))
  assert.equal(failure.reason.operation, 'COMMIT')
  assert.equal((yield* sql`SELECT count(*) AS n FROM children`)[0].n, 0)
  yield* sql`INSERT INTO parents VALUES(1)`
  yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    yield* hook(66)
    yield* sql.withTransaction(Effect.andThen(hook(55), sql`INSERT OR ROLLBACK INTO parents VALUES(1)`))
  })))
  yield* sql.withTransaction(hook(43))
  const hooksRun = (yield* sql`SELECT n FROM commit_values ORDER BY rowid`).map(row => row.n)
  assert.deepEqual(hooksRun, [41, 42, 43])
  const mixed = yield* Effect.exit(sql.withTransaction(sql.withTransaction(Effect.gen(function* () {
    yield* sql`RELEASE effect_sql_1`
    return yield* Effect.fail(23)
  }))))
  assert.deepEqual(mixed.cause.reasons.map(reason => reason._tag), ['Die', 'Die'])
  assert.match(mixed.cause.reasons[1].defect.reason.operation, /ROLLBACK TO SAVEPOINT/)
  return { trace: rows.map(row => row.n).join(','), outcomes: [...hooksRun, mixed.cause.reasons[0].defect].join(',') }
})
let resultTrace
try {
  resultTrace = await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(8000)))
} finally { db.close() }
const { trace, outcomes } = resultTrace
assert.equal(outcomes,'41,42,43,23')
assert.equal(trace,'-9223372036854775808,1,9007199254740993,9223372036854775807')
const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','active_connection'], {
  encoding: 'utf8', env: { ...process.env, DERP_EFFECT_ACTIVE_SQL: trace, DERP_EFFECT_OUTCOMES: outcomes }
})
assert.match(output,/^PASS active_connection$/m)
process.stdout.write(output)
