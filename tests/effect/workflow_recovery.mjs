// Compare the actual DurableQueue protocol before and after a suspended workflow
// resumes. Both the explicit worker and the scoped worker layer use the SQL store.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Fiber, Layer, Option, Schema, Schedule, References } = await import(req.resolve('effect'))
const { PersistedQueue } = await import(req.resolve('effect/persistence'))
const { Workflow, WorkflowEngine, DurableQueue } = await import(req.resolve('effect/workflow'))

const flow = Workflow.make('fulfil:v1', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Int, error: Schema.Int
})
const jobs = DurableQueue.make({
  name: 'reserve', payload: Schema.Int, success: Schema.Int, error: Schema.Int,
  idempotencyKey: () => 'item:42'
})
const cancelled = []
const calls = []
const runs = []
let attempts = 0
const service = flow.toLayer(Effect.fnUntraced(function* ({ key }) {
  runs.push(key)
  yield* Workflow.withCompensation(Effect.succeed(12), n => Effect.sync(() => cancelled.push(n)))
  const first = key === 'ok' && runs.length === 1
  const factory = yield* PersistedQueue.PersistedQueueFactory
  // Fail one actual submission before the SQL write. The retry must reuse
  // the same id, callback token and element without restarting the workflow.
  let original
  const unreliable = {
    make: opts => Effect.map(factory.make(opts), queue => ({
      ...queue, offer: (value, options) => Effect.suspend(() => {
        if (first) {
          attempts++
          if (attempts === 1) {
            original = { value, options }
            return Effect.fail(new PersistedQueue.PersistedQueueError({ message: 'serialization failure' }))
          }
          assert.deepEqual({ value, options }, original)
        }
        return queue.offer(value, options)
      })
    }))
  }
  return yield* DurableQueue.process(jobs, key === 'ok' ? 40 : 7, { retrySchedule: Schedule.recurs(1) }).pipe(
    Effect.provideService(PersistedQueue.PersistedQueueFactory, unreliable),
    Effect.provideService(References.MinimumLogLevel, 'Error')
  )
}))
const handler = value => Effect.gen(function* () {
  calls.push(value)
  if (value === 7) return yield* Effect.fail(9)
  return value + 2
})

const reference = scoped => withSqlite(sql => {
  const db = PersistedQueue.layerStoreSql({ tableName: 'recovery', pollInterval: 2 })
  const deps = Layer.merge(WorkflowEngine.layerMemory, PersistedQueue.layer.pipe(Layer.provide(db)))
  const scenario = Effect.gen(function* () {
    const ids = []
    for (const key of ['ok', 'fail']) {
      const id = yield* flow.execute({ key }, { discard: true })
      ids.push(id)
      // Force one full producer replay while no worker exists. Both offers
      // must target the original pending job, including on the SQL store.
      for (let pass = 0; pass < 2; pass++) {
        if (pass) yield* flow.resume(id)
        for (;;) {
          const run = yield* flow.poll(id)
          if (Option.isSome(run) && run.value._tag === 'Suspended' && runs.filter(k => k === key).length > pass) break
          yield* Effect.yieldNow
        }
      }
    }
    const before = yield* sql`SELECT id, queue_name, element, state FROM recovery ORDER BY sequence`
    assert.equal(before.length, 2)
    for (const [i, row] of before.entries()) {
      const item = JSON.parse(row.element)
      assert.equal(row.queue_name, 'DurableQueue/reserve')
      assert.equal(row.state, 'pending')
      assert.equal(item.payload, [40, 7][i])
      assert.match(item.traceId, /^[0-9a-f]{32}$/)
      assert.match(item.spanId, /^[0-9a-f]{16}$/)
      assert.equal(typeof item.sampled, 'boolean')
      assert.deepEqual(JSON.parse(Buffer.from(item.token, 'base64url')), ['fulfil:v1', ids[i], row.queue_name + '/' + row.id])
    }
    assert.deepEqual(calls, [])
    assert.equal(attempts, 2)
    const worker = scoped
      ? yield* Layer.build(DurableQueue.worker(jobs, handler))
      : yield* Effect.forkChild(DurableQueue.makeWorker(jobs, handler))
    const output = []
    for (const id of ids) {
      for (;;) {
        const result = yield* flow.poll(id)
        if (Option.isSome(result) && result.value._tag === 'Complete') {
          const exit = result.value.exit
          output.push(Exit.isSuccess(exit) ? exit.value : Option.getOrThrow(Exit.findErrorOption(exit)))
          break
        }
        yield* Effect.yieldNow
      }
    }
    for (;;) {
      const done = yield* sql`SELECT count(*) AS n FROM recovery WHERE state='completed'`
      if (done[0].n === 2) break
      yield* Effect.yieldNow
    }
    if (!scoped) yield* Fiber.interrupt(worker)
    assert.deepEqual(calls, [40, 7])
    assert.deepEqual(runs.slice().sort(), ['fail', 'fail', 'fail', 'ok', 'ok', 'ok'])
    assert.deepEqual(output, [42, 9])
    assert.deepEqual(cancelled, [12])
    return [before[0].id, JSON.parse(before[0].element).token, before[1].id, JSON.parse(before[1].element).token,
      ...calls, ...output, ...cancelled].join(' ')
  })
  return scenario.pipe(Effect.provide(service.pipe(Layer.provideMerge(deps))))
})
const trace = await reference(false)
calls.length = cancelled.length = runs.length = attempts = 0
assert.equal(await reference(true), trace)

