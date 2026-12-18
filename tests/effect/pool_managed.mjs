import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Pool: P, Deferred, Fiber, Exit, References, Context } = await import(req.resolve('effect'))
const keys = []
const defects = []
const run = program => E.runPromise(E.scoped(program).pipe(
  E.timeout('10 seconds'), E.provideService(References.MinimumLogLevel, 'None')
))

// Effect 4.2.1 has no KeyedPool module. Each configured key has an
// independent Pool with its own factory, limits and expiration policy.
await run(E.gen(function* () {
  const pools = new Map([
    [1, yield* P.makeWithTTL({
      min: 1, max: 2, concurrency: 2, targetUtilization: 0.5,
      timeToLive: 50, acquire: E.sync(() => ({ key: 1 }))
    })],
    [2, yield* P.make({ size: 1, acquire: E.succeed({ key: 2 }) })]
  ])
  const first = pools.get(1)
  const second = pools.get(2)
  yield* E.scoped(E.gen(function* () {
    const item = yield* P.get(first)
    assert.equal((yield* P.use(second, E.succeed)).key, 2)
    const other = yield* P.stats(second)
    keys.push(other.idle, other.max)
    yield* P.reserve(first, item)
    // Access through a second borrower drives the utilization resize.
    yield* P.use(first, () => E.void)
    while ((yield* P.stats(first)).idle !== 1) yield* E.yieldNow
    keys.push(first.state.usage, (yield* P.stats(first)).idle)
    yield* P.invalidate(first, item)
    keys.push(first.state.usage)
    while ((yield* P.stats(first)).idle !== 2) yield* E.yieldNow
    keys.push((yield* P.stats(first)).used)
    assert.equal(item.key, 1)
  }))
  while ((yield* P.stats(first)).idle !== 1) yield* E.sleep(1)
  keys.push((yield* P.stats(first)).idle, first.state.usage)
  assert.equal((yield* P.stats(second)).idle, 1)
  for (const targetUtilization of [0, 2.5]) {
    const fixed = yield* P.make({ size: 2, targetUtilization, acquire: E.succeed(1) })
    assert(fixed.config.isFixed)
    keys.push(100 * fixed.config.targetUtilization)
  }
}))

await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  let attempts = 0
  const p = yield* P.makeWithTTL({
    min: 0, max: 1, timeToLive: '1 hour',
    acquire: E.suspend(() => E.as(Deferred.await(gate), ++attempts))
  })
  const waiting = yield* E.forkChild(P.use(p, E.succeed))
  while (!attempts || !(yield* P.stats(p)).pending) yield* E.yieldNow
  assert.equal((yield* P.stats(p)).acquiring, 1)
  yield* Fiber.interrupt(waiting)
  assert.equal((yield* P.stats(p)).pending, 0)
  assert.equal((yield* P.stats(p)).acquiring, 1)
  yield* Deferred.succeed(gate, undefined)
  assert.equal(yield* P.use(p, E.succeed), 1)
  assert.equal(attempts, 1)
}))

await run(E.gen(function* () {
  let n = 0
  const p = yield* P.makeWithTTL({
    min: 1, max: 1, timeToLive: 50, timeToLiveStrategy: 'creation',
    acquire: E.sync(() => ++n)
  })
  yield* P.use(p, old => E.gen(function* () {
    while (!p.state.invalidated.size) yield* E.sleep(1)
    assert((yield* P.use(p, E.succeed)) > old)
  }))
}))

await run(E.gen(function* () {
  let count = 0
  const p = yield* P.make({ size: 1, acquire: E.gen(function* () {
    for (const digit of [1, 2]) {
      yield* E.addFinalizer(exit => E.suspend(() => {
        defects.push(digit + (Exit.isFailure(exit) ? 4 : 0))
        return E.die('release defect')
      }))
    }
    if (++count === 1) return yield* E.fail(41)
    return 42
  }) })
  while (defects.length !== 2 || !p.state.availableHead) yield* E.yieldNow
  assert.deepEqual(p.state.availableHead.exit, Exit.fail(41))
  assert.equal((yield* P.stats(p)).idle, 0)
  const result = yield* P.use(p, item => E.gen(function* () {
    yield* P.invalidate(p, item)
    assert.deepEqual(defects, [6, 5])
    return item
  }))
  assert.equal(result, 42)
  while ((yield* P.stats(p)).idle !== 1) yield* E.yieldNow
}))
assert.deepEqual(defects, [6, 5, 2, 1, 2, 1])
console.log('Pool sizing, keys, reservation, expiration and cleanup', keys.join('/'), defects.join(''))

const elastic = []
const service = Context.Service('pool-creation')
await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  let started = 0
  const p = yield* E.provideService(P.makeWithTTL({
    min: 0, max: 3, concurrency: 3, targetUtilization: 0.333, timeToLive: '1 minute',
    acquire: E.gen(function* () {
      if (++started === 1) yield* Deferred.await(gate)
      return yield* service
    })
  }), service, 7)
  yield* E.provideService(P.use(p, a => E.gen(function* () {
    assert.equal(a, 7)
    assert.equal(yield* service, 99)
    const stats = yield* P.stats(p)
    elastic.push(stats.acquiring, stats.used)
    yield* P.use(p, b => E.gen(function* () {
      assert.equal(b, 7)
      elastic.push(started)
      yield* Deferred.succeed(gate, undefined)
      while ((yield* P.stats(p)).idle !== 2) yield* E.yieldNow
      elastic.push(started)
    }))
  })), service, 99)
  elastic.push((yield* P.stats(p)).idle)
}))
assert.deepEqual(elastic, [1,1,2,3,3])

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/pool_managed.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_POOL_ELASTIC: elastic.join('/'), DERP_POOL_KEYS: keys.join('/'), DERP_POOL_DEFECTS: defects.join('') }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['pool_elastic_acquisition','pool_managed_keys','pool_managed_cancel','pool_managed_expiry','pool_release_defects']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
