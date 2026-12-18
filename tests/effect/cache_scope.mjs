import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Cache, ScopedCache, Deferred, Fiber, Exit, Option } = await import(req.resolve('effect'))
const start = effect => Effect.forkChild(effect, { startImmediately: true })
const observed = mod => Effect.scoped(Effect.gen(function* () {
  const values = []
  const runs = new Map()
  const entered = new Map()
  const release = new Map()
  const interrupted = yield* Deferred.make()
  for (const id of [11, 12, 21, 31, 41]) {
    entered.set(id, yield* Deferred.make())
    release.set(id, yield* Deferred.make())
  }
  const lookup = key => Effect.gen(function* () {
    const n = (runs.get(key) ?? 0) + 1
    runs.set(key, n)
    const id = key * 10 + n
    if (entered.has(id)) {
      yield* Deferred.succeed(entered.get(id), undefined)
      yield* Deferred.await(release.get(id)).pipe(
        Effect.onInterrupt(() => Deferred.succeed(interrupted, id))
      )
    }
    if (id === 13) return yield* Effect.fail(13)
    return id
  })
  const policy = { capacity: 4, timeToLive: (exit, k) => k === 5 ? 0 : Exit.isFailure(exit) ? 30000 : 60000 }
  const cache = yield* (mod === Cache ? Cache.makeWith(lookup, policy) : ScopedCache.makeWith({ ...policy, lookup }))
  const wait = id => Deferred.await(entered.get(id))
  const resume = id => Deferred.succeed(release.get(id), undefined)
  const success = key => mod.getSuccess(cache, key)
  const first = yield* start(mod.get(cache, 1))
  yield* wait(11)
  const follower = yield* start(mod.getOption(cache, 1))
  assert(Option.isNone(yield* success(1)))
  assert.deepEqual(Array.from(yield* mod.keys(cache)), [1])
  assert.deepEqual(Array.from(yield* mod.values(cache)), [])
  yield* Fiber.interrupt(first)
  yield* resume(11)
  values.push(Option.getOrThrow(yield* Fiber.join(follower)), runs.get(1))
  const refresh = yield* start(mod.refresh(cache, 1))
  yield* wait(12)
  values.push(yield* mod.get(cache, 1))
  yield* resume(12)
  values.push(yield* Fiber.join(refresh))
  const failure = yield* Effect.exit(mod.refresh(cache, 1))
  values.push(Option.getOrThrow(Exit.findErrorOption(failure)))
  assert(Option.isNone(yield* success(1)))
  assert.equal(yield* mod.invalidateWhen(cache, 1, () => true), false)
  const cached = yield* Effect.exit(mod.get(cache, 1))
  values.push(Option.getOrThrow(Exit.findErrorOption(cached)), runs.get(1))
  assert.deepEqual(Array.from(yield* mod.keys(cache)), [1])
  assert.deepEqual(Array.from(yield* mod.entries(cache)), [])
  yield* mod.set(cache, 1, 14)

  const old = yield* start(mod.get(cache, 2))
  yield* wait(21)
  const predicate = yield* start(mod.invalidateWhen(cache, 2, () => true))
  yield* mod.set(cache, 2, 22)
  yield* resume(21)
  values.push(yield* Fiber.join(old), Number(yield* Fiber.join(predicate)), yield* mod.get(cache, 2))
  const abandoned = yield* start(mod.get(cache, 3))
  yield* wait(31)
  yield* Fiber.interrupt(abandoned)
  values.push(yield* Deferred.await(interrupted))
  assert.equal(yield* mod.has(cache, 3), false)
  values.push(yield* mod.get(cache, 3))
  yield* mod.set(cache, 4, 40)
  const refreshing = yield* start(mod.refresh(cache, 4))
  yield* wait(41)
  yield* Fiber.interrupt(refreshing)
  values.push(yield* mod.get(cache, 4))
  yield* mod.invalidate(cache, 1)
  values.push(yield* mod.get(cache, 5), yield* mod.get(cache, 5))
  assert(Option.isNone(yield* success(5)))
  values.push(...Array.from(yield* mod.values(cache)))
  yield* mod.invalidateAll(cache)
  assert.equal(yield* mod.size(cache), 0)
  return values.join('/')
})).pipe(Effect.timeout(5000))
const trace = await Effect.runPromise(observed(Cache))
assert.equal(await Effect.runPromise(observed(ScopedCache)), trace)
const closed = []
const outcome = await Effect.runPromiseExit(Effect.scoped(Effect.gen(function* () {
  const cache = yield* ScopedCache.makeWith({
    capacity: 2,
    lookup: key => Effect.acquireRelease(Effect.succeed(key), v => Effect.sync(() => closed.push(v))),
    timeToLive: (_, key) => key === 9 ? 5 : Infinity
  })
  yield* ScopedCache.get(cache, 1)
  yield* ScopedCache.invalidate(cache, 1)
  for (const k of [2, 3, 4]) yield* ScopedCache.get(cache, k)
  assert.equal(yield* ScopedCache.has(cache, 2), false)
  yield* ScopedCache.refresh(cache, 3)
  assert.deepEqual(Array.from(yield* ScopedCache.values(cache)), [3, 4])
  yield* ScopedCache.invalidateAll(cache)
  yield* ScopedCache.refresh(cache, 9)
  yield* Effect.sleep(15)
  assert.equal(yield* ScopedCache.has(cache, 9), false)
  yield* ScopedCache.get(cache, 7)
  return yield* Effect.fail(77)
})))
assert.equal(Option.getOrThrow(Exit.findErrorOption(outcome)), 77)
assert.deepEqual(closed.sort(), [1, 2, 3, 3, 4, 7, 9])
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/cache_scope.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_CACHE_SCOPE_TRACE: trace, DERP_CACHE_SCOPE_CLOSED: String(closed.length) },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS cache_scope_reference$/m)
assert.match(result.stdout + result.stderr, /^PASS cache_scope_owners$/m)
