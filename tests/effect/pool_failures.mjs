import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Pool: P, Deferred, Fiber, Exit, Scope, Scheduler, Duration } = await import(req.resolve('effect'))
const run = program => E.runPromise(E.scoped(program).pipe(E.timeout('10 seconds')))
const direct = [], retained = [], keyed = [], withdrawn = []
await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  let calls = 0, hooks = 0
  const pool = yield* P.makeWithStrategy({
    min: 1, max: 1,
    acquire: E.suspend(() => {
      const n = ++calls
      return n <= 2 ? E.andThen(Deferred.await(gate), E.fail(30 + n)) : E.succeed(42)
    }),
    strategy: {
      run: () => E.never, reclaim: () => E.void,
      onAcquire: () => E.sync(() => { hooks++ })
    }
  })
  const waiting = []
  for (let i = 1; i <= 3; i++) {
    waiting.push(yield* E.forkChild(E.flip(P.use(pool, E.succeed))))
    while (pool.state.waiters.size !== i) yield* E.yieldNow
  }
  yield* Fiber.interrupt(waiting[0])
  yield* Deferred.succeed(gate, undefined)
  direct.push(yield* Fiber.join(waiting[1]), yield* Fiber.join(waiting[2]))
  // Allow the resize loop to finish. A fixed minimum alone cannot retry a failure.
  yield* E.sleep(20)
  direct.push(calls, hooks, pool.state.items.size, pool.state.usage, (yield* P.stats(pool)).pending)
  direct.push(yield* P.use(pool, E.succeed), calls, hooks)
}))
assert.deepEqual(direct, [31,32,2,0,0,0,0,42,3,1])

await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  const retry = yield* Deferred.make()
  let calls = 0, observed = 0
  const pool = yield* P.makeWithStrategy({
    min: 2, max: 2,
    acquire: E.suspend(() => {
      if (++calls === 1) return E.andThen(Deferred.await(gate), E.fail(31))
      return calls === 2 ? E.fail(32) : E.as(Deferred.await(retry), 42)
    }),
    strategy: {
      run: () => E.never, onAcquire: () => E.void,
      reclaim: pool => E.sync(() => { observed = pool.state.items.size })
    }
  })
  while (!pool.state.availableHead) yield* E.yieldNow
  yield* Deferred.succeed(gate, undefined)
  while (pool.state.items.size !== 2) yield* E.yieldNow
  const first = pool.state.availableHead, last = pool.state.availableTail
  assert.deepEqual(first.exit, Exit.fail(32))
  assert.deepEqual(last.exit, Exit.fail(31))
  const borrower = yield* E.forkChild(P.use(pool, E.succeed))
  while (calls < 3) yield* E.yieldNow
  assert(!pool.state.items.has(first) && pool.state.items.has(last))
  retained.push((yield* P.stats(pool)).idle)
  yield* Fiber.interrupt(borrower)
  yield* Deferred.succeed(retry, undefined)
  retained.push(yield* P.use(pool, E.succeed), observed)
  assert(!pool.state.items.has(first) && pool.state.items.has(last))
  retained.push(yield* P.use(pool, E.succeed), calls, (yield* P.stats(pool)).idle)
}))
assert.deepEqual(retained, [0,42,1,42,3,1])

await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  let calls = 0
  const pool = yield* P.makeWithTTL({
    min: 1, max: 2, timeToLive: '1 hour', targetUtilization: 0.5,
    acquire: E.suspend(() => ++calls === 1 ? E.andThen(Deferred.await(gate), E.fail(63)) : E.succeed(57))
  })
  const waiting = yield* E.forkChild(P.use(pool, E.succeed))
  while (!pool.state.waiters.size) yield* E.yieldNow
  yield* Fiber.interrupt(waiting)
  yield* Deferred.succeed(gate, undefined)
  while (!pool.state.availableHead) yield* E.yieldNow
  const failed = pool.state.availableHead
  assert.deepEqual(failed.exit, Exit.fail(63))
  withdrawn.push(calls, pool.state.usage, (yield* P.stats(pool)).idle)
  // Target size two means another slot can still open beside the failure.
  withdrawn.push(yield* P.use(pool, E.succeed), calls, pool.state.items.size)
  assert(pool.state.items.has(failed))
}))
assert.deepEqual(withdrawn, [1,0,0,57,2,2])

