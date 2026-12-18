import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E,Schedule:S,Duration:D,Exit,Clock,Context,ExecutionPlan:P,Cause } = await import(req.resolve('effect'))
const run = E.runPromise
let order = ''
const action = E.map(S.CurrentMetadata,m=>{
  order+='1'
  if (m.attempt>0) {
    assert.equal(m.input,10)
    assert.equal(m.output,10)
    return 20
  }
  return 10
})
assert.equal(await run(E.repeat(action,{
  schedule:S.spaced(7),times:1,
  while:()=>E.sync(()=>{order+='2';return true}),
  until:()=>E.sync(()=>{order+='3';return false})
})),20)
assert.equal(order,'123123')
assert.equal(await run(E.repeat(E.succeed(12),{while:()=>false,until:()=>E.fail(88)})),12)
assert.equal(await run(E.repeat(E.succeed(19),{schedule:S.recurs(0),while:()=>E.fail(13)})),19)
const failed=await E.runPromiseExit(E.repeat(E.succeed(11),{times:0,while:()=>true,until:()=>E.fail(73)}))
assert.equal(failed.cause.reasons[0].error,73)
let calls=0
const retried = E.retry(E.flatMap(S.CurrentMetadata,p=>{
  if (calls>0) assert.deepEqual([p.input,p.output],[calls,calls])
  return E.fail(++calls)
}),{while:()=>true,until:x=>x===3})
assert.equal(await run(E.catch(retried,e=>E.succeed(e+100))),103)
assert.equal(calls,3)
function read(schedule,times,convert = d=>D.toMillis(d)){
  const step = E.runSync(S.toStep(schedule))
  return times.map(t=>{
    const v=E.runSyncExit(step(t,0))
    return Exit.isSuccess(v) ? [convert(v.value[0]),convert(v.value[1])] : ['done',convert(v.cause.reasons[0].error.value)]
  })
}
const ns = d=>Number(D.toNanosUnsafe(d))
assert.deepEqual(read(S.upTo(S.exponential(D.nanos(3n),1.5),{times:5}),[0,0,0,0,0,0],ns),
  [[3,3],[5,5],[7,7],[10,10],[15,15],['done',23]])
assert.deepEqual(read(S.duration(8),[50,58]),[[8,8],['done',0]])
assert.deepEqual(read(S.during(10),[50,60,64]),[[0,0],[10,0],['done',14]])
const times = [1000,1010,1030,1061,1062,1070,1081,1095]
const policies = [
  S.fixed(10), S.windowed(10), S.fixed(0), S.windowed(0), S.fixed(2.25), S.windowed(2.25),
  S.spaced(D.nanos(19n)), S.forever, S.recurs(2), S.duration(4), S.during(30),
  S.upTo(S.fibonacci(7), {times:3}), S.upTo(S.exponential(D.nanos(3n),1.5), {times:5}),
  S.concat(S.duration(4),S.recurs(2)), S.min([S.duration(4),S.recurs(2)]), S.max([S.duration(4),S.recurs(2)])
]
const value = x => typeof x === 'number' ? x : ns(x)
const expected = policies.map(policy => {
  const step = E.runSync(S.toStep(policy))
  return 'pull ' + times.map(t => {
    const exit = E.runSyncExit(step(t,1))
    if (Exit.isSuccess(exit)) return value(exit.value[0]) + '/' + ns(exit.value[1]) + ','
    const done = exit.cause.reasons[0].error
    assert(Cause.isDone(done))
    return '!' + value(done.value) + ','
  }).join('')
})
let index = 0, line = 'plan '
const clock = {
  currentTimeMillisUnsafe: () => times[Math.min(index,7)],
  monotonicTimeNanosUnsafe: () => 17n + BigInt(Math.min(index,7)) * 13n,
  sleep: () => E.void
}
const plan = P.make({provide:Context.empty(),schedule:S.fixed(10),attempts:9})
const operation = E.gen(function* () {
  const step = yield* S.CurrentMetadata
  if (step.attempt) {
    line += step.elapsed * 1e6 + '/' + ns(step.duration) + ','
    index++
  }
  return step.attempt < 8 ? yield* E.fail(7) : 42
})
assert.equal(await run(E.provideService(E.withExecutionPlan(operation,plan),Clock.Clock,clock)),42)
expected.push(line)
const path = 'tests/pass/schedule_options.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp',args,{
  encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))
})
for (const name of ['schedule_option_order','schedule_terminal_delays','schedule_cadence','plan_wall_intervals'])
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
assert.deepEqual(output.split('\n').filter(line => /^(pull|plan) /.test(line)),expected)
console.log('PASS schedule options,',policies.length * times.length,'pulls and wall-clock plan')
