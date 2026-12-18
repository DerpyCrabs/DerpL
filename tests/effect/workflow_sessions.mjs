import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Deferred, Effect, Layer, Schema } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const types = { success: Schema.String, error: Schema.Int }
const flow = Workflow.make('sessions', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key, success: Schema.Int, error: Schema.Int
})
const answer = DurableDeferred.make('answer', types)
const spare = DurableDeferred.make('spare', types)
const finish = DurableDeferred.make('finish', { success: Schema.Int })

const scenario = Effect.gen(function* () {
  const started = yield* Deferred.make()
  let calls = 0
  let prepared = 0
  let stopped = 0
  let winners = 0
  const prepare = Activity.make({
    name: 'prepare', success: Schema.Int, execute: Effect.sync(() => { prepared++; return 42 })
  })
  const slow = Activity.make({ name: 'slow', ...types, execute: Effect.gen(function* () {
    calls++
    assert.equal(yield* Activity.CurrentAttempt, 1)
    assert.equal(yield* prepare, 42)
    if (calls === 1) return yield* Workflow.suspend(yield* WorkflowEngine.WorkflowInstance)
    yield* Deferred.succeed(started, undefined)
    return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { stopped++ })))
  }) })
  const pick = DurableDeferred.raceAll({ name: 'pick', ...types, effects: [
    DurableDeferred.await(spare), slow, Effect.gen(function* () {
      const value = yield* DurableDeferred.await(answer)
      yield* Deferred.await(started)
      return value
    })
  ] })
  const service = flow.toLayer(Effect.fnUntraced(function* () {
    const instance = yield* WorkflowEngine.WorkflowInstance
    assert.equal(yield* pick, 'paid')
    assert.equal(stopped, 1)
    assert(!instance.awaitedDeferreds.has('answer') && !instance.awaitedDeferreds.has('spare'))
    winners++
    yield* DurableDeferred.await(finish)
    return 42
  }))
  return yield* Effect.gen(function* () {
    const id = yield* flow.execute({ key: 'order' }, { discard: true })
    const send = (gate, value) => DurableDeferred.succeed(gate, {
      token: DurableDeferred.tokenFromExecutionId(gate, { workflow: flow, executionId: id }), value
    })
    while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
    assert.deepEqual([calls, prepared, stopped], [1, 1, 0])
    yield* send(answer, 'paid')
    while (!winners || (yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
    yield* send(finish, 1)
    assert.equal(yield* flow.execute({ key: 'order' }), 42)
    assert(winners >= 2)
    assert.deepEqual([calls, prepared, stopped], [2, 1, 1])
    return [calls, prepared, stopped].join('/')
  }).pipe(Effect.provide(service.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
})
const trace = await Effect.runPromise(scenario.pipe(Effect.timeout(5000)))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_sessions'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_WORKFLOW_SESSIONS: trace }
})
assert.match(output,/^PASS workflow_sessions$/m)
process.stdout.write(output)
