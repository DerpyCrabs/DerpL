import assert from 'node:assert/strict'
import { memoryCircuitTrace } from './memory_circuit.mjs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Clock, Duration, Layer, Fiber, Stream, Schema, Logger, References } = await import(req.resolve('effect'))
const { RateLimiter, CircuitBreaker, PersistedQueue, Persistence, PersistedCache } = await import(req.resolve('effect/persistence'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ms = Duration.toMillis
const diagnostics = []
const logs = Logger.make(({ message, cause }) => {
  diagnostics.push([message[0], cause.reasons[0]?.error])
})
const cause = new Error('offline')
for (const [family, service, reasonType] of [
  ['RateLimiter',RateLimiter,'RateLimitStoreError'],
  ['CircuitBreaker',CircuitBreaker,'CircuitBreakerStoreError']
]) {
  const reason = new service[reasonType]({message:'offline',cause})
  const error = new service[family+'Error']({reason})
  assert.equal(error._tag,family+'Error')
  assert.equal(error.reason._tag,reasonType)
  assert.equal(error.reason.cause,cause)
  assert.equal(service.TypeId,'~effect/persistence/'+family)
  assert.equal(service.ErrorTypeId,service.TypeId+'/'+family+'Error')
  assert.equal(error[service.ErrorTypeId],service.ErrorTypeId)
}
for (const [family, service] of [['PersistedQueue',PersistedQueue],['Persistence',Persistence]]) {
  const error = new service[family+'Error']({message:'offline',cause})
  const id = '~effect/persistence/'+family+'/'+family+'Error'
  assert.equal(error._tag,family+'Error')
  assert.equal(error.cause,cause)
  assert.equal(error[id],id)
}
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const queue = yield* PersistedQueue.make({name:'test',schema:Schema.Int})
  assert.equal(queue[PersistedQueue.TypeId],'~effect/persistence/PersistedQueue')
  const cache = yield* PersistedCache.make(()=>Effect.succeed(1),{storeId:'cache',timeToLive:()=>100})
  const id = '~effect/persistence/PersistedCache'
  assert.equal(cache[id],id)
})).pipe(Effect.provide([Persistence.layerMemory,PersistedQueue.layer.pipe(Layer.provide(PersistedQueue.layerStoreMemory))])))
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
  const unavailable = yield* broken('state')
  assert.equal(yield* Effect.flip(unavailable.state(key)), error)
  const strict = yield* broken('admit', 'fail')
  assert.equal(yield* Effect.flip(strict.execute(forbidden, { key })), error)
  assert.deepEqual(diagnostics, [
    ['CircuitBreaker failed to record an outcome', error],
    ['CircuitBreaker store unavailable, running the call unrecorded', error]
  ])
  return [a, open.message, b, half.message, c, d, e].join(',')
})

