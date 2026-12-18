import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { exchangeRedis } from './redis.mjs'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, Layer, References, Schedule, Schema, SchemaIssue, SchemaTransformation } = await import(req.resolve('effect'))
const { Persistable, Persistence, PersistedQueue: Queue, Redis } = await import(req.resolve('effect/persistence'))

const Writer = Context.Service('QueueWriter')
const Reader = Context.Service('QueueReader')
const reject = () => Effect.fail(new SchemaIssue.InvalidValue({ message: 'Rejected' }))
const schema = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
  encode: n => n <= 0 ? reject() : Effect.map(Writer, add => n + add),
  decode: n => Effect.flatMap(Reader, ({ cancel, subtract }) => {
    if (cancel || n === 11) return Effect.failCause(Cause.fromReasons([
      Cause.makeInterruptReason(1), cancel ? Cause.makeInterruptReason() : Cause.makeDieReason('invalid')
    ]))
    if (n === 12) return reject()
    return Effect.succeed(n - subtract)
  })
})))

const scenario = Effect.gen(function* () {
  const store = yield* Queue.PersistedQueueStore
  const exits = []
  const observed = Queue.PersistedQueueStore.of({
    ...store,
    take: options => Effect.gen(function* () {
      const row = yield* store.take(options)
      yield* Effect.addFinalizer(exit => Effect.sync(() => {
        if (Exit.isFailure(exit) && Queue.isDeadLetterCause(exit.cause)) {
          const mixed = Cause.fromReasons([Cause.makeFailReason(503), Cause.makeDieReason(1), Cause.makeInterruptReason()])
          assert.equal(Queue.isDeadLetterCause(mixed), false)
          assert.ok(Queue.isDeadLetterCause(Cause.combine(mixed, exit.cause)))
          assert.ok(Queue.isDeadLetterCause(Cause.combine(exit.cause, mixed)))
          const marker = exit.cause.reasons.find(Cause.isFailReason).error
          assert.equal(Queue.isDeadLetterCause(Cause.die(marker)), false)
        }
        exits.push(Exit.isSuccess(exit) ? 'done' : Queue.isDeadLetterCause(exit.cause) ? 'bad'
          : Exit.hasInterrupts(exit) ? 'cancel' : 'fail')
      }))
      return row
    })
  })
  const factory = yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, observed))
  const make = maxAttempts => factory.make({ name: 'jobs', schema: Schema.Int, maxAttempts, retrySchedule: Schedule.spaced(0) })
  const publisher = yield* make(1)
  const worker = yield* make(2)
  const wrong = yield* factory.make({ name: 'jobs', schema: Schema.Boolean })
  const once = { id: 'x', delay: -1 }
  const reuse = { id: 'x', deduplicate: 'untilExecuted' }
  const trace = []
  const take = effect => worker.take((item, meta) => {
    assert.equal(meta.id, 'x')
    trace.push(item * 10 + meta.attempts)
    return effect
  })
  assert.equal((yield* publisher.offer(8, { delay: Duration.infinity })).length, 36)
  yield* wrong.offer(true, { id: 'bad' })
  yield* publisher.offer(7, once)
  assert.equal(yield* Effect.flip(take(Effect.fail(503))), 503)
  yield* publisher.offer(9, reuse)
  assert.ok(Exit.hasInterrupts(yield* Effect.exit(take(Effect.interrupt))))
  assert.equal(yield* Effect.flip(take(Effect.fail(503))), 503)
  yield* publisher.offer(3, reuse)
  yield* take(Effect.void)
  yield* store.cleanup({ timeToLive: Duration.zero, failedTimeToLive: undefined })
  yield* publisher.offer(5, once)
  yield* take(Effect.void)
  assert.deepEqual(exits, ['bad', 'fail', 'cancel', 'fail', 'done', 'done'])
  const codec = yield* factory.make({ name: 'codec', schema })
  const offer = (n, id) => codec.offer(n, { id }).pipe(Effect.provideService(Writer, 10))
  const read = (subtract, cancel = false) => codec.take((n, meta) =>
    Effect.succeed(n * 10 + meta.attempts)).pipe(Effect.provideService(Reader, { subtract, cancel }))
  yield* codec.offer(-1, { delay: Duration.infinity })
  assert.ok(Exit.isFailure(yield* Effect.exit(offer(-1, 'fresh'))))
  yield* offer(7, 'fresh')
  assert.ok(Exit.hasInterrupts(yield* Effect.exit(read(0, true))))
  const first = yield* read(4)
  yield* offer(1, 'mixed')
  yield* offer(2, 'rejected')
  yield* offer(3, 'valid')
  const second = yield* read(6)
  assert.deepEqual(exits.slice(6), ['cancel', 'done', 'bad', 'bad', 'done'])
  return { trace, codec: [first, second] }
})

