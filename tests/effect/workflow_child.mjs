// A root waits for a branch, whose leaf sleeps durably and then awaits a
// callback. Effect uses its test clock. DerpL journals all three executions.
import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Duration, Effect, Exit, Fiber, Layer, Option, Schema } = await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))
const { Workflow, WorkflowEngine, Activity, DurableClock, DurableDeferred } = await import(req.resolve('effect/workflow'))

const workflow = name => Workflow.make(name, {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Int, error: Schema.Int
})
const root = workflow('purchase:root')
const branch = workflow('purchase:branch')
const leaf = workflow('purchase:leaf')
const clock = DurableClock.make({ name: 'delay', duration: 20 })
const gate = DurableDeferred.make('release', { success: Schema.Int, error: Schema.Int })
let attempts = 0
let wakes = 0
const reserve = Activity.make({ name: 'reserve', success: Schema.Int, execute: Effect.sync(() => { attempts++; return 40 }) })
const chain = Layer.mergeAll(
  root.toLayer(() => branch.execute({ key: 'part' })),
  branch.toLayer(({ key }) => leaf.execute({ key })),
  leaf.toLayer(Effect.fnUntraced(function* () {
    const n = yield* reserve
    yield* DurableClock.sleep({ name: 'zero', duration: 0 })
    yield* DurableClock.sleep({ name: clock.name, duration: clock.duration, inMemoryThreshold: 0 })
    wakes++
    return n + (yield* DurableDeferred.await(gate))
  }))
)
const wait = Effect.fnUntraced(function* (flow, id, tag) {
  for (;;) {
    const state = yield* flow.poll(id)
    if (Option.isSome(state) && state.value._tag === tag) return state.value
    yield* Effect.yieldNow
  }
})
const scenario = Effect.gen(function* () {
  assert.equal(Duration.toMillis(yield* DurableClock.InMemoryThreshold), 60000)
  const id = yield* root.execute({ key: 'cart' }, { discard: true })
  const middle = yield* branch.executionId({ key: 'part' })
  const child = yield* leaf.executionId({ key: 'part' })
  const token = deferred => DurableDeferred.tokenFromExecutionId(deferred, { workflow: leaf, executionId: child })
  yield* wait(root, id, 'Suspended')
  yield* wait(branch, middle, 'Suspended')
  yield* wait(leaf, child, 'Suspended')
  const observer = yield* Effect.forkChild(root.execute({ key: 'cart' }))
  yield* TestClock.adjust(5)
  yield* leaf.resume(child)
  yield* wait(leaf, child, 'Suspended')
  yield* TestClock.adjust(14)
  assert.equal(wakes, 0)
  yield* TestClock.adjust(1)
  while (wakes === 0) yield* Effect.yieldNow
  yield* wait(leaf, child, 'Suspended')
  yield* DurableDeferred.succeed(gate, { token: token(gate), value: 2 })
  yield* DurableDeferred.fail(gate, { token: token(gate), error: 99 })
  const done = yield* wait(root, id, 'Complete')
  assert(Exit.isSuccess(done.exit))
  assert.equal(done.exit.value, 42)
  assert.equal(yield* Fiber.join(observer), 42)
  assert.equal(attempts, 1)
  assert.equal(yield* root.execute({ key: 'cart' }), 42)
  return [id, token(clock.deferred), token(gate), done.exit.value].join(' ')
})
const trace = await Effect.runPromise(scenario.pipe(
  Effect.provide(chain.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))),
  Effect.provide(TestClock.layer()), Effect.timeout(5000)
))

const parent = workflow('links')
const job = workflow('links:job')
const deferred = DurableDeferred.make('hold')
const links = Layer.mergeAll(
  parent.toLayer(Effect.fnUntraced(function* ({ key }) {
    if (key === 'root') {
      yield* job.execute({ key: 'free' }, { discard: true, detached: true })
      yield* job.execute({ key: 'attached' }, { discard: true })
      yield* DurableDeferred.await(deferred)
      return 10
    }
    const result = yield* Effect.exit(job.execute({ key: 'free' }))
    assert(Exit.isFailure(result) && Cause.hasDies(result.cause) && !Cause.hasInterrupts(result.cause))
    return -1
  })),
  job.toLayer(Effect.fnUntraced(function* () {
    yield* DurableDeferred.await(deferred)
    return 1
  }))
)
const interrupted = Effect.gen(function* () {
  const parentId = yield* parent.execute({ key: 'root' }, { discard: true })
  const free = yield* job.executionId({ key: 'free' })
  const attached = yield* job.executionId({ key: 'attached' })
  yield* wait(parent, parentId, 'Suspended')
  yield* wait(job, free, 'Suspended')
  yield* wait(job, attached, 'Suspended')
  yield* parent.interrupt(parentId)
  for (const [flow, id] of [[parent, parentId], [job, attached]]) {
    const { exit } = yield* wait(flow, id, 'Complete')
    assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  }
  assert.equal(Option.getOrThrow(yield* job.poll(free))._tag, 'Suspended')
  const resumed = yield* parent.execute({ key: 'recover' }, { discard: true })
  yield* wait(parent, resumed, 'Suspended')
  yield* job.interrupt(free)
  const { exit } = yield* wait(parent, resumed, 'Complete')
  assert(Exit.isSuccess(exit) && exit.value === -1)
  return [free, attached, exit.value].join(' ')
})
const linkTrace = await Effect.runPromise(interrupted.pipe(
  Effect.provide(links.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('libs/workflow', '--filter', 'child_recovery'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_CHILD: trace, DERP_EFFECT_LINKS: linkTrace }
})
assert.match(output, /^PASS child_recovery$/m)
process.stdout.write(output)
