import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Clock, Deferred, Duration, Effect, Exit, Fiber, Layer, Schedule, Schema } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))

// Advance the store clock between operations. Ready marker jobs reveal a
// premature retry without measuring wall time or peeking into the store.
let now = 0
const program = Effect.gen(function* () {
  const store = yield* Queue.PersistedQueueStore
  const factory = yield* Queue.makeFactory
  const queue = yield* factory.make({ name: 'memory', schema: Schema.Int, maxAttempts: 4,
    retrySchedule: Schedule.exponential(3).pipe(Schedule.upTo({ duration: 5 })) })
  const trace = []
  const take = effect => queue.take((item, meta) => {
    trace.push(item * 10 + meta.attempts)
    return effect
  })
  const fail = Effect.flip(take(Effect.fail(503)))
  const ok = take(Effect.void)
  const reuse = { id: 'a', deduplicate: 'untilExecuted' }
  yield* queue.offer(1, { id: 'a', delay: Duration.infinity })
  yield* queue.offer(9, { id: 'later', delay: 4 })
  yield* queue.offer(7, { id: 'a', delay: -1 })
  yield* queue.offer(1, reuse)
  assert.equal(yield* fail, 503)
  yield* queue.offer(2, reuse)
  now = 2
  yield* queue.offer(8, { id: 'early' })
  yield* ok
  now = 3
  yield* queue.offer(6, { id: 'next' })
  assert.ok(Exit.hasInterrupts(yield* Effect.exit(take(Effect.interrupt))))
  yield* ok
  assert.equal(yield* fail, 503)
  now = 4
  yield* ok
  for (now of [8, 14]) {
    yield* queue.offer(5, { id: 'marker', deduplicate: 'untilExecuted' })
    yield* ok
    now++
    assert.equal(yield* fail, 503)
  }
  yield* queue.offer(1, { id: 'a' })
  yield* store.cleanup({ timeToLive: Duration.millis(11), failedTimeToLive: undefined })
  yield* queue.offer(3, { id: 'later' })
  yield* queue.offer(2, reuse)
  yield* ok
  yield* ok
  return trace
})

const trace = await Effect.runPromise(Effect.gen(function* () {
  const clock = yield* Clock.Clock
  return yield* program.pipe(Effect.provide(Queue.layerStoreMemory), Effect.provideService(Clock.Clock, {
    currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now), sleep: d => clock.sleep(d)
  }))
}).pipe(Effect.timeout(3000)))
assert.deepEqual(trace, [71, 81, 72, 61, 72, 91, 51, 73, 51, 74, 31, 21])
// Two names share one store. Reopening a name with a different schema or
// budget must still see the same backlog. Observe the actual cleanup layer
// through its store service, without racing a sleep against the sweeper.
const named = await Effect.runPromise(Effect.gen(function* () {
  const values = []
  const store = yield* Queue.PersistedQueueStore
  const factory = yield* Queue.makeFactory
  const make = (name, maxAttempts) => factory.make({
    name, schema: Schema.Int, maxAttempts, retrySchedule: Schedule.spaced(0)
  })
  const take = (queue, effect = Effect.void) => queue.take((item, meta) => {
    values.push(item * 10 + meta.attempts)
    return effect
  })
  const wrong = yield* factory.make({ name: 'a', schema: Schema.Boolean })
  yield* wrong.offer(true, { id: 'bad' })
  const publisher = yield* make('a', 1)
  yield* publisher.offer(7, { id: 'x' })
  yield* publisher.offer(8, { id: 'y' })
  const a = yield* make('a', 2)
  const peer = yield* make('a', 1)
  const b = yield* make('b', 1)
  yield* peer.offer(4, { id: 'x' })
  yield* b.offer(9, { id: 'x' })
  assert.ok(Exit.hasInterrupts(yield* Effect.exit(take(a, Effect.interrupt))))
  yield* take(peer)
  assert.equal(yield* Effect.flip(take(a, Effect.fail(503))), 503)
  yield* peer.offer(3, { id: 'marker' })
  yield* take(peer)
  assert.equal(yield* Effect.flip(take(a, Effect.fail(503))), 503)
  yield* take(b)
  yield* Effect.gen(function* () {
    const separate = yield* (yield* Queue.makeFactory).make({ name: 'a', schema: Schema.Int })
    yield* separate.offer(6, { id: 'x' })
    yield* take(separate)
  }).pipe(Effect.provide(Layer.fresh(Queue.layerStoreMemory)))
  yield* b.offer(4, { id: 'pending' })
  const swept = yield* Deferred.make()
  yield* Deferred.await(swept).pipe(
    Effect.provide(Queue.layerCleanup({ timeToLive: 0 })),
    Effect.provideService(Queue.PersistedQueueStore, {
      ...store,
      cleanup: options => store.cleanup(options).pipe(Effect.andThen(Deferred.succeed(swept, undefined)))
    })
  )
  yield* a.offer(1, { id: 'x' })
  yield* b.offer(2, { id: 'x' })
  yield* take(b)
  yield* take(b)
  yield* store.cleanup({ timeToLive: Duration.zero, failedTimeToLive: Duration.zero })
  yield* a.offer(5, { id: 'x' })
  yield* take(peer)
  return values
}).pipe(Effect.provide(Queue.layerStoreMemory), Effect.timeout(3000)))
assert.deepEqual(named, [71, 81, 71, 31, 72, 91, 61, 41, 21, 51])

