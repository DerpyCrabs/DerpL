import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Effect, Exit, Layer, Option, Schedule, Schema } = await import(req.resolve('effect'))
const { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const root = Workflow.make('lifetime', {
  payload: { id: Schema.Int, amount: Schema.Int }, idempotencyKey: p => String(p.id),
  success: Schema.Int, error: Schema.Int, suspendedRetrySchedule: Schedule.recurs(0)
}).annotate(Workflow.SuspendOnFailure, true)
const order = id => ({ id, amount: 40 })
const pulse = DurableDeferred.make('pulse', { success: Schema.Int, error: Schema.Int })
const turns = new Map()
const trace = []
let saved = 0, replayed = 0, cleaned = 0, fresh = 0
const handler = root.toLayer(({ id, amount }, executionId) => Effect.gen(function* () {
  const instance = yield* WorkflowEngine.WorkflowInstance
  assert.equal(instance.executionId, executionId)
  assert.equal(instance.interrupted, false)
  assert.equal(instance.suspended, false)
  assert.equal(instance.failed, false)
  assert.equal(amount, 40)
  const turn = (turns.get(id) ?? 0) + 1
  turns.set(id, turn)
  if (id <= 2) {
    yield* DurableClock.sleep({ name: 'work', duration: 20 })
  } else if (id === 3) {
    const engine = yield* WorkflowEngine.WorkflowEngine
    const reply = yield* engine.deferredResult(pulse)
    if (Option.isNone(reply)) return yield* Workflow.suspend(instance)
    assert.equal(turn, 2)
    return amount + (yield* reply.value)
  } else if (id === 4) {
    for (const child of [5, 6, 7]) yield* root.execute(order(child), { discard: true, detached: child === 7 })
    return yield* Workflow.suspend(instance)
  } else if (id === 5 || id === 6) {
    const value = yield* Activity.make({ name: 'reserve', success: Schema.Int,
      execute: Effect.sync(() => { saved++; return amount }) })
    assert.equal(value, 40)
    if (turn === 1) return yield* Workflow.suspend(instance)
    replayed++
    if (id === 6) {
      yield* Workflow.addFinalizer(exit => Effect.gen(function* () {
        assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
        assert(instance.interrupted)
        yield* Activity.make({ name: 'release', execute: Effect.sync(() => { cleaned++ }) })
      }))
      yield* Activity.make({ name: 'fresh', execute: Effect.sync(() => { fresh++ }) })
    }
  } else if (id === 7 && turn === 1) {
    return yield* Workflow.suspend(instance)
  } else if (id === 8) {
    yield* DurableClock.sleep({ name: 'timer', duration: 60000, inMemoryThreshold: 0 })
  } else if (id === 9 && turn === 1) {
    return yield* Effect.fail(17)
  }
  return amount + 2
}))

const wait = Effect.fnUntraced(function* (id, tag) {
  const executionId = yield* root.executionId(order(id))
  for (;;) {
    const reply = yield* root.poll(executionId)
    if (reply.value?._tag === tag) return reply.value
    yield* Effect.yieldNow
  }
})
const exhausted = Effect.fnUntraced(function* (id) {
  const exit = yield* Effect.exit(root.execute(order(id)))
  assert(Exit.isFailure(exit))
  assert.match(String(Cause.squash(exit.cause)), /suspendedRetrySchedule exhausted/)
})
await Effect.runPromise(Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine
  trace.push(yield* root.execute(order(1)))
  const second = yield* root.executionId(order(2))
  assert.equal(yield* engine.execute(root, { executionId: second, payload: order(2),
    suspendedRetrySchedule: root.suspendedRetrySchedule }), 42)
  const schema = Schema.toCodecJson(Workflow.Result({ success: Schema.Int, error: Schema.Int }))
  trace.push(Schema.encodeSync(schema)(yield* wait(2,'Complete')))
  for (const id of [3, 8, 9]) {
    const executionId = yield* root.execute(order(id), { discard: true })
    yield* exhausted(id)
    const reply = yield* wait(id, 'Suspended')
    assert.equal(reply.failed === true, id === 9)
    trace.push(reply.failed ? 'failed' : 'parked')
    if (id === 8) {
      yield* engine.interruptUnsafe(root, executionId)
      continue
    }
    for (const value of [7, 8]) {
      yield* engine.deferredDone(pulse, { workflowName: root._tag, executionId,
        deferredName: pulse.name, exit: Exit.succeed(value) })
    }
    if (id === 9) {
      yield* exhausted(id)
      yield* root.resume(executionId)
    }
    trace.push(yield* root.execute({ id, amount: 99 }))
  }
  yield* exhausted(4)
  for (const id of [5,6,7]) yield* wait(id, 'Suspended')
  yield* root.interrupt(yield* root.executionId(order(4)))
  for (const id of [4,5,6,7]) {
    const executionId = yield* root.executionId(order(id))
    if (id === 7) {
      assert.equal(Option.getOrThrow(yield* root.poll(executionId))._tag, 'Suspended')
      trace.push('detached')
      yield* root.resume(executionId)
    }
    const { exit } = yield* wait(id, 'Complete')
    if (Exit.isFailure(exit)) assert(Cause.hasInterruptsOnly(exit.cause))
    trace.push(Exit.isSuccess(exit) ? exit.value : 'interrupt')
    yield* root.resume(executionId)
    assert.deepEqual((yield* wait(id, 'Complete')).exit, exit)
  }
  assert.equal(fresh, 0)
  trace.push(saved, replayed, cleaned)
}).pipe(Effect.provide(handler.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(6000)))
assert.deepEqual(trace.slice(2), ['parked',47,'parked','failed',42,'interrupt',42,'interrupt','detached',42,2,2,1])
const output = execFileSync(process.env.DERP || 'bin/derp',
  ['miri','--test','libs/workflow','--filter','workflow_lifetime'], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', stdio: ['ignore','pipe','inherit']
  })
assert.match(output,/^PASS workflow_lifetime$/m)
const lines = output.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(lines.map(line => /^[{0-9]/.test(line) ? JSON.parse(line) : line), trace)
console.log('PASS workflow lifetime, ' + trace.length + ' matching events across suspension, interruption and recovery')
