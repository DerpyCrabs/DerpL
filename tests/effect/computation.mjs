import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Context } = await import(req.resolve('effect'))
const rate=Context.Service('rate')
const expected=await E.runPromise(E.gen(function*(){
  let count=0, bills=0, quotes=0
  const settle=E.fnUntraced(function*(item) {
    bills++
    return yield* E.succeed(item.n+item.note.length)
  })
  const calc=E.suspend(()=>E.gen(function*(){
    const price=yield* rate
    return yield* E.sync(()=>++count+price)
  })).pipe(E.bindTo('n'),E.bind('note',({n})=>{
    quotes++
    return n===4?E.fail(17):E.succeed('paid')
  }),E.flatMap(settle))
  const work=E.replicate(calc,3)
  assert.deepEqual(E.replicate(calc,0),[])
  assert.equal(count,0)
  const trace=[]
  for(const [index,entry] of [...work,calc].entries()) {
    const exit=yield* E.exit(entry.pipe(E.provideService(rate,index===3?12:2)))
    trace.push(exit._tag==='Success'?exit.value:'F'+exit.cause.reasons[0].error)
  }
  assert.deepEqual([count,bills,quotes],[4,3,4])
  assert.equal(yield* E.head(E.succeed(['left','right'])),'left')
  assert.equal((yield* E.flip(E.head(E.succeed([]))))._tag,'NoSuchElementError')
  const steps=[E.die(9),E.interrupt,E.fail({_tag:'Server',reason:5}),E.fail({_tag:'Other'})]
  const exits=yield* E.all(steps.map(step=>E.exit(E.unwrapReason(step,'Server'))))
  assert.deepEqual(exits.map(exit=>exit.cause.reasons[0]._tag),['Die','Interrupt','Fail','Fail'])
  assert.deepEqual(exits.slice(2).map(exit=>exit.cause.reasons[0].error),[5,{_tag:'Other'}])
  let began=0, sync=0
  const eager=E.fnUntracedEager(function*(){
    const n=yield* E.succeed(++began)
    const amount=yield* rate
    return n+amount+3
  })()
  const ready=E.fnUntracedEager(function*(){return yield* E.succeed(++sync)})()
  assert.deepEqual([began,sync],[1,1])
  assert.equal(yield* E.provideService(eager,rate,5),9)
  assert.equal(began,1)
  assert.equal(yield* E.provideService(eager,rate,5),10)
  assert.equal(began,2)
  assert.equal(yield* ready,1)
  assert.equal(yield* ready,1)
  assert.equal(sync,1)
  const record=yield* E.Do.pipe(E.let('unit',()=>undefined),E.bind('empty',()=>E.void))
  assert.deepEqual(record,{unit:undefined,empty:undefined})
  return trace.join(',')
}))
const args=process.argv.includes('--miri')?['miri','--test','tests/pass/computation.derp']:['test','tests/pass/computation.derp','--sanitize']
const result=execFileSync(process.env.DERP||'bin/derp',args,{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.ok(result.split('\n').includes(expected),result)
for(const name of ['chain','owners','head','capture','eager','record'])assert.ok(result.includes('PASS computation_'+name))
console.log('PASS lazy binding, replay, scoped services, head, captured failures and tagged reasons',expected)
