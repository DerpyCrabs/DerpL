import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Clock, Duration, Layer, Fiber, Stream } = await import(req.resolve('effect'))
const { RateLimiter, CircuitBreaker } = await import(req.resolve('effect/persistence'))
const ms = Duration.toMillis
let now = 0

const rate = Effect.gen(function* () {
  const withLimit = yield* RateLimiter.makeWithRateLimiter
  const options = { key: 'fixed-call', window: 20, limit: 2 }
  let issued = 0
  const call = Effect.suspend(() => ++issued === 1 ? Effect.succeed(21) : Effect.fail(8))
  const run = withLimit(options)(call)
  const ok = yield* run
  const failed = yield* Effect.flip(run)
  const exceeded = yield* Effect.flip(run)
  assert.equal(issued, 2)
  assert(exceeded instanceof RateLimiter.RateLimiterError)
  assert(exceeded.reason instanceof RateLimiter.RateLimitExceeded)
  assert.deepEqual([exceeded.reason.key, exceeded.reason.limit, exceeded.reason.remaining], ['fixed-call', 2, 0])
  assert.equal(exceeded.message, exceeded.reason.message)
  assert.equal(yield* Effect.flip(withLimit({ ...options, onExceeded: 'delay' })(call)), 8)
  assert.equal(issued, 3)
  const store = yield* RateLimiter.RateLimiterStore
  const error = new RateLimiter.RateLimiterError({ reason: new RateLimiter.RateLimitStoreError({ message: 'unavailable' }) })
  const broken = yield* RateLimiter.make.pipe(Effect.provideService(RateLimiter.RateLimiterStore, {
    ...store, fixedWindow: () => Effect.fail(error)
  }))
  const denied = yield* RateLimiter.makeWithRateLimiter.pipe(Effect.provideService(RateLimiter.RateLimiter, broken))
  assert.equal(yield* Effect.flip(denied(options)(call)), error)
  assert.equal(issued, 3)
  return [ok, failed, exceeded.message, ms(exceeded.reason.retryAfter)].join(',')
})

const settings = { tripPolicy: CircuitBreaker.consecutive(1), openDuration: 20, maxOpenDuration: 30 }
const circuit = Effect.gen(function* () {
  const key = 'request'
  const breaker = yield* CircuitBreaker.CircuitBreaker
  const store = yield* CircuitBreaker.CircuitBreakerStore
  const reader = yield* Effect.forkChild(breaker.transitions.pipe(Stream.take(5), Stream.runCollect), { startImmediately: true })
  const failure = yield* Effect.exit(breaker.execute(Effect.fail(12), { key, classify: () => Effect.fail(31) }))
  assert(Exit.isFailure(failure))
  assert.deepEqual(failure.cause.reasons.map(reason => reason.error), [12, 31])
  assert.equal((yield* breaker.state(key))._tag, 'Closed')
  assert.equal(yield* breaker.execute(Effect.succeed(503), {
    key, classify: (exit, ctx) => {
      assert(!ctx.probe && exit.value === 503)
      return CircuitBreaker.failure({ retryAfter: 60 })
    }
  }), 503)
  const forbidden = Effect.die('unexpected call')
  const open = yield* Effect.flip(breaker.execute(forbidden, { key }))
  assert(open instanceof CircuitBreaker.CircuitBreakerError)
  assert(open.reason instanceof CircuitBreaker.CircuitOpen)
  assert.equal(ms(open.reason.retryAfter), 30)
  assert.equal(open.message, open.reason.message)
  const unexpected = () => { throw Error('unrecorded call was classified') }
  assert.equal(yield* breaker.execute(Effect.succeed(9), { key, onRejection: 'allow', classify: unexpected }), 9)
  now += 30
  const stopped = yield* Effect.exit(breaker.execute(Effect.interrupt, { key, classify: unexpected }))
  assert(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
  assert.deepEqual(yield* breaker.state(key), { key, _tag: 'HalfOpen', probing: false, consecutiveOpenings: 1 })
  const held = yield* store.admit(key)
  const half = yield* Effect.flip(breaker.execute(forbidden, { key }))
  assert(half.reason instanceof CircuitBreaker.CircuitHalfOpen)
  assert.equal(half.message, half.reason.message)
  yield* store.record({ key, generation: held.generation, outcome: 'Ignored', tripPolicy: settings.tripPolicy, openFor: Duration.zero })
  assert.equal(yield* Effect.flip(breaker.execute(Effect.fail(7), { key })), 7)
  now += 20
  assert.equal(yield* breaker.execute(Effect.succeed('complete'), { key }), 'complete')
  const changes = Array.from(yield* Fiber.join(reader))
  assert(changes.every(t => t.key === key))
  assert.deepEqual(changes.map(t => [t.from, t.to]), [
    ['Closed', 'Open'], ['Open', 'HalfOpen'], ['HalfOpen', 'Open'], ['Open', 'HalfOpen'], ['HalfOpen', 'Closed']
  ])
  assert.deepEqual(changes.filter(t => t.to === 'Open').map(t => t.consecutiveOpenings), [1, 2])
  const [a, b, c, d, e] = changes.map(t => t.to === 'Open' ? 'O' + ms(t.retryAfter) : t.to[0])
  const error = new CircuitBreaker.CircuitBreakerError({
    reason: new CircuitBreaker.CircuitBreakerStoreError({ message: 'unavailable' })
  })
  const broken = (fn, onStoreError) => CircuitBreaker.make({ ...settings, onStoreError }).pipe(
    Effect.provideService(CircuitBreaker.CircuitBreakerStore, { ...store, [fn]: () => Effect.fail(error) })
  )
  const reporting = yield* broken('record')
  assert.equal(yield* reporting.execute(Effect.succeed(10), { key }), 10)
  const bypass = yield* broken('admit')
  assert.equal(yield* bypass.execute(Effect.succeed(11), { key, classify: unexpected }), 11)
  const strict = yield* broken('admit', 'fail')
  assert.equal(yield* Effect.flip(strict.execute(forbidden, { key })), error)
  return [a, open.message, b, half.message, c, d, e].join(',')
})

const limits = RateLimiter.layer.pipe(Layer.provideMerge(RateLimiter.layerStoreMemory))
const breakers = CircuitBreaker.layer(settings).pipe(Layer.provideMerge(CircuitBreaker.layerStoreMemory()))
const env = await Effect.runPromise(Effect.clockWith(clock => Effect.gen(function* () {
  const DERP_RATE_EXECUTE = yield* rate.pipe(Effect.provide(limits))
  const DERP_CIRCUIT_EXECUTE = yield* circuit.pipe(Effect.provide(breakers))
  return { DERP_RATE_EXECUTE, DERP_CIRCUIT_EXECUTE }
}).pipe(Effect.provideService(Clock.Clock, {
  sleep: duration => clock.sleep(duration), currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now)
}), Effect.scoped, Effect.timeout(5000))))
const output = execFileSync(process.env.DERP || 'bin/derp', ['test', 'libs/persistence', '--sanitize', '--filter', 'guard_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, ...env }
})
assert.match(output, /^PASS guard_execution$/m)
process.stdout.write(output)
