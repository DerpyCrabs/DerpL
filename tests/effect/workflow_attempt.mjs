import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause, Effect, Exit, Schema, Scope } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, Activity } = await import(req.resolve('effect/workflow'))
const base = Workflow.make('attempt',{payload:{},idempotencyKey:()=>'',success:Schema.Int,error:Schema.Int})
const trace = []
const record = cause => {
  for (const reason of cause.reasons) trace.push(reason._tag === 'Die' ? 'Die'+reason.defect : reason._tag)
}
for (let i=0;i<16;i++) {
  let flow = base
  if ([3,10,14].includes(i)) flow=flow.annotate(Workflow.CaptureDefects,false)
  if ([6,11].includes(i)) flow=flow.annotate(Workflow.SuspendOnFailure,true)
  const state = WorkflowEngine.WorkflowInstance.initial(flow,String(i))
  const close = exit=>Effect.suspend(()=>{
    trace.push(state.abandoned?'abandon':Exit.isSuccess(exit)?'close+':'close-')
    if (i===15) return Effect.interrupt
    return [4,5,10,14].includes(i)?Effect.die(12):Effect.void
  })
  // Abandonment skips workflow finalizers but still closes the local scope.
  if (i===9) await Effect.runPromise(Scope.addFinalizerExit(state.scope,close))
  const action = Effect.gen(function* () {
    if (i!==9) yield* Workflow.addFinalizer(close)
    if ([0,4,10].includes(i)) return 42
    if ([1,5,14,15].includes(i)) return yield* Effect.fail(7)
    if (i===3) return yield* Effect.die(9)
    if (i===2 || i===6) return yield* Effect.failCause(Cause.fromReasons(
      [Cause.interrupt(1), Cause.die(9), Cause.fail(7)].flatMap(c=>c.reasons)))
    if (i===7) return yield* Workflow.suspend(state)
    if (i===8) state.interrupted=true
    if (i===9) state.abandoned=true
    if (i===11) return yield* Effect.fail(7)
    if (i===12) {
      for (const code of [13,15,13]) yield* Workflow.wrapActivityResult(
        Effect.succeed(new Workflow.Suspended({cause:Cause.die(code),failed:true})),()=>false)
      return yield* Workflow.suspend(state)
    }
    return yield* Effect.interrupt
  })
  let run = Workflow.intoResult(action)
  if (i===11) run=Activity.retry(run,{times:0})
  const outcome = await Effect.runPromiseExit(run.pipe(Effect.provideService(WorkflowEngine.WorkflowInstance,state)))
  if (Exit.isFailure(outcome)) {trace.push('escape');record(outcome.cause)}
  else if (outcome.value._tag==='Suspended') {
    trace.push(outcome.value.failed?'failed':'suspend')
    if(outcome.value.cause) record(outcome.value.cause)
    await Effect.runPromise(Scope.close(state.scope,Exit.void))
    assert.equal(trace.pop(),'close+')
  } else if (Exit.isSuccess(outcome.value.exit)) {
    assert.equal(outcome.value.exit.value,42);trace.push('success')
  } else {trace.push('failure');record(outcome.value.exit.cause)}
}
const args = process.argv.includes('--miri')?['miri','--test','libs/workflow']:['test','libs/workflow','--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp',[...args,'--filter','workflow_attempt'],{encoding:'utf8'})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_attempt_ownership$/m)
const output=result.stdout.trim().split('\n').filter(l=>!/^(PASS |\d+ passed)/.test(l))
assert.deepEqual(output,trace)
console.log('PASS 16 workflow attempts, closure, suspension, abandonment and inherited causes')