// Use real JS code units at the schema boundary. Only JSON text crosses the
// process boundary so Node cannot replace isolated units when writing UTF-8.
const high = '😀'.slice(0, 1)
const literal = '\\ud83d'
const mixed = high + '😀\ude00\\ud83d\0d83d"é'
now = 0
const wire = await Effect.runPromise(Effect.gen(function* () {
  const clock = yield* Clock.Clock
  return yield* Effect.gen(function* () {
    const store = yield* Queue.PersistedQueueStore
    const factory = yield* Queue.makeFactory
    const schema = Schema.Struct({ s: Schema.String })
    const batch = yield* factory.make({ name: 'batch', schema })
    yield* batch.offer({ s: high })
    yield* batch.offer({ s: 'ok' })
    const results = yield* Effect.all([batch.take(Effect.succeed), batch.take(Effect.succeed)], { concurrency: 2 })
    assert.deepEqual(results.map(item => item.s).sort(), ['ok', high])

    const ids = yield* factory.make({ name: 'ids', schema: Schema.Struct({ n: Schema.BigInt }) })
    assert.equal(yield* ids.offer({ n: 42n }, { id: high }), high)
    yield* ids.offer({ n: 99n }, { id: high })
    yield* ids.offer({ n: 43n }, { id: literal })
    const takeId = ids.take((item, meta) => Effect.succeed([item.n, meta.id, meta.attempts]))
    assert.deepEqual(yield* takeId, [42n, high, 1])
    assert.deepEqual(yield* takeId, [43n, literal, 1])

    const failed = yield* factory.make({ name: 'failed', schema, maxAttempts: 1 })
    const options = { id: 'failed' }
    yield* failed.offer({ s: high }, options)
    assert.equal(yield* Effect.flip(failed.take(item => {
      assert.equal(item.s, high)
      return Effect.fail('boom')
    })), 'boom')
    yield* store.cleanup({ timeToLive: Duration.seconds(1), failedTimeToLive: Duration.days(30) })
    yield* failed.offer({ s: 'duplicate' }, options)
    const pending = yield* failed.take(Effect.succeed).pipe(Effect.forkScoped)
    yield* Effect.yieldNow
    assert.equal(pending.pollUnsafe(), undefined)
    now = 3000
    yield* store.cleanup({ timeToLive: Duration.days(30), failedTimeToLive: Duration.seconds(1) })
    yield* failed.offer({ s: 'reoffered' }, options)
    assert.deepEqual(yield* Fiber.join(pending), { s: 'reoffered' })

    yield* batch.offer({ s: mixed })
    return JSON.stringify(yield* batch.take(Effect.succeed))
  }).pipe(Effect.provide(Queue.layerStoreMemory), Effect.provideService(Clock.Clock, {
    currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now), sleep: d => clock.sleep(d)
  }))
}).pipe(Effect.scoped, Effect.timeout(3000)))
assert.equal(wire, JSON.stringify({ s: mixed }))

const mode = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode,'--filter','queue_memory_'], {
  encoding: 'utf8', env: { ...process.env, DERP_QUEUE_MEMORY: trace.join(','), DERP_QUEUE_NAMED: named.join(','), DERP_QUEUE_JS: wire }
})
assert.match(output, /^PASS queue_memory_redelivery$/m)
assert.match(output, /^PASS queue_memory_wait$/m)
assert.match(output, /^PASS queue_memory_named$/m)
assert.match(output, /^PASS queue_memory_settlement$/m)
assert.match(output, /^PASS queue_memory_sql_cleanup$/m)
assert.match(output, /^PASS queue_memory_surrogate_batch$/m)
assert.match(output, /^PASS queue_memory_surrogate_id$/m)
assert.match(output, /^PASS queue_memory_surrogate_cleanup$/m)
assert.match(output, /^PASS queue_memory_surrogate_wire$/m)
process.stdout.write(output)