// Effect 4.2.1 has independent Pool instances for the two keys.
await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  let calls = 0
  const pool = yield* P.makeWithTTL({
    min: 0, max: 2, timeToLive: '1 hour', targetUtilization: 0.5,
    acquire: E.suspend(() => ++calls === 1 ? E.andThen(Deferred.await(gate), E.fail(73)) : E.succeed(52))
  })
  const other = yield* P.make({ size: 1, acquire: E.succeed(77) })
  const waiting = yield* E.forkChild(P.use(pool, E.succeed))
  while (calls < 2 || !pool.state.availableHead) yield* E.yieldNow
  yield* Fiber.join(waiting)
  yield* Deferred.succeed(gate, undefined)
  while (pool.state.items.size < 2) yield* E.yieldNow
  const failed = pool.state.availableTail
  assert.deepEqual(failed.exit, Exit.fail(73))
  keyed.push((yield* P.stats(pool)).idle, yield* P.use(other, E.succeed), yield* P.use(pool, E.succeed))
  assert(pool.state.items.has(failed))
  keyed.push(calls)
}))
assert.deepEqual(keyed, [1,77,52,2])

// Exercise the pinned scheduler budgets. Native checks suspend the
// corresponding delivery, checkout and cancellation boundaries directly.
const start = { startImmediately: true }
const budgeted = (effect, n) => E.provideService(effect, Scheduler.MaxOpsBeforeYield, n)
for (let budget = 1; budget <= 32; budget++) {
  for (const borrowers of [1, 3]) {
    await run(E.gen(function* () {
      const pool = yield* P.makeWithTTL({ min: 0, max: 1, acquire: E.fail(32), timeToLive: Duration.infinity })
      const failed = yield* E.forEach(Array.from({ length: borrowers }), () =>
        E.forkChild(budgeted(E.flip(E.scoped(P.get(pool))), budget), start))
      assert.deepEqual(yield* Fiber.joinAll(failed).pipe(E.timeout('1 second')), Array(borrowers).fill(32))
      assert.equal(pool.state.usage, 0)
    }))
  }
  await run(E.gen(function* () {
    let n = 0
    const pool = yield* P.makeWithTTL({
      min: 1, max: 2, targetUtilization: 0.5, timeToLive: Duration.infinity,
      acquire: E.suspend(() => E.fail(n++ === 0 ? 31 : 32))
    })
    while (!pool.state.availableHead) yield* E.yieldNow
    const old = pool.state.availableHead
    assert.deepEqual(old.exit, Exit.fail(31))
    assert.equal(yield* budgeted(E.flip(E.scoped(P.get(pool))), budget).pipe(E.timeout('1 second')), 32)
    assert(pool.state.items.has(old))
  }))
}

await run(E.gen(function* () {
  const pool = yield* P.make({ size: 1, acquire: E.succeed(42) })
  yield* Scope.provide(P.get(pool), yield* Scope.make())
  const [item] = pool.state.items
  const release = item.release(Exit.void)
  assert.equal(item.refCount, 1)
  yield* release
  assert.equal(item.refCount, 0)
}))

for (const dynamic of [false, true]) {
  const children = []
  await run(E.gen(function* () {
    const pool = yield* (dynamic ? P.makeWithTTL({
      min: 0, max: 10, timeToLive: Duration.infinity, acquire: E.forkScoped(E.never)
    }) : P.make({ size: 10, acquire: E.succeed(42) }))
    for (let i = 0; i < 10; i++) {
      const item = yield* P.get(pool)
      if (dynamic) children.push(item)
    }
    const caller = Fiber.getCurrent().id
    const waiting = yield* E.forkChild(P.get(pool), start)
    assert.equal(pool.state.waiters.size, 1)
    yield* Fiber.interrupt(waiting)
    assert.deepEqual(waiting.pollUnsafe(), Exit.interrupt(caller))
    assert.equal(pool.state.usage, 10)
    for (const child of children) assert.equal(child.pollUnsafe(), undefined)
  }))
  for (const child of children) assert(Exit.hasInterrupts(child.pollUnsafe()))
}

