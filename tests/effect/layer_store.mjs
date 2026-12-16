import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Layer:L, Context:C, LayerMap:M, LayerRef:R, Option:O, Exit, Schedule, Deferred }=await import(req.resolve('effect'))
const dep=C.Service('dep'), local=C.Service('local')
const trace=[]
let next=1, closed=0, failed=0
const acquire=()=>E.acquireRelease(E.sync(()=>next++),id=>E.sync(()=>{closed+=id}))
const shared=L.effect(dep,acquire())
const make=()=>L.provideMerge(L.effect(local,acquire()),shared)
const record={
  one:make(),two:make(),
  broken:L.effectDiscard(E.suspend(()=>{failed++;return E.fail(7)}))
}
await E.runPromise(E.scoped(E.gen(function* () {
  const map=yield* M.fromRecord(record,{preload:true,idleTimeToLive:key=>key==='broken'?0:Infinity})
  assert.equal(failed,0)
  assert.ok(O.isNone(yield* map.contextEffectOption('broken')))
  yield* E.scoped(E.gen(function* () {
    const a=yield* map.contextEffect('one')
    trace.push(C.get(a,dep),C.get(a,local))
    const b=yield* L.build(map.get('two'))
    trace.push(C.get(b,dep),C.get(b,local))
    yield* map.invalidate('one')
    trace.push(C.get(yield* map.contextEffect('one'),local))
  }))
  const ref=yield* R.make(L.effect(local,acquire()),{idleTimeToLive:Infinity})
  yield* E.scoped(E.gen(function* () {
    const before=yield* ref.contextEffect
    trace.push(C.get(before,local))
    yield* ref.refresh
    trace.push(C.get(yield* L.build(ref.get),local),C.get(before,local))
  }))
  for (let i=0;i<20;i++) assert.ok(Exit.isFailure(yield* E.exit(E.scoped(map.contextEffect('broken')))))
})))
assert.equal(failed,20)
assert.equal(closed,15)
await E.runPromise(E.scoped(E.gen(function* () {
  let calls=0
  const completed=yield* Deferred.make()
  const layer=L.effect(local,E.suspend(()=>{
    const id=calls++
    if (id===0 || id===2) return E.fail(7)
    return id===3 ? E.as(Deferred.succeed(completed,undefined),id) : E.succeed(id)
  }))
  const options={preload:true,idleTimeToLive:Infinity,invalidationSchedule:Schedule.recurs(2)}
  assert.ok(Exit.isFailure(yield* E.exit(R.make(layer,options))))
  const ref=yield* R.make(layer,options)
  yield* Deferred.await(completed)
  yield* E.yieldNow
  assert.equal(C.get(yield* ref.contextEffect,local),3)
  assert.equal(calls,4)
})).pipe(E.timeout('5 seconds')))
const out=execFileSync(process.env.DERP||'bin/derp',process.argv.includes('--miri')?
  ['miri','--test','tests/pass/layer_store.derp']:['test','tests/pass/layer_store.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(out,/^PASS layer_store$/m)
assert.equal(out.split('\n').find(line=>/^\d+$/.test(line)),trace.join(''))
console.log('PASS keyed layers, shared dependency lifetime and refreshed reference',trace.join(''))
