import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const ts = req('typescript')
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/workflow_catalog.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: Object.fromEntries(['effect','effect/workflow'].map(key => [key,[req.resolve(key).replace(/\.js$/,'.d.ts')]]))
})
const errors = ts.getPreEmitDiagnostics(program)
assert.equal(errors.length,0,ts.formatDiagnostics(errors,{
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Cause, Context, Effect, Exit, Layer, Option, Schedule, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { Activity, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const output = []
const Tax = Context.Service('Tax')
const Rate = Context.Service('Rate')
const Writer = Context.Service('Writer')
const Reader = Context.Service('Reader')
const Worker = Context.Service('Worker')
const Add = Context.Service('Add')
const integer = (base,writer,reader,factor = 1) => base.pipe(Schema.decodeTo(Schema.Int,
  SchemaTransformation.transformEffect({
    encode: n => Effect.map(writer,offset => n + factor * offset),
    decode: n => Effect.map(reader,offset => n - factor * offset)
  })))
const number = integer(Schema.NumberFromString,Writer,Worker)
const success = integer(Schema.Int,Worker,Reader)
const error = integer(Schema.Int,Worker,Reader,10)
const price = Workflow.make('Price',{
  payload: Schema.Struct({
    id: Schema.Int.check(Schema.isGreaterThan(0)),
    units: integer(Schema.Int,Writer,Worker).pipe(Schema.withConstructorDefault(Effect.succeed(2)))
  }),
  idempotencyKey: p => String(p.id), success, error, suspendedRetrySchedule: Schedule.recurs(0)
}).annotate(Rate,4)
const other = Workflow.make('Other',{
  payload: { id: Schema.Int, amount: Schema.Int }, idempotencyKey: p => String(p.id),
  success: Schema.Int, error: Schema.Int
})
const jsonExit = Schema.encodeSync(Schema.toCodecJson(Schema.Exit(Schema.Unknown,Schema.Unknown,Schema.Unknown)))
const plainResult = Schema.encodeSync(Schema.toCodecJson(Workflow.Result({ success: Schema.Int,error: Schema.Int })))
const wireResult = Schema.toCodecJson(Workflow.Result({ success,error }))
let passes = 0, calls = 0, undone = 0
const quote = Activity.make({
  name: 'Quote',success: number,error: number,
  execute: Effect.gen(function* () {
    calls++
    const ctx = yield* WorkflowEngine.WorkflowInstance
    return ctx.executionId === (yield* price.executionId({ id: 2 })) ? yield* Effect.fail(11) : 37 + Context.get(quote.annotations,Tax)
  })
}).annotate(Tax,3)
const catalog = new Map([[quote.name,quote]])
const inspect = Effect.gen(function* () {
  const item = catalog.get('Quote')
  const brand = '~effect/workflow/Activity'
  output.push(item[brand],item.name)
  for (const [field,n] of [[item.successSchema,4],[item.errorSchema,8]]) {
    const encoded = yield* Schema.encodeEffect(field)(n)
    output.push(JSON.stringify(encoded),String(yield* Schema.decodeUnknownEffect(field)(encoded)))
    assert(Exit.isFailure(yield* Effect.exit(Schema.encodeEffect(field)(false))))
    assert(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(field)('bad'))))
  }
  const fail = Cause.makeFailReason(8)
  const raw = Exit.failCause(Cause.fromReasons([fail,Cause.makeDieReason(9),Cause.makeInterruptReason(4),fail]))
  const opaque = Exit.failCause(Cause.fromReasons([
    fail,Cause.makeDieReason({ message:'oops',stack:'keep',extra:[true,null] }),Cause.makeDieReason(null)
  ]))
  for (const schema of [item.exitSchema,item.exitSchemaPartial]) {
    const codec = Schema.toCodecJson(schema)
    for (const value of [Exit.succeed(40),raw,...(schema === item.exitSchemaPartial ? [opaque] : [])]) {
      const encoded = yield* Schema.encodeEffect(codec)(value)
      const decoded = yield* Schema.decodeUnknownEffect(codec)(encoded)
      output.push(encoded,jsonExit(decoded))
    }
    const bad = { _tag:'Failure',cause:[{ _tag:'Fail',error:'8' },{ _tag:'Fail',error:'bad' }] }
    assert(Exit.isFailure(yield* Effect.exit(Schema.decodeUnknownEffect(codec)(bad))))
  }
})
const priceLayer = price.toLayer((fields,id) => Effect.gen(function* () {
  const ctx = yield* WorkflowEngine.WorkflowInstance
  assert.equal(ctx.workflow._tag,'Price')
  assert.equal(ctx.executionId,id)
  const payload = Schema.toCodecJson(price.payloadSchema)
  const order = yield* Schema.decodeUnknownEffect(payload)(yield* Schema.encodeEffect(payload)(fields))
  assert.equal(order.units,2)
  if (order.id === 1 && passes++ === 0) {
    for (const n of [7,9,7]) {
      yield* Workflow.wrapActivityResult(Effect.sync(() => {
        assert.equal(ctx.activityState.count,1)
        assert(!ctx.activityState.latch.isOpen())
        return new Workflow.Suspended({ cause:Cause.die(n),failed:true })
      }),() => n === 9)
      assert.equal(ctx.activityState.count,0)
      assert(ctx.activityState.latch.isOpen())
    }
    assert.equal(ctx.failed,false)
    return yield* Workflow.suspend(ctx)
  }
  yield* price.withCompensation(Effect.succeed(order.units),value => Effect.sync(() => {
    assert.equal(value,2)
    undone++
  }))
  const item = catalog.get('Quote')
  output.push(jsonExit(yield* Effect.exit(item.executeEncoded)))
  const first = yield* Effect.exit(item)
  assert.deepEqual(yield* Effect.exit(item),first)
  return (yield* first) + (yield* Add)
}))
const otherLayer = other.toLayer(order => Effect.map(Add,n => order.amount + n))
const wait = Effect.fnUntraced(function* (flow,id,tag) {
  for (;;) {
    const reply = yield* flow.poll(id)
    if (reply.value?._tag === tag) return reply.value
    yield* Effect.yieldNow
  }
})
// The memory backend stores typed values. Cross the service-dependent
// result schemas explicitly at the same boundaries as the DerpL client.
const read = Effect.fnUntraced(function* (flow,reply) {
  if (flow === other) return reply
  const wire = yield* Schema.encodeEffect(wireResult)(reply)
  return yield* Schema.decodeUnknownEffect(wireResult)(wire)
})
const scenario = Effect.gen(function* () {
  yield* inspect
  for (const [flow,fields] of [[price,{ id:1 }],[other,{ id:1,amount:38 }]]) {
    const brand = '~effect/workflow/Workflow'
    output.push(flow[brand],flow._tag,...Object.keys(flow.payloadSchema.fields))
    if (flow === price) {
      assert.equal(Context.get(flow.annotations,Rate),4)
      assert.throws(() => flow.payloadSchema.make({ id:0 }))
      assert(Exit.isFailure(yield* Effect.exit(flow.executionId({ id:false }))))
    }
    const payload = flow.payloadSchema.make(fields)
    const id = yield* flow.executionId(fields)
    output.push(payload,flow.idempotencyKey(payload),id)
    assert(Option.isNone(yield* flow.poll(id)))
    assert.equal(yield* flow.execute(fields,{ discard:true }),id)
    if (flow === price) {
      output.push(plainResult(yield* wait(flow,id,'Suspended')))
      const exhausted = yield* Effect.exit(flow.execute(fields))
      assert(Exit.isFailure(exhausted))
      assert.match(String(Cause.squash(exhausted.cause)),/suspendedRetrySchedule exhausted/)
      yield* flow.resume(id)
    }
    const result = yield* wait(flow,id,'Complete')
    const joined = yield* Effect.exit(flow.execute(flow === price ? { id:1,units:99 } : fields))
    assert.deepEqual(joined,result.exit)
    output.push(jsonExit((yield* read(flow,new Workflow.Complete({ exit:joined }))).exit),
      plainResult(yield* read(flow,Option.getOrThrow(yield* flow.poll(id)))))
    if (flow === price) {
      const exit = yield* Effect.exit(flow.execute({ id:2 }))
      output.push(jsonExit((yield* read(flow,new Workflow.Complete({ exit }))).exit))
    }
  }
  assert.deepEqual([passes,calls,undone],[2,4,1])
})
const services = Layer.mergeAll(Layer.succeed(Writer,5),Layer.succeed(Worker,5),Layer.succeed(Reader,3),Layer.succeed(Add,2))
await Effect.runPromise(scenario.pipe(
  Effect.provide(Layer.merge(priceLayer,otherLayer).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))),
  Effect.provide(services),Effect.timeout(10000)
))
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_catalog'],{
  encoding:'utf8',cwd:root
})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_catalog$/m)
const rows = result.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(rows.map(line => line.startsWith('{') ? JSON.parse(line) : line),output)
const deps = ['workflow','sql','sqlite','postgres','persistence'].flatMap(lib => ['-I','libs/' + lib])
const invalid = spawnSync(process.env.DERP || 'bin/derp',['check','tests/effect/workflow_catalog_invalid.derp',...deps],{
  encoding:'utf8',cwd:root
})
assert.notEqual(invalid.status,0)
const diagnostics = invalid.stdout + invalid.stderr
assert.match(diagnostics,/DL2002.*expected Execution.*Quote, got Execution.*Refund/)
assert.match(diagnostics,/DL2001.*field is private .instance./)
console.log('PASS workflow_catalog against Effect 4.2.1, ' + rows.length + ' matching events and static contract checks')
