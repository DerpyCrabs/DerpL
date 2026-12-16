// The successful close of a superseded scope suppresses its compensations.
// Abandonment skips durable finalizers while releasing owner-local resources.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules','../package.json'))
const { Effect, Exit, Layer, Schema, Scope } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))

const flow = Workflow.make('owner-scope', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Int, error: Schema.Int
})
let trace = ''
let turn = 0
const finalize = name => exit => Effect.sync(() => {
  trace += name + (Exit.isSuccess(exit) ? '+' : '-')
})
const layer = flow.toLayer(Effect.fnUntraced(function* () {
  const instance = yield* WorkflowEngine.WorkflowInstance
  const scope = yield* Workflow.scope
  assert.equal(scope,yield* Workflow.provideScope(Effect.scope))
  const first = turn++ === 0
  yield* Scope.addFinalizerExit(scope,finalize(first ? 'a' : 'c'))
  yield* Workflow.provideScope(Effect.addFinalizer(finalize(first ? 'b' : 'd')))
  if (first) return yield* Workflow.suspend(instance)
  return yield* Effect.fail(17)
}))
const scenario = Effect.gen(function* () {
  const id = yield* flow.execute({ key: 'owned' },{ discard: true })
  while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  assert.equal(trace,'')
  yield* flow.resume(id)
  while ((yield* flow.poll(id)).value?._tag !== 'Complete') yield* Effect.yieldNow
  assert.equal(trace,'d-c-b+a+')
  assert.equal(turn,2)
  const abandoned = WorkflowEngine.WorkflowInstance.initial(flow,'abandoned')
  const observed = []
  const exit = yield* Effect.exit(Workflow.intoResult(Effect.gen(function* () {
    yield* Workflow.addFinalizer(() => Effect.sync(() => observed.push('durable')))
    yield* Workflow.provideScope(Effect.addFinalizer(() => Effect.sync(() => observed.push('local'))))
    abandoned.abandoned = true
    return yield* Effect.interrupt
  })).pipe(Effect.provideService(WorkflowEngine.WorkflowInstance,abandoned)))
  assert(Exit.isFailure(exit))
  assert.deepEqual(observed,['local'])
})

await Effect.runPromise(scenario.pipe(
  Effect.provide(layer.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)
))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_owner_scope'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SCOPE_EXIT: trace }
})
assert.match(output,/^PASS workflow_owner_scope$/m)
process.stdout.write(output)
