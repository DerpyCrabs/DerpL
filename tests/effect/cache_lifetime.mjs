import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Cache, Cause, Deferred, Effect:E, Exit, Fiber, MutableHashMap, Option, Request,
  RequestResolver:R, ScopedCache:C } = await import(req.resolve('effect'))
const expected = []
const record = (...row) => expected.push(['lifetime',...row].join('/'))
const denied = Cause.fail(17)
const interrupted = Cause.interrupt(31)
const mixed = Cause.combine(denied,interrupted)
const defect = Cause.die(23)
const causes = [undefined,denied,mixed,defect,interrupted,denied,denied]
const read = Request.tagged('Read')
const checkFailure = (effect,cause) => E.map(E.exit(effect),exit => {
  assert(Exit.isFailure(exit))
  assert.deepEqual(exit.cause.reasons,cause.reasons)
})
const observe = batched => E.gen(function* () {
  let calls = 0
  let policies = 0
  const options = { capacity:3, timeToLive:(exit,request) => {
    policies++
    assert(!Cause.hasInterrupts(exit.cause))
    return request.id === 2 ? 0 : request.id === 3 ? 2 : 60000
  } }
  const lookup = () => E.failCause(causes[++calls])
  const cache = yield* (batched ? R.asCache(R.fromEffect(lookup),options) : Cache.makeWith(lookup,options))
  const first = read({id:1})
  const next = read({id:2})
  yield* checkFailure(Cache.get(cache,first),denied)
  const prior = Option.getOrThrow(MutableHashMap.get(cache.map,first))
  assert(Number.isFinite(prior.expiresAt))
  yield* checkFailure(Cache.refresh(cache,first),mixed)
  assert.equal(Option.getOrThrow(MutableHashMap.get(cache.map,first)),prior)
  yield* checkFailure(Cache.getOption(cache,first),denied)
  yield* checkFailure(Cache.refresh(cache,first),defect)
  yield* checkFailure(Cache.get(cache,first),defect)
  assert(Option.isNone(yield* Cache.getSuccess(cache,first)))
  assert.equal(yield* Cache.invalidateWhen(cache,first,() => true),false)
  yield* checkFailure(Cache.get(cache,next),interrupted)
  assert.equal(yield* Cache.has(cache,next),false)
  yield* checkFailure(Cache.get(cache,next),denied)
  assert(Option.isNone(yield* Cache.getOption(cache,next)))
  const finite = read({id:3})
  yield* checkFailure(Cache.get(cache,finite),denied)
  yield* E.sleep(10)
  const before = yield* Cache.size(cache)
  assert.equal(yield* Cache.has(cache,finite),false)
  record(calls,policies,before,yield* Cache.size(cache))
})

await E.runPromise(E.gen(function* () {
  yield* observe(false)
  yield* observe(true)
  let finished = 0
  let cancelled = 0
  let policies = 0
  let starts
  let gate
  let context
  yield* E.scoped(E.gen(function* () {
    const cache = yield* C.makeWith({
      capacity:3,
      timeToLive:(exit,k) => { policies++; return k > 1 ? 0 : 60000 },
      lookup:k => E.gen(function* () {
        const id = context
        yield* E.addFinalizer(status => E.gen(function* () {
          if (Exit.hasInterrupts(status)) { cancelled += id; return }
          if (k > 1) {
            if (++starts === 2) yield* Deferred.succeed(gate,undefined)
            yield* Deferred.await(gate)
          }
          finished += id
        }))
        if (k < 3) return yield* E.failCause(causes[id])
        return id
      })
    })
    context = 1
    yield* checkFailure(C.get(cache,1),denied)
    const prior = Option.getOrThrow(MutableHashMap.get(cache.state.map,1))
    assert(Number.isFinite(prior.expiresAt))
    assert.equal(prior.awaiters,0)
    context = 2
    yield* checkFailure(C.refresh(cache,1),mixed)
    assert.equal(Option.getOrThrow(MutableHashMap.get(cache.state.map,1)),prior)
    yield* checkFailure(C.getOption(cache,1),denied)
    assert.equal(cancelled,2)
    assert.equal(finished,0)
    context = 4
    yield* checkFailure(C.get(cache,2),interrupted)
    assert.equal(yield* C.has(cache,2),false)
    for (const snapshot of [C.keys,C.entries]) {
      starts = 0
      gate = yield* Deferred.make()
      context = 5
      yield* checkFailure(C.get(cache,2),denied)
      context = 6
      assert.equal(yield* C.get(cache,3),6)
      assert.equal(yield* C.size(cache),3)
      assert.deepEqual(yield* snapshot(cache),snapshot === C.keys ? [1] : [])
      assert.equal(starts,2)
      record(yield* C.size(cache),cancelled,finished,policies)
    }
  }))
  assert.equal(finished,23)

  const entered = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const completed = yield* Deferred.make()
  let active = 0
  const resolver = R.fromEffect(entry => E.gen(function* () {
    active++
    const id = entry.request.id
    if (id === 7) {
      yield* Deferred.succeed(entered,undefined)
      yield* Deferred.await(resume)
      yield* Deferred.succeed(completed,id)
    }
    active--
    return id
  }))
  const caller = yield* E.forkChild(E.request(read({id:7}),resolver),{ startImmediately:true })
  yield* Deferred.await(entered)
  yield* Fiber.interrupt(caller)
  assert.equal(active,1)
  yield* Deferred.succeed(resume,undefined)
  const result = yield* Deferred.await(completed)
  assert.equal(yield* E.request(read({id:9}),resolver),9)
  record(result,active)
}).pipe(E.timeout(5000)))

const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/cache_lifetime.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/3 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('lifetime/')),expected)
console.log('PASS cache and resolver lifetimes',expected.join(' '))
