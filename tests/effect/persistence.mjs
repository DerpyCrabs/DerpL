// The same observable traces are asserted by verify_reopen, scoped_take,
// verify_store, verify_cache and verify_guardrails in persistence_tests.derp.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { withSqlite, checkedPackage } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Cause, Layer, Clock, Duration, Schema, Schedule } = await import(req.resolve('effect'))
const { PersistedQueue, Persistence, Persistable, PersistedCache, RateLimiter, CircuitBreaker } =
  await import(req.resolve('effect/persistence'))

const offers = Effect.gen(function* () {
  const q = yield* PersistedQueue.make({ name: 'reopen', schema: Schema.Int, maxAttempts: 1 })
  const same = { id: 'key', deduplicate: 'untilExecuted' }
  assert.equal(yield* q.offer(42, { id: 'key', delay: Duration.infinity }), 'key')
  yield* q.offer(1, same)
  yield* q.offer(2, same)
  const values = []
  yield* q.take((item, { attempts }) => Effect.gen(function* () {
    values.push([item, attempts])
    yield* q.offer(2, same)
  }))
  const generated = yield* q.offer(2)
  assert(generated.length >= 32)
  yield* q.offer(3, same)
  const observe = (item, { attempts }) => Effect.sync(() => { values.push([item, attempts]) })
  yield* q.take(observe)
  yield* q.take(observe)
  assert.deepEqual(values, [[1, 1], [2, 1], [3, 1]])

  const work = yield* PersistedQueue.make({ name: 'work', schema: Schema.Int, maxAttempts: 2, retrySchedule: Schedule.spaced(0) })
  const malformed = yield* PersistedQueue.make({ name: 'work', schema: Schema.Boolean })
  yield* malformed.offer(true, { id: 'malformed' })
  yield* work.offer(4, { id: 'job' })
  const attempts = []
  const take = effect => work.take((item, meta) => {
    attempts.push(meta.attempts)
    assert.equal(item, 4)
    return effect(item)
  })
  const interrupted = yield* Effect.exit(take(() => Effect.interrupt))
  assert(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause))
  assert.equal(yield* Effect.flip(take(() => Effect.fail(8))), 8)
  assert.equal(yield* take(item => Effect.succeed(item * 2)), 8)
  assert.deepEqual(attempts, [1, 1, 2])
  return attempts
})

const stored = Effect.gen(function* () {
  const service = yield* Persistence.Persistence
  const Key = Persistable.Class()('Job', { primaryKey: ({ id }) => id, success: Schema.Int })
  const key = id => new Key({ id })
  const a = yield* service.make({ storeId: 'uploads' })
  const b = yield* service.make({ storeId: 'images' })
  yield* a.setMany([[key('a'), Exit.succeed(1)], [key('b'), Exit.succeed(2)]])
  yield* b.set(key('a'), Exit.succeed(3))
  const values = yield* a.getMany(['b', 'a', 'b', 'absent'].map(key))
  assert.deepEqual(values.map(v => v?.value), [2, 1, 2, undefined])
  yield* a.clear
  assert.equal(yield* a.get(key('a')), undefined)
  assert.equal((yield* b.get(key('a'))).value, 3)
  yield* b.remove(key('a'))
  assert.equal(yield* b.get(key('a')), undefined)

  let loads = 0
  const load = () => Effect.sync(() => ++loads * 25)
  const options = { storeId: 'cached', timeToLive: () => 60000, inMemoryCapacity: 2 }
  const first = yield* PersistedCache.make(load, options)
  const k = key('5')
  assert.equal(yield* first.get(k), 25)
  assert.equal(yield* first.get(k), 25)
  const second = yield* PersistedCache.make(load, options)
  assert.equal(yield* second.get(k), 25)
  yield* second.invalidate(k)
  assert.equal(yield* second.get(k), 50)
  assert.equal(loads, 2)
})

const reference = await withSqlite(sql => Effect.gen(function* () {
  const traces = []
  const sqlQueue = PersistedQueue.layerStoreSql({ pollInterval: 2, lockExpiration: 1000, lockRefreshInterval: 20 })
  for (const storage of [PersistedQueue.layerStoreMemory, sqlQueue]) {
    const factory = PersistedQueue.layer.pipe(Layer.provide(storage))
    traces.push(yield* offers.pipe(Effect.provide(factory)))
  }
  assert.deepEqual(traces[0], traces[1])
  // SQLite's timestamp has seconds precision in the reference implementation.
  // Wait past a whole lease and read the row while the real take scope is open.
  const held = yield* Effect.gen(function* () {
    const q = yield* PersistedQueue.make({ name: 'long', schema: Schema.Int })
    yield* q.offer(4, { id: 'protected' })
    return yield* q.take((item, meta) => Effect.gen(function* () {
      const row = () => sql`SELECT acquired_at, acquired_by FROM effect_queue WHERE queue_name='long' AND id='protected'`
      const [before] = yield* row()
      yield* Effect.sleep(1250)
      const [after] = yield* row()
      assert(before.acquired_by && before.acquired_by === after.acquired_by)
      assert(before.acquired_at < after.acquired_at)
      return [item, meta.attempts]
    }))
  }).pipe(Effect.provide(PersistedQueue.layer.pipe(Layer.provide(sqlQueue))))
  assert.deepEqual(held, [4, 1])
  for (const storage of [Persistence.layerMemory, Persistence.layerSql]) {
    yield* stored.pipe(Effect.provide(storage))
  }
  return { DERP_EFFECT_ATTEMPTS: traces[0].join(','), DERP_EFFECT_HELD: held.join(',') }
}))

