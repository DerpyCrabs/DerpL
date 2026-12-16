import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Deferred, Fiber, Schema, Scope } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('wake', {
  payload: { id: Schema.String }, idempotencyKey: p => p.id, success: Schema.Int, error: Schema.Int
})

const trace = await Effect.runPromise(Effect.gen(function* () {
  const events = []
  const id = yield* flow.executionId({ id: 'external' })
  const live = WorkflowEngine.makeDeferredState()
  const run = WorkflowEngine.WorkflowInstance.initial(flow, id)
  const ready = yield* Deferred.make()
  const worker = yield* live.trackRun(run, Effect.gen(function* () {
    yield* Workflow.addFinalizer(() => Effect.sync(() => { events.push('archive') }))
    yield* Workflow.withCompensation(Effect.succeed(42), (amount, cause) => Effect.sync(() => {
      assert.equal(Cause.squash(cause), 13)
      events.push('refund-' + amount)
    }))
    run.awaitedDeferreds.set('bank', 1)
    yield* live.deferredDone(id, 'bank')
    assert(!run.suspended)
    yield* Deferred.succeed(ready, undefined)
    return yield* Effect.never
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => { events.push('interrupt') })))).pipe(Effect.forkChild)
  yield* Deferred.await(ready)
  yield* live.deferredDone(id, 'other-bank')
  yield* live.deferredDone('other-execution', 'bank')
  assert.equal(worker.pollUnsafe(), undefined)
  assert(!run.suspended)
  yield* live.deferredDone(id, 'bank')
  assert(Exit.isFailure(yield* Fiber.await(worker)))
  assert(run.suspended)
  assert.deepEqual(events, ['interrupt'])
  yield* live.deferredDone(id, 'bank')
  yield* Scope.close(run.scope, Exit.fail(13))
  assert.deepEqual(events, ['interrupt', 'refund-42', 'archive'])
  return events.join(',')
}).pipe(Effect.timeout(4000)))
const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow'] : ['test', 'libs/workflow', '--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'workflow_wake'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, DERP_WAKE_TRACE: trace }
})
assert.match(out, /^PASS workflow_wake$/m)
process.stdout.write(out)
