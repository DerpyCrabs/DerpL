import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Context, Duration, Effect, Exit, Option, Schedule, Schema, Scope } = await import(req.resolve('effect'))
const { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const types = { success: Schema.Int, error: Schema.Int }
const definition = name => Workflow.make(name, {
  payload: { id: Schema.Int, amount: Schema.Int }, idempotencyKey: p => String(p.id),
  suspendedRetrySchedule: Schedule.spaced(30000), ...types
})
const root = definition('encoded')
const child = definition('child')
const input = { id: 1, amount: 35 }
const id = await Effect.runPromise(root.executionId(input))
const worker = Context.Service('EncoderWorker')
const gate = DurableDeferred.make('release', types)
const timer = DurableClock.make({ name: 'limit', duration: 60000 })
let calls = 0, clocks = 0, wakes = 0
const activity = Activity.make({ name: 'charge', ...types, execute: Effect.sync(() => ++calls) })
const attempts = new Map()
const scopes = []
let registered, result, signal
const turn = Effect.suspend(() => {
  const instance = WorkflowEngine.WorkflowInstance.initial(root, id)
  scopes.push(instance.scope)
  return registered(input, id).pipe(Workflow.intoResult,
    Effect.provideService(WorkflowEngine.WorkflowInstance, instance),
    Effect.tap(value => Effect.sync(() => { result = value })))
})
const engine = WorkflowEngine.makeUnsafe({
  register: (flow, execute) => Effect.sync(() => {
    assert.equal(flow, root)
    registered = execute
  }),
  execute: (flow, opts) => Effect.suspend(() => {
    if (flow === child) {
      assert.equal(opts.parent.executionId, id)
      return Effect.succeed(signal ? new Workflow.Complete({ exit: Exit.succeed(4) }) : new Workflow.Suspended({}))
    }
    assert.equal(flow, root)
    assert.equal(opts.executionId, id)
    return result ? Effect.succeed(result) : turn
  }),
  poll: () => Effect.sync(() => Option.fromNullishOr(result)),
  activityExecute: (entry, attempt) => Effect.gen(function* () {
    assert.equal(entry.name, 'charge')
    if (!attempts.has(attempt)) {
      const exit = yield* Effect.exit(entry.executeEncoded)
      attempts.set(attempt, new Workflow.Complete({ exit }))
    }
    return attempts.get(attempt)
  }),
  deferredDone: opts => Effect.sync(() => {
    assert.deepEqual([opts.workflowName, opts.executionId, opts.deferredName], ['encoded', id, 'release'])
    signal ??= opts.exit
  }),
  deferredResult: entry => Effect.sync(() => {
    assert.equal(entry.name, 'release')
    return Option.fromNullishOr(signal)
  }),
  scheduleClock: (owner, opts) => Effect.sync(() => {
    assert.equal(owner, root)
    assert.equal(opts.executionId, id)
    assert.equal(opts.clock.deferred.name, 'DurableClock/limit')
    assert.equal(Duration.toMillis(opts.clock.duration), 60000)
    clocks++
  }),
  awaitComplete: () => Effect.suspend(() => {
    assert.equal(++wakes, 1)
    return Effect.asVoid(turn)
  })
})
const program = Effect.gen(function* () {
  yield* engine.register(root, (order, executionId) => Effect.gen(function* () {
    assert.equal(executionId, id)
    assert.equal(yield* worker, 4)
    const a = yield* engine.activityExecute(activity, 1)
    const b = yield* engine.activityExecute(activity, 2)
    assert.deepEqual(yield* engine.activityExecute(activity, 1), a)
    yield* engine.scheduleClock(root, { executionId, clock: timer })
    const reply = yield* engine.deferredResult(gate)
    const joined = yield* child.execute(order)
    assert.deepEqual(Option.getOrThrow(reply), Exit.succeed(joined))
    return order.amount + a.exit.value + b.exit.value + joined
  })).pipe(Effect.provideService(worker, 4))
  assert.equal(yield* root.execute(input, { discard: true }), id)
  assert.equal(Option.getOrThrow(yield* root.poll(id))._tag, 'Suspended')
  const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: root, executionId: id })
  yield* DurableDeferred.succeed(gate, { token, value: 4 })
  yield* DurableDeferred.fail(gate, { token, error: 8 })
  const value = yield* root.execute(input)
  for (const scope of scopes) yield* Scope.close(scope, Exit.void)
  return [id, value, calls, clocks, wakes]
})
const trace = await Effect.runPromise(program.pipe(Effect.scoped,
  Effect.provideService(WorkflowEngine.WorkflowEngine, engine), Effect.timeout(3000)))
assert.deepEqual(trace.slice(1), [42, 2, 2, 1])
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/workflow','--filter','workflow_encoded'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_ENCODED: trace.join(',') }
})
assert.match(output,/^PASS workflow_encoded$/m)
process.stdout.write(output)
