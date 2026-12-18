import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Layer:L, Context:C, Exit, Cause, References, Tracer, Unify } = await import(req.resolve('effect'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../layer-dispatch.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Layer as L, Unify } from "effect"
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  declare const first: L.Layer<"count" | "enabled", 7, "seed">
  declare const second: L.Layer<"count", 8, "offset">
  declare const double: L.Layer<"count", 8, "count">
  const third = L.provide(double,first)
  type Choice = Unify.Unify<typeof first | typeof second | typeof third>
  type Published = Check<Same<L.Success<Choice>, "count" | "enabled">>
  type Inputs = Check<Same<L.Services<Choice>, "seed" | "offset">>
  type Errors = Check<Same<L.Error<Choice>, 8 | 7>>
  declare const choice: Choice
  const projected: L.Layer<"count",8 | 7,"seed" | "offset"> = choice
  // @ts-expect-error a single key cannot supply both alternatives
  const missing: L.Layer<"count",8 | 7,"seed"> = choice
  // @ts-expect-error missing error 7
  const narrow: L.Layer<"count",8,"seed" | "offset"> = choice
  const repeated = L.provide(double,second)
  type One = Check<Same<L.Error<Unify.Unify<typeof repeated | typeof second>>,8>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const key = k => C.Service(k)
const seed = key('seed'), offset = key('offset'), count = key('count'), enabled = key('enabled'), total = key('total')
const config = (x,y) => C.add(C.make(seed,x),offset,y)
let starts = 0
const first = L.effectContext(E.gen(function* () {
  starts++
  const n = yield* seed
  if (n <= 0) return yield* E.fail(7)
  return C.add(C.make(count,n),enabled,true)
}))
const second = L.effect(count,E.flatMap(offset,n => n > 0 ? E.succeed(n) : E.fail(8)))
const double = L.effect(count,E.map(count,n => n*2))
const use = L.effect(total,E.map(count,n => n+1))
const third = L.provide(double,first)
let trace = ''
const rejected = layer => E.runPromiseExit(E.provideContext(E.scoped(L.build(layer)),config(0,0)))
for (const layer of [first,second,third]) {
  const selected = Unify.unify(layer)
  assert.equal(selected,layer)
  const n = await E.runPromise(E.provideContext(E.scoped(E.gen(function* () {
    const built = yield* L.build(L.provide(use,selected))
    const copy = yield* E.provideContext(E.scoped(L.build(selected)),C.merge(built,config(0,0)))
    assert.equal(C.get(copy,count)+1,C.get(built,total))
    return C.get(built,total)
  })),config(3,5)))
  trace += n
  trace += (await rejected(selected)).cause.reasons[0].error
}
const other = key('other')
const consumers = L.merge(use,L.effect(other,E.map(count,n => n+2)))
const overlay = L.provide(consumers,L.merge(L.succeed(count,9),second))
const pair = await E.runPromise(E.provideContext(E.scoped(L.build(overlay)),config(3,5)))
trace += String(C.get(pair,total)) + C.get(pair,other)
trace += (await rejected(Unify.unify(L.provide(double,second)))).cause.reasons[0].error
trace += starts

let ends = ''
const id = key('id')
const owned = L.span('resource',{sampled:true,onEnd:(span,status) => E.sync(() => {
  assert.equal(span.status._tag,'Started')
  ends += Exit.isSuccess(status) ? 1 : Cause.hasInterrupts(status.cause) ? 3 : status.cause.reasons[0].error
})})
const inspect = L.effect(id,E.gen(function* () {
  const current = yield* E.currentSpan
  assert.equal(current,yield* Tracer.ParentSpan)
  const frame = yield* References.CurrentStackFrame
  assert.equal(frame.name,'existing')
  assert.equal(frame.stack(),'layer:9')
  return current.spanId
}))
await E.runPromise(E.gen(function* () {
  const parent = yield* E.makeSpan('existing')
  const supplied = yield* E.scoped(L.build(L.parentSpan(parent)))
  assert.equal(C.get(supplied,Tracer.ParentSpan),parent)
  const nested = L.withParentSpan(L.provideMerge(L.merge(inspect,inspect),owned),parent,{captureStackTrace:()=>'layer:9'})
  const before = yield* References.CurrentStackFrame
  const service = yield* E.scoped(E.gen(function* () {
    const built = yield* L.build(nested)
    const service = C.get(built,Tracer.ParentSpan)
    assert.equal(service.status._tag,'Started')
    assert.equal(service.parent.value,parent)
    assert.equal(C.get(built,id),service.spanId)
    assert.equal(yield* References.CurrentStackFrame,before)
    const copy = yield* E.provideContext(E.scoped(L.build(owned)),built)
    assert.equal(C.get(copy,Tracer.ParentSpan),service)
    assert.equal(ends,'')
    return service
  }))
  assert.equal(service.status._tag,'Ended')
  const broken = L.effect(id,E.andThen(E.currentSpan,E.fail(7)))
  const failed = yield* E.exit(E.scoped(L.build(L.provide(broken,owned))))
  assert.equal(failed.cause.reasons[0].error,7)
  yield* E.exit(E.scoped(E.andThen(L.build(owned),E.interrupt)))
  assert.equal(parent.status._tag,'Started')
  parent.end(parent.status.startTime+1n,Exit.void)
}))
assert.equal(ends,'173')
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/layer_dispatch.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['unified_dispatch','contextual_spans']) assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
assert.deepEqual(run.stdout.split('\n').filter(line => /^\d+$/.test(line)),[trace,ends])
console.log('PASS unified layer dispatch and parent span lifetimes',trace,ends)
