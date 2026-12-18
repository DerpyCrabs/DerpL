import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Effect, Exit, Option, Schema, Scope } = await import(req.resolve('effect'))
const { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { WorkflowInstance } = WorkflowEngine
const types = { success: Schema.Int, error: Schema.Int }
const make = name => Workflow.make(name, {
  payload: { id: Schema.Int, amount: Schema.Int }, idempotencyKey: order => String(order.id), ...types
})
const local = make('local')
const pause = make('pause').annotate(Workflow.SuspendOnFailure, true)
const escape = make('escape').annotate(Workflow.CaptureDefects, false)
const nested = make('nested')
const gate = DurableDeferred.make('answer', types)
const trace = []
const kind = exit => Exit.isSuccess(exit) ? 'success' : Cause.hasInterruptsOnly(exit.cause)
  ? 'interrupt' : Cause.hasFails(exit.cause) ? 'failure' : 'defect'
const record = reply => {
  if (reply._tag === 'Suspended') return trace.push(reply.failed ? 'failed' : 'parked')
  const exit = reply.exit
  if (Exit.isSuccess(exit)) return trace.push('value '+exit.value)
  if (Cause.hasInterruptsOnly(exit.cause)) return trace.push('interrupted')
  trace.push((Cause.hasFails(exit.cause) ? 'error ' : 'die ')+Cause.squash(exit.cause))
}
const retain = Effect.fnUntraced(function* (n) {
  const instance = yield* WorkflowInstance
  const scope = yield* Workflow.scope
  assert.equal(scope, yield* Workflow.provideScope(Effect.scope))
  yield* Scope.addFinalizerExit(scope, exit => Effect.sync(() => trace.push(n+' '+(instance.abandoned ? 'abandon' : kind(exit))+' .')))
  yield* Workflow.addFinalizer(exit => Effect.sync(() => trace.push(kind(exit)+' '+n)))
  yield* Workflow.withCompensation(Effect.succeed(n), value => Effect.sync(() => trace.push('undo '+value)))
})
let turns = 0, saved = 0
const handler = add => ({id,amount}) => Effect.gen(function* () {
  const instance = yield* WorkflowInstance
  assert(!instance.interrupted && !instance.failed && !instance.suspended)
  assert.equal(amount,40)
  const turn = ++turns, n = add+turn
  trace.push('turn '+n)
  yield* retain(n)
  if (id === 6 || id === 13) {
    const value = yield* Activity.make({ name: 'debit', ...types, execute: Effect.gen(function* () {
      trace.push('debit '+(++saved))
      assert.notEqual(yield* Workflow.scope,instance.scope)
      if (id === 13 && saved === 1) return yield* Effect.fail(7)
      yield* retain(100+saved)
      return 17
    }) })
    trace.push('saved '+value)
    if (id === 6 && turn > 1) yield* Activity.make({ name: 'fresh', execute: Effect.sync(() => assert.fail('fresh activity')) })
  }
  if (id === 7) return yield* DurableDeferred.await(gate)
  if (id === 9 || (id === 4 && turn === 2)) return yield* Effect.fail(19)
  if (id === 10 || (id === 11 && turn === 1)) return yield* Effect.die(23)
  if (turn === 1 && id !== 2) return yield* Workflow.suspend(instance)
  return amount+add
})
const wait = Effect.fnUntraced(function* (flow,id,tag) {
  for (let i=0;i<5000;i++) {
    const result = yield* flow.poll(id)
    if (Option.isSome(result) && result.value._tag === tag) return result.value
    yield* Effect.yieldNow
  }
  throw Error('missing '+tag)
})
await Effect.runPromise(Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine
  yield* engine.register(local,handler(10))
  yield* engine.register(pause,handler(10))
  yield* engine.register(escape,handler(10))
  const ids = [1,2,3,4,5,6,7,8,9,10,11,13]
  for (const id of ids) {
    turns = saved = 0
    trace.push('case '+id)
    const flow = id === 9 || id === 13 ? pause : id === 11 ? escape : local
    const input = { id,amount:40 }
    const key = yield* flow.executionId(input)
    assert(Option.isNone(yield* flow.poll(key)))
    if (id === 8) {
      // The memory driver has no public abandon command. Close the owner
      // via intoResult and restart the same address under a fresh instance.
      const owner = WorkflowInstance.initial(flow,key)
      const first = yield* Workflow.intoResult(handler(20)(input)).pipe(Effect.provideService(WorkflowInstance,owner))
      record(first)
      owner.abandoned = true
      owner.suspended = false
      const abandoned = yield* Effect.exit(Workflow.intoResult(Effect.interrupt).pipe(Effect.provideService(WorkflowInstance,owner)))
      assert(Exit.isFailure(abandoned))
      assert.equal(trace.at(-1),'21 abandon .')
    }
    assert.equal(yield* flow.execute(input,{discard:true}),key)
    if (id === 11) {
      for (;;) {
        const observed = yield* Effect.exit(flow.poll(key))
        if (Exit.isFailure(observed)) { assert(Cause.hasDies(observed.cause)); break }
        yield* Effect.yieldNow
      }
      yield* flow.resume(key)
    } else if (![2,8,10].includes(id)) {
      record(yield* wait(flow,key,'Suspended'))
      if (id === 1) {
        yield* engine.register(local,handler(20))
        assert.equal(yield* flow.execute({id,amount:99},{discard:true}),key)
      }
      if (id === 7 || id === 9) {
        const token = DurableDeferred.tokenFromExecutionId(gate,{workflow:flow,executionId:key})
        yield* DurableDeferred.succeed(gate,{token,value:33})
        yield* DurableDeferred.succeed(gate,{token,value:44})
        if (id === 9) assert.equal(turns,1)
      }
      if (id === 5) yield* flow.interrupt(key)
      else if ([3,4,6,9].includes(id)) yield* engine.interruptUnsafe(flow,key)
      else if (id !== 7) yield* flow.resume(key)
    }
    const final = yield* wait(flow,key,'Complete')
    record(final)
    const count = turns
    yield* engine.interruptUnsafe(flow,key)
    yield* flow.resume(key)
    assert.deepEqual(Option.getOrThrow(yield* flow.poll(key)),final)
    assert.equal(turns,count)
  }
  let parents = 0, children = 0
  yield* engine.register(nested,({id,amount}) => Effect.gen(function* () {
    if (id === 3) {
      yield* nested.execute({id:4,amount},{discard:true})
      if (++parents === 1) return yield* Workflow.suspend(yield* WorkflowInstance)
      return id
    }
    if (id === 4) {
      if (++children === 1) return yield* Workflow.suspend(yield* WorkflowInstance)
      return id
    }
    if (id === 1) return yield* nested.execute({id:2,amount})
    yield* DurableClock.sleep({ name:'tick',duration:2,inMemoryThreshold:0 })
    return amount+2
  }))
  trace.push('child '+(yield* nested.execute({id:1,amount:40})))
  const parent = yield* nested.execute({id:3,amount:40},{discard:true})
  const child = yield* nested.executionId({id:4,amount:40})
  yield* wait(nested,parent,'Suspended')
  yield* wait(nested,child,'Suspended')
  yield* nested.interrupt(parent)
  record(yield* wait(nested,parent,'Complete'))
  assert.equal(children,1)
  record(Option.getOrThrow(yield* nested.poll(child)))
  yield* nested.resume(child)
  record(yield* wait(nested,child,'Complete'))
}).pipe(Effect.scoped, Effect.provide(WorkflowEngine.layerMemory), Effect.timeout(10000)))

const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_runtime'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_runtime$/m)
const output = result.stdout.trim().split('\n').filter(l=>!/^(PASS |\d+ passed)/.test(l))
assert.deepEqual(output,trace)
console.log('PASS workflow_runtime against Effect 4.2.1 ('+trace.length+' trace entries)')
