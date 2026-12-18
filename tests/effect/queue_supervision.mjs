import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Schema, Schedule, Layer } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))

const scenario = Effect.gen(function* () {
  const q = yield* Queue.make({ name: 'supervised', schema: Schema.Int, maxAttempts: 2, retrySchedule: Schedule.spaced(0) })
  yield* q.offer(7, { id: 'one' })
  yield* q.offer(9, { id: 'one' })
  const attempts = []
  const take = effect => q.take((item, meta) => {
    assert.equal(item, 7)
    attempts.push(meta.attempts)
    return effect
  })
  assert.equal(yield* Effect.flip(take(Effect.fail(503))), 503)
  const interrupted = yield* Effect.exit(take(Effect.interrupt))
  assert.ok(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause))
  assert.equal(yield* take(Effect.succeed(7)), 7)
  assert.deepEqual(attempts, [1, 2, 2])
  return attempts
})

const memory = await Effect.runPromise(scenario.pipe(Effect.provide(Queue.layer.pipe(Layer.provide(Queue.layerStoreMemory)))))
const reference = await withSqlite(sql => Effect.gen(function* () {
  // RAISE(FAIL) preserves the trigger's earlier marker and rejects this
  // update. Each transition encounters one real SQLite statement failure.
  yield* sql`CREATE TEMP TABLE faults(step TEXT PRIMARY KEY)`
  for (const [step, condition] of [
    ['poll', 'NEW.attempts > OLD.attempts'],
    ['retry', 'NEW.last_failure IS NOT NULL AND OLD.last_failure IS NULL'],
    ['refund', 'NEW.attempts < OLD.attempts'],
    ['ack', "NEW.state = 'completed'"]
  ]) {
    yield* sql.unsafe(`CREATE TEMP TRIGGER fail_${step} BEFORE UPDATE ON effect_queue
      WHEN ${condition} AND NOT EXISTS (SELECT 1 FROM faults WHERE step = '${step}')
      BEGIN INSERT INTO faults VALUES ('${step}'); SELECT RAISE(FAIL, 'transient ${step}'); END`)
  }
  const attempts = yield* scenario
  assert.deepEqual((yield* sql`SELECT step FROM faults ORDER BY rowid`).map(r => r.step), ['poll', 'retry', 'refund', 'ack'])
  const [row] = yield* sql`SELECT state, attempts FROM effect_queue WHERE id='one'`
  assert.equal(row.state, 'completed')
  assert.equal(row.attempts, 2)
  return attempts
}).pipe(Effect.provide(Queue.layer.pipe(Layer.provide(Queue.layerStoreSql({ pollInterval: 5, lockExpiration: 3000, lockRefreshInterval: 50 }))))))
assert.deepEqual(reference, memory)
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode,'--filter','queue_supervision'], {
  encoding: 'utf8', env: { ...process.env, DERP_QUEUE_RETRY: reference.join(',') }
})
assert.match(output, /^PASS queue_supervision$/m)
process.stdout.write(output)
