// SQLite's authorizer rejects an actual ROLLBACK command. The first
// borrower after a failed cleanup must retry cleanup on the same connection.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync, constants } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules','../package.json'))
const { Effect, Exit, Semaphore } = await import(req.resolve('effect'))
const { SqlClient, SqlError, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))

const db = new DatabaseSync(':memory:')
const controls = []
let rejections = 0
db.setAuthorizer((action,operation) => {
  if (action === constants.SQLITE_TRANSACTION && operation === 'ROLLBACK' && rejections > 0) {
    --rejections
    return constants.SQLITE_DENY
  }
  return constants.SQLITE_OK
})
const execute = (text,params) => Effect.try({
  try() {
    if (/^(BEGIN|SAVEPOINT|RELEASE|ROLLBACK|COMMIT)/.test(text)) controls.push(text)
    return db.prepare(text).all(...params)
  },
  catch: cause => new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { operation: text }) })
})
const connection = { execute, executeUnprepared: execute }
const main = Effect.gen(function* () {
  const semaphore = yield* Semaphore.make(1)
  const sql = yield* SqlClient.make({
    ...SqlClient.makeSqliteAcquirers({
      connection: Effect.succeed(connection), semaphore, isTransaction: () => db.isTransaction
    }),
    driver: 'node:sqlite', spanAttributes: [], compiler: Statement.makeCompilerSqlite(),
    beginTransaction: 'BEGIN IMMEDIATE', releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id
  })
  yield* Effect.scoped(Effect.gen(function* () {
    const leased = yield* sql.reserve
    assert.equal(leased,connection)
    yield* leased.execute('PRAGMA foreign_keys=ON',[])
    yield* leased.execute('CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY)',[])
    yield* leased.execute('CREATE TEMP TABLE child(ref INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)',[])
    yield* leased.execute('CREATE TEMP TABLE counter(n BIGINT)',[])
    yield* leased.execute('INSERT INTO counter VALUES(41)',[])
  }))
  const read = sql`SELECT n FROM counter`.pipe(Effect.map(rows => rows[0].n))
  yield* sql.withTransaction(sql.withTransaction(read).pipe(
    Effect.provideService(SqlClient.BeginTransaction,'BEGIN EXCLUSIVE')
  )).pipe(Effect.provideService(SqlClient.BeginTransaction,'BEGIN DEFERRED'))
  assert.deepEqual(controls, ['BEGIN DEFERRED','SAVEPOINT effect_sql_1','RELEASE SAVEPOINT effect_sql_1','COMMIT'])
  const failed = sql.withTransaction(Effect.gen(function* () {
    yield* sql`INSERT INTO child VALUES(9)`
    yield* sql`UPDATE counter SET n=100`
  }))
  assert(Exit.isFailure(yield* Effect.exit(failed)))
  assert(!db.isTransaction)
  assert.deepEqual(controls.slice(-3), ['BEGIN IMMEDIATE','COMMIT','ROLLBACK'])
  const before = yield* read
  controls.length = 0
  rejections = 2
  assert(Exit.isFailure(yield* Effect.exit(failed)))
  assert(db.isTransaction)
  assert(Exit.isFailure(yield* Effect.exit(Effect.scoped(sql.reserve))))
  assert(db.isTransaction)
  assert.equal(yield* read,before)
  assert(!db.isTransaction)
  assert.deepEqual(controls.slice(-4),['COMMIT','ROLLBACK','ROLLBACK','ROLLBACK'])
  yield* sql.withTransaction(sql`UPDATE counter SET n=n+1`)
  return [before,yield* read].join('/')
})

let trace
try {
  trace = await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(8000)))
} finally {
  db.close()
}
assert.equal(trace,'41/42')
const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','sql_reservation'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SQL_RESERVE: trace }
})
assert.match(output,/^PASS sql_reservation$/m)
assert.match(output,/^PASS sql_reservation_driver$/m)
const attempted = output.split(/\r?\n/).filter(s=>s.startsWith("plain ")).map(s=>s.slice(6))
assert.deepEqual(attempted,controls)
process.stdout.write(output)