const keyed = Effect.gen(function* () {
  assert.throws(() => CircuitBreaker.consecutive(0), RangeError)
  assert.deepEqual(CircuitBreaker.rate({}), { _tag: 'Rate', size: 100, minimumCalls: 100, threshold: 0.5 })
  assert.equal(CircuitBreaker.rate({ size: 2, threshold: 0 }).minimumCalls, 2)
  for (const bad of [{ size: 2, minimumCalls: 3 }, { size: 0 }, { threshold: 1.1 }]) {
    assert.throws(() => CircuitBreaker.rate(bad), RangeError)
  }
  const store = yield* CircuitBreaker.CircuitBreakerStore
  const settle = (p, outcome) => store.record({
    key: 'direct', generation: p.generation, outcome, tripPolicy: settings.tripPolicy, openFor: Duration.millis(20)
  })
  const first = yield* store.admit('direct')
  const late = yield* store.admit('direct')
  assert.equal(first.generation, late.generation)
  assert.equal(first.consecutiveOpenings, 0)
  assert.equal((yield* settle(first, 'Failure')).from, 'Closed')
  assert.equal(yield* settle(late, 'Failure'), undefined)
  now += 20
  const probe = yield* store.admit('direct')
  assert(probe.probe && probe.generation !== first.generation && probe.transition.to === 'HalfOpen')
  assert.equal(yield* settle(probe, 'Ignored'), undefined)
  const next = yield* store.admit('direct')
  assert(next.probe && !next.transition && next.generation !== probe.generation)
  assert.equal((yield* settle(next, 'Failure')).consecutiveOpenings, 2)

  const local = yield* CircuitBreaker.CircuitBreaker
  const peer = yield* CircuitBreaker.make(settings)
  assert.equal(local[CircuitBreaker.TypeId], CircuitBreaker.TypeId)
  const reader = yield* Effect.forkChild(local.transitions.pipe(Stream.take(5), Stream.runCollect), { startImmediately: true })
  const trip = (service, key) => Effect.flip(service.execute(Effect.fail(42), { key }))
  assert.equal(yield* trip(local, 'alpha'), 42)
  assert.equal((yield* local.state('beta'))._tag, 'Closed')
  assert.equal((yield* peer.state('alpha'))._tag, 'Open')
  const denied = yield* trip(peer, 'alpha')
  assert.equal(denied.reason.key, 'alpha')
  assert.equal(yield* trip(peer, 'gamma'), 42)
  assert.equal(yield* trip(local, 'beta'), 42)
  assert.equal((yield* local.state('gamma'))._tag, 'Open')
  now += 20
  const key = 'alpha'
  const unexpected = () => { throw Error('unrecorded call was classified') }
  const stopped = yield* Effect.exit(local.execute(Effect.succeed('owned'), {
    key, classify: (_, { probe }) => Effect.gen(function* () {
      assert(probe && (yield* local.state(key)).probing)
      assert.equal(yield* local.execute(Effect.succeed(8), { key, onRejection: 'allow', classify: unexpected }), 8)
      return yield* Effect.interrupt
    })
  }))
  assert(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
  assert.equal((yield* local.state(key)).probing, false)
  const interrupted = yield* Effect.exit(local.execute(Effect.interrupt, { key, classify: unexpected }))
  assert(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause))
  assert.equal((yield* local.state(key)).probing, false)
  assert.equal(yield* local.execute(Effect.succeed(8), { key }), 8)
  const mixed = Cause.combine(Cause.interrupt(7), Cause.die(5))
  const failed = yield* Effect.exit(local.execute(Effect.failCause(mixed), { key: 'delta' }))
  assert(Exit.isFailure(failed) && Cause.hasInterrupts(failed.cause) && Cause.hasDies(failed.cause))
  assert.equal((yield* local.state('delta'))._tag, 'Open')
  const changes = yield* Fiber.join(reader)
  return Array.from(changes, t => t.key + (t.to === 'Open'
    ? 'O' + ms(t.retryAfter) + '/' + t.consecutiveOpenings : t.to[0]) + ',').join('')
})

const provider = Effect.gen(function* () {
  const local = yield* RateLimiter.RateLimiter
  assert.equal(local[RateLimiter.TypeId], RateLimiter.TypeId)
  const peer = yield* RateLimiter.make
  const options = { key: 'budget', limit: 1.5, window: 10 }
  const first = yield* local.consume(options)
  const isolated = yield* RateLimiter.makeMemoryStore
  const other = yield* RateLimiter.make.pipe(Effect.provideService(RateLimiter.RateLimiterStore, isolated.store))
  assert.equal((yield* other.consume(options)).remaining, first.remaining)
  const error = yield* Effect.flip(peer.consume(options))
  assert.equal(error[RateLimiter.ErrorTypeId], RateLimiter.ErrorTypeId)
  const input = { key: options.key, tokens: 1, fallbackLimit: 1.5, fallbackWindow: Duration.millis(10) }
  const idle = yield* local.adaptiveConsume(input)
  yield* peer.adaptiveFeedback({ ...input, epoch: idle.epoch, status: 429, retryAfter: Duration.millis(0.625) })
  const cooldown = yield* local.adaptiveConsume(input)
  const run = yield* RateLimiter.makeWithRateLimiter
  const exit = yield* Effect.exit(run({ ...options, key: 'cancel' })(Effect.interrupt))
  assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert.equal((yield* local.adaptiveConsume({ ...input, key: 'cancel' })).phase, 'inactive')
  assert.equal((yield* Effect.flip(local.consume({ ...options, tokens: 2 }))).reason.key, 'budget')
  return first.remaining + error.reason.key + ms(error.reason.retryAfter) + '/' + ms(cooldown.delay)
})

