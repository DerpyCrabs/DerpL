import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Config, Duration, Fiber, Stream, Exit, Cause, References } = await import(req.resolve('effect'))
const { CircuitBreaker, Redis } = await import(req.resolve('effect/persistence'))
const prefix = 'service:'
const rolling = CircuitBreaker.rate({ threshold: 0.5, size: 4, minimumCalls: 4 })
const tripPolicy = CircuitBreaker.consecutive(1)
let oldGeneration

await exchangeRedis('circuit_redis', function* (Effect, redis, command, before) {
  yield* Effect.gen(function* () {
    const store = yield* CircuitBreaker.CircuitBreakerStore
    if (before) {
      process.env.DERP_GUARD_BAD_LEASE = 'bad'
      const bad = yield* Effect.result(Effect.gen(function* () {
        return yield* CircuitBreaker.CircuitBreakerStore
      }).pipe(Effect.provide(CircuitBreaker.layerStoreRedisConfig({ probeLease: Config.Int('DERP_GUARD_BAD_LEASE') }))))
      assert.equal(bad._tag, 'Failure')
      command('SET', prefix + 'broken', 'not-a-hash')
      const breaker = yield* CircuitBreaker.make({ tripPolicy, openDuration: 0, onStoreError: 'fail' })
      const key = 'oracle'
      const reader = yield* Effect.forkChild(breaker.transitions.pipe(Stream.take(4), Stream.runCollect), { startImmediately: true })
      assert.equal(yield* Effect.flip(breaker.execute(Effect.fail(42), { key })), 42)
      const stopped = yield* Effect.exit(breaker.execute(Effect.interrupt, { key }))
      assert(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
      assert.equal((yield* breaker.state(key)).probing, false)
      assert.equal(yield* breaker.execute(Effect.succeed(8), { key }), 8)
      assert.equal(yield* breaker.execute(Effect.succeed(429), {
        key, classify: () => CircuitBreaker.failure({ retryAfter: 300000.375 })
      }), 429)
      assert.equal((yield* Effect.flip(breaker.execute(Effect.die('denied'), { key }))).reason._tag, 'CircuitOpen')
      const changes = yield* Fiber.join(reader)
      process.env.DERP_REDIS_CIRCUIT = Array.from(changes, t => (t.to === 'Open'
        ? 'O' + Duration.toMillis(t.retryAfter) + '/' + t.consecutiveOpenings : t.to[0]) + ',').join('')
      for (const action of [breaker.state('broken'), breaker.execute(Effect.die('outage'), { key: 'broken' })]) {
        const error = yield* Effect.flip(action)
        assert.equal(error.reason._tag, 'CircuitBreakerStoreError')
        assert(error.reason.cause)
      }
      const fallback = yield* CircuitBreaker.make({ tripPolicy, openDuration: 0 })
      assert.equal(yield* fallback.execute(Effect.succeed(11), { key: 'broken' }).pipe(
        Effect.provideService(References.UnhandledLogLevel, undefined)), 11)
      const old = yield* store.admit('rpc')
      oldGeneration = old.generation
      yield* store.record({ key:'rpc', generation:old.generation, outcome:'Failure', tripPolicy, openFor:Duration.zero })
      for (const outcome of ['Failure','Success','Success']) {
        const { generation } = yield* store.admit('rolling')
        yield* store.record({ key:'rolling', generation, outcome, tripPolicy:rolling, openFor:Duration.zero })
      }
      assert.equal((yield* store.state('rolling'))._tag,'Closed')
    } else {
      const managed = yield* store.state('managed')
      assert.equal(managed._tag, 'Open')
      assert.equal(managed.consecutiveOpenings, 1)
      assert.equal(command('HGET', prefix + 'managed', 'lastOpenFor'), '300001')
      assert.ok(command('PTTL', prefix + 'managed') > 900000)
      assert.equal((yield* store.state('rpc'))._tag,'Closed')
      const stale = yield* store.record({ key:'rpc', generation:oldGeneration, outcome:'Failure', tripPolicy, openFor:Duration.minutes(5) })
      assert.equal(stale,undefined)
      assert.equal((yield* store.state('rpc'))._tag,'Closed')
      const state = yield* store.state('rolling')
      assert.equal(state._tag,'Open')
      assert.equal(state.consecutiveOpenings,1)
      assert.ok(Duration.toMillis(state.retryAfter) > 0)
      assert.ok(command('PTTL',prefix+'rolling') > 300000)
      assert.ok(command('PTTL',prefix+'rpc') > 0)
      const reentry = yield* store.admit('reentry')
      assert.equal(reentry.probe,true)
      assert.equal(reentry.consecutiveOpenings,2)
      yield* store.record({ key:'reentry', generation:reentry.generation, outcome:'Success', tripPolicy, openFor:Duration.zero })
      assert.equal((yield* store.state('reentry'))._tag,'Closed')
    }
  }).pipe(Effect.provide(before ? CircuitBreaker.layerStoreRedisConfig({
    prefix: Config.succeed(prefix), probeLease: Config.succeed(Duration.nanos(199000001n)),
    idleTimeToLive: Config.succeed(Duration.nanos(899999000001n))
  }) : CircuitBreaker.layerStoreRedis({ prefix })),Effect.provideService(Redis.Redis,redis))
})
