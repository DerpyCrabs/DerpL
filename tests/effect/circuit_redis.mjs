import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { exchangeRedis } from './redis.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Config, Duration } = await import(req.resolve('effect'))
const { CircuitBreaker, Redis } = await import(req.resolve('effect/persistence'))
const prefix = 'service:'
const rolling = CircuitBreaker.rate({ threshold: 0.5, size: 4, minimumCalls: 4 })
const tripPolicy = CircuitBreaker.consecutive(1)
let oldGeneration

await exchangeRedis('circuit_redis', function* (Effect, redis, command, before) {
  yield* Effect.gen(function* () {
    const store = yield* CircuitBreaker.CircuitBreakerStore
    if (before) {
      const old = yield* store.admit('rpc')
      oldGeneration = old.generation
      yield* store.record({ key:'rpc', generation:old.generation, outcome:'Failure', tripPolicy, openFor:Duration.zero })
      for (const outcome of ['Failure','Success','Success']) {
        const { generation } = yield* store.admit('rolling')
        yield* store.record({ key:'rolling', generation, outcome, tripPolicy:rolling, openFor:Duration.zero })
      }
      assert.equal((yield* store.state('rolling'))._tag,'Closed')
    } else {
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
  }).pipe(Effect.provide(before ? CircuitBreaker.layerStoreRedis({ prefix })
    : CircuitBreaker.layerStoreRedisConfig({ prefix: Config.succeed(prefix) })),Effect.provideService(Redis.Redis,redis))
})
