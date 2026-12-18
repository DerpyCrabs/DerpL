import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause, Context, Effect, Exit, Option, Schedule, Schema, SchemaTransformation, Scope } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, DurableQueue, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { WorkflowInstance } = WorkflowEngine
const trace = []
const emit = n => trace.push(String(n))
const types = { success:Schema.Int, error:Schema.Int }
const flow = name => Workflow.make(name,{...types,payload:{ id:Schema.Int,amount:Schema.Int },idempotencyKey:p=>String(p.id)})
const input = { id:1,amount:40 }
const encode = Schema.encodeSync(Schema.toCodecJson(Workflow.Result(types)))
const jsonExit = Schema.encodeSync(Schema.toCodecJson(Schema.Exit(Schema.Unknown,Schema.Unknown,Schema.Unknown)))
const writer = Context.Service('writer')
const reader = Context.Service('reader')
const payload = Schema.Int.pipe(Schema.decodeTo(Schema.Struct({amount:Schema.Int.check(Schema.isGreaterThan(0))}),
  SchemaTransformation.transformEffect({
    encode:p=>Effect.map(writer,n=>p.amount+n+3),
    decode:w=>Effect.map(reader,n=>({amount:w-n-3}))
  })))
const queue = DurableQueue.make({name:'parcel',payload,idempotencyKey:p=>String(p.amount),...types})
const schema = queue.payloadSchema
assert.throws(()=>schema.make({amount:0}))
const parcel = schema.make({amount:37})
const instance = WorkflowInstance.initial(flow('queue'),'12345678901234567890123456789012')
await Effect.runPromise(Effect.gen(function* () {
  const wire = yield* Schema.encodeEffect(schema)(parcel)
  emit(wire)
  emit((yield* Schema.decodeUnknownEffect(schema)(wire)).amount)
  assert(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(schema)(7))))
  emit(queue[DurableQueue.TypeId])
  emit(queue.deferred.name)
  const id = yield* Activity.idempotencyKey(queue.deferred.name+'/'+queue.idempotencyKey(parcel))
  emit(queue.deferred.name+'/'+id)
  yield* Scope.close(instance.scope,Exit.void)
}).pipe(Effect.provideService(writer,2),Effect.provideService(reader,4),Effect.provideService(WorkflowInstance,instance)))

const parent = WorkflowInstance.initial(flow('events'),'one')
const child = flow('child')
const driver = WorkflowEngine.makeUnsafe({
  execute:(_,opts)=>Effect.sync(()=>{
    assert.equal(opts.parent.activityState.count,1)
    return new Workflow.Complete({exit:Exit.succeed(42)})
  })
})
const suspended = await Effect.runPromise(Workflow.intoResult(Effect.gen(function* () {
  assert.equal(yield* child.execute(input),42)
  yield* child.execute(input,{discard:true})
  assert.equal(parent.activityState.count,0)
  for(const first of [true,false,true]) {
    const value = new Workflow.Suspended({cause:first?Cause.die(12):Cause.interrupt(4),failed:true})
    yield* Workflow.wrapActivityResult(Effect.succeed(value),()=>!first)
  }
  assert(!parent.failed && !parent.suspended)
  return yield* Workflow.suspend(parent)
})).pipe(Effect.scoped,Effect.provideService(WorkflowInstance,parent),Effect.provideService(WorkflowEngine.WorkflowEngine,driver)))
trace.push(encode(suspended))
await Effect.runPromise(Scope.close(parent.scope,Exit.void))

const worker = Context.Service('handler')
const add = Context.Service('add')
const number = (from,to)=>Schema.Int.pipe(Schema.decodeTo(Schema.Int,SchemaTransformation.transformEffect({
  encode:n=>Effect.map(from,x=>n+x),decode:n=>Effect.map(to,x=>n-x)
})))
const adjust = Workflow.make('adjust',{
  payload:{id:Schema.Int,units:number(writer,worker).pipe(Schema.withConstructorDefault(Effect.succeed(2)))},
  idempotencyKey:p=>String(p.id),success:number(worker,reader),error:Schema.Int
})
await Effect.runPromise(Effect.gen(function* () {
  const wire = yield* Schema.encodeEffect(adjust.payloadSchema)(adjust.payloadSchema.make({id:1}))
  const decoded = yield* Schema.decodeUnknownEffect(adjust.payloadSchema)(wire)
  const value = yield* adjust.execute(decoded)
  const saved = yield* Schema.encodeEffect(adjust.successSchema)(value)
  trace.push(jsonExit(Exit.succeed(yield* Schema.decodeUnknownEffect(adjust.successSchema)(saved))))
}).pipe(Effect.provide(adjust.toLayer(p=>Effect.map(add,n=>p.units+n))),Effect.provide(WorkflowEngine.layerMemory),
  Effect.provideService(writer,5),Effect.provideService(worker,5),Effect.provideService(add,2),Effect.provideService(reader,3)))

