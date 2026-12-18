import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause, Effect, Exit, Option, Schema, Scope } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { WorkflowInstance } = WorkflowEngine
const trace = []
const types = { success: Schema.Int, error: Schema.Int }
const flow = name => Workflow.make(name, { payload: { id: Schema.Int }, idempotencyKey: p => String(p.id), ...types })
const input = { id: 1 }
const decodeWire = Schema.decodeUnknownSync(Workflow.ResultEncoded)
const codec = Schema.toCodecJson(Workflow.Result(types))
const record = (value, schema = codec) => {
  assert(Workflow.isResult(value))
  const wire = Schema.encodeSync(schema)(value)
  assert(!Workflow.isResult(wire))
  assert.deepEqual(Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(decodeWire(wire))),wire)
  trace.push(JSON.stringify(wire))
}
const numbers = { success: Schema.NumberFromString, error: Schema.NumberFromString }
const complete = Workflow.Complete.Schema(numbers)
assert.equal(complete.success,numbers.success)
assert.equal(complete.error,numbers.error)
assert(Workflow.isResult({ '~effect/workflow/Workflow/Result': null }))
const completeCodec = Schema.toCodecJson(complete)
assert.throws(() => Schema.decodeUnknownSync(completeCodec)({ _tag: 'Suspended',failed: false,cause: null }))
const mixed = Cause.fromReasons([Cause.makeFailReason(7),Cause.makeDieReason(9),Cause.makeInterruptReason(5)])
for (const exit of [Exit.succeed(42),Exit.failCause(mixed)]) record(new Workflow.Complete({exit}),completeCodec)
for (const invalid of [
  { _tag:'Complete',exit:{ _tag:'Success' } },
  { _tag:'Complete',exit:{ _tag:'Failure',cause:[{ _tag:'Die' }] } },
  { _tag:'Suspended',cause:[{ _tag:'Fail',error:1 }] },
  { _tag:'Suspended',cause:[{ _tag:'Interrupt',fiberId:false }] }
]) assert.throws(() => Schema.decodeUnknownSync(codec)(invalid))

const run = async (definition,engine,body) => {
  const instance = WorkflowInstance.initial(definition,await Effect.runPromise(definition.executionId(input)))
  try {
    return await Effect.runPromiseExit(Workflow.intoResult(body).pipe(
      Effect.provideService(WorkflowInstance,instance),
      Effect.provideService(WorkflowEngine.WorkflowEngine,engine)))
  } finally { await Effect.runPromise(Scope.close(instance.scope,Exit.void)) }
}
const sample = new Workflow.Suspended({cause:Cause.die(12),failed:true})
const sampleEngine = WorkflowEngine.makeUnsafe({ activityExecute: () => Effect.succeed(sample) })
for (const index of [0,1,2]) {
  const result = await run(flow('attempt'),sampleEngine,Effect.gen(function* () {
    if (index === 1) yield* Workflow.wrapActivityResult(Effect.succeed(sample),()=>false)
    if (index === 2) yield* Activity.make({ name:'failed',execute:Effect.void })
    return yield* Workflow.suspend(yield* WorkflowInstance)
  }))
  assert(Exit.isSuccess(result))
  record(result.value)
}

const wait = Effect.fnUntraced(function* (definition,id,tag) {
  for (let i=0;i<5000;i++) {
    const reply = yield* definition.poll(id)
    if (Option.isSome(reply) && reply.value._tag === tag) return reply.value
    yield* Effect.yieldNow
  }
  throw Error('missing '+tag)
})
for (const hard of [false,true]) for (const parked of [false,true]) {
  const control = flow('control')
  let turns = 0
  const layer = control.toLayer(() => Effect.gen(function* () {
    if (++turns === 1 || parked) return yield* Workflow.suspend(yield* WorkflowInstance)
    return 42
  }))
  await Effect.runPromise(Effect.gen(function* () {
    const id = yield* control.execute(input,{discard:true})
    yield* wait(control,id,'Suspended')
    const engine = yield* WorkflowEngine.WorkflowEngine
    if (hard) yield* engine.interruptUnsafe(control,id)
    else yield* control.interrupt(id)
    const {exit} = yield* wait(control,id,'Complete')
    if (Exit.isFailure(exit)) {
      assert(Cause.hasInterruptsOnly(exit.cause))
      trace.push('interrupted')
    } else {
      assert.equal(exit.value,42)
      trace.push('finished')
    }
    assert.equal(turns,2)
  }).pipe(Effect.provide(layer),Effect.provide(WorkflowEngine.layerMemory)))
}

