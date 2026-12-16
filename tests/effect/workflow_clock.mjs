import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Duration, Effect, Exit, Option, Scope } = await import(req.resolve('effect'))
const { DurableClock, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('policy',{payload:{},idempotencyKey:()=> 'timers'})
const id = await Effect.runPromise(flow.executionId({}))
const instance = WorkflowEngine.WorkflowInstance.initial(flow,id)
const modes = []
const checkType = (value,name) => {
  const marker = '~effect/workflow/' + name
  assert.equal(value[marker],marker)
}
// Capture the actual branch taken by DurableClock.sleep without depending
// on a wall clock or a scheduling race between a timer and a notification.
const driver = WorkflowEngine.makeUnsafe({
  activityExecute: activity => Effect.sync(() => {
    checkType(activity,'Activity')
    modes.push('activity:' + activity.name)
    return new Workflow.Complete({exit:Exit.void})
  }),
  scheduleClock: (owner,{executionId,clock}) => Effect.sync(() => {
    assert.equal(owner._tag,flow._tag)
    assert.equal(executionId,id)
    checkType(clock,'DurableClock')
    checkType(clock.deferred,'DurableDeferred')
    assert.equal(Duration.toMillis(clock.duration),3)
    const token = DurableDeferred.tokenFromExecutionId(clock.deferred,{workflow:owner,executionId})
    assert.equal(DurableDeferred.TokenTypeId,'~effect/workflow/DurableDeferred/Token')
    assert.equal(DurableDeferred.TokenParsed.fromString(token).asToken,token)
    modes.push('timer:' + clock.deferred.name)
  }),
  deferredResult: gate => {
    assert.equal(gate.name,'DurableClock/delay')
    return Effect.succeed(Option.some(Exit.void))
  }
})
await Effect.runPromise(Effect.gen(function* () {
  assert.equal(Duration.toMillis(yield* DurableClock.InMemoryThreshold),0)
  yield* DurableClock.sleep({name:'zero',duration:0})
  yield* DurableClock.sleep({name:'short',duration:2,inMemoryThreshold:2})
  yield* DurableClock.sleep({name:'delay',duration:3})
}).pipe(
  Effect.provideService(DurableClock.InMemoryThreshold,Duration.zero),
  Effect.provideService(WorkflowEngine.WorkflowEngine,driver),
  Effect.provideService(WorkflowEngine.WorkflowInstance,instance),
  Effect.ensuring(Scope.close(instance.scope,Exit.void)),
  Effect.timeout(3000)
))
assert.deepEqual(modes,['activity:DurableClock/short','timer:DurableClock/delay'])
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp',[...mode,'--filter','workflow_clock_modes'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{...process.env,DERP_CLOCK_MODES:modes.join(',')}
})
assert.match(output,/^PASS workflow_clock_modes$/m)
process.stdout.write(output)
