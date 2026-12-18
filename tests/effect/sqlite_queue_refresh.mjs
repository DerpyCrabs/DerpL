import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-sqlite-node']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Clock, Duration, Effect, Fiber, Latch, Schema } = await import(req.resolve('effect'))
const { SqliteClient } = await import(req.resolve('@effect/sql-sqlite-node'))
const { PersistedQueue } = await import(req.resolve('effect/persistence'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { TestClock } = await import(req.resolve('effect/testing'))

// packages/sql/sqlite-node/test/PersistedQueue.test.ts:27. Observe the
// actual update times as well as the lock state at the two boundaries.
const scenario = Effect.gen(function* () {
  const clock = yield* Clock.Clock
  const sleeps = []
  const counted = { ...clock, sleep: duration => Effect.suspend(() => {
    sleeps.push(Duration.toMillis(duration))
    return clock.sleep(duration)
  }) }
  const sql = (yield* SqlClient.SqlClient).withoutTransforms()
  const at = []
  let start
  const delayed = new Proxy(sql, {
    get: (target, key, receiver) => key === 'withoutTransforms' ? () => delayed : Reflect.get(target, key, receiver),
    apply(target, receiver, args) {
      const query = Reflect.apply(target, receiver, args)
      if (!Array.isArray(args[0]) || !args[0].some(s => s.includes('SET acquired_at =')) ||
          !args[0].some(s => s.includes('AND acquired_by IN'))) return query
      return Effect.tap(query, () => Effect.suspend(() => {
        at.push(clock.currentTimeMillisUnsafe() - start)
        return at.length === 1 ? Effect.sleep(8000) : Effect.void
      }))
    }
  })
  const store = yield* PersistedQueue.makeStoreSql({ lockRefreshInterval: 30000 }).pipe(
    Effect.provideService(SqlClient.SqlClient, delayed), Effect.provideService(Clock.Clock, counted))
  const factory = yield* PersistedQueue.makeFactory.pipe(Effect.provideService(PersistedQueue.PersistedQueueStore, store))
  const queue = yield* factory.make({ name: 'idle-wakeup-test', schema: Schema.String })
  yield* TestClock.adjust('1 day')
  assert.deepEqual(sleeps, [])
  start = clock.currentTimeMillisUnsafe()
  yield* queue.offer('job')
  const taken = Latch.makeUnsafe()
  const release = Latch.makeUnsafe()
  const worker = yield* queue.take(item => {
    assert.equal(item, 'job')
    return Effect.andThen(taken.open, release.await)
  }).pipe(Effect.forkScoped)
  yield* taken.await.pipe(Effect.timeout(5000), TestClock.withLive)
  for (const tick of [30000, 60000]) {
    yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01 00:00:00'`
    const live = sql`SELECT id FROM effect_queue WHERE acquired_at>'2000-01-01 00:00:00'`
    yield* TestClock.adjust(29999)
    assert.equal((yield* live).length, 0)
    yield* TestClock.adjust(1)
    assert.equal((yield* live).length, 1)
    assert.equal(at.at(-1), tick)
  }
  assert.deepEqual(at, [30000, 60000])
  assert.ok(sleeps.includes(22000))
  yield* release.open
  yield* Fiber.join(worker)
  assert.equal((yield* sql`SELECT id FROM effect_queue WHERE state='completed'
    AND acquired_at IS NULL AND acquired_by IS NULL`).length, 1)
  yield* TestClock.adjust('1 minute')
  sleeps.length = 0
  yield* TestClock.adjust('1 day')
  assert.deepEqual(sleeps, [])
  assert.deepEqual(at, [30000, 60000])
  console.log('Effect SQLite refresh (ms)', at)
})
const dir = mkdtempSync(join(tmpdir(), 'sqlite-queue-refresh-'))
try {
  const client = SqliteClient.layer({ filename: join(dir, 'test.db') })
  await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(client),
    Effect.provide(TestClock.layer()), Effect.timeout(8000)))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
