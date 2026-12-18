import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Config, Duration, Effect, Fiber } = await import(req.resolve('effect'))
const { RateLimiter, Redis } = await import(req.resolve('effect/persistence'))
const { TestClock } = await import(req.resolve('effect/testing'))
const ns = time => Duration.toNanosUnsafe(time).toString()
const reference = Effect.gen(function* () {
  const memory = yield* RateLimiter.makeMemoryStore
  const limiter = yield* RateLimiter.make.pipe(Effect.provideService(RateLimiter.RateLimiterStore, memory.store))
  const trace = []
  const key = 'precision'
  function* charge(algorithm, tokens, onExceeded, window = 10, limit = 3, name = key) {
    const result = yield* Effect.result(limiter.consume({ algorithm, tokens, onExceeded, window, limit, key: name }))
    if (result._tag === 'Failure') trace.push('!' + ns(result.failure.reason.retryAfter))
    else {
      const row = result.success
      trace.push([row.remaining, ns(row.delay), ns(row.resetAfter)].join('/'))
    }
  }
  function* probe(tokens) {
    const row = yield* limiter.adaptiveConsume({ key, tokens, fallbackWindow: Duration.millis(10), fallbackLimit: 3 })
    trace.push([row.phase, row.epoch, ns(row.delay)].join('/'))
    return ms => limiter.adaptiveFeedback({ key, epoch: row.epoch, tokens, status: 429, retryAfter: Duration.millis(ms) })
  }
  const fixed = 'fixed-window'
  const bucket = 'token-bucket'
  for (let i = 0; i < 4; i++) yield* charge(undefined, undefined, undefined, 10, 3, 'defaults')
  yield* charge(fixed, 0)
  yield* charge(fixed, 2.5)
  yield* charge(fixed, 0.75)
  yield* charge(bucket, 2.75)
  yield* charge(bucket, 0.5)
  yield* charge(bucket, 0.25)
  yield* charge(fixed, 4.5, 'delay', 2.5, 3, 'short')
  yield* charge(bucket, 2.75, 'delay', 1, 2.5, 'weighted')
  for (const algorithm of [fixed, bucket]) {
    for (const tokens of [2, 2, 4, 3]) {
      yield* charge(algorithm, tokens, tokens === 4 ? 'delay' : 'fail', 10.5, 2.5, 'both')
    }
  }
  yield* charge(fixed, 1, 'fail', 2.0000001, 3, 'nanos')
  yield* charge(fixed, 2, 'fail', 2.0000005, 1, 'half')
  const idle = yield* probe(0.5)
  yield* idle(0.25)
  yield* probe(0)
  yield* TestClock.adjust(1)
  const stale = yield* probe(1.5)
  yield* (yield* probe(0.75))(2.125)
  yield* stale(100)
  yield* probe(1)
  yield* TestClock.adjust(2)
  yield* probe(1.5)
  yield* charge(bucket, 0.75)
  yield* charge(bucket, 1.25, 'delay')
  yield* charge(fixed, 1, 'delay')
  yield* TestClock.adjust(1)
  yield* charge(bucket, 0.25, 'delay')
  yield* TestClock.adjust(59999)
  yield* probe(1)
  yield* TestClock.adjust(1)
  yield* probe(1)
  const disabled = yield* limiter.consume({ key, limit: 0, window: 10, tokens: 0.5, onExceeded: 'delay' })
  assert.equal(Duration.toMillis(disabled.delay), Infinity)
  assert.equal(Duration.toMillis(disabled.resetAfter), Infinity)
  assert.equal(disabled.remaining, -0.5)
  const request = { key: 'cancel', algorithm: bucket, limit: 1, window: 60000 }
  const waiting = yield* Effect.forkChild(RateLimiter.sleep(limiter, { ...request, tokens: 1.5 }), { startImmediately: true })
  yield* Fiber.interrupt(waiting)
  const denied = yield* Effect.flip(limiter.consume(request))
  trace.push('!' + ns(denied.reason.retryAfter))
  return trace.join(',')
})
process.env.DERP_RATE_PRECISION = await Effect.runPromise(reference.pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.timeout(5000)))
console.log('Effect rate decisions in ns', process.env.DERP_RATE_PRECISION)

