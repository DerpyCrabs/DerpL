import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Fiber, Layer, Schema } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))

// The outer test deadline is shorter than one idle poll. A committed offer
// must wake the local taker. A cancelled sibling must consume no credit.
const factory = Queue.layer.pipe(Layer.provide(Queue.layerStoreSql({ pollInterval: 60000 })))
const trace = await withSqlite(sql => Effect.gen(function* () {
  const values = []
  for (const name of ['single', 'pool']) {
    const queue = yield* Queue.make({ name, schema: Schema.Int, maxAttempts: 1 })
    const take = queue.take((value, meta) => Effect.succeed(value * 10 + meta.attempts))
    const waiting = yield* Effect.forkChild(take, { startImmediately: true })
    const cancelled = yield* Effect.forkChild(take, { startImmediately: true })
    yield* Effect.sleep(40)
    yield* Fiber.interrupt(cancelled)
    assert.ok(Exit.hasInterrupts(yield* Fiber.await(cancelled)))
    const rollback = yield* Effect.exit(sql.withTransaction(Effect.gen(function* () {
      yield* queue.offer(5, { id: 'rollback' })
      return yield* Effect.fail('rollback')
    })))
    assert.ok(Exit.isFailure(rollback))
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql.withTransaction(queue.offer(7, { id: 'one' }))
      yield* queue.offer(9, { id: 'two' })
    }))
    values.push(yield* Fiber.join(waiting))
    const rows = yield* sql`SELECT id,state,attempts FROM effect_queue WHERE queue_name=${name} ORDER BY sequence`
    assert.deepEqual(rows.map(row => [row.id, row.state, row.attempts]), [
      ['one', 'completed', 1], ['two', 'pending', 0]
    ])
    values.push(yield* take)
  }
  return values
}).pipe(Effect.provide(factory)))
assert.deepEqual(trace, [71, 91, 71, 91])
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode,'--filter','queue_wakeup'], {
  encoding: 'utf8', env: { ...process.env, DERP_QUEUE_WAKE: trace.join(',') }
})
assert.match(output, /^PASS queue_wakeup$/m)
process.stdout.write(output)
