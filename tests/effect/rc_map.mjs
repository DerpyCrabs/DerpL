import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, RcMap:R, Option:O, Exit, Cause, RcRef, Deferred, Fiber } = await import(req.resolve('effect'))
const trace = []
let calls=0, released=0, attempts=0
await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* R.make({capacity:2,idleTimeToLive:k=>k===1 ? 0 : Infinity,
    lookup:()=>E.acquireRelease(E.sync(()=>++calls),id=>E.sync(()=>{released+=id}))})
  assert.equal(O.isNone(yield* R.getOption(map,1)),true)
  yield* E.scoped(R.get(map,2))
  yield* E.scoped(E.gen(function* () {
    const prior=yield* R.get(map,1)
    trace.push(prior,O.getOrThrow(yield* R.getOption(map,1)))
    assert.deepEqual(yield* E.exit(R.get(map,3)),
      Exit.fail(new Cause.ExceededCapacityError('RcMap attempted to exceed capacity of 2')))
    assert.ok(yield* R.has(map,2))
    yield* R.invalidate(map,1)
    trace.push(yield* E.scoped(R.get(map,1)),prior)
  }))
  assert.ok(!(yield* R.has(map,1)))
  yield* E.scoped(E.gen(function* () {
    const prior=yield* R.get(map,2)
    trace.push(prior)
    yield* R.invalidate(map,2)
    yield* E.scoped(R.get(map,2))
    assert.equal(O.getOrThrow(yield* R.getOption(map,2)),4)
    trace.push(prior)
  }))
  trace.push(yield* R.get(map,2))
  assert.deepEqual(Array.from(yield* R.keys(map)),[2])
  const fail=yield* R.make({idleTimeToLive:Infinity,lookup:()=>E.suspend(()=>{
    attempts++
    return attempts===1 ? E.fail(7) : attempts===2 ? E.interrupt : E.succeed(2)
  })})
  for (let i=0;i<2;i++) assert.ok(Exit.isFailure(yield* E.exit(E.scoped(R.get(fail,2)))))
  assert.equal(attempts,1)
  yield* R.invalidate(fail,2)
  assert.ok(Exit.isFailure(yield* E.exit(E.scoped(R.get(fail,2)))))
  assert.ok(!(yield* R.has(fail,2)))
  assert.equal(yield* R.get(fail,2),2)
})))
assert.equal(released,10)
assert.equal(attempts,3)
await E.runPromise(E.scoped(E.gen(function* () {
  const started=yield* Deferred.make(), ready=yield* Deferred.make()
  let count=0
  const ref=yield* RcRef.make({idleTimeToLive:Infinity,acquire:E.gen(function* () {
    const n=++count
    yield* Deferred.succeed(started,undefined)
    yield* Deferred.await(ready)
    return n
  })})
  const first=yield* E.forkChild(E.scoped(RcRef.get(ref)))
  yield* Deferred.await(started)
  yield* RcRef.invalidate(ref)
  const sibling=yield* E.forkChild(E.scoped(RcRef.get(ref)),{startImmediately:true})
  yield* Fiber.interrupt(sibling)
  yield* Deferred.succeed(ready,undefined)
  assert.equal(yield* Fiber.join(first),1)
  assert.equal(yield* RcRef.get(ref),1)
  yield* RcRef.invalidate(ref)
  assert.equal(yield* RcRef.get(ref),2)
  const timed=yield* R.make({lookup:E.succeed,idleTimeToLive:100})
  yield* E.scoped(R.get(timed,5))
  yield* R.touch(timed,5)
  assert.ok(yield* R.has(timed,5))
})).pipe(E.timeout('5 seconds')))
const out=execFileSync(process.env.DERP||'bin/derp',process.argv.includes('--miri')?
  ['miri','--test','tests/pass/rc_map.derp']:['test','tests/pass/rc_map.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(out,/^PASS rc_idle$/m)
assert.equal(out.split('\n').find(line=>/^\d+$/.test(line)),trace.join(''))
console.log('PASS reference-counted acquisition, idle expiry, invalidation and capacity',trace.join(''))