for (let budget = 2; budget <= 10; budget++) {
  await run(E.gen(function* () {
    const pool = yield* P.make({ size: 1, acquire: E.succeed(42) })
    const using = yield* E.forkChild(budgeted(P.use(pool, () => E.never), budget), start)
    yield* Fiber.interrupt(using)
    assert.equal(pool.state.usage, 0)
    const next = yield* E.forkChild(P.use(pool, E.succeed), start)
    assert.deepEqual(next.pollUnsafe(), Exit.succeed(42))
  }))
}

await run(E.gen(function* () {
  const pool = yield* P.make({ size: 1, acquire: E.succeed(42) })
  const owner = yield* Scope.make()
  yield* Scope.provide(P.get(pool), owner)
  const scheduler = yield* Scheduler.Scheduler
  let pause = false, didYield = false
  const first = yield* E.forkChild(E.provideService(P.use(pool, E.succeed), Scheduler.Scheduler, {
    executionMode: scheduler.executionMode,
    makeDispatcher: () => scheduler.makeDispatcher(),
    shouldYield: fiber => {
      if (!pause) return scheduler.shouldYield(fiber)
      pause = false
      didYield = true
      return true
    }
  }), start)
  const second = yield* E.forkChild(P.use(pool, E.succeed), start)
  yield* Scope.close(owner, Exit.void)
  pause = true
  yield* E.yieldNow
  assert(didYield)
  yield* Fiber.interrupt(first)
  assert.equal(yield* Fiber.join(second), 42)
  assert(Exit.hasInterrupts(yield* Fiber.await(first)))
  assert.equal(pool.state.usage, 0)
}))

for (let budget = 3; budget <= 10; budget++) {
  await run(E.gen(function* () {
    const pool = yield* P.make({ size: 1, acquire: E.succeed(42) })
    const owner = yield* Scope.make()
    yield* Scope.provide(P.get(pool), owner)
    const first = yield* E.forkChild(budgeted(P.use(pool, E.succeed), budget), start)
    while (pool.state.waiters.size !== 1) yield* E.yieldNow
    const second = yield* E.forkChild(P.use(pool, E.succeed), start)
    yield* Scope.close(owner, Exit.void)
    first.interruptUnsafe()
    assert.equal(yield* Fiber.join(second), 42)
  }))
}

// Keep the first awakened waiter in the dispatcher across both returns.
await run(E.gen(function* () {
  let acquired = 0, hold = false, yielded = false
  const pool = yield* P.make({ size: 2, acquire: E.sync(() => ++acquired) })
  const owners = [yield* Scope.make(), yield* Scope.make()]
  for (const owner of owners) yield* Scope.provide(P.get(pool), owner)
  const scheduler = yield* Scheduler.Scheduler
  const first = yield* E.forkChild(E.provideService(P.use(pool, () => E.never), Scheduler.Scheduler, {
    executionMode: scheduler.executionMode,
    makeDispatcher: () => scheduler.makeDispatcher(),
    shouldYield: fiber => {
      if (!hold) return scheduler.shouldYield(fiber)
      yielded = true
      return true
    }
  }), { startImmediately: true })
  const second = yield* E.forkChild(P.use(pool, E.succeed), { startImmediately: true })
  try {
    hold = true
    yield* Scope.close(owners[0], Exit.void)
    yield* E.yieldNow
    assert(yielded)
    assert.equal(pool.state.waiters.size, 2)
    yield* Scope.close(owners[1], Exit.void)
    yield* E.yieldNow
  } finally {
    hold = false
  }
  assert.equal(typeof (yield* Fiber.join(second)), 'number')
  yield* Fiber.interrupt(first)
  assert(Exit.hasInterrupts(yield* Fiber.await(first)))
  assert.equal(acquired, 2)
  assert.equal(pool.state.waiters.size, 0)
  assert.equal(pool.state.usage, 0)
}))

