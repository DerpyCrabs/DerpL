import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E,ExecutionPlan:P,Context:C,Layer:L,References,Tracer,RcMap:M,MutableHashMap:Table,
  Fiber,Deferred,Scope,Exit } = await import(req.resolve('effect'))
const ts = req('typescript')
const program = ts.createProgram([resolve(root,'tests/effect/fixtures/schedule_contracts.ts')], {
  strict:true,noEmit:true,skipLibCheck:true,target:ts.ScriptTarget.ESNext,
  module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,
  paths:{effect:[req.resolve('effect').replace(/\.js$/,'.d.ts')]}
})
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const key = C.Service('plan/key'), local = C.Service('plan/local'), remote = C.Service('plan/remote')
const plan = P.merge(P.make({provide:C.add(C.make(key,1),local,true)}),
  P.make({provide:C.add(C.make(key,2),remote,true)}))
let steps = 'steps '
const value = await E.runPromise(E.withExecutionPlan(E.gen(function* () {
  const branch = yield* key
  const left = yield* E.serviceOption(local), right = yield* E.serviceOption(remote)
  assert.deepEqual([left._tag,right._tag],branch === 1 ? ['Some','None'] : ['None','Some'])
  steps += branch + (left._tag === 'Some' ? 'L' : 'R')
  return branch === 1 ? yield* E.fail(7) : 42
}),plan))
assert.equal(value,42)

let serial = 0, entries = 'entries '
await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({idleTimeToLive:'60 seconds',lookup:() => E.sync(() => ++serial)})
  const entry = () => Table.get(map.state.map,1).value
  assert.equal(map.state._tag,'Open')
  entries += yield* E.scoped(M.get(map,1))
  const old = entry(), at = old.expiresAt
  old.expiresAt += 10
  assert.equal(entry().expiresAt,at+10)
  yield* Fiber.interrupt(old.fiber)
  assert.equal(old.fiber,undefined)
  assert.equal(old.expiresAt,at+10)
  entries += old.refCount
  yield* E.scoped(E.gen(function* () {
    const n = yield* M.getOption(map,1)
    entries += old.refCount
    old.expiresAt = 1
    assert.ok(yield* M.has(map,1))
    Table.remove(map.state.map,1)
    assert.equal(yield* M.has(map,1),false)
    entries += yield* E.scoped(M.get(map,1))
    assert.notEqual(entry(),old)
    entries += n.value
  }))
  assert.equal(yield* Deferred.await(old.deferred),1)
  assert.ok(entry().fiber)
  yield* E.scoped(E.gen(function* () {
    const n = yield* M.get(map,1)
    map.state = { _tag:'Open',map:Table.empty() }
    assert.equal(yield* M.has(map,1),false)
    entries += yield* E.scoped(M.get(map,1))
    entries += n
  }))
  yield* Scope.close(map.scope,Exit.void)
  assert.equal(map.state._tag,'Closed')
  assert.equal(yield* M.has(map,1),false)
  entries += 'C'
})))

let frames = 'frames '
await E.runPromise(E.scoped(E.gen(function* () {
  const before = yield* References.CurrentStackFrame
  const outer = yield* E.makeSpanScoped('outer'), child = yield* E.makeSpanScoped('child')
  const result = C.Service('frames/read')
  const read = L.effect(result,E.gen(function* () {
    const frame = yield* References.CurrentStackFrame
    if (frame === before) return 0
    assert.equal(frame.name,'child')
    assert.equal(frame.stack(),undefined)
    if (frame.parent === before) return 1
    assert.equal(frame.parent.name,'outer')
    assert.equal(frame.parent.stack(),'file:7')
    assert.equal(frame.parent.parent,before)
    return 2
  }))
  const build = layer => E.map(E.scoped(L.build(layer)),ctx => C.get(ctx,result))
  // The host can additionally capture a source line at the wrapper call.
  const source = L.effect(result,E.map(References.CurrentStackFrame,f => f.stack()))
  const automatic = yield* build(L.withParentSpan(source,child))
  if (Error.stackTraceLimit !== 0) assert.match(automatic,/resource_updates\.mjs:\d+/)
  const wrapped = L.withSpan(L.merge(read,read),'child',{captureStackTrace:false})
  frames += 2 * (yield* build(L.withParentSpan(wrapped,outer,{captureStackTrace:()=>'file:7'})))
  frames += yield* build(L.withParentSpan(read,child,{captureStackTrace:false}))
  frames += yield* build(L.provide(read,L.parentSpan(outer)))
  const external = Tracer.externalSpan({traceId:'abc',spanId:'def',sampled:true})
  frames += yield* build(L.withParentSpan(read,external,{captureStackTrace:()=>'file:7'}))
  assert.equal(yield* References.CurrentStackFrame,before)
  assert.equal(outer.status._tag,'Started')
})))

const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/resource_updates.derp'],
  {cwd:root,encoding:'utf8'})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['plan_declarations','update_generation','named_layer_frames']) {
  assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
}
assert.deepEqual(run.stdout.split('\n').filter(line => /^(steps|entries|frames) /.test(line)),[steps,entries,frames])
console.log('PASS execution plan declarations, retained entry updates and named layer frames',steps,entries,frames)
