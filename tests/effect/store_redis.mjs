// Exchange Redis values and rate state in both directions.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Config, Duration, Exit, Schema } = await import(req.resolve('effect'))
const { Persistence, Persistable, RateLimiter, Redis } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Receipt', { primaryKey: ({ id }) => id, success: Schema.Int, error: Schema.Int })
const key = id => new Key({ id })
const blob = 'a'.repeat(18500)+'!'
const ttl = Duration.minutes(5)

await exchangeRedis('store_redis', function* (Effect, redis, command, before) {
  yield* Effect.gen(function* () {
    const storage = yield* Persistence.BackingPersistence
    const raw = yield* storage.make('A:%*')
    const escaped = yield* storage.make('A%3A%*')
    const neighbor = yield* storage.make('A:%long')
    if (before) {
      yield* raw.setMany([['x:y', { task: 3 }], ['x:y', { task: 3 }, ttl]])
      yield* escaped.set('x:y', { task: 9 })
      yield* neighbor.set('x:y', { task: 11 })
      command('SET','A%3A%25*:malformed','!')
      command('HSET','A%3A%25*:hash','k','v')
      command('SET','large:blob',JSON.stringify(blob))
      command('SET','issued:invalid','{}')
      command('SET','issued:malformed','!')

      assert.deepEqual(yield* raw.getMany(['x:y','missing','malformed','x:y','hash']),
        [{ task: 3 }, undefined, undefined, { task: 3 }, undefined])
      assert.ok(Exit.isFailure(yield* Effect.exit(raw.get('malformed'))))
    } else {
      const batch = yield* raw.getMany(['first','second','x:y','first','x\r\ny','a'])
      assert.deepEqual(batch,[{ task:6 },undefined,undefined,{ task:6 },{ task:12 },undefined])
      assert.deepEqual(yield* escaped.get('x:y'), { task: 9 })
      assert.deepEqual(yield* neighbor.get('x:y'), { task: 11 })
      for (const id of ['first','x\r\ny']) assert.ok(command('PTTL','A%3A%25*:'+id) > 0)
      assert.equal(command('GET','large:copy'), JSON.stringify(blob))
      assert.equal(command('GET','issued:invalid'), null)
      assert.equal(command('GET','issued:malformed'), '!')
    }
  }).pipe(Effect.provide(Persistence.layerBackingRedis), Effect.provideService(Redis.Redis,redis))
  yield* Effect.gen(function* () {
    const storage = yield* Persistence.Persistence
    const store = yield* storage.make({ storeId: 'issued' })
    if (before) {
      yield* store.setMany([[key('ok'), Exit.succeed(17)], [key('bad'), Exit.fail(9)]])
    } else {
      assert.deepEqual(yield* store.getMany(['one','two','skip','one'].map(key)),
        [Exit.fail(9), Exit.succeed(17), undefined, Exit.fail(9)])
    }
  }).pipe(Effect.provide(Persistence.layerRedis), Effect.provideService(Redis.Redis,redis))
  const prefix = 'workers:'
  yield* Effect.gen(function* () {
    const rate = yield* RateLimiter.make
    const fixed = { key: 'fixed', limit: 3, window: ttl, algorithm: 'fixed-window' }
    const adaptive = { key: 'observe', tokens: 1, fallbackWindow: ttl, fallbackLimit: 3 }
    if (before) {
      assert.equal((yield* rate.consume({ ...fixed, tokens: 2 })).remaining, 1)
      const entry = yield* rate.adaptiveConsume(adaptive)
      yield* rate.adaptiveFeedback({ ...adaptive, epoch: entry.epoch, status: 429, retryAfter: ttl })
      // Set the cooldown boundary without sleeping through a clock tick.
      command('HSET',prefix+'observe:adaptive','cooldownUntil','0')
      const token = yield* rate.consume({ ...fixed, algorithm: 'token-bucket', key: 'api:%', tokens: 2 })
      assert.equal(token.remaining,1)
      command('SET',prefix+'api%3A%25:refill','1000000','KEEPTTL')
    } else {
      assert.ok(Exit.isFailure(yield* Effect.exit(rate.consume(fixed))))
      assert.equal(command('GET',prefix+'fixed'),'3')
      assert.equal(command('GET',prefix+'reserve'),'5')
      assert.equal(command('GET',prefix+'api%3A%25'),'-2')
      assert.equal(command('GET',prefix+'api%3A%25:refill'),'1000000')
      assert.equal((yield* rate.adaptiveConsume({ ...adaptive, key: 'new' })).phase,'cooldown')
      const observed = yield* rate.adaptiveConsume(adaptive)
      assert.equal(observed.phase,'learned')
      assert.equal(observed.epoch,2)
      assert.ok(Duration.toMillis(observed.delay) > 0)
      yield* rate.adaptiveFeedback({ ...adaptive, epoch: 2, status: 429, retryAfter: ttl })
      assert.equal((yield* rate.adaptiveConsume(adaptive)).phase,'cooldown')
    }
  }).pipe(Effect.provide(before ? RateLimiter.layerStoreRedis({ prefix }) : RateLimiter.layerStoreRedisConfig({ prefix: Config.succeed(prefix) })),
    Effect.provideService(Redis.Redis,redis))
})
