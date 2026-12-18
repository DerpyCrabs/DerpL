import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Request, RequestResolver: R, Cause, Fiber, Deferred } = await import(req.resolve('effect'))
class Lookup extends Request.Class {}
const ask = (id, r) => Effect.request(new Lookup({id}), r)
const wave = (keys, r) => Effect.all(keys.map(id => ask(id, r)), {concurrency: 'unbounded'})
const groups = []
const grouped = R.makeGrouped({
  key: e => Math.floor(e.request.id / 10),
  resolver: (entries, key) => Effect.sync(() => {
    groups.push([key, entries.map(e => e.request.id)])
    entries.forEach((e, i) => e.completeUnsafe(Exit.succeed(i + 1)))
  })
}).pipe(R.setDelay('10 millis'), R.batchN(2))
assert.deepEqual(await Effect.runPromise(wave([11,21,21,22], grouped)), [1,1,2,1])
assert.deepEqual(groups, [[2,[21,21]], [1,[11]], [2,[22]]])
const failed = R.make(entries => Effect.gen(function* () {
  entries[0].completeUnsafe(Exit.succeed(10))
  return yield* Effect.fail(-2)
}))
const exits = (keys, r) => Effect.runPromise(Effect.all(keys.map(k => Effect.exit(ask(k,r))), {concurrency:'unbounded'}))
const [a,b] = await exits([1,2], failed)
assert.deepEqual(a, Exit.succeed(10))
assert.deepEqual(b, Exit.fail(-2))
const [missing] = await exits([3], R.make(() => Effect.void))
assert(Exit.isFailure(missing) && Cause.hasDies(missing.cause))
for (const strategy of ['lru','fifo']) {
  const calls = []
  const cached = await Effect.runPromise(R.withCache(R.make(entries => Effect.sync(() => {
    for (const e of entries) {
      calls.push(e.request.id)
      e.completeUnsafe(e.request.id === 1 ? Exit.fail(7) : Exit.succeed(e.request.id))
    }
  })), {capacity:2, strategy}))
  for (const key of [1,2,1,3,1]) {
    const [exit] = await exits([key], cached)
    assert.deepEqual(exit, key === 1 ? Exit.fail(7) : Exit.succeed(key))
  }
  assert.deepEqual(calls, strategy === 'lru' ? [1,2,3] : [1,2,3,1])
}
await Effect.runPromise(Effect.gen(function* () {
  const started = yield* Deferred.make()
  const finish = yield* Deferred.make()
  let calls = 0
  const shared = yield* R.withCache(R.make(entries => Effect.gen(function* () {
    calls += entries.length
    yield* Deferred.succeed(started, undefined)
    yield* Deferred.await(finish)
    entries.forEach(e => e.completeUnsafe(Exit.fail(5)))
  })), {capacity: 0})
  const first = yield* Effect.forkChild(ask(9, shared))
  const second = yield* Effect.forkChild(Effect.exit(ask(9, shared)))
  yield* Deferred.await(started)
  const late = yield* Effect.forkChild(Effect.exit(ask(9, shared)))
  yield* Effect.yieldNow
  yield* Fiber.interrupt(first)
  yield* Deferred.succeed(finish, undefined)
  assert.deepEqual(yield* Fiber.join(second), Exit.fail(5))
  assert.deepEqual(yield* Fiber.join(late), Exit.fail(5))
  assert.equal(calls, 1)
}))
const checked = []
const sizes = []
const admission = await Effect.runPromise(R.withCache(R.makeWith({
  batchKey: () => 0,
  delay: Effect.never,
  preCheck: entry => {
    checked.push(entry.request.id)
    if (entry.request.id !== 8) return true
    entry.completeUnsafe(Exit.succeed(9))
    return false
  },
  collectWhile: entries => {
    const total = [...entries].reduce((n, e) => n + e.request.id, 0)
    sizes.push(total)
    return total < 10
  },
  runAll: entries => Effect.sync(() => entries.forEach(e => e.completeUnsafe(Exit.succeed(e.request.id))))
}), {capacity:2}))
await Effect.runPromise(Effect.gen(function* () {
  assert.equal(yield* ask(8, admission), 9)
  assert.equal(yield* ask(8, admission), 9)
  assert.deepEqual(yield* wave([3,3,6,2], admission), [3,3,6,2])
  assert.equal(yield* ask(6, admission), 6)
}).pipe(Effect.timeout(3000)))
assert.deepEqual(checked, [8,8,3,6,2])
assert.deepEqual(sizes, [3,9,11])
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/request_resolver.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding:'utf8'
})
for (const name of ['grouped','executor_exit','eviction','single_flight','interrupted','admission'])
  assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
process.stdout.write(output)
