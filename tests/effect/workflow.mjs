// Run the upstream engine so changes to the persisted identifiers or replay
// protocol are visible independently of DerpL's implementation.
import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Schema, Layer, Option, Schedule, Exit, Cause } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, Activity, DurableClock, DurableDeferred } = await import(req.resolve('effect/workflow'))

class ClassWorkflow extends Workflow.make('WorkflowEngine/ClassWorkflow', {
  payload: { value: Schema.Number }, success: Schema.Number, idempotencyKey: p => String(p.value)
}) {}
const incrementLayer = ClassWorkflow.toLayer(({ value }) => Effect.succeed(value + 1))
  .pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
assert.equal(await Effect.runPromise(ClassWorkflow.execute({ value: 1 }).pipe(Effect.provide(incrementLayer))), 2)
assert.equal(ClassWorkflow._tag, 'WorkflowEngine/ClassWorkflow')

const flow = Workflow.make('café📦:v1', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Number, error: Schema.String
})
const payload = { key: 'id:42' }
const gate = DurableDeferred.make('go"now', { success: Schema.Number, error: Schema.String })
let attempts = 0
const work = Activity.make({
  name: 'reserve', success: Schema.Number,
  execute: Effect.sync(() => { attempts++; return 40 })
})
const keys = new Set()
const handler = flow.toLayer(Effect.fnUntraced(function* () {
  keys.add(yield* Activity.idempotencyKey('reserve'))
  keys.add(yield* Activity.idempotencyKey('reserve', { includeAttempt: true }))
  const value = yield* work
  yield* DurableClock.sleep({ name: 'delay', duration: 5, inMemoryThreshold: 0 })
  const delta = yield* DurableDeferred.await(gate)
  return value + delta
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const scenario = Effect.gen(function* () {
  const executionId = yield* flow.executionId(payload)
  const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: flow, executionId })
  assert.equal(yield* flow.execute(payload, { discard: true }), executionId)
  assert.equal(yield* flow.execute(payload, { discard: true }), executionId)
  for (;;) {
    const status = yield* flow.poll(executionId)
    if (Option.isSome(status) && status.value._tag === 'Suspended') break
    yield* Effect.sleep(1)
  }
  yield* DurableDeferred.succeed(gate, { token, value: 2 })
  assert.equal(yield* flow.execute(payload), 42)
  assert.equal(attempts, 1)
  return { executionId, token, keys: [...keys], empty: yield* flow.executionId({ key: '' }) }
})
const actual = await Effect.runPromise(scenario.pipe(Effect.provide(handler), Effect.timeout(5000)))
assert.equal(actual.keys.length, 2)

// Resolve both exits before the worker layer is installed. The activity and
// deferred deliberately share their name. Each retry has its own address.
const incoming = Workflow.make('callbacks:v1', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Number, error: Schema.Number
})
const callback = DurableDeferred.make('reserve/📦', { success: Schema.Number, error: Schema.Number })
let calls = 0
const reserve = Activity.make({
  name: callback.name, success: Schema.Number,
  execute: Effect.sync(() => { calls++; return 40 })
})
const early = Effect.gen(function* () {
  const withAttempt = yield* callback.withActivityAttempt.pipe(Effect.provideService(Activity.CurrentAttempt, 2))
  const address = (self, key) => DurableDeferred.tokenFromPayload(self, { workflow: incoming, payload: { key } })
  const yes = yield* address(callback, 'ok')
  const no = yield* address(callback, 'fail')
  const next = yield* address(withAttempt, 'ok')
  yield* DurableDeferred.succeed(callback, { token: yes, value: 2 })
  yield* DurableDeferred.succeed(callback, { token: yes, value: 2 })
  yield* DurableDeferred.fail(callback, { token: yes, error: 88 })
  yield* DurableDeferred.fail(callback, { token: no, error: 91 })
  yield* DurableDeferred.done(callback, { token: no, exit: Exit.succeed(0) })
  yield* DurableDeferred.succeed(withAttempt, { token: next, value: 7 })
  const handler = incoming.toLayer(Effect.fnUntraced(function* () {
    const n = yield* reserve
    const token = yield* DurableDeferred.token(callback)
    const value = yield* DurableDeferred.await(callback)
    assert.equal(token, yes)
    return n + value + (yield* DurableDeferred.await(withAttempt))
  }))
  return yield* Effect.gen(function* () {
    const ok = yield* incoming.execute({ key: 'ok' })
    const failure = yield* incoming.execute({ key: 'fail' }).pipe(Effect.flip)
    yield* DurableDeferred.succeed(callback, { token: yes, value: 77 })
    const replay = yield* incoming.execute({ key: 'ok' })
    assert.deepEqual([ok, failure, replay, calls], [49, 91, 49, 2])
    return [yes, no, next, ok, failure, replay, calls].join(' ')
  }).pipe(Effect.provide(handler))
})
const deferredTrace = await Effect.runPromise(early.pipe(Effect.provide(WorkflowEngine.layerMemory), Effect.timeout(5000)))

