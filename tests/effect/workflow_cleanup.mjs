// A parent interrupts its linked child and exits before the worker can finish
// the refund. The child's scope owns the receipt and reverse cleanup order.
import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Deferred, Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))

const definition = name => Workflow.make(name, {
  payload: { key: Schema.String }, idempotencyKey: p => p.key
})
const root = definition('cleanup:root')
const child = definition('cleanup:refund')
const gate = DurableDeferred.make('review')
const key = randomUUID()
const wait = Effect.fnUntraced(function* (flow, id, tag) {
  for (;;) {
    const state = yield* flow.poll(id)
    if (Option.isSome(state) && state.value._tag === tag) return state.value
    yield* Effect.yieldNow
  }
})
const entered = Deferred.makeUnsafe()
const release = Deferred.makeUnsafe()
const trace = []
const registry = Layer.mergeAll(
  root.toLayer(Effect.fnUntraced(function* (input) {
    yield* child.execute(input, { discard: true })
    yield* DurableDeferred.await(gate)
  })),
  child.toLayer(Effect.fnUntraced(function* () {
    yield* Workflow.addFinalizer(exit => Effect.sync(() => {
      // The in-memory engine closes an obsolete attempt scope successfully on replay.
      if (Exit.isSuccess(exit)) return
      assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      trace.push('archive')
    }))
    yield* Workflow.withCompensation(Effect.succeed(42), (amount, cause) => Effect.gen(function* () {
      assert(Cause.hasInterruptsOnly(cause))
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      trace.push('refund-' + amount)
    }))
    yield* DurableDeferred.await(gate)
  }))
)
const scenario = Effect.gen(function* () {
  const parentId = yield* root.execute({ key }, { discard: true })
  const childId = yield* child.executionId({ key })
  yield* wait(root, parentId, 'Suspended')
  yield* wait(child, childId, 'Suspended')
  yield* root.interrupt(parentId)
  yield* Deferred.await(entered)
  const parent = yield* wait(root, parentId, 'Complete')
  assert(Exit.isFailure(parent.exit) && Cause.hasInterruptsOnly(parent.exit.cause))
  assert.deepEqual(trace, [])
  yield* Deferred.succeed(release, undefined)
  const result = yield* wait(child, childId, 'Complete')
  assert(Exit.isFailure(result.exit) && Cause.hasInterruptsOnly(result.exit.cause))
  assert.deepEqual(trace, ['refund-42', 'archive'])
  return [parentId, childId, ...trace].join(' ')
})
const expected = await Effect.runPromise(scenario.pipe(
  Effect.provide(registry.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
// A safe interrupt lets a failure-paused child surface its stored domain
// error. It must not turn a typed failure into an interrupted compensation.
const paused = Workflow.make('cleanup:paused', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key, error: Schema.Int
}).annotate(Workflow.SuspendOnFailure, true)
const repair = []
const restart = Layer.mergeAll(
  root.toLayer(Effect.fnUntraced(function* (input) {
    yield* paused.execute(input, { discard: true })
    yield* DurableDeferred.await(gate)
  })),
  paused.toLayer(Effect.fnUntraced(function* () {
    yield* Workflow.withCompensation(Effect.succeed(17), (n, cause) => Effect.sync(() => {
      assert(Cause.hasFails(cause))
      repair.push(n, Cause.squash(cause))
    }))
    return yield* Effect.fail(9)
  }))
)
const interruptPaused = Effect.gen(function* () {
  const parentId = yield* root.execute({ key }, { discard: true })
  const childId = yield* paused.executionId({ key })
  yield* wait(root, parentId, 'Suspended')
  const failure = yield* wait(paused, childId, 'Suspended')
  assert(failure.failed)
  yield* root.interrupt(parentId)
  const parent = yield* wait(root, parentId, 'Complete')
  assert(Exit.isFailure(parent.exit) && Cause.hasInterruptsOnly(parent.exit.cause))
  const result = yield* wait(paused, childId, 'Complete')
  assert(Exit.isFailure(result.exit) && Cause.hasFails(result.exit.cause))
  assert.deepEqual(repair, [17, 9])
  return [...repair, Cause.squash(result.exit.cause)].join(' ')
})
const failure = await Effect.runPromise(interruptPaused.pipe(
  Effect.provide(restart.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('libs/workflow', '--filter', 'registered_cleanup'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_CLEANUP: expected, DERP_EFFECT_RECEIPT: key, DERP_EFFECT_PAUSED: failure }
})
assert.match(output, /^PASS registered_cleanup$/m)
process.stdout.write(output)
