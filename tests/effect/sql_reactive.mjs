// The same subscription lifecycle through Effect SqlClient and DerpL.
// Gates order the read and writers without assumptions about scheduling.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Deferred, Queue, Stream, Option } = await import(req.resolve('effect'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))

const trace = await withSqlite(sql => Effect.gen(function* () {
  const events = []
  const changes = Reactivity
  const started = yield* Deferred.make()
  const resume = yield* Deferred.make()
  yield* sql`CREATE TABLE ledger (id INTEGER PRIMARY KEY, balance INTEGER)`
  yield* sql`INSERT INTO ledger VALUES (1,0)`
  const read = sql`SELECT balance FROM ledger WHERE id=1`.pipe(Effect.map(rows => rows[0].balance))
  const write = n => changes.mutation(sql`UPDATE ledger SET balance=${n} WHERE id=1`, { ledger: [1] })
  let calls = 0
  const mail = yield* sql.reactiveMailbox(['ledger:1'], Effect.gen(function* () {
    const value = yield* read
    if (calls++ === 0) {
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(resume)
    }
    if (value === 4) return yield* Effect.fail('failed')
    return value
  }))
  yield* Deferred.await(started)
  yield* write(1)
  yield* write(2)
  yield* Deferred.succeed(resume, undefined)
  events.push(yield* Queue.take(mail), yield* Queue.take(mail))
  yield* changes.invalidate({ ledger: [2] })
  yield* Effect.flip(changes.mutation(Effect.fail("ignored"),["ledger:1"]))
  yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    yield* sql.withTransaction(changes.invalidate(['ledger:1']))
    return yield* Effect.fail('rollback')
  })))
  yield* sql.withTransaction(Effect.gen(function* () {
    yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
      yield* changes.invalidate(['ledger:1'])
      return yield* Effect.fail('discard')
    })))
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql`UPDATE ledger SET balance=3 WHERE id=1`
      yield* changes.invalidate(['ledger:1','ledger:1'])
    }))
    assert(Option.isNone(yield* Queue.poll(mail)))
    assert.equal(calls, 2)
  }))
  events.push(yield* Queue.take(mail))
  assert.equal(calls, 3)
  yield* write(4)
  events.push(yield* Effect.flip(Queue.take(mail)))
  yield* sql.reactive(['ledger'], read).pipe(Stream.runForEachWhile(n => Effect.gen(function* () {
    events.push(n)
    if (n === 5) return false
    yield* write(5)
    return true
  })))
  assert.equal(calls, 4)
  return events.join('/')
}))
assert.equal(trace,'0/2/3/failed/4/5')

const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','sql_reactive'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SQL_REACTIVE: trace }
})
assert.match(output,/^PASS sql_reactive$/m)
process.stdout.write(output)
