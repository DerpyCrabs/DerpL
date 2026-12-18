import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Deferred, Effect, Fiber, Schema } = await import(req.resolve('effect'))
const { Activity, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('operations', { payload: {}, idempotencyKey: () => 'test', success: Schema.Int })
const trace = []
const service = flow.toLayer(() => Effect.gen(function* () {
  const { activityState: state } = yield* WorkflowEngine.WorkflowInstance
  const report = name => trace.push([name,state.count,Number(state.latch.isOpen())].join(' '))
  report('initial')
  const ticket = yield* Effect.forkChild(state.latch.await, { startImmediately: true })
  const permit = yield* Deferred.make()
  const suspended = yield* Effect.forkChild(Workflow.wrapActivityResult(
    Deferred.await(permit), () => true
  ), { startImmediately: true })
  yield* Workflow.wrapActivityResult(Effect.gen(function* () {
    report('together')
    yield* Deferred.succeed(permit, 1)
    while (state.count !== 1) yield* Effect.yieldNow
    assert.equal(suspended.pollUnsafe(), undefined)
    assert.equal(ticket.pollUnsafe(), undefined)
    report('blocked')
  }), () => false)
  yield* Fiber.join(ticket)
  yield* Fiber.join(suspended)
  report('drained')
  const failure = yield* Effect.flip(Workflow.wrapActivityResult(Effect.suspend(() => {
    report('again')
    assert.notEqual(ticket.pollUnsafe(), undefined)
    return Effect.fail(9)
  }), () => false))
  assert.equal(failure, 9)
  report('failed')
  const admitted = yield* Deferred.make()
  const jobs = [0,1].map(index => Activity.make({name: String(index), success: Schema.Int,
    execute: Effect.gen(function* () {
      if (index === 0) while (state.count !== 2) yield* Effect.yieldNow
      if (index === 0) {
        report('batch')
        yield* Deferred.succeed(admitted, true)
      } else {
        yield* Deferred.await(admitted)
      }
      return 20 + 2 * index
    }) }))
  const values = yield* Effect.all(jobs, { concurrency: 'unbounded' })
  report('finished')
  return values[0] + values[1]
}))
const value = await Effect.runPromise(flow.execute({}).pipe(Effect.provide(service),
  Effect.provide(WorkflowEngine.layerMemory), Effect.timeout(5000)))
assert.equal(value,42)
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_operations'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_operations$/m)
const output = result.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,trace)
console.log('PASS workflow_operations against Effect 4.2.1 ('+trace.length+' checkpoints)')