const paused = flow('paused').annotate(Workflow.SuspendOnFailure,true)
let turns = 0
const layer = paused.toLayer(()=>Effect.gen(function* () {
  const step = ++turns
  const ctx = yield* WorkflowInstance
  assert(!ctx.failed && !ctx.suspended && !ctx.interrupted && !ctx.cause)
  yield* Workflow.addFinalizer(exit=>Effect.sync(()=>{
    if(step===1) {
      assert(ctx.suspended && ctx.failed && !ctx.interrupted)
      assert(Exit.isSuccess(exit))
      emit(Cause.squash(ctx.cause))
    } else {
      assert(ctx.interrupted && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      emit('interrupted')
    }
  }))
  return step===1 ? yield* Effect.fail(17) : 42
}))
await Effect.runPromise(Effect.gen(function* () {
  const id = yield* paused.execute(input,{discard:true})
  emit(id)
  const wait = Effect.fnUntraced(function* (tag) {
    for(let i=0;i<5000;i++) {
      const result = yield* paused.poll(id)
      if(Option.isSome(result) && result.value._tag===tag) return result.value
      yield* Effect.yieldNow
    }
    throw Error('missing '+tag)
  })
  trace.push(encode(yield* wait('Suspended')))
  yield* (yield* WorkflowEngine.WorkflowEngine).interruptUnsafe(paused,id)
  const result = encode(yield* wait('Complete'))
  assert.equal(turns,2)
  // Interruptor identities are local to the scheduler.
  for(const reason of result.exit.cause) if(reason._tag==='Interrupt') reason.fiberId=null
  trace.push(result)
}).pipe(Effect.provide(layer),Effect.provide(WorkflowEngine.layerMemory)))

const root = flow('boundary').annotate(Workflow.CaptureDefects,false)
const attempts = root.toLayer(()=>Effect.gen(function* () {
  for(const mode of [0,1,2]) {
    const result = yield* Effect.exit(Activity.retry(Effect.flatMap(Activity.CurrentAttempt,Effect.fail),{
      times:1,
      while:n=>Effect.suspend(()=>{emit(100+n);return mode===0?Effect.fail(70):Effect.succeed(true)}),
      until:n=>Effect.suspend(()=>{emit(200+n);return mode===1?Effect.fail(71):Effect.succeed(false)})
    }))
    emit(Cause.squash(result.cause))
  }
  for(const mode of [0,1,2]) {
    const schedule = mode===2 ? Schedule.recurs(1) : Schedule.fromStep(Effect.fail(81))
    const result = yield* Effect.exit(Activity.retry(Effect.gen(function* () {
      const n = yield* Activity.CurrentAttempt
      emit(300+n)
      return mode===0||n>1 ? 42 : yield* Effect.fail(7)
    }),{name:mode===2?'live':'init',times:1,schedule}))
    emit(Exit.isSuccess(result)?result.value:Cause.squash(result.cause))
  }
  let calls = 0
  const arms = [Activity.make({name:'no',...types,execute:Effect.suspend(()=>{calls++;return Effect.fail(5)})}),
    Activity.make({name:'yes',...types,execute:Effect.sync(()=>{calls++;return 42})})]
  for(let i=0;i<2;i++) emit(yield* Activity.raceAll('bill',arms))
  const gate = DurableDeferred.make('raceAll/Activity/bill',types)
  const saved = yield* (yield* WorkflowEngine.WorkflowEngine).deferredResult(gate)
  assert.deepEqual(Option.getOrThrow(saved),Exit.succeed(42))
  assert.equal(calls,2)
  return 42
}))
assert.equal(await Effect.runPromise(root.execute(input).pipe(Effect.provide(attempts),Effect.provide(WorkflowEngine.layerMemory),Effect.timeout(10000))),42)
for(const mixed of [true,false]) {
  const ctx = WorkflowInstance.initial(root,'fault')
  const result = await Effect.runPromiseExit(Workflow.intoResult(Effect.gen(function* () {
    yield* Workflow.addFinalizer(()=>Effect.die(73))
    return yield* Effect.failCause(mixed ? Cause.fromReasons([Cause.makeInterruptReason(5),Cause.makeDieReason(61)]) : Cause.die(61))
  })).pipe(Effect.provideService(WorkflowInstance,ctx)))
  assert(Exit.isFailure(result))
  trace.push(jsonExit(result))
}
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow/tests/boundaries.derp',
  ...['workflow','sql','sqlite','postgres','persistence'].flatMap(lib=>['-I','libs/'+lib]),'--filter','workflow_boundaries'],{
  encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))
})
if(result.status!==0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_boundaries$/m)
const rows = result.stdout.trim().split('\n').filter(line=>!/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(rows.map(line=>line.startsWith('{')?JSON.parse(line):line),trace)
console.log('PASS workflow boundaries, '+rows.length+' observations')
