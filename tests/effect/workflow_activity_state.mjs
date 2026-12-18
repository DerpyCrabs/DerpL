import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Fiber, Schema } = await import(req.resolve('effect'))
const { Activity, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('lifecycle', { payload: {}, idempotencyKey: () => 'test', success: Schema.Int })
const trace = []
const report = (label, {activityState: state}) => trace.push([label,state.count,Number(state.latch.isOpen())].join(' '))
let turns = 0
const service = flow.toLayer(() => Effect.gen(function* () {
  const parent = yield* WorkflowEngine.WorkflowInstance
  report('turn',parent)
  const item = Activity.make({ name: 'cached', success: Schema.Int, execute: Effect.sync(() => {
    report('called',parent)
    return 40
  }) })
  const values = yield* Effect.all([item], {concurrency: 'unbounded'})
  report('batch',parent)
  const nested = Activity.make({name: 'typed', success: Schema.Int, execute: Effect.gen(function* () {
    const local = yield* WorkflowEngine.WorkflowInstance
    report('typed', local)
    return yield* Activity.make({name: 'inner', success: Schema.Int, execute: Effect.sync(() => {
      report('counted',local)
      return 2
    })})
  })})
  const outer = Activity.make({name: 'outer', success: Schema.Int, execute: Effect.gen(function* () {
    const inside = yield* WorkflowEngine.WorkflowInstance
    report('caller',parent)
    report('outer',inside)
    const n = yield* nested
    report('resolved',inside)
    if (++turns === 1) return yield* Workflow.suspend(inside)
    return n
  })})
  const n = yield* outer
  report('done',parent)
  yield* Workflow.wrapActivityResult(Effect.gen(function* () {
    const held = yield* Effect.forkChild(Workflow.wrapActivityResult(Effect.succeed(0),() => true),{startImmediately:true})
    assert.equal(held.pollUnsafe(), undefined)
    yield* Fiber.interrupt(held)
    report('cancelled',parent)
  }),() => false)
  report('released',parent)
  return values[0] + n
}))
await Effect.runPromise(Effect.gen(function* () {
  const id = yield* flow.execute({}, {discard: true})
  while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  yield* flow.resume(id)
  while ((yield* flow.poll(id)).value?._tag !== 'Complete') yield* Effect.yieldNow
  assert.equal(yield* flow.execute({}),42)
}).pipe(Effect.provide(service), Effect.provide(WorkflowEngine.layerMemory), Effect.timeout(5000)))
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_activity_state'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_activity_state$/m)
const output = result.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,trace)
console.log('PASS workflow_activity_state against Effect 4.2.1 ('+trace.length+' checkpoints)')
