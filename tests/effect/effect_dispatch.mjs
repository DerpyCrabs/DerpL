import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Cause, Deferred, Exit, Fiber, Scope } = await import(req.resolve('effect'))
let expected = ''
for (const mode of ['child', 'immediate', 'detach', 'interrupt']) {
  const turns = []
  const scheduler = {
    executionMode: 'async',
    shouldYield: () => false,
    makeDispatcher: () => ({ scheduleTask: (run, priority) => turns.push({ run, priority }) })
  }
  let child, actions = 0
  const body = E.gen(function* () {
    actions++
    yield* E.yieldNowWith(-3)
    return 42
  })
  const parent = E.runFork(E.gen(function* () {
    child = yield* (mode === 'child' ? E.forkChild(body) : E.forkDetach(body, { startImmediately: mode === 'immediate' }))
    return yield* E.never
  }), { scheduler })
  assert.equal(child.pollUnsafe(), undefined)
  assert.equal(actions, mode === 'immediate' ? 1 : 0)
  if (mode === 'interrupt') child.interruptUnsafe(77)
  while (turns.length) {
    const turn = turns.shift()
    expected += turn.priority + ','
    turn.run()
  }
  const exit = child.pollUnsafe()
  if (mode === 'interrupt') {
    assert.equal(actions, 0)
    assert.deepEqual([...Cause.interruptors(exit.cause)], [77])
    expected += 'I/'
  } else {
    assert.equal(actions, 1)
    assert(Exit.isSuccess(exit))
    expected += exit.value + '/'
  }
  parent.interruptUnsafe()
}
const releases = []
const mixed = await E.runPromise(E.gen(function* () {
  const owner = yield* E.fiberId
  const released = yield* Deferred.make()
  for (const first of [true, false]) {
    const ready = yield* Deferred.make()
    yield* E.forkChild(E.onInterrupt(E.andThen(Deferred.succeed(ready, undefined), E.never),
      ids => E.gen(function* () {
        assert.deepEqual([...ids], [owner])
        if (first) yield* Deferred.await(released)
        releases.push(first)
        if (!first) yield* Deferred.succeed(released, undefined)
      })))
    yield* Deferred.await(ready)
  }
  const [number, unit] = yield* E.awaitAllChildren(E.gen(function* () {
    return [yield* E.forkChild(E.succeed(41)), yield* E.forkChild(E.fail(true))]
  }))
  const a = number.pollUnsafe()
  const b = unit.pollUnsafe()
  assert(Exit.isSuccess(a) && Exit.isFailure(b))
  assert.deepEqual(releases, [])
  return [a.value, b.cause.reasons[0].error, 42]
}))
assert.deepEqual(releases, [false, true])
assert.deepEqual(mixed, [41, true, 42])
const closed = await E.runPromise(E.gen(function* () {
  const group = yield* Scope.make()
  const current = yield* E.withFiber(f => E.succeed(f))
  assert.equal(Fiber.runIn(current, group), current)
  yield* Scope.close(group, Exit.void)
  let calls = 0
  const fresh = yield* E.forkIn(E.sync(() => ++calls), group, { startImmediately: true })
  const outcome = yield* Fiber.await(fresh)
  assert.deepEqual([...Cause.interruptors(outcome.cause)], [current.id])
  const parked = yield* E.forkDetach(E.never, { startImmediately: true })
  assert.equal(Fiber.runIn(parked, group), parked)
  const attached = yield* Fiber.await(parked)
  assert.deepEqual([...Cause.interruptors(attached.cause)], [parked.id])
  return ['closed', calls, 'parent', 'self']
}))
assert.equal(closed[1], 0)
const result = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/effect_dispatch.derp'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (result.error) throw result.error
assert.equal(result.status, 0, result.stdout + result.stderr)
assert.ok(result.stdout.split('\n').includes(expected), result.stdout)
assert.ok(result.stdout.split('\n').includes(['mixed', ...mixed, releases.length].join('/')), result.stdout)
assert.ok(result.stdout.split('\n').includes(closed.join('/')), result.stdout)
assert.match(result.stdout, /4 passed, 0 failed/)
console.log('PASS scheduler admission, signed yields and interrupt before start', expected)