// DurableQueue delegates claims to PersistedQueue. Use its SQL store directly
// to observe attempt numbers and interrupt a take before acknowledgement.
await withSqlite(sql => Effect.gen(function* () {
  const seen = []
  const worker = (maxAttempts, run) => Effect.gen(function* () {
    const queue = yield* PersistedQueue.make({
      name: 'DurableQueue/mail', schema: Schema.String, maxAttempts, retrySchedule: Schedule.spaced(0)
    })
    yield* run(queue, result => queue.take((payload, meta) => {
      assert.equal(payload, 'letter')
      assert.equal(meta.id, 'receipt')
      seen.push(meta.attempts)
      return result
    }))
  }).pipe(Effect.provide(PersistedQueue.layer.pipe(Layer.provide(PersistedQueue.layerStoreSql({ pollInterval: 2 })))))
  yield* worker(2, (queue, take) => Effect.gen(function* () {
    yield* queue.offer('letter', { id: 'receipt' })
    assert.equal(yield* Effect.flip(take(Effect.fail(500))), 500)
    assert.equal(yield* Effect.flip(take(Effect.fail(503))), 503)
  }))
  // Effect has no requeue_dead. Restore eligibility without resetting attempts,
  // then start a new SQL consumer with the expanded limit.
  const rows = yield* sql`UPDATE effect_queue SET state='pending'
    WHERE id='receipt' AND state='failed' AND attempts=2 RETURNING id`
  assert.equal(rows.length, 1)
  yield* worker(4, (_, take) => Effect.gen(function* () {
    assert.equal(yield* Effect.flip(take(Effect.fail(502))), 502)
    assert.ok(Exit.hasInterrupts(yield* Effect.exit(take(Effect.interrupt))))
    const [row] = yield* sql`SELECT state, attempts, last_failure FROM effect_queue WHERE id='receipt'`
    assert.equal(row.state, 'pending')
    assert.equal(row.attempts, 3)
    assert.match(row.last_failure, /502/)
    assert.equal(yield* take(Effect.succeed('sent')), 'sent')
  }))
  assert.deepEqual(seen, [1, 2, 3, 4, 4])
}))

// DerpL uses the live id and deferred token for both jobs, then compares
// handler inputs, terminal values and the stored compensation after replay.
const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow'] : ['test', 'libs/workflow', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'queue_recovery'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_DURABLE_QUEUE: trace, DERP_EFFECT_OFFER_ATTEMPTS: String(attempts) }
})
assert.match(output, /^PASS queue_recovery$/m)
process.stdout.write(output)
