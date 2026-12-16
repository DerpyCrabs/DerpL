import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Fiber, Deferred }=await import(req.resolve('effect'))
const expected=await E.runPromise(E.gen(function*(){
  let calls=0
  const [get,clear]=yield* E.cachedInvalidateWithTTL(E.suspend(()=>{
    switch(++calls) {
      case 1:return E.fail(1)
      case 2:return E.die(2)
      case 3:return E.interrupt
      default:return E.succeed(calls)
    }
  }),exit=>exit._tag==='Failure' && exit.cause.reasons.some(r=>r._tag==='Die')?0:'Infinity')
  let trace=''
  for(let i=0;i<6;i++) {
    if(i===2) yield* clear
    const exit=yield* E.exit(get)
    trace+=exit._tag==='Success'?exit.value:{Fail:7,Die:8,Interrupt:9}[exit.cause.reasons[0]._tag]
  }
  const gate=yield* Deferred.make()
  const started=yield* Deferred.make()
  let generation=0
  const [load,invalidate]=yield* E.cachedInvalidateWithTTL(E.gen(function*(){
    const n=++generation
    if(n===1){yield* Deferred.succeed(started,undefined);yield* Deferred.await(gate)}
    return n
  }),'Infinity')
  const original=yield* E.forkChild(load)
  yield* Deferred.await(started)
  yield* invalidate
  assert.equal(yield* load,2)
  yield* Deferred.succeed(gate,undefined)
  assert.equal(yield* Fiber.join(original),1)
  assert.equal(yield* load,2)
  assert.equal(generation,2)
  let abandoned=false,attempt=0
  const busy=yield* Deferred.make()
  const again=yield* E.cachedWithTTL(E.suspend(()=>{
    if(++attempt===1)return E.onInterrupt(E.andThen(Deferred.succeed(busy,undefined),E.never),()=>E.sync(()=>{abandoned=true}))
    return E.succeed(attempt)
  }),10)
  const waiting=yield* E.forkChild(again)
  yield* Deferred.await(busy)
  yield* Fiber.interrupt(waiting)
  assert.ok(abandoned)
  assert.equal(yield* again,2)
  yield* E.sleep(20)
  assert.equal(yield* again,3)
  const once=yield* E.cached(E.sync(()=>++attempt))
  assert.equal(yield* once,4)
  assert.equal(yield* once,4)
  return trace
}).pipe(E.timeout('4 seconds')))
const args=process.argv.includes('--miri')?['miri','--test','tests/pass/cached_effect.derp']:['test','tests/pass/cached_effect.derp','--sanitize']
const output=execFileSync(process.env.DERP||'bin/derp',args,{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.ok(output.split('\n').includes(expected),output)
for(const name of ['exits','detach','abandon','pinned']) assert.ok(output.includes('PASS cached_effect_'+name))
console.log('PASS TTL, failures, detachment, abandonment and replacement',expected)
