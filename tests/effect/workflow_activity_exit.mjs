import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Exit, Cause, Schedule, Scope, Context, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, Activity } = await import(req.resolve('effect/workflow'))

const types = { success: Schema.Int, error: Schema.Int }
const codec = Schema.toCodecJson(Workflow.Result(types))
const encode = value => JSON.stringify(Schema.encodeSync(codec)(value))
const label = Context.Reference('worker',{defaultValue: () => 0})
const flow = Workflow.make('charge', {
  payload: { id: Schema.String }, idempotencyKey: p => p.id, ...types
})
const initial = flow.annotate(label,1)
const live = initial.annotateMerge(Context.make(label,42))
assert.equal(Context.get(initial.annotations,label),1)
assert.equal(Context.get(live.annotations,label),42)
const uncaptured = live.annotate(Workflow.CaptureDefects,false)
const paused = uncaptured.annotate(Workflow.SuspendOnFailure,true)
const instance = (flow,id) => WorkflowEngine.WorkflowInstance.initial(flow,id)
const observe = (flow,id,action) => Effect.gen(function* () {
  const run = instance(flow,id)
  const result = yield* Effect.exit(Workflow.intoResult(action).pipe(
    Effect.provideService(WorkflowEngine.WorkflowInstance,run)))
  yield* Scope.close(run.scope,Exit.void)
  return result
})
const derp = await Effect.runPromise(Effect.gen(function* () {
  const parts = []
  const activity = Activity.make({ name: 'call', ...types, execute: Effect.die(73) })
    .annotate(label,1).annotateMerge(Context.make(label,7))
  assert.equal(Context.get(activity.annotations,label),7)
  const saved = yield* observe(live,'recorded',activity.executeEncoded)
  assert(Exit.isSuccess(saved))
  const checkpoint = saved.value.exit
  const decoded = Schema.decodeUnknownSync(activity.exitSchemaPartial)(
    Schema.encodeSync(activity.exitSchemaPartial)(checkpoint))
  assert.deepEqual(decoded,checkpoint)
  parts.push(encode(saved.value))
  const retry = yield* observe(uncaptured,'retry',Effect.die(12))
  assert(Exit.isFailure(retry) && Cause.squash(retry.cause) === 12)
  parts.push(encode((yield* observe(uncaptured,'retry',Effect.succeed(42))).value))
  parts.push(encode((yield* observe(paused,'pause',Effect.die(91))).value))
  parts.push(encode((yield* observe(paused,'pause',Effect.succeed(8))).value))
  let attempts = 0
  const abort = Activity.make({ name: 'retry', ...types, interruptRetryPolicy: Schedule.recurs(1),
    execute: Effect.suspend(() => { attempts++; return Effect.interrupt })
  })
  const exhausted = yield* observe(live,'interrupt',abort.executeEncoded)
  assert(Exit.isSuccess(exhausted) && Exit.isFailure(exhausted.value.exit))
  assert.match(String(Cause.squash(exhausted.value.exit.cause)),/interrupted and retry attempts exhausted/)
  assert.equal(attempts,2)
  parts.push(attempts)
  for (const second of [Cause.makeDieReason(43),Cause.makeFailReason(43)]) {
    const reasons = Cause.fromReasons([Cause.makeFailReason(12),second])
    const activity = Activity.make({ name: 'elect', ...types, execute: Effect.failCause(reasons) })
    const recorded = yield* observe(live,'elect',activity.executeEncoded)
    assert(Exit.isSuccess(recorded))
    parts.push(encode(recorded.value))
  }
  return parts.join('|')
}).pipe(Effect.timeout(3000)))

const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp',[...args,'--filter','activity_exit'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_ACTIVITY_EXIT: derp }
})
assert.match(output,/^PASS activity_exit$/m)
process.stdout.write(output)
