// Inspect real Effect SQL rows, and observe the marker delivered to a store
// by the factory when the stored value does not fit the consumer schema.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Schema, Schedule } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))

const reference = await withSqlite(sql => Effect.gen(function* () {
  const store = yield* Queue.PersistedQueueStore
  const exits = []
  const observed = {
    ...store,
    take: options => Effect.gen(function* () {
      const row = yield* store.take(options)
      yield* Effect.addFinalizer(exit => Effect.sync(() => {
        exits.push(Exit.isFailure(exit) && Queue.isDeadLetterCause(exit.cause))
      }))
      return row
    })
  }
  const factory = yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, observed))
  const config = { name: 'journal', maxAttempts: 3, retrySchedule: Schedule.spaced(0) }
  const malformed = yield* factory.make({ ...config, schema: Schema.Boolean })
  const q = yield* factory.make({ ...config, schema: Schema.Int })
  yield* malformed.offer(false, { id: 'invalid' })
  yield* q.offer(41, { id: 'held' })
  const inspect = id => sql`select attempts, state, last_failure from effect_queue where id=${id}`
  assert.equal(yield* Effect.flip(q.take(() => Effect.fail(503))), 503)
  const [bad] = yield* inspect('invalid')
  const [failed] = yield* inspect('held')
  assert.equal(bad.state, 'failed')
  assert.equal(bad.attempts, 1)
  assert.ok(bad.last_failure)
  assert.match(failed.last_failure, /503/)
  assert.equal(failed.state, 'pending')
  yield* Effect.exit(q.take(() => Effect.interrupt))
  const [interrupted] = yield* inspect('held')
  assert.deepEqual(interrupted, failed)
  assert.equal(yield* q.take(n => Effect.succeed(n)), 41)
  const [done] = yield* inspect('held')
  assert.equal(done.last_failure, failed.last_failure)
  assert.equal(done.state, 'completed')
  yield* q.offer(42, { id: 'invalid', deduplicate: 'untilExecuted' })
  const [replacement] = yield* inspect('invalid')
  assert.equal(replacement.last_failure, null)
  assert.equal(replacement.attempts, 0)
  assert.equal(yield* Effect.flip(q.take(() => Effect.fail('retryable'))), 'retryable')
  yield* q.take(() => Effect.void)
  const [saved] = yield* inspect('invalid')
  assert.match(saved.last_failure, /retryable/)
  assert.deepEqual(exits, [true, false, false, false, false, false])
  return [failed.last_failure.match(/503/)[0], saved.last_failure.match(/retryable/)[0]].join(',')
}).pipe(Effect.provide(Queue.layerStoreSql({ pollInterval: 2, lockExpiration: 1000, lockRefreshInterval: 20 }))))

const mode = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode,'--filter','queue_journal'], {
  encoding: 'utf8', env: { ...process.env, DERP_EFFECT_QUEUE_FAILURES: reference }
})
assert.match(output, /^PASS queue_journal$/m)
process.stdout.write(output)