const fractional = Effect.gen(function* () {
  const breaker = yield* CircuitBreaker.make({
    tripPolicy: CircuitBreaker.consecutive(1), openDuration: 1.125, maxOpenDuration: 2.125001
  })
  const key = 'fraction'
  const reader = yield* Effect.forkChild(breaker.transitions.pipe(Stream.take(1), Stream.runCollect), { startImmediately: true })
  yield* breaker.execute(Effect.succeed(429), { key, classify: () => CircuitBreaker.failure({ retryAfter: 4.5 }) })
  const [trip] = yield* Fiber.join(reader)
  now += 2
  const denied = yield* Effect.flip(breaker.execute(Effect.die('early probe'), { key }))
  now += 1
  assert.equal(yield* Effect.flip(breaker.execute(Effect.fail(42), { key })), 42)
  const reopened = yield* breaker.state(key)
  assert.equal(reopened.consecutiveOpenings, 2)
  return [trip.retryAfter, denied.reason.retryAfter, reopened.retryAfter].map(ms).join('/')
})

const limits = RateLimiter.layer.pipe(Layer.provideMerge(RateLimiter.layerStoreMemory))
const breakers = CircuitBreaker.layer(settings).pipe(Layer.provideMerge(CircuitBreaker.layerStoreMemory()))
const env = await Effect.runPromise(Effect.clockWith(clock => Effect.gen(function* () {
  const DERP_RATE_LAYER = yield* provider.pipe(Effect.provide(limits))
  const DERP_RATE_EXECUTE = yield* rate.pipe(Effect.provide(limits))
  const DERP_CIRCUIT_EXECUTE = yield* circuit.pipe(Effect.provide(breakers))
  const DERP_KEYED_CIRCUIT = yield* keyed.pipe(Effect.provide(breakers))
  const DERP_FRACTIONAL_CIRCUIT = yield* fractional.pipe(Effect.provide(breakers))
  const DERP_CIRCUIT_DIAGNOSTICS = diagnostics.map(([message]) => message).join(',')
  return { DERP_RATE_LAYER, DERP_FRACTIONAL_CIRCUIT, DERP_RATE_EXECUTE, DERP_CIRCUIT_EXECUTE, DERP_KEYED_CIRCUIT, DERP_CIRCUIT_DIAGNOSTICS,
    DERP_MEMORY_CIRCUIT: memoryCircuitTrace }
}).pipe(Effect.provideService(Clock.Clock, {
  sleep: duration => clock.sleep(duration), currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now)
}), Effect.provideService(Logger.CurrentLoggers, new Set([logs])),
  Effect.provideService(References.UnhandledLogLevel, 'Error'), Effect.scoped, Effect.timeout(5000))))
const args = ['miri','--test','libs/persistence']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','guard_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, ...env }
})
assert.match(output, /^PASS guard_provider$/m)
assert.match(output, /^PASS guard_fractional_circuit$/m)
assert.match(output, /^PASS guard_execution$/m)
assert.match(output, /^PASS guard_storage_errors$/m)
assert.match(output, /^PASS guard_keyed_circuits$/m)
assert.match(output, /^PASS guard_memory_circuit_execute$/m)
assert.match(output, /^PASS guard_memory_circuit_idle$/m)
process.stdout.write(output)
