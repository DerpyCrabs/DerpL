import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Pool: P, Deferred, Fiber, Exit, Scope } = await import(req.resolve('effect'))
const trace = []
let created = 0, closed = 0, acquired = 0, reclaimed = 0, stopped = false, started = false
await E.runPromise(E.scoped(E.gen(function* () {
  const pool = yield* P.makeWithStrategy({
    min: 2, max: 2, concurrency: 2,
    acquire: E.acquireRelease(E.sync(() => ++created), () => E.sync(() => ++closed)),
    strategy: {
      run: () => E.gen(function* () {
        started = true
        yield* E.never
      }).pipe(E.ensuring(E.sync(() => { stopped = true }))),
      onAcquire: item => E.sync(() => {
        assert.equal(item.exit._tag, 'Success')
        acquired++
      }),
      reclaim: () => E.sync(() => { reclaimed++ })
    }
  })
  while (!started || acquired !== 2) yield* E.yieldNow
  const state = pool.state
  assert.equal(state.availableHead.availableNext, state.availableTail)
  assert.equal(state.availableTail.availablePrevious, state.availableHead)
  trace.push(acquired)
  yield* E.scoped(E.gen(function* () {
    const a = yield* P.get(pool)
    trace.push(a)
    yield* P.reserve(pool,a)
    assert.equal(state.availableHead, state.availableTail)
    trace.push(state.usage)
    yield* P.use(pool, b => E.sync(() => trace.push(state.usage, b)))
  }))
  assert.equal(state.usage, 0)
  trace.push((yield* P.stats(pool)).idle)
})).pipe(E.timeout('5 seconds')))
assert.ok(stopped && reclaimed === 2 && closed === 2)
console.log('Pool strategy, ordered reservation, usage, idle and shutdown', trace.join('/'))
await E.runPromise(E.scoped(E.gen(function* () {
  let factory = 0
  const exits = []
  const pool = yield* P.makeWithStrategy({
    min: 1, max: 1,
    acquire: E.suspend(() => ++factory === 1 ? E.fail(31) : E.succeed(42)),
    strategy: {
      run: () => E.never,
      onAcquire: item => E.sync(() => exits.push(item.exit)),
      reclaim: () => E.void
    }
  })
  while (exits.length === 0) yield* E.yieldNow
  assert.deepEqual(exits[0], Exit.fail(31))
  const failed = pool.state.availableHead
  assert.deepEqual(failed.exit, Exit.fail(31))
  assert.equal(yield* P.use(pool, E.succeed), 42)
  assert(!pool.state.items.has(failed))
  assert.deepEqual(pool.state.availableHead.exit, Exit.succeed(42))
  const gate = yield* Deferred.make()
  let started = false
  const busy = yield* P.make({
    size: 1, acquire: E.suspend(() => {
      if (started) return E.succeed(50)
      started = true
      return E.andThen(Deferred.await(gate), E.fail(37))
    })
  })
  while (!started) yield* E.yieldNow
  const borrower = yield* E.forkChild(E.exit(P.use(busy, E.succeed)))
  while (!busy.state.waiters.size) yield* E.yieldNow
  assert.equal(busy.state.waiters.size, 1)
  assert.equal(typeof [...busy.state.waiters][0], 'function')
  yield* Deferred.succeed(gate, undefined)
  assert.deepEqual(yield* Fiber.join(borrower), Exit.fail(37))
  assert.equal(yield* P.use(busy, E.succeed), 50)
})).pipe(E.timeout('5 seconds')))
const reclaim = []
await E.runPromise(E.scoped(E.gen(function* () {
  let builds = 0, hooks = 0
  const strategy = {
    run: () => E.never,
    onAcquire: item => E.sync(() => { hooks += item.exit.value }),
    reclaim: pool => E.sync(() => {
      const selected = [...pool.state.invalidated].filter(item => !item.disableReclaim).at(-1)
      if (selected) pool.state.invalidated.delete(selected)
      return selected
    })
  }
  const pool = yield* P.makeWithStrategy({
    min: 0, max: 2, acquire: E.sync(() => ++builds), strategy
  })
  assert.equal(pool.config.strategy, strategy)
  reclaim.push(yield* pool.config.acquire)
  yield* E.scoped(E.gen(function* () {
    yield* P.get(pool)
    yield* P.get(pool)
  }))
  // Effect exposes the intrusive list directly. This strategy parks
  // both idle entries, then selects the second identity on the next miss.
  const state = pool.state
  assert.equal(state.items.size, 2)
  for (const item of state.items) {
    assert.equal(item.refCount, 0)
    item.isAvailable = false
    item.availableNext = item.availablePrevious = undefined
    state.invalidated.add(item)
  }
  state.availableHead = state.availableTail = undefined
  yield* E.scoped(E.gen(function* () {
    reclaim.push(yield* P.get(pool))
    assert.equal(state.invalidated.size, 1)
    reclaim.push(yield* P.get(pool))
  }))
  reclaim.push(builds, hooks, (yield* P.stats(pool)).idle)
})).pipe(E.timeout('5 seconds')))
assert.deepEqual(reclaim, [1,3,2,3,5,2])

