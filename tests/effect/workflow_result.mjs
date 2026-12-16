import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Schedule, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))

const types = { success: Schema.Int, error: Schema.Int }
const complete = Workflow.Complete.Schema(types)
assert.equal(complete.success, types.success)
assert.equal(complete.error, types.error)
const codec = Schema.toCodecJson(Workflow.Result(types))
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeUnknownSync(codec)
const readEncoded = Schema.decodeUnknownSync(Workflow.ResultEncoded)
const wire = value => {
  const json = encode(value)
  const copy = decode(readEncoded(json))
  assert(Workflow.isResult(copy))
  assert.deepEqual(encode(copy), json)
  return JSON.stringify(json)
}
const done = exit => new Workflow.Complete({ exit })
const paused = new Workflow.Suspended({})
const answers = [paused, done(Exit.succeed(42)), done(Exit.fail(9)),
  new Workflow.Suspended({ cause: Cause.die(12), failed: true }), done(Exit.interrupt())]
const mixed = done(Exit.failCause(Cause.fromReasons(
  [Cause.fail(2), Cause.die(3), Cause.interrupt(4)].flatMap(c => c.reasons)
)))
const optional = { _tag: 'Suspended', cause: null, failed: null }
assert.deepEqual(encode(decode(optional)), optional)
for (const value of [
  { _tag: 'Complete' }, { _tag: 'Suspended', failed: 1 },
  { _tag: 'Suspended', cause: [{ _tag: 'Fail', error: null }] },
  { _tag: 'Complete', exit: { _tag: 'Success', value: false } }
]) assert.throws(() => decode(value), JSON.stringify(value))

// The engine's encoded driver returns a predetermined observation per poll.
// This exercises the real execute loop with no background timers or workers.
const run = async (retries, observations) => {
  let checks = 0
  const flow = Workflow.make('result', {
    payload: { id: Schema.String }, idempotencyKey: p => p.id,
    suspendedRetrySchedule: Schedule.recurs(retries), ...types
  })
  const driver = WorkflowEngine.makeUnsafe({
    execute: () => Effect.sync(() => observations[checks++] ?? paused)
  })
  const exit = await Effect.runPromiseExit(flow.execute({ id: 'A' }).pipe(
    Effect.provideService(WorkflowEngine.WorkflowEngine, driver), Effect.timeout(2000)
  ))
  return { exit, checks }
}
const exhausted = await run(2, [])
assert.equal(exhausted.checks, 3)
assert(Exit.isFailure(exhausted.exit))
assert.match(String(Cause.squash(exhausted.exit.cause)), /suspendedRetrySchedule exhausted/)
const immediate = await run(0, [answers[1]])
assert.equal(immediate.checks, 1)
assert.deepEqual(immediate.exit, Exit.succeed(42))
const env = { ...process.env, DERP_WORKFLOW_RESULT: answers.map(wire).join('|'), DERP_WORKFLOW_MIXED: wire(mixed) }
const runner = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow'] : ['test', 'libs/workflow', '--sanitize']
const out = execFileSync(process.env.DERP || 'bin/derp', [...runner, '--filter', 'workflow_result'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
assert.match(out, /^PASS workflow_result$/m)
process.stdout.write(out)
