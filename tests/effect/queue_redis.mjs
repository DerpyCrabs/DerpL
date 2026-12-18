import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Layer, Schema, Schedule, Exit, Cause } = await import(req.resolve('effect'))
const { PersistedQueue, Redis } = await import(req.resolve('effect/persistence'))
const prefix = 'jobs:'
const storage = PersistedQueue.layerStoreRedis({ prefix, pollInterval: 5, lockRefreshInterval: 100, lockExpiration: 1000 })
const factory = PersistedQueue.layer.pipe(Layer.provide(storage))
const id = 'x"\\:y'

await exchangeRedis('queue_redis', function* (Effect, redis, command, before) {
  yield* Effect.gen(function* () {
    const make = name => PersistedQueue.make({ name, schema: Schema.Int, maxAttempts: 2 })
    const incoming = yield* make('incoming')
    const sent = yield* make('sent')
    if (before) {
      const managed = yield* make('managed')
      yield* managed.offer(21, { id: 'terminal' })
      const control = yield* PersistedQueue.make({ name: 'control', schema: Schema.Int, maxAttempts: 2, retrySchedule: Schedule.spaced(10) })
      yield* control.offer(21, { id: 'terminal' })
      const attempts = []
      const step = result => control.take((item, meta) => {
        attempts.push(meta.attempts)
        assert.equal(item, 21)
        return result
      }).pipe(Effect.timeout(5000))
      const stopped = yield* Effect.exit(step(Effect.interrupt))
      assert.ok(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
      assert.equal(yield* Effect.flip(step(Effect.fail(502))), 502)
      assert.equal(yield* Effect.flip(step(Effect.fail(503))), 503)
      assert.deepEqual(attempts, [1, 1, 2])
      const bad = yield* PersistedQueue.make({ name:'incoming', schema:Schema.Boolean })
      yield* bad.offer(true,{ id:'bad' })
      yield* incoming.offer(3,{ id })
      yield* incoming.offer(9,{ id, deduplicate:'untilExecuted' })
      yield* incoming.offer(4,{ id:'failed' })
      yield* incoming.offer(5,{ id:'explicit' })
      const large = yield* make('large')
      yield* large.offer(Number.MAX_SAFE_INTEGER,{ id:'large' })
      const lease = yield* make('stale')
      yield* lease.offer(8,{ id:'task' })
    } else {
      const terminal = JSON.parse(command('LINDEX','jobs:managed:failed','0'))
      const control = JSON.parse(command('LINDEX','jobs:control:failed','0'))
      for (const key of ['id', 'element', 'attempts']) assert.equal(terminal[key], control[key])
      assert.match(control.lastFailure, /503/)
      assert.equal(terminal.lastFailure, '503')
      assert.equal(terminal.failedAt, 1010)
      assert.equal(Number(command('ZSCORE','jobs:managed:ids','done')), 1010)
      for (const key of ['owners','pending','attempts']) assert.equal(command('HLEN','jobs:managed:'+key), 0)
      const failures = command('LRANGE','jobs:incoming:failed','0','-1').map(row => JSON.parse(row))
      assert.deepEqual(failures,[
        { id:'bad', element:true, attempts:1, lastFailure:'Invalid payload', failedAt:1000 },
        { id:'explicit', element:5, attempts:1, lastFailure:'user "denied"', failedAt:1001 },
        { id:'failed', element:4, attempts:2, lastFailure:'retry budget', failedAt:1020 }
      ])
      assert.equal(command('ZCARD','jobs:incoming:ids'),4)
      assert.equal(command('HLEN','jobs:incoming:owners'),0)
      assert.equal(command('HLEN','jobs:incoming:pending'),0)
      assert.equal(command('ZCARD','jobs:incoming:delayed'),0)
      assert.equal(command('ZCARD','jobs:stale:ids'),1)
      const failed = JSON.parse(command('LINDEX','jobs:stale:failed','0'))
      assert.equal(failed.attempts,2)
      assert.equal(failed.lastFailure,'Lock expired after final attempt')
      assert.equal(command('HGET','jobs:stale:owners','task'),null)
      const take = q => q.take((item, meta) => Effect.succeed([item,meta.id,meta.attempts])).pipe(Effect.timeout(5000))
      assert.deepEqual(yield* take(sent),[15,'second',1])
      assert.deepEqual(yield* take(sent),[16,'delay',1])
      assert.deepEqual(yield* take(sent),[14,id,2])
      yield* sent.offer(99,{ id })
      yield* sent.offer(17,{ id, deduplicate:'untilExecuted' })
      assert.deepEqual(yield* take(sent),[17,id,1])
      const abandoned = yield* make('abandoned')
      assert.deepEqual(yield* take(abandoned),[7,'process',2])
    }
  }).pipe(Effect.provide(factory),Effect.provideService(Redis.Redis,redis))
})
