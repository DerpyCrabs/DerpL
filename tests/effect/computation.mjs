import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Context, Result, Option, Exit } = await import(req.resolve('effect'))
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
const run = E.runSync
const input = Context.Service('delta')
const at = (task, delta) => run(E.provideService(task, input, delta))
const reader = (n = 0) => E.map(input, delta => ++n + delta)
const selected = E.filterMapOrFail(E.andThen(E.void, reader()),
  n => n === 4 ? Result.fail(n) : Result.succeed(2 * n), n => -n)
const filtered = E.filterOrElse(reader(), n => n % 2 === 0, n => reader(n))
const flattened = E.flatten(E.sync(() => reader(8)))
const sequence = []
for (const n of [2,2,4]) {
  sequence.push(at(E.match(selected,{onSuccess:x=>x,onFailure:x=>x}),n), at(filtered,n), at(flattened,n))
}
for (const label of ['abc','abcd']) {
  let index = 0, seen = 0
  const watched = E.tap(E.suspend(() => ++index === 2 ? E.die(2) : E.succeed(label)),
    s => { seen++; return s.length === 4 ? E.fail(17) : E.succeed('paid') })
  assert.equal(run(E.match(watched,{onSuccess:x=>x,onFailure:x=>x})),label.length === 4 ? 17 : label)
  assert.equal(E.runSyncExit(watched).cause.reasons[0].defect,2)
  assert.equal(seen,1)
}
assert.equal(run(E.flip(E.tap(E.fail(9),E.fail(17)))),9)
assert.equal(run(E.tap(E.succeed(12),E.succeed('paid'))),12)
assert.deepEqual(run(E.asSome(E.fromResult(Result.succeed(3)))),run(E.succeedSome(3)))
assert.deepEqual(run(E.succeedNone),Option.none())
assert.equal(run(E.asVoid(E.succeed('paid'))),undefined)
for (const value of [null,undefined]) assert.equal(run(E.flip(E.fromNullishOr(value)))._tag,'NoSuchElementError')
assert.equal(run(E.fromNullishOr(0)),0)
for (const fail of [true,false]) {
  let opens = 0
  function* loop() {
    opens++
    let n = 0
    while (n < 12) n = yield* (fail && n === 4 ? E.fail(8) : E.succeed(n+1))
    return n
  }
  const lazy = E.gen(loop), eager = E.fnUntracedEager(loop)()
  assert(Exit.isExit(eager) && !Exit.isExit(lazy) && opens === 1)
  for (const task of [lazy,eager,lazy,eager]) assert.equal(run(fail ? E.flip(task) : task),fail ? 8 : 12)
  assert.equal(opens,3)
}
const args=process.argv.includes('--miri')?['miri','--test','tests/pass/computation.derp']:['test','tests/pass/computation.derp','--sanitize']
const result=execFileSync(process.env.DERP||'bin/derp',args,{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.ok(result.split('\n').includes(expected),result)
assert.ok(result.split('\n').includes(sequence.join(',')+','),result)
for(const name of ['chain','owners','head','capture','eager','record','sequence','tap','values','iteration'])assert.ok(result.includes('PASS computation_'+name))
console.log('PASS lazy binding, replay, scoped services, head, captured failures and tagged reasons',expected)