// As in effect/test/utils/gc.ts, let WeakRef targets leave the current
// job before each collection. The pool must still be live at the check.
async function collectGarbage() {
  setFlagsFromString('--expose_gc')
  let collect
  try { collect = runInNewContext('gc') } finally { setFlagsFromString('--no-expose_gc') }
  for (let i = 0; i < 8; i++) {
    await setImmediate()
    collect()
  }
}

await run(E.gen(function* () {
  const consumed = [], control = new WeakRef({})
  const pool = yield* P.makeWithTTL({
    min: 0, max: 2, timeToLive: '1 hour',
    acquire: E.suspend(() => {
      const failure = { attempt: consumed.length + 1, code: 41 }
      consumed.push(new WeakRef(failure))
      return E.fail(failure)
    })
  })
  for (let i = 0; i < 2; i++) assert(Exit.isFailure(yield* E.exit(E.scoped(P.get(pool)))))
  assert.equal(consumed.length, 2)
  yield* E.promise(collectGarbage)
  assert.equal(control.deref(), undefined)
  for (const ref of consumed) assert.equal(ref.deref(), undefined)
  assert.equal(pool.state.items.size, 0)
}))

// A failed acquisition releases its partial scope independently of the
// next resize. As in Pool.test.ts, hold its release through the next get.
for (const ttl of [false, true]) {
  const events = await run(E.gen(function* () {
    const started = yield* Deferred.make()
    const resume = yield* Deferred.make()
    const closed = yield* Deferred.make()
    const references = [], control = new WeakRef({})
    let builds = 0, hooks = 0, releases = 0
    const options = {
      min: 1, max: 2,
      acquire: E.gen(function* () {
        if (++builds > 1) return builds
        yield* E.addFinalizer(() => E.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(resume)
          releases++
          yield* Deferred.succeed(closed, undefined)
        }))
        const error = { attempt: builds, code: 41 }
        references.push(new WeakRef(error))
        return yield* E.fail(error)
      })
    }
    const pool = yield* (ttl ? P.makeWithTTL({ ...options, timeToLive: '1 hour' }) :
      P.makeWithStrategy({ ...options, strategy: {
        run: () => E.void, reclaim: () => E.void,
        onAcquire: () => E.sync(() => { hooks++ })
      } }))
    yield* E.addFinalizer(() => Deferred.succeed(resume, undefined))
    yield* Deferred.await(started)
    let old = pool.state.availableHead
    assert.deepEqual(old.exit, Exit.fail({ attempt: 1, code: 41 }))
    const value = yield* E.scoped(P.get(pool))
    yield* E.yieldNow
    const before = [value, builds, hooks, releases]
    yield* Deferred.succeed(resume, undefined)
    yield* Deferred.await(closed)
    yield* E.yieldNow
    const present = pool.state.items.has(old)
    old = undefined
    assert.equal(builds, 2)
    assert.equal(references.length, 1)
    if (ttl) {
      yield* E.promise(collectGarbage)
      assert.equal(control.deref(), undefined)
      assert.equal(references[0].deref(), undefined)
    }
    return [...before, releases, hooks, pool.state.items.size, present]
  }))
  assert.deepEqual(events, [2, 2, ttl ? 0 : 1, 0, 1, ttl ? 0 : 1, 1, false])
}

console.log('Pool failures, retained exits and key isolation', direct.join('/'), retained.join('/'), keyed.join('/'), withdrawn.join('/'))
function check(file, names) {
  const result = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/' + file + '.derp'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_POOL_DIRECT: direct.join('/'), DERP_POOL_RETAINED: retained.join('/'), DERP_POOL_KEYED: keyed.join('/'),
      DERP_POOL_WITHDRAWN: withdrawn.join('/') }
  })
  if (result.error) throw result.error
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  assert.equal(result.status, 0)
  for (const name of names) {
    assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
  }
}
check('pool_failures', ['pool_live_failures','pool_cached_order','pool_keyed_failures','pool_withdrawn_failure'])
check('pool_acquisitions', ['pool_delayed_wake', 'pool_suspended_failures'])
check('pool_cleanup', ['pool_background_cleanup', 'pool_cleanup_shutdown', 'pool_consumed_lifetime'])
check('pool_interrupt', ['pool_interrupt_identity', 'pool_release_execution'])