let now = 0
const guards = Effect.gen(function* () {
  const limit = yield* RateLimiter.make
  const trace = []
  const take = (time, tokens) => Effect.gen(function* () {
    now = time
    const receipt = yield* limit.adaptiveConsume({
      key: 'adapter', tokens, fallbackLimit: 3, fallbackWindow: Duration.millis(10)
    })
    trace.push(({ inactive: 'i', cooldown: 'c', learning: 'l', learned: 'r' })[receipt.phase] +
      receipt.epoch + '/' + Duration.toMillis(receipt.delay))
    return (at, status, retryAfter) => {
      now = at
      return limit.adaptiveFeedback({ key: 'adapter', tokens, epoch: receipt.epoch, status,
        retryAfter: retryAfter === undefined ? undefined : Duration.millis(retryAfter) })
    }
  })
  const a = yield* take(0, 1)
  yield* a(0, 200, 99)
  yield* a(0, 429)
  const b = yield* take(0, 1)
  yield* a(0, 429, 10)
  const pending = yield* take(1, 1)
  yield* b(2, 429, 15)
  yield* take(16, 1)
  const stale = yield* take(17, 2)
  yield* pending(18, 429, 99)
  yield* take(18, 1)
  yield* (yield* take(19, 1))(19, 429, 8)
  yield* take(20, 1)
  yield* stale(21, 429, 99)
  yield* take(21, 3)
  yield* (yield* take(41, 1))(41, 429, 9)
  yield* take(42, 1)
  yield* (yield* take(50, 1))(50, 429, 0)
  yield* take(50, 1)
  const last = yield* take(51, 1)
  yield* take(60060, 1)
  yield* last(60061, 429, 200)
  yield* take(60061, 1)
  reference.DERP_EFFECT_ADAPTIVE = trace.join('')
  assert.equal(reference.DERP_EFFECT_ADAPTIVE, 'i0/0i0/0c0/9c0/1l1/0l1/0l1/0r2/7r2/16r2/0c2/8l3/0c3/1l4/0l4/0i0/0')
  const quota = []
  const ms = time => Math.ceil(Duration.toMillis(time))
  for (const [algorithm, requests] of [
    ['fixed-window', [[1,0],[3,5],[2,5],[1,9,true],[2,10],[3,20],[7,30,true]]],
    ['token-bucket', [[4,0],[3,0],[1,3],[1,4],[1,5,true],[1,5,true],[3,20]]]
  ]) {
    for (const [tokens, time, reserve] of requests) {
      now = time
      const result = yield* Effect.result(limit.consume({
        key: algorithm, algorithm, limit: 3, window: 10, tokens, onExceeded: reserve ? 'delay' : 'fail'
      }))
      if (result._tag === 'Success') {
        const { remaining, delay, resetAfter } = result.success
        assert.equal(result.success.limit, 3)
        quota.push([remaining, ms(delay), ms(resetAfter)].join('/'))
      } else {
        quota.push('!' + ms(result.failure.reason.retryAfter))
      }
    }
  }
  reference.DERP_EFFECT_QUOTA = quota.join(',') + ','
  assert.equal(reference.DERP_EFFECT_QUOTA, '2/0/10,!5,0/0/5,-1/1/5,!4,0/0/10,-4/20/24,!10,0/0/10,!1,0/0/10,-1/2/12,-2/5/15,0/0/10,')
  now = 0
  const options = { key: 'window', algorithm: 'token-bucket', limit: 1, window: 10000 }
  const initialQuota = yield* RateLimiter.sleep(limit, options)
  assert.deepEqual([initialQuota.limit, initialQuota.remaining, ms(initialQuota.delay), ms(initialQuota.resetAfter)], [1, 0, 0, 10000])
  assert(Exit.isFailure(yield* Effect.exit(RateLimiter.sleep(limit, options).pipe(Effect.timeout(50)))))
  const charged = yield* Effect.flip(limit.consume(options))
  assert.equal(ms(charged.reason.retryAfter), 20000)
  const delayed = yield* RateLimiter.sleep(limit, { key: 'short', limit: 1, window: 0, tokens: 3 })
  assert.deepEqual([ms(delayed.delay), delayed.remaining, ms(delayed.resetAfter)], [2, -2, 3])
  const off = yield* limit.consume({ key: 'off', limit: 0, window: 1, onExceeded: 'delay' })
  assert.equal(ms(off.delay), Infinity)
  now = 0
  const circuit = yield* CircuitBreaker.CircuitBreakerStore
  const admit = () => circuit.admit('remote')
  const complete = (call, outcome, duration) => circuit.record({
    key: 'remote', generation: call.generation, outcome, tripPolicy: CircuitBreaker.consecutive(1), openFor: Duration.millis(duration)
  })
  const old = yield* admit()
  const first = yield* admit()
  now = 1
  assert.deepEqual(yield* complete(first, 'Failure', 10), {
    key: 'remote', from: 'Closed', to: 'Open', retryAfter: Duration.millis(10), consecutiveOpenings: 1
  })
  assert.equal(yield* complete(old, 'Success', 10), undefined)
  now = 2
  assert.equal(Duration.toMillis((yield* circuit.state('remote')).retryAfter), 9)
  now = 11
  assert.deepEqual(yield* circuit.state('remote'), {
    _tag: 'Open', key: 'remote', retryAfter: Duration.zero, consecutiveOpenings: 1
  })
  const probe = yield* admit()
  assert.deepEqual(probe.transition, { key: 'remote', from: 'Open', to: 'HalfOpen' })
  assert.equal(probe.probe, true)
  assert.equal((yield* Effect.flip(admit())).reason._tag, 'CircuitHalfOpen')
  yield* complete(probe, 'Ignored', 20)
  const second = yield* admit()
  now = 17
  assert.equal(second.transition, undefined)
  assert.deepEqual(yield* complete(second, 'Failure', 20), {
    key: 'remote', from: 'HalfOpen', to: 'Open', retryAfter: Duration.millis(20), consecutiveOpenings: 2
  })
  assert.equal(Duration.toMillis((yield* circuit.state('remote')).retryAfter), 20)
  now = 37
  assert.deepEqual(yield* complete(yield* admit(), 'Success', 30), { key: 'remote', from: 'HalfOpen', to: 'Closed' })
  assert.equal((yield* circuit.state('remote'))._tag, 'Closed')
  now = 56
  const slow = yield* admit()
  now = 57
  const fresh = yield* admit()
  assert.deepEqual([slow.consecutiveOpenings, fresh.consecutiveOpenings], [2, 0])
  now = 58
  assert.equal((yield* complete(slow, 'Failure', 30)).consecutiveOpenings, 1)
  assert.equal(yield* complete(fresh, 'Success', 10), undefined)
  now = 0
  const plan = yield* CircuitBreaker.make({
    tripPolicy: CircuitBreaker.consecutive(1),
    openDuration: Schedule.exponential(3).pipe(Schedule.upTo({ duration: 5 })),
    maxOpenDuration: 5
  })
  const openings = []
  for (let i = 0; i < 4; i++) {
    const classify = () => CircuitBreaker.failure({ retryAfter: i === 0 ? 50 : undefined })
    yield* plan.execute(Effect.void, { key: 'planned', classify })
    const state = yield* plan.state('planned')
    openings.push(ms(state.retryAfter) + '/' + state.consecutiveOpenings)
    now += ms(state.retryAfter)
  }
  reference.DERP_EFFECT_OPEN = openings.join('')
  assert.equal(reference.DERP_EFFECT_OPEN, '5/16/26/36/4')
  const rolling = CircuitBreaker.rate({ threshold: 0.6, size: 3, minimumCalls: 3 })
  for (const outcome of ['Failure', 'Success', 'Success', 'Failure', 'Failure']) {
    const { generation } = yield* circuit.admit('rolling')
    yield* circuit.record({ key: 'rolling', generation, outcome, tripPolicy: rolling, openFor: Duration.millis(1) })
  }
  assert.equal((yield* circuit.state('rolling'))._tag, 'Open')
  const large = CircuitBreaker.rate({ threshold: 0 })
  assert.equal(large.size, 100)
  for (let i = 0; i <= 100; i++) {
    now = i
    const { generation } = yield* circuit.admit('large')
    const change = yield* circuit.record({
      key: 'large', generation, outcome: i === 100 ? 'Failure' : 'Success',
      tripPolicy: large, openFor: Duration.millis(10)
    })
    assert.equal(change?.to, i === 100 ? 'Open' : undefined)
  }
})
await Effect.runPromise(Effect.clockWith(clock => guards.pipe(
  Effect.provide(RateLimiter.layerStoreMemory),
  Effect.provide(CircuitBreaker.layerStoreMemory()),
  Effect.provideService(Clock.Clock, {
    sleep: duration => clock.sleep(duration), currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now)
  }),
  Effect.scoped, Effect.timeout(5000)
)))
checkedPackage('persistence', ['memory_queue', 'scoped_take', 'waiting_for_quota', 'sqlite_restart', 'rolled_back_attempt_cannot_ack_reissued_job',
  'renewable_delivery', 'renewable_probe', 'cancellation_during_processing'], reference)