await exchangeRedis('rate_precision', function* (Effect, redis, command, before) {
  const prefix = 'precise:'
  yield* Effect.gen(function* () {
    const limiter = yield* RateLimiter.make
    const fixed = { key: 'fixed', limit: 2.5, window: 300000 }
    const bucket = { key: 'bucket', algorithm: 'token-bucket', limit: 3, window: 300001 }
    const adaptive = { key: 'learn', tokens: 0.75, fallbackWindow: Duration.millis(300000), fallbackLimit: 3 }
    if (before) {
      command('HSET', prefix + 'wrong', 'field', 'value')
      command('SET', prefix + 'wrong:adaptive', 'not-a-hash')
      const store = yield* RateLimiter.makeStoreRedis({ prefix })
      const direct = yield* RateLimiter.make.pipe(Effect.provideService(RateLimiter.RateLimiterStore, store))
      const feedback = { key: 'wrong', epoch: 1, status: 429, tokens: 0.75, retryAfter: Duration.millis(1) }
      yield* direct.adaptiveFeedback({ ...feedback, status: 200 })
      yield* direct.adaptiveFeedback({ ...feedback, retryAfter: undefined })
      const errors = []
      for (const action of [
        limiter.consume({ ...fixed, key: 'wrong' }), direct.consume({ ...bucket, key: 'wrong' }),
        limiter.adaptiveConsume({ ...adaptive, key: 'wrong' }), direct.adaptiveFeedback(feedback)
      ]) {
        const error = yield* Effect.flip(action)
        assert.equal(error[RateLimiter.ErrorTypeId], RateLimiter.ErrorTypeId)
        assert.equal(error.reason._tag, 'RateLimitStoreError')
        assert(error.reason.cause)
        assert.equal(error.cause, undefined)
        assert.equal(error.message, error.reason.message)
        errors.push(error.message)
      }
      process.env.DERP_RATE_ERRORS = errors.join(',') + ','
      for (const algorithm of ['fixed-window', 'token-bucket']) {
        const c = yield* limiter.consume({ key: 'ref-' + algorithm, limit: 2.5, window: 10.5, tokens: 2, algorithm })
        assert.deepEqual([c.remaining, ns(c.delay), ns(c.resetAfter)], [0.5, '0', algorithm === 'fixed-window' ? '1000000' : '0'])
      }
      assert.equal((yield* limiter.consume({ ...fixed, tokens: 1.25 })).remaining, 1.25)
      assert.equal((yield* limiter.consume({ ...bucket, tokens: 2.75 })).remaining, 0.25)
      command('SET', prefix + 'bucket:refill', '1000.25', 'KEEPTTL')
      const first = yield* limiter.adaptiveConsume(adaptive)
      yield* limiter.adaptiveFeedback({ ...adaptive, epoch: first.epoch, status: 429, retryAfter: Duration.minutes(1) })
      command('HSET', prefix + 'learn:adaptive', 'cooldownUntil', '0')
    } else {
      assert.equal((yield* limiter.consume({ ...fixed, tokens: 0.5 })).remaining, 0)
      assert.equal(command('GET', prefix + 'bucket'), '-0.25')
      assert.equal(command('GET', prefix + 'bucket:refill'), '1000.25')
      assert.equal(command('HGET', prefix + 'learn:adaptive', 'learnedLimit'), '1.5')
      const row = yield* limiter.adaptiveConsume({ ...adaptive, tokens: 1 })
      assert.equal(row.phase, 'learned')
      assert.equal(row.epoch, 2)
      assert.ok(Duration.toMillis(row.delay) > 0)
      assert.equal(command('GET', prefix + 'cancelled'), null)
    }
  }).pipe(Effect.provide(before ? RateLimiter.layerStoreRedis({ prefix })
    : RateLimiter.layerStoreRedisConfig(Config.succeed('precise').pipe(Config.map(name => ({ prefix: name + ':' }))))), Effect.provideService(Redis.Redis, redis))
})
