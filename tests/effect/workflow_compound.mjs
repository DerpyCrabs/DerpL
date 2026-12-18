import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const types = { success: Schema.Int, error: Schema.Int }
const encode = Schema.encodeSync(Schema.toCodecJson(Workflow.Result(types)))
const flow = Workflow.make('compound', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key, ...types
})
const gate = DurableDeferred.make('gate', types)
let calls = 0
let turns = 0
const cleanup = []
const defects = Cause.fromReasons([Cause.makeDieReason(43), Cause.makeDieReason(9)])
const mixed = Cause.fromReasons([Cause.makeDieReason(43), Cause.makeInterruptReason(5),
  Cause.makeFailReason(12), Cause.makeFailReason(12)])
const task = Activity.make({ name: 'charge', ...types, execute: Effect.suspend(() => {
  calls++
  return Effect.failCause(defects)
}) })
const service = flow.toLayer(Effect.fnUntraced(function* ({ key }) {
  if (key.endsWith('close')) {
    yield* Workflow.addFinalizer(() => Effect.die(9))
    yield* Workflow.addFinalizer(() => Effect.die(43))
    return key === 'close' ? yield* Effect.fail(12) : 77
  }
  if (key === 'direct') return yield* Effect.failCause(mixed)
  turns++
  yield* Workflow.withCompensation(Effect.succeed(0), (_, cause) =>
    Effect.sync(() => cleanup.push(cause.reasons.map(r => r.defect))))
  const saved = yield* Effect.exit(task)
  yield* DurableDeferred.await(gate)
  return yield* saved
}))
const scenario = Effect.gen(function* () {
  const id = yield* flow.execute({ key: 'activity' }, { discard: true })
  for (;;) {
    const state = yield* flow.poll(id)
    if (Option.isSome(state) && state.value._tag === 'Suspended') break
    yield* Effect.yieldNow
  }
  assert.deepEqual(cleanup, [])
  const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: flow, executionId: id })
  yield* DurableDeferred.succeed(gate, { token, value: 1 })
  const results = []
  for (const key of ['activity', 'direct', 'close', 'success-close']) {
    const reply = yield* Effect.exit(flow.execute({ key }))
    assert(Exit.isFailure(reply))
    const result = Option.getOrThrow(yield* flow.poll(yield* flow.executionId({ key })))
    assert.equal(result._tag, 'Complete')
    assert.deepEqual(encode(new Workflow.Complete({ exit: reply })), encode(result))
    results.push(JSON.stringify(encode(result)))
  }
  assert.equal(turns, 2)
  assert.equal(calls, 1)
  assert.deepEqual(cleanup, [[43, 9]])
  return results.join('|')
})
const expected = await Effect.runPromise(scenario.pipe(
  Effect.provide(service.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_compound'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_WORKFLOW_COMPOUND: expected }
})
assert.match(output,/^PASS workflow_compound$/m)
process.stdout.write(output)