const events = []
const rollback = Workflow.make('cleanup', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Number, error: Schema.Number
})
const cleanupHandler = rollback.toLayer(Effect.fnUntraced(function* ({ key }) {
  yield* Workflow.addFinalizer(() => Effect.sync(() => events.push('ordinary')))
  yield* Workflow.withCompensation(Effect.succeed(42),
    value => Effect.sync(() => events.push('rollback-' + value)))
  if (key === 'fail') return yield* Effect.fail(7)
  return 10
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const clean = Effect.gen(function* () {
  const err = yield* Effect.exit(rollback.execute({ key: 'fail' }))
  assert(Exit.isFailure(err))
  assert.deepEqual(events, ['rollback-42', 'ordinary'])
  events.length = 0
  assert.equal(yield* rollback.execute({ key: 'ok' }), 10)
  assert.deepEqual(events, ['ordinary'])
})
await Effect.runPromise(clean.pipe(Effect.provide(cleanupHandler), Effect.timeout(5000)))

const tries = []
const retryOperation = Activity.make({
  name: 'io', success: Schema.Number, error: Schema.Number,
  execute: Effect.gen(function* () {
    const n = yield* Activity.CurrentAttempt
    tries.push(n)
    if (n === 1) return yield* Effect.fail(7)
    return 10 + n
  })
})
const retries = rollback.toLayer(() => Activity.retry(retryOperation, {
  times: 1, schedule: Schedule.spaced(12)
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const recovered = await Effect.runPromise(rollback.execute({ key: 'delay' }).pipe(
  Effect.provide(retries), Effect.timeout(5000)))
assert.equal(recovered, 12)
assert.deepEqual(tries, [1, 2])

const trace = []
const processFlow = Workflow.make('active-lease', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Number, error: Schema.Number
})
const waiting = Activity.make({
  name: 'active', success: Schema.Number,
  execute: Effect.gen(function* () {
    trace.push('start-' + (yield* Activity.CurrentAttempt))
    return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => trace.push('cancel'))))
  }), interruptRetryPolicy: Schedule.recurs(0)
})
const running = processFlow.toLayer(Effect.fnUntraced(function* () {
  yield* Workflow.withCompensation(Effect.succeed(7), value => Effect.sync(() => trace.push('undo-' + value)))
  return yield* waiting
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const interrupt = Effect.gen(function* () {
  const id = yield* processFlow.execute({ key: 'stop' }, { discard: true })
  while (!trace.length) yield* Effect.sleep(1)
  const engine = yield* WorkflowEngine.WorkflowEngine
  yield* engine.interruptUnsafe(processFlow, id)
  for (;;) {
    const status = yield* processFlow.poll(id)
    if (Option.isSome(status) && status.value._tag === 'Complete') {
      assert(Exit.isFailure(status.value.exit) && Cause.hasInterruptsOnly(status.value.exit.cause))
      break
    }
    yield* Effect.sleep(1)
  }
})
await Effect.runPromise(interrupt.pipe(Effect.provide(running), Effect.timeout(5000)))
// The in-memory engine rebuilds the compensation on replay after
// interruptUnsafe. Compare a business operation keyed by the action name,
// and separately check that any duplicate callback is the same action.
assert.deepEqual(trace, ['start-1', 'cancel', 'undo-7', 'undo-7'])
const safeTrace = []
const first = Activity.make({
  name: 'first', success: Schema.Number,
  execute: Effect.gen(function* () {
    const current = yield* WorkflowEngine.WorkflowInstance
    yield* processFlow.interrupt(current.executionId)
    safeTrace.push('finish')
    return 42
  })
})
const second = Activity.make({
  name: 'second', success: Schema.Number,
  execute: Effect.sync(() => { throw Error('started after safe interruption') })
})
const stopping = processFlow.toLayer(Effect.fnUntraced(function* ({ key }) {
  const value = yield* first
  if (key === 'more') return yield* second
  return value
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const safe = Effect.gen(function* () {
  assert.equal(yield* processFlow.execute({ key: 'finished' }), 42)
  const exit = yield* Effect.exit(processFlow.execute({ key: 'more' }))
  assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
})
await Effect.runPromise(safe.pipe(Effect.provide(stopping), Effect.timeout(5000)))
assert.deepEqual(safeTrace, ['finish', 'finish'])

const cases = ['effect_replay', 'deferred_replay', 'compensation', 'durable_retry', 'active_lease']
const options = {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: {
    ...process.env,
    DERP_EFFECT_DEFERRED: deferredTrace,
    DERP_EFFECT_INTERRUPTS: [...new Set(trace), ...safeTrace].join(','),
    DERP_EFFECT_WORKFLOW: [actual.executionId, actual.empty, ...actual.keys, actual.token].join(' ')
  },
  encoding: 'utf8'
}
const groups = process.argv.includes('--miri') ? cases.map(name => [name]) : [cases]
for (const group of groups) {
  const filter = group.length === 1 ? ['--filter', group[0]] : []
  const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('libs/workflow', ...filter), options)
  if (result.error) throw result.error
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  assert.equal(result.status, 0)
  for (const name of group) assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
