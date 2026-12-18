import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Cache, Clock, Duration, Schedule, Schema, Layer } = await import(req.resolve('effect'))
const { Persistable, PersistedCache, PersistedQueue, Persistence } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Job', { primaryKey: ({ id }) => id, success: Schema.Int, error: Schema.Int })
const key = id => new Key({ id })
const failure = Exit.failCause(Cause.fromReasons(
  [Cause.fail(8), Cause.die(42), Cause.interrupt(31), Cause.interrupt()].flatMap(c => c.reasons)
))

const exits = Effect.gen(function* () {
  let now = 20
  const clock = yield* Clock.Clock
  const service = yield* Persistence.Persistence
  const backing = yield* Persistence.BackingPersistence
  const raw = yield* backing.make('result')
  const store = yield* service.make({
    storeId: 'result',
    timeToLive: (value, { id }) => id === 'sticky' ? Duration.infinity : id === 'skip' ? 0
      : id === 'negative' ? -1 : Exit.isSuccess(value) ? 10 : 5
  }).pipe(Effect.provideService(Clock.Clock, {
    sleep: d => clock.sleep(d), currentTimeMillisUnsafe: () => now, currentTimeMillis: Effect.sync(() => now)
  }))
  const wire = yield* Persistable.serializeExit(key('b'), failure)
  assert.deepEqual(yield* Persistable.deserializeExit(key('b'), wire), failure)
  const success = Exit.succeed(12)
  yield* store.setMany([['a', success], ['b', failure], ['sticky', success],
    ['skip', success], ['negative', failure]].map(([k, v]) => [key(k), v]))
  yield* raw.set('bad', {}, undefined)
  assert(Exit.isFailure(yield* Effect.exit(store.get(key('bad')))))
  now = 24
  const batch = yield* store.getMany(['bad', 'b', 'a', 'b', 'bad', 'skip', 'negative'].map(key))
  assert.deepEqual(batch, [undefined, failure, success, failure, undefined, undefined, undefined])
  now = 25
  assert.equal(yield* store.get(key('b')), undefined)
  now = 29
  assert.deepEqual(yield* store.get(key('a')), success)
  now = 30
  assert.equal(yield* store.get(key('a')), undefined)
  assert.deepEqual(yield* store.get(key('sticky')), success)
  yield* store.remove(key('sticky'))
  assert.equal(yield* store.get(key('sticky')), undefined)
  yield* store.clear
  const durable = yield* service.make({ storeId: 'answers' })
  const policy = {
    storeId: 'answers',
    timeToLive: (_, k) => k.id === '1' ? Duration.zero : Duration.infinity,
    inMemoryTTL: (exit, k) => k.id === '4' || Exit.isSuccess(exit) ? Duration.infinity : Duration.zero
  }
  let loads = 0
  const lookup = k => Effect.suspend(() => {
    loads++
    if (k.id === '2') return Effect.fail(8)
    if (k.id === '4') return Effect.interrupt
    return Effect.succeed(12)
  })
  const a = yield* PersistedCache.make(lookup, policy)
  const b = yield* PersistedCache.make(lookup, policy)
  const one = key('1')
  assert.equal(yield* a.get(one), 12)
  assert.equal((yield* Cache.getOption(a.inMemory, one)).value, 12)
  assert.equal(yield* durable.get(one), undefined)
  yield* Cache.invalidate(a.inMemory, one)
  assert.equal((yield* Cache.getOption(a.inMemory, one))._tag, 'None')
  const two = key('2')
  assert.equal(yield* Effect.flip(a.get(two)), 8)
  assert.equal((yield* Cache.getOption(a.inMemory, two))._tag, 'None')
  assert.deepEqual(yield* durable.get(two), Exit.fail(8))
  assert.equal(yield* Effect.flip(b.get(two)), 8)
  assert.equal(loads, 2)
  yield* b.invalidate(two)
  assert.equal(yield* durable.get(two), undefined)
  const three = key('3')
  const rawAnswers = yield* backing.make('answers')
  yield* rawAnswers.set('3', {}, undefined)
  assert.equal(yield* a.get(three), 12)
  assert.deepEqual(yield* durable.get(three), Exit.succeed(12))
  const four = key('4')
  assert(Exit.isFailure(yield* Effect.exit(a.get(four))))
  assert.equal((yield* Cache.getOption(a.inMemory, four))._tag, 'None')
  yield* durable.clear
  return JSON.stringify(wire)
})

const queue = Effect.gen(function* () {
  const store = yield* PersistedQueue.PersistedQueueStore
  const delays = []
  // Inspect the factory's retry decisions at the store boundary. The original
  // store still performs the claim, registers its finalizer and commits it.
  const factory = yield* PersistedQueue.makeFactory.pipe(Effect.provideService(PersistedQueue.PersistedQueueStore, {
    ...store,
    take: options => Effect.gen(function* () {
      for (let i = 1; i <= 4; i++) delays.push(Duration.toMillis(yield* options.retryDelay(i)))
      return yield* store.take(options)
    })
  }))
  const q = yield* factory.make({ name: 'delays', schema: Schema.Int,
    retrySchedule: Schedule.exponential(3).pipe(Schedule.upTo({ duration: 5 })) })
  yield* q.offer(7, { id: 'key' })
  yield* q.offer(9, { id: 'key' })
  assert.equal(yield* q.take(n => Effect.succeed(n)), 7)
  assert.deepEqual(delays, [3, 6, 6, 6])
  yield* store.cleanup({ timeToLive: Duration.zero, failedTimeToLive: undefined })
  yield* q.offer(9, { id: 'key' })
  assert.equal(yield* q.take(n => Effect.succeed(n)), 9)
  return delays.slice(0, 4).join(',')
})

const env = await withSqlite(() => Effect.gen(function* () {
  const wires = []
  for (const layer of [Persistence.layerBackingMemory, Persistence.layerBackingSql]) {
    const services = Persistence.layer.pipe(Layer.provideMerge(layer))
    wires.push(yield* exits.pipe(Effect.provide(services)))
  }
  const schedules = []
  for (const layer of [PersistedQueue.layerStoreMemory, PersistedQueue.layerStoreSql({ pollInterval: 5 })]) {
    schedules.push(yield* queue.pipe(Effect.provide(layer)))
  }
  assert.equal(wires[0], wires[1])
  assert.equal(schedules[0], schedules[1])
  return { DERP_QUEUE_POLICY: schedules[0], DERP_EXIT_CAUSE: wires[0] }
}))
const runner = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...runner,'--filter','persistence_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, ...env }
})
for (const name of ['persistence_exit', 'persistence_schedule', 'persistence_negative_cache']) assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
process.stdout.write(output)
