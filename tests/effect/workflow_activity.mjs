// A body can suspend on a callback, fail, resume and eventually complete.
// Only completed activity outcomes replay. Exhausted retries are terminal
// for the activity even if SuspendOnFailure keeps its workflow open.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, Activity, DurableDeferred } = await import(req.resolve('effect/workflow'))

const workflow = Workflow.make('authorize', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Int, error: Schema.Int
}).annotate(Workflow.SuspendOnFailure, true)
const gate = DurableDeferred.make('approved', { success: Schema.Int })
const receipt = DurableDeferred.make('receipt', { success: Schema.Int, error: Schema.Int })
const finish = DurableDeferred.make('finish', { success: Schema.Int })
let calls = 0
let repaired = false
let attempts = 0
let replays = 0
const payment = Activity.make({
  name: 'payment', success: Schema.Int, error: Schema.Int,
  execute: Effect.gen(function* () {
    calls++
    const approval = yield* DurableDeferred.await(gate)
    if (!repaired) return yield* Effect.fail(7)
    return 40 + approval
  })
})
const broken = Activity.make({
  name: 'broken', success: Schema.Int, error: Schema.Int,
  execute: Effect.gen(function* () {
    attempts++
    return yield* Effect.fail(9)
  })
})
const layer = workflow.toLayer(Effect.fnUntraced(function* ({ key }) {
  if (key === 'retry') {
    replays++
    return yield* Activity.retry(broken, { times: 1 })
  }
  const paid = yield* payment
  yield* DurableDeferred.await(finish).pipe(Effect.as(paid), DurableDeferred.into(receipt))
  assert.equal(yield* Effect.succeed(0).pipe(DurableDeferred.into(receipt)), 0)
  assert.equal(yield* DurableDeferred.await(receipt), paid)
  return paid
}))
const wait = Effect.fnUntraced(function* (id, tag, ready) {
  for (;;) {
    const status = yield* workflow.poll(id)
    if (Option.isSome(status) && status.value._tag === tag && ready(status.value)) return status.value
    yield* Effect.yieldNow
  }
})
const scenario = Effect.gen(function* () {
  const values = []
  const id = yield* workflow.execute({ key: 'job' }, { discard: true })
  const token = deferred => DurableDeferred.tokenFromExecutionId(deferred, { workflow, executionId: id })
  yield* wait(id, 'Suspended', s => !s.failed)
  values.push(calls)
  yield* DurableDeferred.succeed(gate, { token: token(gate), value: 2 })
  const failure = yield* wait(id, 'Suspended', s => s.failed)
  assert(Cause.hasDies(failure.cause))
  values.push(calls, Cause.squash(failure.cause))
  repaired = true
  yield* workflow.resume(id)
  yield* wait(id, 'Suspended', s => !s.failed && calls >= 3)
  values.push(calls)
  yield* DurableDeferred.succeed(finish, { token: token(finish), value: 1 })
  const done = yield* wait(id, 'Complete', () => true)
  assert(Exit.isSuccess(done.exit))
  values.push(calls, done.exit.value)
  const retryId = yield* workflow.execute({ key: 'retry' }, { discard: true })
  const failed = yield* wait(retryId, 'Suspended', s => s.failed)
  assert(Cause.hasDies(failed.cause))
  values.push(attempts, Cause.squash(failed.cause))
  yield* workflow.resume(retryId)
  const again = yield* wait(retryId, 'Suspended', s => s.failed && replays >= 2)
  values.push(attempts, Cause.squash(again.cause))
  yield* workflow.interrupt(retryId)
  const stopped = yield* wait(retryId, 'Complete', () => true)
  assert(Exit.isFailure(stopped.exit) && Cause.hasFails(stopped.exit.cause))
  values.push(attempts, Cause.squash(stopped.exit.cause))
  return values.join(' ')
})
const trace = await Effect.runPromise(scenario.pipe(
  Effect.provide(layer.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
// A held body returns its complete local cause. Only durable failures
// participate in first-write-wins. External token completion is different.
const heldFlow = Workflow.make('held-v1', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.String, error: Schema.Int
})
const heldLayer = heldFlow.toLayer(Effect.fnUntraced(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine
  const deferred = DurableDeferred.make('held', { success: Schema.Int, error: Schema.Int })
  const interrupted = yield* Effect.exit(DurableDeferred.into(Effect.failCause(Cause.interrupt(3)), deferred))
  assert(Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause))
  assert(Option.isNone(yield* engine.deferredResult(deferred)))
  const mixed = Cause.fromReasons([Cause.makeInterruptReason(7), Cause.makeFailReason(19),
    Cause.makeDieReason('defect'), Cause.makeInterruptReason(8)])
  const local = yield* Effect.exit(DurableDeferred.into(Effect.failCause(mixed), deferred))
  assert(Exit.isFailure(local))
  const own = yield* DurableDeferred.into(Effect.succeed(12), deferred)
  const recorded = yield* Effect.exit(DurableDeferred.await(deferred))
  assert(Exit.isFailure(recorded))
  return [local.cause.reasons.length, own, ...recorded.cause.reasons.map(reason => reason._tag)].join('/')
}))
const held = await Effect.runPromise(heldFlow.execute({ key: 'held' }).pipe(
  Effect.provide(heldLayer.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
assert.equal(held, '4/12/Fail/Die')
const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow'] : ['test', 'libs/workflow', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'suspendable_activity'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_ACTIVITY: trace, DERP_EFFECT_HELD_EXIT: held }
})
assert.match(output, /^PASS suspendable_activity$/m)
process.stdout.write(output)
