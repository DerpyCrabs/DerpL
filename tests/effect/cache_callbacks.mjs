import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cache, Deferred, Effect: E, Exit, Fiber, MutableHashMap, Option, ScopedCache: C } = await import(req.resolve('effect'))
const expected = []
const record = (...row) => expected.push(['callback', ...row].join('/'))
function defect(exit, code) {
  assert(Exit.isFailure(exit))
  assert.deepEqual(exit.cause.reasons.map(r => [r._tag, r.defect]), [['Die', code]])
}

await E.runPromise(E.gen(function* () {
  let calls = 0
  let policies = 0
  let joined
  const gate = yield* Deferred.make()
  const cache = yield* Cache.makeWith(key => {
    const n = ++calls
    if (n <= 2) {
      // Join synchronously before lookup construction can throw.
      joined = E.runFork(E.exit(Cache.get(cache, key)))
      assert.equal(Option.getOrThrow(MutableHashMap.get(cache.map, key)).awaiters, 2)
    }
    if (n === 1) throw 11
    if (n === 5) return E.as(Deferred.await(gate), n)
    return E.succeed(n)
  }, {
    capacity: 10,
    timeToLive(exit, key) {
      policies++
      if (key === 1 && exit.value === 3) return Infinity
      throw 22
    }
  })
  for (const code of [11, 22]) {
    defect(yield* E.exit(Cache.get(cache, 1)), code)
    defect(yield* Fiber.join(joined), code)
    assert(Option.isNone(yield* Cache.getOption(cache, 1)))
    record(calls, code, policies, yield* Cache.size(cache))
  }
  assert.equal(yield* Cache.get(cache, 1), 3)
  assert.equal(yield* Cache.get(cache, 1), 3)
  defect(yield* E.exit(Cache.refresh(cache, 1)), 22)
  defect(yield* E.exit(Cache.set(cache, 1, 5)), 22)
  record(calls, policies, yield* Cache.size(cache), yield* Cache.get(cache, 1))
  yield* Cache.invalidate(cache, 1)
  const pending = yield* E.forkChild(E.exit(Cache.get(cache, 1)), { startImmediately: true })
  assert.equal(calls, 5)
  yield* Cache.set(cache, 1, 3)
  yield* Deferred.succeed(gate, undefined)
  defect(yield* Fiber.join(pending), 22)
  record(calls, policies, yield* Cache.size(cache), Option.getOrThrow(yield* Cache.getSuccess(cache, 1)))
}).pipe(E.timeout(5000)))

const released = []
await E.runPromise(E.scoped(E.gen(function* () {
  let calls = 0
  let policies = 0
  const started = yield* Deferred.make()
  const finish = yield* Deferred.make()
  const cache = yield* C.makeWith({
    capacity: 10,
    lookup: () => E.gen(function* () {
      const n = ++calls
      yield* E.addFinalizer(() => E.sync(() => released.push(n)))
      if (n === 1) {
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(finish)
      }
      if (n === 3) return yield* E.fail(17)
      return 41 + n
    }),
    timeToLive() { policies++; throw 23 }
  })
  const get = () => E.forkChild(E.exit(C.get(cache, 1)), { startImmediately: true })
  const first = yield* get()
  yield* Deferred.await(started)
  const second = yield* get()
  const entry = Option.getOrThrow(MutableHashMap.get(cache.state.map, 1))
  assert.equal(entry.awaiters, 2)
  yield* Deferred.succeed(finish, undefined)
  for (const fiber of [first, second]) assert.deepEqual(yield* Fiber.join(fiber), Exit.succeed(42))
  defect(yield* Fiber.await(entry.fiber), 23)
  assert.equal(entry.expiresAt, undefined)
  record(calls, policies, yield* C.size(cache), yield* C.get(cache, 1), released.length)
  defect(yield* E.exit(C.refresh(cache, 1)), 23)
  defect(yield* E.exit(C.set(cache, 1, 44)), 23)
  assert.equal(yield* C.get(cache, 1), 42)
  yield* C.invalidate(cache, 1)
  assert(released.includes(1))
  for (let i = 0; i < 2; i++) assert.deepEqual(yield* E.exit(C.get(cache, 1)), Exit.fail(17))
  record(calls, policies, yield* C.size(cache))
})).pipe(E.timeout(5000)))
// Effect throws before installing the private refresh scope. DerpL also
// releases that rejected acquisition. Compare the published scopes here.
assert.deepEqual(released, [1, 3])

const out = execFileSync(process.env.DERP ?? 'bin/derp', ['miri', '--test', 'tests/pass/cache_callbacks.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
assert.match(out, /2 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('callback/')), expected)
console.log('PASS cache callback exits', expected.join(' '))
