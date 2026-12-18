// Interrupt the scoped checkout, join its release and use the same SQLite
// database again. A late native loan must not execute a cancelled write.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Deferred, Effect, Exit, Fiber, Stream } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const expected = []
const main = Effect.gen(function* () {
  for (const kind of ['borrow','stream','reserve','transaction','borrow']) {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('CREATE TABLE jobs AS SELECT 42 AS n')
      const gate = yield* Deferred.make()
      let opening = true
      const connection = { execute: text => Effect.sync(() => db.prepare(text).all()) }
      const acquire = label => Effect.suspend(() => {
        if (!opening) return Effect.succeed(connection)
        opening = false
        expected.push(label)
        return Effect.andThen(Deferred.succeed(gate,undefined),Effect.never).pipe(
          Effect.ensuring(Effect.sync(() => { expected.push('release') })))
      })
      const sql = yield* SqlClient.make({
        driver: 'node:sqlite', compiler: Statement.makeCompilerSqlite(),spanAttributes: [],
        acquirer: acquire('stream'), transactionAcquirer: acquire(kind==='reserve' ? 'reserve' : 'transaction'),
        borrower: run => Effect.flatMap(acquire('borrow'),run)
      })
      const query = sql`SELECT n FROM jobs`
      const operation = kind === 'stream' ? Stream.runCollect(query.stream)
        : kind === 'reserve' ? Effect.scoped(sql.reserve)
        : kind === 'transaction' ? sql.withTransaction(Effect.void)
        : expected.length === 0 ? sql`INSERT INTO jobs VALUES(2)` : query
      const waiter = yield* Effect.forkChild(operation,{startImmediately:true})
      yield* Deferred.await(gate)
      yield* Fiber.interrupt(waiter)
      assert(Exit.isFailure(yield* Fiber.await(waiter)))
      assert.equal(expected.at(-1),'release')
      assert.equal((yield* sql`SELECT sum(n) AS n FROM jobs`)[0].n,42)
      expected.push('reuse')
    } finally { db.close() }
  }
})
await Effect.runPromise(main.pipe(Effect.scoped,Effect.provide(Reactivity.layer),Effect.timeout(8000)))
const run = spawnSync(process.env.DERP ?? 'bin/derp',[
  'miri','--test','libs/sql/tests/admission.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_admission'
],{encoding:'utf8',timeout:60000})
assert.equal(run.status,0,run.stdout+run.stderr)
assert.match(run.stdout,/^PASS sql_admission$/m)
assert.deepEqual(run.stdout.split(/\r?\n/).filter(s=>s && !s.startsWith('PASS ') && !s.includes(' passed,')),expected)
console.log('PASS sql_admission',expected.length,'checkout, release and reuse events')
