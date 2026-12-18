import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, ScopedCache:C, Deferred, Effect:E, Exit, Fiber, MutableHashMap, Option } = await import(req.resolve('effect'))
const lines = []
const record = (...row) => lines.push(['capacity',...row].join('/'))
const entry = (map,k) => Option.getOrThrow(MutableHashMap.get(map,k))
const fork = effect => E.forkChild(effect,{startImmediately:true})
const interrupted = effect => E.map(E.exit(effect),exit => assert(Exit.hasInterrupts(exit)))

await E.runPromise(E.gen(function* () {
  for (const mod of [Cache,C]) for (const capacity of [0,7,Infinity]) {
    let calls = 0, released = 0
    const lookup = k => E.gen(function* () {
      calls++
      if (mod === C) yield* E.addFinalizer(() => E.sync(() => { released += k }))
      if (k === 3) return yield* E.fail(33)
      return k*10
    })
    const cache = yield* E.scoped(E.gen(function* () {
      const cache = yield* mod.make({capacity,lookup,timeToLive:mod === C ? Infinity : 60000})
      assert.equal(cache.capacity,capacity)
      if (mod === C) assert.equal(cache.state._tag,'Open')
      for (let k=1; k<=7; k++) {
        const value = yield* E.exit(mod.get(cache,k))
        if (k === 3) assert.equal(Option.getOrThrow(Exit.findErrorOption(value)),33)
        else assert.equal(value.value,k*10)
      }
      if (capacity !== 0) {
        const failed = entry(mod === C ? cache.state.map : cache.map,3)
        assert.equal(failed.awaiters,0)
        assert.equal(Number.isFinite(failed.expiresAt),mod === Cache)
        assert(Exit.isFailure(failed.fiber.pollUnsafe()))
        if (mod === C) {
          assert(Deferred.isDoneUnsafe(failed.deferred))
          assert.equal(failed.scope.state._tag,'Open')
          assert.equal(typeof failed.scope.state.finalizer,'function')
        } else {
          assert.equal(Array.from(cache.map).length,7)
          assert.deepEqual(Array.from(cache.map)[2],[3,failed])
        }
      }
      assert.equal(yield* mod.get(cache,2),20)
      assert(Option.isNone(yield* mod.getSuccess(cache,3)))
      yield* mod.set(cache,4,44)
      assert.equal(yield* mod.refresh(cache,5),50)
      yield* mod.set(cache,8,80)
      const keys = Array.from(yield* mod.keys(cache))
      const entries = Array.from(yield* mod.entries(cache))
      record(yield* mod.size(cache),Number(keys.join('')),entries.reduce((sum,[,v]) => sum+v,0),mod === C ? released : calls)
      if (mod === Cache) {
        yield* Cache.invalidateAll(cache)
        assert.equal(yield* Cache.size(cache),0)
      }
      return cache
    }))
    if (mod === C) {
      assert.equal(cache.state._tag,'Closed')
      yield* interrupted(C.get(cache,2))
      yield* interrupted(C.has(cache,2))
      yield* interrupted(C.set(cache,2,22))
      yield* interrupted(C.invalidate(cache,2))
      yield* interrupted(C.invalidateAll(cache))
      assert.deepEqual(yield* C.entries(cache),[])
      record(yield* C.size(cache),(yield* C.keys(cache)).length,released)
    }
  }

  for (const mod of [Cache,C]) yield* E.scoped(E.gen(function* () {
    const gate = yield* Deferred.make()
    let released = 0
    const lookup = k => E.gen(function* () {
      if (k === 2) return yield* E.interrupt
      yield* Deferred.await(gate)
      if (mod === C) yield* E.addFinalizer(() => E.sync(() => { released += k }))
      return mod === C ? 10 : 11
    })
    const options = {capacity:1,timeToLive:exit => exit.value === 9 ? 0 : Infinity}
    const cache = yield* (mod === C ? C.makeWith({...options,lookup}) : Cache.makeWith(lookup,options))
    const first = yield* fork(mod.get(cache,1))
    const follower = mod === Cache ? yield* fork(Cache.getOption(cache,1)) : undefined
    const pending = entry(mod === C ? cache.state.map : cache.map,1)
    assert.equal(pending.expiresAt,undefined)
    assert.equal(pending.fiber.pollUnsafe(),undefined)
    if (mod === C) assert(!Deferred.isDoneUnsafe(pending.deferred))
    record(pending.awaiters,yield* mod.size(cache))
    yield* mod.set(cache,2,20)
    assert.equal(yield* mod.has(cache,1),false)
    if (mod === Cache) yield* Cache.set(cache,1,12)
    yield* Deferred.succeed(gate,undefined)
    const original = yield* Fiber.join(first)
    if (mod === Cache) {
      const joined = Option.getOrThrow(yield* Fiber.join(follower))
      const current = yield* Cache.get(cache,1)
      yield* Cache.set(cache,1,9)
      record(original,joined,current,yield* Cache.size(cache))
    } else {
      yield* C.set(cache,2,9)
      yield* interrupted(C.refresh(cache,2))
      const expired = entry(cache.state.map,2)
      assert(Number.isFinite(expired.expiresAt))
      assert.equal(expired.scope.state._tag,'Empty')
      assert(Deferred.isDoneUnsafe(expired.deferred))
      const before = yield* C.size(cache)
      assert.equal(yield* C.has(cache,2),false)
      record(original,released,before,yield* C.size(cache))
    }
  }))
}).pipe(E.timeout(8000)))

const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/cache_capacity.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/4 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('capacity/')),lines)
console.log('PASS cache capacity',lines.join(' '))