// This custom strategy deliberately overrides the individual invalidation.
let revivedBuilds = 0, revivedReleases = 0
await E.runPromise(E.scoped(E.gen(function* () {
  const selected = yield* Deferred.make(), resume = yield* Deferred.make()
  const pool = yield* P.makeWithStrategy({
    min: 1, max: 1, concurrency: 2,
    acquire: E.acquireRelease(E.sync(() => ++revivedBuilds), () => E.sync(() => ++revivedReleases)),
    strategy: {
      run: () => E.void, onAcquire: () => E.void,
      reclaim: pool => E.gen(function* () {
        const [item] = pool.state.invalidated
        if (!item) return
        assert(item.disableReclaim)
        yield* Deferred.succeed(selected, undefined)
        yield* Deferred.await(resume)
        pool.state.invalidated.delete(item)
        return item
      })
    }
  })
  const a = yield* Scope.make(), b = yield* Scope.make()
  assert.equal(yield* Scope.provide(P.get(pool), a), 1)
  assert.equal(yield* Scope.provide(P.get(pool), b), 1)
  const waiter = yield* E.forkChild(P.use(pool, E.succeed), { startImmediately: true })
  assert.equal(pool.state.waiters.size, 1)
  yield* P.invalidate(pool, 1)
  yield* Deferred.await(selected)
  yield* Scope.close(b, Exit.void)
  assert.equal([...pool.state.invalidated][0].refCount, 1)
  yield* Deferred.succeed(resume, undefined)
  assert.equal(yield* Fiber.join(waiter), 1)
  assert.equal(pool.state.invalidated.size, 0)
  assert.equal(revivedReleases, 0)
  yield* Scope.close(a, Exit.void)
  assert.equal(pool.state.usage, 0)
})).pipe(E.timeout('5 seconds')))
assert.deepEqual([revivedBuilds, revivedReleases], [1, 1])

const generations = []
let releases = 0
await E.runPromise(E.scoped(E.gen(function* () {
  let builds = 0
  const pool = yield* P.make({
    size: 1, concurrency: 2,
    acquire: E.acquireRelease(E.sync(() => ++builds), () => E.sync(() => ++releases))
  })
  const state = pool.state
  yield* E.scoped(E.gen(function* () {
    const first = yield* P.get(pool)
    const old = state.availableHead
    const outer = yield* E.scope
    yield* E.scoped(E.gen(function* () {
      assert.equal(yield* P.get(pool), first)
      yield* P.reserve(pool, first)
      yield* E.provideService(P.reserve(pool, first), Scope.Scope, outer)
      yield* P.invalidate(pool, first)
      assert(old.disableReclaim && !old.isAvailable && state.invalidated.has(old))
      generations.push(old.refCount, state.usage)
      yield* E.scoped(E.gen(function* () {
        const second = yield* P.get(pool)
        const middle = state.availableHead
        yield* P.invalidate(pool, second)
        yield* P.use(pool, value => E.gen(function* () {
          generations.push(state.invalidated.size, old.exit.value, middle.exit.value, value)
          assert.equal((yield* P.stats(pool)).used, 3)
          assert.equal(releases, 0)
        }))
      }))
      generations.push(releases)
    }))
    assert(state.invalidated.has(old))
    generations.push(old.refCount, state.usage)
  }))
  assert.equal(state.invalidated.size, 0)
  generations.push(state.usage, releases)
})).pipe(E.timeout('5 seconds')))
generations.push(releases)
assert.deepEqual(generations, [2,3,2,1,2,3,1,1,2,0,2,3])
console.log('Pool configured reclaim and overlapping generations', reclaim.join('/'), generations.join('/'))

const publication = []
await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* Deferred.make(), resume = yield* Deferred.make(), finished = yield* Deferred.make()
  let calls = 0
  const pool = yield* P.makeWithStrategy({
    min:1, max:1, acquire:E.succeed(42),
    strategy:{
      run: () => E.never, reclaim: () => E.void,
      onAcquire: item => E.gen(function* () {
        if (++calls > 1) return
        assert(item.isAvailable && item.refCount === 0)
        yield* Deferred.succeed(started,item)
        yield* Deferred.await(resume)
        yield* Deferred.succeed(finished,item.exit.value)
      })
    }
  })
  const item = yield* Deferred.await(started)
  assert.equal(pool.state.availableHead,item)
  assert(pool.state.items.has(item))
  publication.push((yield* P.stats(pool)).idle,item.exit.value)
  publication.push(yield* P.use(pool,E.succeed))
  yield* P.invalidate(pool,item.exit.value)
  assert(!pool.state.items.has(item))
  yield* Deferred.succeed(resume,undefined)
  publication.push(yield* Deferred.await(finished))
})).pipe(E.timeout('5 seconds')))
assert.deepEqual(publication,[1,42,42,42])
console.log('Pool publication during onAcquire',publication.join('/'))

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/pool_strategy.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_POOL_STRATEGY: trace.join('/'),
    DERP_POOL_PUBLICATION: publication.join('/'), DERP_POOL_RECLAIM: reclaim.join('/'), DERP_POOL_GENERATIONS: generations.join('/') }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['pool_strategy_scope','pool_background_refill','pool_oldest_idle','pool_retained_failure','pool_failure_recipient',
  'pool_configured_reclaim','pool_outstanding_generations','pool_hook_publication','pool_revive_invalidated']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
