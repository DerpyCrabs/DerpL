import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Effect, Exit, Schedule, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('early', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Int, error: Schema.Int, suspendedRetrySchedule: Schedule.spaced(30000)
})
const results = []
for (const key of ['completed','interrupted']) {
  let checks = 0
  let wakes = 0
  const exit = key === 'completed' ? Exit.succeed(42) : Exit.interrupt()
  const engine = WorkflowEngine.makeUnsafe({
    execute: () => Effect.sync(() => ++checks === 1 ? new Workflow.Suspended({}) : new Workflow.Complete({ exit })),
    awaitComplete: () => Effect.sync(() => { ++wakes })
  })
  const value = await Effect.runPromiseExit(flow.execute({ key }).pipe(
    Effect.provideService(WorkflowEngine.WorkflowEngine,engine), Effect.timeout(2000)
  ))
  assert.equal(checks,2)
  assert.equal(wakes,1)
  if (Exit.isFailure(value)) {
    assert(Cause.hasInterruptsOnly(value.cause))
    results.push('interrupted')
  } else results.push(value.value)
}
assert.equal(results.join(','),'42,interrupted')
if (!process.env.DERP_TEST_PG) {
  console.log('SKIP workflow_notify needs DERP_TEST_PG')
} else {
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
  const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_notify'], {
    env: { ...process.env, DERP_EFFECT_NOTIFY: results.join(',') }, encoding: 'utf8'
  })
  assert.match(output,/^PASS workflow_notify$/m)
  process.stdout.write(output)
}
