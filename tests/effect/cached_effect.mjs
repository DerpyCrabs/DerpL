import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
const modules=process.argv.slice(2).find(arg=>!arg.startsWith('--'))??'target/effect-reference/node_modules'
const req=createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Fiber, Deferred, Context, Scheduler, Cause, Exit }=await import(req.resolve('effect'))
const caller=Context.Service('cached/caller')
const rate=Context.Service('cached/rate')
const at=(effect,n)=>E.provideService(effect,caller,n)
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
  let generation=0,retained=0
  const [load,invalidate]=yield* E.cachedInvalidateWithTTL(E.gen(function*(){
    const n=++generation
    if(n===1){yield* Deferred.succeed(started,undefined);yield* Deferred.await(gate)}
    return n+(yield* caller)
  }),exit=>{retained+=exit.value;return 'Infinity'})
  const original=yield* E.forkChild(at(load,10))
  yield* Deferred.await(started)
  yield* invalidate
  assert.equal(yield* at(load,20),22)
  yield* Deferred.succeed(gate,undefined)
  assert.equal(yield* Fiber.join(original),11)
  assert.equal(yield* at(load,30),22)
  assert.deepEqual([generation,retained],[2,22])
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
const joined=await E.runPromise(E.gen(function*(){
  const gate=yield* Deferred.make()
  let calls=0
  const get=yield* E.cached(E.gen(function*(){
    calls++
    yield* Deferred.await(gate)
    return yield* caller
  }))
  const first=yield* E.forkChild(at(get,41),{startImmediately:true})
  const second=yield* E.forkChild(at(get,42),{startImmediately:true})
  yield* Fiber.interrupt(first)
  yield* Deferred.succeed(gate,undefined)
  return [yield* Fiber.join(second),yield* at(get,43),calls].join('/')
}).pipe(E.timeout('4 seconds')))

const priorities=[]
class LocalScheduler extends Scheduler.MixedScheduler {
  makeDispatcher() {
    const queue=super.makeDispatcher()
    const schedule=queue.scheduleTask.bind(queue)
    queue.scheduleTask=(task,priority)=>{
      priorities.push(-priority)
      if(priority===-6) throw 73
      schedule(task,priority)
    }
    return queue
  }
}
const local=new LocalScheduler()
const provider=Context.make(rate,10)
for(const ready of [E.succeed(13),E.fail(14)]) assert.equal(E.provide(ready,provider),ready)
const context=await E.runPromise(E.gen(function*(){
  const read=E.gen(function*(){
    const n=yield* caller
    const price=yield* rate
    if(n===3 || n===5) return yield* E.failCause(Cause.fromReasons([
      Cause.makeFailReason(n),n===3?Cause.makeDieReason(price):Cause.makeInterruptReason(5)
    ]))
    return n*price
  })
  const [get,clear]=yield* E.cachedInvalidateWithTTL(E.gen(function*(){
    const n=yield* caller
    assert.equal(yield* E.withFiber(f=>E.succeed(f.interruptible)),true)
    yield* E.yieldNowWith(-n)
    const result=yield* E.exit(E.provide(read,provider))
    assert.equal(yield* rate,2)
    return yield* result
  }),'Infinity')
  let trace='context '
  for(let n=1;n<10;n++){
    if([3,5,8].includes(n)) yield* clear
    const exit=yield* E.exit(E.uninterruptible(E.provideService(at(get,n),Scheduler.Scheduler,local)))
    trace+=(Exit.isSuccess(exit)?'S'+exit.value:exit.cause.reasons.map(reason=>
      Cause.isFailReason(reason)?'F'+reason.error:Cause.isDieReason(reason)?'D'+reason.defect:'I').join(''))+'/'
  }
  yield* E.yieldNowWith(1)
  return trace+priorities.join('')
}).pipe(E.provideService(rate,2),E.timeout('4 seconds')))

const output=execFileSync(process.env.DERP||'bin/derp',['miri','--test','tests/pass/cached_effect.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000})
for(const line of [expected,'joined '+joined,context]) assert.ok(output.split('\n').includes(line),line+'\n'+output)
for(const name of ['exits','detach','abandon','pinned','context','provide','join']) assert.ok(output.includes('PASS cached_effect_'+name))
assert.match(output,/7 passed, 0 failed/)
console.log('PASS cached effects',expected,joined,context)
