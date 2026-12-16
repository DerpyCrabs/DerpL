import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Effect, Exit, Option, Schedule, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const types = { success: Schema.Int, error: Schema.Int }
const flow = Workflow.make('invoice', {
  payload: { amount: Schema.Int }, idempotencyKey: () => 'order',
  suspendedRetrySchedule: Schedule.recurs(2).pipe(Schedule.addDelay(() => Effect.succeed('30 seconds'))),
  ...types
})
const input = { amount: 40 }
const id = await Effect.runPromise(flow.executionId(input))
const codec = Schema.toCodecJson(Workflow.Result(types))
const trace = [id]
for (const parked of [false, true]) {
  let calls = 0, wakes = 0, submits = 0, resumes = 0
  let response = new Workflow.Suspended({})
  const driver = WorkflowEngine.makeUnsafe({
    execute: (definition, options) => Effect.sync(() => {
      assert.equal(definition._tag, 'invoice')
      assert.equal(options.executionId, id)
      assert.deepEqual(options.payload, input)
      if (options.discard) { submits++; return }
      if (++calls === 3 && !parked) response = new Workflow.Complete({ exit: Exit.succeed(42) })
      return response
    }),
    poll: () => Effect.sync(() => Option.some(response)),
    resume: () => Effect.sync(() => { resumes++ }),
    awaitComplete: () => Effect.sync(() => { wakes++ })
  })
  const run = effect => Effect.runPromise(effect.pipe(
    Effect.provideService(WorkflowEngine.WorkflowEngine,driver), Effect.timeout(3000)))
  assert.equal(await run(flow.execute(input, { discard: true })), id)
  await run(flow.resume(id))
  const exit = await run(Effect.exit(flow.execute(input)))
  if (parked) {
    assert(Exit.isFailure(exit))
    assert.match(String(Cause.squash(exit.cause)), /suspendedRetrySchedule exhausted/)
  } else assert.deepEqual(exit, Exit.succeed(42))
  const result = Option.getOrThrow(await run(flow.poll(id)))
  assert(Workflow.isResult(result))
  const wire = Schema.encodeSync(codec)(result)
  assert(!Workflow.isResult(wire))
  assert(Workflow.isResult(Schema.decodeUnknownSync(codec)(wire)))
  assert.deepEqual([calls, wakes, submits, resumes], [3, 2, 1, 1])
  trace.push(calls,wakes)
}
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode,'--filter','workflow_driver'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_DRIVER: trace.join(',') }
})
assert.match(output,/^PASS workflow_driver$/m)
if (!process.env.DERP_TEST_PG) console.warn('Set DERP_TEST_PG to test the PostgreSQL driver')
process.stdout.write(output)
