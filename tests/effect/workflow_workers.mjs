// Confirm concurrent claims and the full deferred exit, even when the
// workflow itself would turn an interrupt into a different run status.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Deferred, Layer, Schema, Option, Scope } = await import(req.resolve('effect'))
const { PersistedQueue } = await import(req.resolve('effect/persistence'))
const { Workflow, WorkflowEngine, DurableQueue, DurableDeferred } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('jobs-v2', {
  payload: { index: Schema.Int }, idempotencyKey: p => String(p.index),
  success: Schema.Int, error: Schema.Int
})
const jobs = DurableQueue.make({
  name: 'work', payload: Schema.Int, idempotencyKey: index => 'work:' + index,
  success: Schema.Int, error: Schema.Int
})
assert.equal(jobs[DurableQueue.TypeId],DurableQueue.TypeId)
assert.equal(jobs.name, 'work')
assert.equal(jobs.deferred.name, 'DurableQueue/work')
assert.equal(jobs.idempotencyKey(jobs.payloadSchema.make(42)), 'work:42')
assert.throws(() => jobs.payloadSchema.make('42'))
const service = flow.toLayer(({ index }) => DurableQueue.process(jobs, index))
const { trace, names } = await withSqlite(sql => {
  const db = PersistedQueue.layerStoreSql({ tableName: 'jobs', pollInterval: 2 })
  const deps = Layer.merge(WorkflowEngine.layerMemory, PersistedQueue.layer.pipe(Layer.provide(db)))
  const scenario = Effect.gen(function* () {
    const engine = yield* WorkflowEngine.WorkflowEngine
    const gate = yield* Deferred.make()
    const ids = []
    for (let index = 0; index < 4; index++) {
      const id = yield* flow.execute({ index }, { discard: true })
      ids.push(id)
      while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
    }
    const sent = (yield* sql`SELECT element FROM jobs ORDER BY sequence`).map(row => JSON.parse(row.element))
    let count = 0, peak = 0, calls = 0
    const handler = index => Effect.gen(function* () {
      const span = yield* Effect.currentSpan
      const parent = Option.getOrThrow(span.parent)
      const message = sent[index]
      assert.equal(span.name,'DurableQueue/work/worker')
      assert.equal(parent._tag,'ExternalSpan')
      assert.equal(parent.traceId,message.traceId)
      assert.equal(parent.spanId,message.spanId)
      assert.equal(parent.sampled,message.sampled)
      assert.equal(span.traceId,parent.traceId)
      calls++
      peak = Math.max(peak, ++count)
      if (count === 2) yield* Deferred.succeed(gate, undefined)
      yield* Deferred.await(gate)
      count--
      if (index === 0) return 42
      if (index === 1) return yield* Effect.fail(9)
      if (index === 2) return yield* Effect.die('defect')
      return yield* Effect.interrupt
    })
    yield* Layer.build(DurableQueue.worker(jobs, handler, { concurrency: 2 }))
    while ((yield* sql`SELECT count(*) AS n FROM jobs WHERE state='completed'`)[0].n !== 4) yield* Effect.yieldNow
    const rows = yield* sql`SELECT id, attempts FROM jobs ORDER BY sequence`
    assert.deepEqual(rows.map(row => row.attempts), [1, 1, 1, 1])
    const events = [peak, calls]
    for (const [i, id] of ids.entries()) {
      const instance = WorkflowEngine.WorkflowInstance.initial(flow, id)
      const gate = DurableDeferred.make(jobs.deferred.name + '/' + rows[i].id, { success: jobs.deferred.successSchema, error: jobs.deferred.errorSchema })
      const exit = Option.getOrThrow(yield* engine.deferredResult(gate).pipe(
        Effect.provideService(WorkflowEngine.WorkflowInstance, instance)))
      yield* Scope.close(instance.scope, Exit.void)
      events.push(Exit.isSuccess(exit) ? exit.value : Cause.hasInterruptsOnly(exit.cause) ? 'interrupt'
        : Cause.hasDies(exit.cause) ? 'defect' : Option.getOrThrow(Exit.findErrorOption(exit)))
    }
    assert.deepEqual(events, [2, 4, 42, 9, 'defect', 'interrupt'])
    return { trace: events.join('/'), names: rows.map(row => jobs.deferred.name + '/' + row.id).join(' ') }
  })
  return scenario.pipe(Effect.provide(service.pipe(Layer.provideMerge(deps))))
})
console.log('Effect durable workers', trace)
const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow'] : ['test', 'libs/workflow', '--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'durable_workers'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, DERP_WORKER_TRACE: trace, DERP_JOB_NAMES: names }
})
assert.match(out, /^PASS durable_workers$/m)
process.stdout.write(out)
