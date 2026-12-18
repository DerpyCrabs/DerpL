import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Layer:L, Context:C, Scope, Exit, Cause, Unify, Tracer, References,
  RcMap:M, Duration, MutableHashMap:Table, Deferred:D } = await import(req.resolve('effect'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../resource-protocols.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Layer as L, Unify } from "effect"
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  interface Wrapped extends L.Layer<"count"|"other",7,"seed"> { readonly wrapped: true }
  type B = L.Layer<"count",9,"other">
  type Choice = Unify.Unify<Wrapped | B | 4 | null>
  type Layers = Extract<Choice,L.Any>
  type Exports = Check<Same<L.Success<Layers>,"count"|"other">>
  type Inputs = Check<Same<L.Services<Layers>,"seed"|"other">>
  type Errors = Check<Same<L.Error<Layers>,7|9>>
  type Rest = Check<Same<Exclude<Choice,L.Any>,4|null>>
  type Default = Check<Same<keyof L.LayerUnifyIgnore,never>>
  type Ignore = B & { [Unify.ignoreSymbol]?: { Layer:true }, readonly marker:true }
  type Unchanged = Check<Same<Unify.Unify<Ignore>,Ignore>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

let retired = ''
const close = id => status => E.sync(() => {
  retired += id + status.cause.reasons.map(r => r.error ?? r.fiberId).join('')
})
for (const n of [8,7]) {
  const failed = await E.runPromiseExit(E.gen(function* () {
    const ready = yield* D.make()
    const live = L.effectDiscard(E.gen(function* () {
      yield* E.addFinalizer(close('1'))
      yield* E.addFinalizer(close('2'))
    }))
    const late = L.effectDiscard(E.uninterruptible(E.gen(function* () {
      yield* D.succeed(ready,undefined)
      yield* E.sleep('30 millis')
      return yield* E.fail(n)
    })))
    const fast = L.effectDiscard(E.andThen(D.await(ready),E.fail(7)))
    return yield* E.provide(E.void,[live,late,fast,live])
  }))
  assert.deepEqual(failed.cause.reasons.map(r => r.error),n === 7 ? [7] : [7,8])
}
const raw = Cause.fromReasons([Cause.makeFailReason(6),Cause.makeFailReason(6),Cause.makeInterruptReason(9)])
await E.runPromiseExit(E.provide(E.failCause(raw),L.effectDiscard(E.addFinalizer(close('3')))))

const [seed,other,count] = ['seed','other','count'].map(k => C.Service(k))
const settings = (a,b) => C.add(C.make(seed,a),other,b)
const first = L.effectContext(E.flatMap(seed,n => n > 0 ? E.succeed(C.add(C.make(count,n),other,8)) : E.fail(7)))
const second = L.effect(count,E.flatMap(other,n => n > 0 ? E.succeed(n) : E.fail(9)))
const consume = L.effect(count,E.gen(function* () { return (yield* count)*10 + (yield* other) }))
const choices = await E.runPromise(E.scoped(E.gen(function* () {
  let trace = ''
  for (const recipe of [first,second]) {
    const layer = Unify.unify(recipe)
    assert.equal(layer,recipe)
    const memo = yield* L.makeMemoMap
    const scope = yield* Scope.make()
    const result = yield* E.provideContext(L.buildWithMemoMap(L.provide(consume,layer),memo,scope),settings(3,5))
    trace += C.get(result,count)
    yield* E.provideContext(L.buildWithMemoMap(layer,memo,scope),settings(0,0))
    yield* Scope.close(scope,Exit.void)
    const bad = yield* E.exit(E.provideContext(L.build(layer),settings(0,0)))
    trace += bad.cause.reasons[0].error
  }
  const ignored = L.succeed(count,false)
  return trace + Number(Unify.unify(ignored) === ignored) + Unify.unify(4) + Number(Unify.unify(null))
})))

let serial = 0, policies = 0
const generations = await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({idleTimeToLive:() => { policies++; return '60 seconds' },
    lookup:key => key === 2 ? E.fail(7) : E.sync(() => ++serial)})
  const entry = key => Table.get(map.state.map,key).value
  let trace = ''
  yield* E.scoped(E.gen(function* () {
    trace += yield* M.get(map,1)
    assert.equal(entry(1).refCount,1)
    assert.equal(entry(1).expiresAt,0)
    assert.equal(entry(1).fiber,undefined)
  }))
  const old = entry(1), at = old.expiresAt
  assert.ok(old.fiber && at > 0 && old.refCount === 0)
  assert.equal(Duration.toMillis(old.idleTimeToLive),60000)
  yield* E.sleep('3 millis')
  yield* M.touch(map,1)
  const touched = old.expiresAt
  assert.ok(touched > at)
  yield* E.scoped(E.gen(function* () {
    yield* M.getOption(map,1)
    assert.ok(old.fiber && old.expiresAt === touched)
    trace += old.refCount
  }))
  assert.equal(yield* D.await(old.deferred),1)
  assert.equal(old.refCount,0)
  yield* M.invalidate(map,1)
  trace += yield* M.get(map,1)
  trace += yield* D.await(old.deferred)
  yield* E.exit(M.get(map,2))
  trace += (yield* E.exit(D.await(entry(2).deferred))).cause.reasons[0].error
  return trace + policies
})))

let ended = 0
const frames = await E.runPromise(E.gen(function* () {
  const before = yield* References.CurrentStackFrame
  const inspect = L.effect(count,E.gen(function* () {
    const parent = yield* Tracer.ParentSpan
    const frame = yield* References.CurrentStackFrame
    if (parent._tag === 'ExternalSpan') { assert.equal(frame,before); return 2 }
    assert.equal(frame.name,'scope')
    assert.equal(frame.stack(),'layer:4')
    return 1
  }))
  const wrapped = L.withSpan(L.merge(inspect,inspect),'scope',{kind:'client',sampled:true,
    captureStackTrace:()=>'layer:4',onEnd:(span,status) => E.sync(() => {
      assert.equal(span.status._tag,'Started')
      assert.ok(span.sampled && Exit.isSuccess(status))
      ended++
    })})
  const pair = yield* E.scoped(L.build(wrapped))
  const remote = Tracer.externalSpan({ traceId:'abc',spanId:'def',sampled:true })
  const child = yield* E.scoped(L.build(L.withParentSpan(inspect,remote,{captureStackTrace:()=>'layer:4'})))
  assert.equal(yield* References.CurrentStackFrame,before)
  return '' + C.get(pair,count)*2 + C.get(child,count) + ended
}))
const expected = [retired,choices,generations,frames]
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/resource_protocols.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['provider_exit','layer_alternatives','retained_state','layer_frames']) {
  assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
}
assert.deepEqual(run.stdout.split('\n').filter(line => /^\d+$/.test(line)),expected)
console.log('PASS provider exits, mixed layer unions, retained generations and parent frames',...expected)
