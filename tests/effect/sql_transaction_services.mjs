import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Exit, Deferred, Fiber, Tracer } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const expected = []

await withSqlite(first => withSqliteProgram(first))
function withSqliteProgram(first) {
  return Effect.gen(function* () {
    // The second connection is retained by its own withSqlite scope.
    yield* Effect.promise(() => withSqlite(second => compare(first,second)))
  })
}
function compare(first,second) {
  return Effect.gen(function* () {
    let outer, stale
    const db = yield* first.reserve
    const other = yield* second.reserve
    let acquired = db
    const orders = yield* SqlClient.make({
      driver: 'node:sqlite', acquirer: Effect.sync(() => acquired),
      compiler: Statement.makeCompilerSqlite(), transactionService: SqlClient.TransactionConnection(10000),
      spanAttributes: [['db.namespace','accounts']], beginTransaction: 'BEGIN IMMEDIATE',
      releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id,
      onCommitFailure: conn => conn.executeUnprepared('ROLLBACK',[])
    })
    yield* orders.withTransaction(Effect.gen(function* () {
      outer = yield* orders.transactionService
      acquired = other
      assert.equal(yield* orders.reserve,other)
      acquired = db
      yield* orders`CREATE TABLE entries(n INTEGER)`
      yield* orders`INSERT INTO entries VALUES (1)`
      yield* second.withTransaction(Effect.gen(function* () {
        const right = yield* second.transactionService
        assert.equal(yield* SqlClient.activeTransactionConnection(right),other)
        assert.equal(yield* SqlClient.activeTransactionConnection(yield* orders.transactionService),db)
        yield* second`CREATE TABLE entries(n INTEGER)`
        yield* second`INSERT INTO entries VALUES (9)`
        assert.equal((yield* orders`SELECT sum(n) AS n FROM entries`)[0].n,1)
        assert.equal((yield* second`SELECT sum(n) AS n FROM entries`)[0].n,9)
        expected.push('independent')
      }))
      stale = yield* orders.withTransaction(orders.transactionService)
      yield* orders.withTransaction(Effect.gen(function* () {
        assert.equal(stale[1],(yield* orders.transactionService)[1])
        assert(Exit.isFailure(yield* Effect.exit(SqlClient.activeTransactionConnection(stale))))
        expected.push('stale')
      }))
      const ready = yield* Deferred.make()
      const release = yield* Deferred.make()
      const one = yield* Effect.forkChild(orders.withTransaction(Effect.gen(function* () {
        yield* orders`INSERT INTO entries VALUES (20)`
        yield* orders.afterCommit(Effect.sync(() => expected.push('unexpected hook')))
        yield* Deferred.succeed(ready,undefined)
        yield* Deferred.await(release)
        return yield* Effect.fail('undo')
      })))
      yield* Deferred.await(ready)
      const ignored = orders.withTransaction(Effect.sync(() => expected.push('unexpected entry')))
      const two = yield* Effect.forkChild(ignored)
      const three = yield* Effect.forkChild(orders.withTransaction(Effect.gen(function* () {
        assert.equal((yield* orders`SELECT sum(n) AS n FROM entries`)[0].n,1)
        yield* orders`INSERT INTO entries VALUES (4)`
        yield* orders.afterCommit(Effect.sync(() => expected.push('committed')))
      })))
      assert(Exit.isFailure(yield* Effect.exit(ignored.pipe(Effect.timeout(15)))))
      yield* Fiber.interrupt(two)
      yield* Deferred.succeed(release,undefined)
      assert.equal(yield* Effect.flip(Fiber.join(one)),'undo')
      yield* Fiber.join(three)
      assert.equal((yield* orders`SELECT sum(n) AS n FROM entries`)[0].n,5)
      expected.push('siblings')
    }))
    assert(Exit.isFailure(yield* Effect.exit(SqlClient.activeTransactionConnection(outer))))
    expected.push('ended')
    const spans = []
    const base = yield* Effect.tracer
    const tracer = Tracer.make({ ...base,span(options) {
      const span = base.span(options)
      if (span.name === 'sql.transaction' || span.name.endsWith(' accounts')) spans.push(span)
      return span
    } })
    yield* orders`PRAGMA foreign_keys=ON`
    yield* Effect.gen(function* () {
      yield* orders.withTransaction(Effect.gen(function* () {
        assert.equal(yield* Effect.flip(orders.withTransaction(Effect.fail(7))),7)
        yield* orders.withTransaction(Effect.void)
      }))
      const failed = yield* Effect.exit(orders.withTransaction(Effect.gen(function* () {
        yield* orders`CREATE TABLE owner(id INTEGER PRIMARY KEY)`
        yield* orders`CREATE TABLE child(ref INTEGER REFERENCES owner(id) DEFERRABLE INITIALLY DEFERRED)`
        yield* orders`INSERT INTO child VALUES(99)`
      })))
      assert(Exit.isFailure(failed))
    }).pipe(Effect.withTracer(tracer),Effect.provideService(Statement.SpanPropagationEnabled,true))
    for (const span of spans) {
      const parent = spans.indexOf(span.parent.value) + 1
      const op = span.kind === 'client' ? '/' + span.attributes.get('db.operation.name')
        : span.attributes.has('db.client.connection.wait_time_ms') ? '/wait' : ''
      expected.push(span.name + '/' + parent + '/' + (Exit.isFailure(span.status.exit) ? 'failed' : 'ok') + op)
    }
  })
}
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','libs/sql/tests/transaction_services.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_transaction_services'
],{ cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',timeout:45000 })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_transaction_services$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS sql_transaction_services (' + expected.length + ' matching transaction and span events)')