const memory = await Effect.runPromise(scenario.pipe(Effect.provide(Queue.layerStoreMemory), Effect.timeout(3000)))
const sqlite = await withSqlite(() => scenario.pipe(Effect.provide(Queue.layerStoreSql({ pollInterval: 5 }))))
assert.deepEqual(memory, { trace: [71, 72, 72, 31, 51], codec: [131, 71] })
assert.deepEqual(sqlite, memory)
assert.equal(req('effect/package.json').version, '4.2.1')
const diagnostics = []
const inspect = error => {
  assert.ok(error instanceof Queue.PersistedQueueError)
  assert.equal(error._tag, 'PersistedQueueError')
  assert.equal(error[Queue.ErrorTypeId], Queue.ErrorTypeId)
  assert.ok(error.cause)
  diagnostics.push(error.message)
}

const capture = await withSqlite(sql => Effect.gen(function* () {
  const store = yield* Queue.PersistedQueueStore
  const factory = yield* Queue.makeFactory
  const options = { name: 'shared', schema: Schema.Int, maxAttempts: 2 }
  const producer = yield* Queue.make(options)
  assert.equal(producer[Queue.TypeId], Queue.TypeId)
  yield* sql.unsafe("CREATE TRIGGER reject_insert BEFORE INSERT ON effect_queue BEGIN SELECT RAISE(ABORT,'offer failed'); END")
  inspect(yield* Effect.flip(producer.offer(7, { id: 'item' })))
  yield* sql.unsafe('DROP TRIGGER reject_insert')
  const trace = []
  const take = (queue, effect = Effect.void) => queue.take((n, meta) => {
    assert.equal(meta.id, 'item')
    trace.push(n * 10 + meta.attempts)
    return effect
  })
  // Both the layer's queue and a new queue made by the original factory
  // must still use SQLite inside a different store's lifetime.
  yield* Effect.gen(function* () {
    const peer = yield* factory.make(options)
    const local = yield* (yield* Queue.makeFactory).make(options)
    yield* producer.offer(7, { id: 'item' })
    yield* store.offer({ name: 'shared', id: 'item', isCustomId: true, element: 88 })
    yield* local.offer(9, { id: 'item' })
    yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01 00:00:00', acquired_by='old',
      attempts=1 WHERE queue_name='shared' AND id='item'`
    const started = yield* Deferred.make()
    const active = yield* Effect.forkChild(take(peer,
      Effect.andThen(Deferred.succeed(started, undefined), Effect.never)))
    yield* Deferred.await(started)
    yield* Fiber.interrupt(active)
    const [row] = yield* sql`SELECT attempts, acquired_by FROM effect_queue WHERE id='item'`
    assert.deepEqual([row.attempts, row.acquired_by], [1, null])
    yield* take(local)
    yield* take(producer)
  }).pipe(Effect.provide(Queue.layerStoreMemory))

  yield* sql.unsafe("CREATE TRIGGER reject_delete BEFORE DELETE ON effect_queue BEGIN SELECT RAISE(ABORT,'cleanup failed'); END")
  const swept = yield* Deferred.make()
  let calls = 0
  const observed = {
    ...store,
    cleanup: settings => Effect.gen(function* () {
      calls++
      if (calls === 1) {
        const error = yield* Effect.flip(store.cleanup(settings))
        inspect(error)
        yield* sql.unsafe('DROP TRIGGER reject_delete')
        return yield* Effect.fail(error)
      }
      yield* store.cleanup(settings)
      yield* Deferred.succeed(swept, undefined)
    })
  }
  yield* Deferred.await(swept).pipe(
    Effect.provide(Queue.layerCleanup({ timeToLive: 0, interval: 5 })),
    Effect.provideService(Queue.PersistedQueueStore, observed),
    Effect.provideService(References.CurrentLoggers, new Set())
  )
  const closed = calls
  yield* producer.offer(4, { id: 'item' })
  yield* take(producer)
  yield* Effect.sleep(15)
  assert.equal(calls, closed)
  return trace
}).pipe(Effect.provide(Queue.layer.pipe(Layer.provideMerge(Queue.layerStoreSql({ pollInterval: 5 }))))))
assert.deepEqual(capture, [72, 91, 72, 41])
assert.deepEqual(diagnostics, ['Failed to offer element to persisted queue', 'Failed to clean up persisted queue'])

const Entry = Persistable.Class()('Entry', { primaryKey: ({ key }) => key, success: Schema.Int })
const one = new Entry({ key: 'one' })
const bad = new Entry({ key: 'bad' })
const shared = Persistence.layer.pipe(Layer.provideMerge(Persistence.layerBackingMemory))
await Effect.runPromise(Effect.gen(function* () {
  const original = yield* Persistence.Persistence
  const raw = yield* (yield* Persistence.BackingPersistence).make('shared')
  const options = { storeId: 'shared' }
  const writer = yield* original.make(options)
  yield* Effect.gen(function* () {
    const other = yield* (yield* Persistence.Persistence).make(options)
    yield* other.setMany([[one, Exit.succeed(31)], [bad, Exit.succeed(31)]])
    yield* writer.set(one, Exit.succeed(17))
    yield* raw.set('bad', {}, undefined)
    const reader = yield* original.make(options)
    assert.deepEqual(yield* reader.getMany([bad, one, bad]), [undefined, Exit.succeed(17), undefined])
    yield* Effect.yieldNow
    assert.equal(yield* raw.get('bad'), undefined)
    assert.deepEqual(yield* other.getMany([one, bad]), [Exit.succeed(31), Exit.succeed(31)])
  }).pipe(Effect.provide(Layer.fresh(shared)))
}).pipe(Effect.provide(shared), Effect.timeout(3000)))

function compare(port) {
  const output = execFileSync(process.env.DERP || 'bin/derp', [
    'miri', '--test', '-I', 'libs/persistence', '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
    'libs/persistence/tests/queue_store.derp', '--filter', 'queue_store_'
  ], {
    encoding: 'utf8',
    env: { ...process.env, DERP_QUEUE_STORE: memory.trace.join(','), DERP_QUEUE_CODEC: memory.codec.join(','),
      DERP_QUEUE_STORE_PORT: port }
  })
  for (const test of ['service', 'failure', 'capture', 'persistence_layer', 'unsupported_cleanup']) {
    assert.ok(output.split('\n').includes('PASS queue_store_' + test), output)
  }
  assert.ok(output.split('\n').includes('capture=' + capture.join(',')), output)
  for (const message of diagnostics) assert.ok(output.split('\n').includes(message), output)
  return output
}

if (process.argv.includes('--redis')) {
  await exchangeRedis('queue_store_service', function* (Effect, redis, command, before) {
    const layer = Queue.layerStoreRedis({ prefix: 'store:*:', pollInterval: 5 })
    yield* Effect.gen(function* () {
      const factory = yield* Queue.makeFactory
      const bridge = yield* factory.make({ name: 'exchange', schema })
      if (before) {
        command('ZADD', 'store:other:jobs:ids', '1', 'unrelated')
        yield* bridge.offer(20, { id: 'in' }).pipe(Effect.provideService(Writer, 7))
      } else {
        assert.equal(command('ZCARD', 'store:other:jobs:ids'), 1)
        for (const name of ['jobs', 'codec']) {
          for (const suffix of ['ids', 'failed', 'pending', 'owners', 'attempts']) {
            assert.equal(command('EXISTS', 'store:*:' + name + ':' + suffix), 0)
          }
        }
        const reply = yield* bridge.take((n, meta) => Effect.succeed([n, meta.id, meta.attempts])).pipe(
          Effect.provideService(Reader, { subtract: 2 }), Effect.timeout(5000))
        assert.deepEqual(reply, [30, 'out', 1])
      }
    }).pipe(Effect.provide(layer), Effect.provideService(Redis.Redis, redis))
  }, compare)
} else {
  process.stdout.write(compare())
}
