import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Cause, Exit, Context, Result } = await import(req.resolve('effect'))
const run = E.runSync
let count = 0, n = 2
const trace = []
const chain = x => E.flatMapEager(E.mapEager(x,y=>{ count++; return y+2 }),y=>{ count++; return E.succeed(y*2) })
const ready = chain(E.succeed(3))
trace.push(count)
assert(Exit.isExit(ready) && run(ready)===10 && run(ready)===10)
trace.push(count)
const pending = chain(E.sync(()=>++n))
trace.push(count)
assert(!Exit.isExit(pending) && run(pending)===10)
trace.push(count)
assert.equal(run(pending),12)
trace.push(count)
const both = { onSuccess: n=>n+10, onFailure: n=>n+20 }
const bad = E.fail(2)
assert.equal(run(E.catchEager(E.mapBothEager(E.mapErrorEager(bad,n=>n+1),both),E.succeed)),23)
assert.equal(run(E.matchEager(bad,both)),22)
const mixed = E.failCause(Cause.combine(Cause.fail(2),Cause.die(9)))
const result = E.catchEager(mixed,E.succeed)
assert(Exit.isFailure(result) && result.cause.reasons.every(Cause.isDieReason))
assert.equal(run(E.matchCauseEager(mixed,{onSuccess:()=>0,onFailure:c=>c.reasons.length})),2)
const named = E.matchCauseEffectEager(mixed,{onSuccess:E.succeed,onFailure:c=>E.fail(c.reasons.find(Cause.isDieReason).defect)})
assert.equal(run(E.flip(named)),9)
const rate = Context.Service('Rate')
const at = (task, n) => run(E.provideService(task, rate, n))
let built = 0
function multiply(base) {
  built++
  let calls = 0
  return E.flatMap(rate, n => {
    calls++
    return n === 0 ? E.fail('rate') : E.succeed(base * n + calls)
  })
}
const selected = E.flatMapEager(E.succeed(3),multiply)
let base = 2
const deferred = E.flatMapEager(E.sync(() => ++base),multiply)
assert(!Exit.isExit(selected) && !Exit.isExit(deferred))
const executions = [built]
for (const n of [2,0,4]) {
  for (const task of [selected,deferred]) executions.push(at(E.match(task,bothIdentity()),n))
}
function bothIdentity() { return { onSuccess:x => x, onFailure:x => x } }
E.flatMapEager(E.succeed(42),multiply)
assert.equal(run(E.flip(E.flatMapEager(E.fail(9),multiply))),9)
executions.push(built)

const alternating = () => {
  let first = true
  return E.suspend(() => {
    if (!first) return E.fail(7)
    first = false
    return E.succeed(4)
  })
}
const caught = E.catchEager(E.fail(7),multiply)
const retry = E.catchEager(alternating(),multiply)
const branches = { onSuccess:E.succeed, onFailure:c=>multiply(c.reasons[0].error) }
const branch = E.matchCauseEffectEager(alternating(),branches)
const done = E.matchCauseEffectEager(E.succeed(4),branches)
assert(Exit.isExit(done) && !Exit.isExit(branch) && !Exit.isExit(caught))
assert.equal(run(E.catchEager(E.succeed(4),multiply)),at(retry,3))
assert.deepEqual([at(branch,3),at(branch,3)],[4,22])
assert.deepEqual([at(caught,3),at(retry,3),at(caught,3),at(retry,3)],[22,22,23,22])
const fresh = E.flatMapEager(E.succeed(1), () => E.sync(() => ({ label:'owned' })))
assert.notEqual(run(fresh),run(fresh))
assert(Exit.isExit(E.exit(E.fail(9))))
const missing = E.exit(E.filterMapOrFail(E.succeed(3), () => Result.fail('rejected')))
assert(!Exit.isExit(missing))
assert.equal(run(missing).cause.reasons[0].error._tag,'NoSuchElementError')

const invalid = spawnSync(process.env.DERP||'bin/derp',['check','tests/fail/eager_services.derp'],{encoding:'utf8'})
assert.notEqual(invalid.status,0)
assert.equal((invalid.stdout+invalid.stderr).match(/DL4001.*missing required effect interface .Rate./g)?.length,3)
const path='tests/pass/eager.derp'
const args=process.argv.includes('--miri')?['miri','--test',path]:['test',path,'--sanitize']
const test=spawnSync(process.env.DERP||'bin/derp',args,{encoding:'utf8'})
process.stdout.write(test.stdout)
process.stderr.write(test.stderr)
assert.equal(test.status,0)
assert(test.stdout.split('\n').includes(trace.join(',')+','))
assert(test.stdout.split('\n').includes(executions.join(',')))
assert.match(test.stdout,/7 passed, 0 failed/)