const root = flow('root').annotate(Workflow.SuspendOnFailure,true)
const fatal = flow('fatal').annotate(Workflow.CaptureDefects,false)
const children = {
  first:new Workflow.Suspended({cause:Cause.die(7),failed:true}),
  second:new Workflow.Suspended({cause:Cause.combine(Cause.die(8),Cause.interrupt(4))})
}
const engine = WorkflowEngine.makeUnsafe({
  activityExecute: (activity,attempt) => Effect.gen(function* () {
    assert.equal(attempt,yield* Activity.CurrentAttempt)
    const parent = yield* WorkflowInstance
    const local = WorkflowInstance.initial(parent.workflow,parent.executionId)
    try {
      return yield* activity.executeEncoded.pipe(Workflow.intoResult,Effect.provideService(WorkflowInstance,local))
    } finally { yield* Scope.close(local.scope,Exit.void) }
  })
})
const handler = mode => Effect.gen(function* () {
  const state = yield* WorkflowInstance
  if (mode === 0) {
    for (const name of ['first','second','first']) {
      yield* Workflow.wrapActivityResult(Effect.succeed(children[name]),()=>false)
    }
    assert(!state.failed)
    return yield* Workflow.suspend(state)
  }
  if (mode === 4) {
    state.abandoned = true
    return yield* Effect.interrupt
  }
  const action = Activity.make({name:'charge',...types,execute:Effect.gen(function* () {
    const n = yield* Activity.CurrentAttempt
    if (mode === 6) return yield* Workflow.suspend(yield* WorkflowInstance)
    if (mode === 7) return yield* Effect.die(99)
    if (n === 3 || mode === 5) return 42
    return yield* Effect.fail(10+n)
  })})
  if (mode === 2) return yield* Activity.retry(action,{times:2})
  if (mode === 3) return yield* Activity.retry(action,{times:2,until:code=>code===12})
  if (mode === 8) return yield* Activity.retry(action,{times:2,while:code=>code<12})
  return yield* action
})
for (let mode=0;mode<=8;mode++) {
  const result = await run(root,engine,handler(mode))
  if (mode === 4) {
    assert(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause))
    trace.push('cancelled')
  } else {
    assert(Exit.isSuccess(result))
    record(result.value)
  }
}
const escaped = await run(fatal,engine,handler(7))
assert(Exit.isFailure(escaped) && Cause.hasDies(escaped.cause))

const replay = flow('replay').annotate(Workflow.SuspendOnFailure,true)
const save = Activity.make({name:'save',...types,execute:Effect.gen(function* () {
  const n = yield* Activity.CurrentAttempt
  trace.push('save '+n)
  return yield* Effect.fail(n)
})})
const layer = replay.toLayer(() => Activity.retry(save,{times:1}))
await Effect.runPromise(Effect.gen(function* () {
  const id = yield* replay.execute(input,{discard:true})
  const paused = yield* wait(replay,id,'Suspended')
  record(paused)
  const gate = DurableDeferred.make('automatic',types)
  const token = DurableDeferred.tokenFromExecutionId(gate,{workflow:replay,executionId:id})
  yield* DurableDeferred.succeed(gate,{token,value:1})
  assert.equal(Option.getOrThrow(yield* replay.poll(id)),paused)
  yield* replay.interrupt(id)
  record(yield* wait(replay,id,'Complete'))
}).pipe(Effect.provide(layer),Effect.provide(WorkflowEngine.layerMemory)))

const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_turns'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_turns$/m)
const output = result.stdout.trim().split('\n').filter(l=>!/^(PASS |\d+ passed)/.test(l))
assert.deepEqual(output,trace)
console.log('PASS workflow_turns against Effect 4.2.1 ('+trace.length+' trace entries)')
