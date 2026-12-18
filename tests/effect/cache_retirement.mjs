import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Deferred, Effect:E, Exit, Fiber, MutableHashMap:Map, Option, ScopedCache:C, Scope } = await import(req.resolve('effect'))
const expected = []
let released = 0
const record = (...row) => expected.push(['retire',...row,released].join('/'))
const defects = (exit, codes) => {
  assert(Exit.isFailure(exit))
  assert.deepEqual(exit.cause.reasons.map(reason => reason.defect),codes)
}
await E.runPromise(E.scoped(E.gen(function* () {
  let entered = yield* Deferred.make()
  let resume = yield* Deferred.make()
  const registered = yield* Deferred.make()
  const finish = yield* Deferred.make()
  let next = 0
  const cache = yield* C.makeWith({
    capacity:2,
    timeToLive:(_,k) => k === 7 ? 0 : Infinity,
    lookup:k => E.gen(function* () {
      if (k === 2 || k === 14) {
        for (const id of [12,13]) {
          yield* E.addFinalizer(status => E.gen(function* () {
            assert(Exit.isSuccess(status))
            released += id
            return yield* E.die(100+id)
          }))
        }
        yield* Deferred.succeed(entered,undefined)
        yield* Deferred.await(resume)
      }
      yield* E.addFinalizer(status => E.gen(function* () {
        assert(Exit.isSuccess(status))
        released += k
        if ([1,4,5,14].includes(k)) return yield* E.die(100+k)
      }))
      if (k === 2) {
        yield* Deferred.succeed(registered,undefined)
        yield* Deferred.await(finish)
      }
      return k*10+next
    })
  })
  const entry = k => Option.getOrThrow(Map.get(cache.state.map,k))
  const closed = item => assert.equal(item.scope.state._tag,'Closed')
  assert.equal(yield* C.get(cache,1),10)
  const first = entry(1)
  defects(yield* E.exit(C.invalidate(cache,1)),[101])
  yield* C.set(cache,1,91)
  closed(first)
  record(yield* Deferred.await(first.deferred),yield* C.get(cache,1))

  const old = yield* E.forkChild(C.get(cache,2),{startImmediately:true})
  yield* Deferred.await(entered)
  const pending = entry(2)
  assert(!Deferred.isDoneUnsafe(pending.deferred))
  const follower = yield* E.forkChild(C.getOption(cache,2),{startImmediately:true})
  assert.equal(pending.awaiters,2)
  defects(yield* E.exit(C.invalidate(cache,2)),[113,112])
  assert(!Deferred.isDoneUnsafe(pending.deferred))
  record(pending.awaiters)
  closed(pending)
  yield* C.set(cache,2,92)
  yield* Deferred.succeed(resume,undefined)
  yield* Deferred.await(registered)
  assert(!Deferred.isDoneUnsafe(pending.deferred))
  record(yield* C.get(cache,2))
  yield* Deferred.succeed(finish,undefined)
  record(yield* Deferred.await(pending.deferred),yield* C.get(cache,2))
  assert.equal(Option.getOrThrow(yield* Fiber.join(follower)),20)
  assert.equal(yield* Fiber.join(old),20)

  yield* C.get(cache,3)
  const third = entry(3)
  const borrowed = yield* Deferred.make()
  const detached = yield* Deferred.make()
  const reader = yield* E.forkChild(E.gen(function* () {
    const value = Option.getOrThrow(yield* C.getOption(cache,3))
    yield* Deferred.succeed(borrowed,undefined)
    yield* Deferred.await(detached)
    return value
  }))
  yield* Deferred.await(borrowed)
  yield* C.invalidateAll(cache)
  yield* C.set(cache,3,93)
  closed(third)
  // Compare at visitor return. DerpL also verifies that the active
  // resource borrow stays usable during the concurrent clear.
  yield* Deferred.succeed(detached,undefined)
  record(yield* Fiber.join(reader),yield* C.get(cache,3))

  assert.equal(yield* C.get(cache,4),40)
  const prior = entry(4)
  next = 1
  defects(yield* E.exit(C.refresh(cache,4)),[104])
  next = 0
  closed(prior)
  record(yield* C.get(cache,4))
  assert.equal(yield* C.get(cache,5),50)
  const fifth = entry(5)
  defects(yield* E.exit(C.invalidateAll(cache)),[104,105])
  closed(fifth)
  record(yield* C.size(cache))

  for (const k of [6,7,8]) {
    assert.equal(yield* C.get(cache,k),k*10)
    const held = entry(k)
    if (k === 6) assert(yield* C.invalidateWhen(cache,k,v => v === 60))
    if (k === 7) assert.equal(yield* C.has(cache,k),false)
    if (k === 8) {
      yield* C.set(cache,9,90)
      yield* C.set(cache,10,100)
      assert.equal(yield* C.has(cache,k),false)
    }
    closed(held)
    record(k,yield* C.size(cache))
  }
  entered = yield* Deferred.make()
  resume = yield* Deferred.make()
  const late = yield* E.forkChild(C.get(cache,14),{startImmediately:true})
  yield* Deferred.await(entered)
  const clearing = entry(14)
  defects(yield* E.exit(C.invalidateAll(cache)),[113,112])
  closed(clearing)
  assert(!Deferred.isDoneUnsafe(clearing.deferred))
  record(yield* C.size(cache))
  yield* Deferred.succeed(resume,undefined)
  defects(yield* Fiber.await(late),[114])
  defects(yield* E.exit(Deferred.await(clearing.deferred)),[114])
  record(114)
  yield* C.get(cache,11)
  const final = entry(11)
  yield* Scope.close(yield* E.scope,Exit.void)
  closed(final)
  assert(Exit.hasInterrupts(yield* E.exit(C.invalidate(cache,11))))
  assert(Exit.hasInterrupts(yield* E.exit(C.invalidateAll(cache))))
  record(yield* C.size(cache))
})).pipe(E.timeout(6000)))
record()
const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/cache_retirement.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',timeout:60000
})
assert.match(out,/1 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('retire/')),expected)
console.log('PASS scoped cache retirement',expected.join(' '))
