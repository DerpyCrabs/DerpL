import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, FiberHandle: H, FiberMap: M, FiberSet: S, Cause, Exit, Option, Scope, Deferred } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const interruptors = exit => {
  assert(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
  return [...Cause.interruptors(exit.cause)]
}
let trace = ''
let unexpected = 0
const rejected = E.sync(() => { unexpected++ })
const propagate = { propagateInterruption: true }
const releaseFailure = E.ensuring(E.never, E.die(17))

for (const registry of [H, M, S]) {
  await run(E.scoped(E.gen(function* () {
    const group = yield* registry.make()
    let starts = 0
    const work = E.sync(() => ++starts)
    const policy = { startImmediately: false }
    const child = yield* (registry === M ? M.run(group, 1, work, policy) : registry.run(group, work, policy))
    assert.equal(starts, 0)
    assert.equal(child.pollUnsafe(), undefined)
    assert.equal(yield* Fiber.join(child), 1)
    assert.equal(starts, 1)
  })))
}

for (const registry of [H, M]) {
  await run(E.scoped(E.gen(function* () {
    const scope = yield* Scope.make()
    const group = yield* Scope.provide(registry.make(), scope)
    const runtime = yield* registry.runtime(group)()
    const launch = registry === M ? work => runtime(1, work) : runtime
    const children = []
    yield* E.addFinalizer(() => Fiber.interruptAll(children))
    const previous = launch(E.ensuring(E.never, E.sync(() => children.push(launch(E.never)))))
    const replacement = launch(E.never)
    children.push(previous, replacement)
    assert.equal(children.length, 3)
    const current = registry === M ? M.getUnsafe(group, 1) : H.getUnsafe(group)
    assert.equal(Option.getOrThrow(current), children[0])
    assert.equal(children[0].pollUnsafe(), undefined)
    yield* Scope.close(scope, Exit.void)
    for (const child of children) assert(Exit.hasInterrupts(child.pollUnsafe()))
  })))
}

for (const registry of [H, M, S]) {
  await run(E.gen(function* () {
    const scope = yield* Scope.make()
    const group = yield* Scope.provide(registry.make(), scope)
    const cleaning = yield* Deferred.make()
    const release = yield* Deferred.make()
    let child
    const forker = yield* E.forkChild(E.withFiber(parent => {
      const work = E.withFiber(current => {
        child = current
        parent.interruptUnsafe()
        return E.never
      }).pipe(E.ensuring(E.andThen(Deferred.succeed(cleaning, undefined), Deferred.await(release))))
      const policy = { startImmediately: true }
      return registry === M ? M.run(group, 1, work, policy) : registry.run(group, work, policy)
    }))
    assert(Exit.hasInterrupts(yield* Fiber.await(forker)))
    assert.equal(child.pollUnsafe(), undefined)
    const closing = yield* E.forkChild(Scope.close(scope, Exit.void))
    yield* Deferred.await(cleaning)
    yield* E.yieldNow
    assert.equal(closing.pollUnsafe(), undefined)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(closing)
    assert(Exit.hasInterrupts(child.pollUnsafe()))
  }))
}
await run(E.scoped(E.gen(function* () {
  const map = yield* M.make()
  const previous = yield* M.run(map, 1, E.never)
  const replacement = yield* M.run(map, 1, E.succeed(42))
  assert.deepEqual(replacement.pollUnsafe(), Exit.succeed(42))
  assert.equal(yield* Fiber.join(replacement), 42)
  assert(Exit.hasInterrupts(yield* Fiber.await(previous)))
  assert.equal(yield* M.size(map), 0)
})))
const { handle, fork, skipped } = await run(E.scoped(E.gen(function* () {
  const handle = yield* H.make()
  const fork = yield* H.runtime(handle)()
  assert(H.isFiberHandle(handle) && !H.isFiberHandle(fork) && !H.isFiberHandle(yield* M.make()))
  const first = fork(E.never)
  const skipped = fork(rejected, { onlyIfMissing: true })
  assert.deepEqual(interruptors(yield* Fiber.await(skipped)), [skipped.id])
  assert.equal(Option.getOrThrow(H.getUnsafe(handle)), first)
  H.setUnsafe(handle, first, { onlyIfMissing: true })
  const promise = yield* H.runtimePromise(handle)()
  trace += yield* E.promise(() => promise(E.succeed(41)))
  interruptors(yield* Fiber.await(first))
  trace += yield* E.promise(() => promise(E.fail(7)).then(assert.fail, error => error))
  return { handle, fork, skipped }
})))
assert(H.isFiberHandle(handle))
assert.equal(fork(rejected), skipped)
assert.equal(await run(E.flip(H.join(handle))), 7)
for (const propagateInterruption of [false, true]) {
  const { handle, child } = await run(E.scoped(E.gen(function* () {
    const handle = yield* H.make()
    const child = yield* H.run(handle, releaseFailure, { propagateInterruption })
    return { handle, child }
  })))
  assert.deepEqual(interruptors(child.pollUnsafe()), [-1])
  const joined = await run(E.exit(H.join(handle)))
  if (propagateInterruption) {
    assert(Exit.isSuccess(joined))
    trace += 's'
  } else {
    assert.deepEqual(interruptors(joined), [-1])
    trace += Cause.squash(joined.cause)
  }
  assert.deepEqual(await run(E.exit(H.join(handle))), joined)
}

for (const group of [M, S]) {
  await run(E.scoped(E.gen(function* () {
    const observer = yield* H.make()
    const owner = yield* E.fiberId
    const { registry, launch, second } = yield* E.scoped(E.gen(function* () {
      const registry = yield* group.make()
      const runtime = yield* group.runtime(registry)()
      const launch = group === M ? (job, options) => runtime(3, job, options) : runtime
      const first = launch(E.never, propagate)
      H.setUnsafe(observer, first, propagate)
      if (group === M) {
        assert.deepEqual([...registry], [[3, first]])
        M.setUnsafe(registry, 3, first, propagate)
      } else {
        assert.deepEqual([...registry], [first])
        S.addUnsafe(registry, first, propagate)
      }
      yield* group.clear(registry)
      assert.deepEqual(interruptors(first.pollUnsafe()), [-1])
      const second = launch(releaseFailure)
      H.setUnsafe(observer, second, propagate)
      return { registry, launch, second }
    }))
    assert.deepEqual(interruptors(second.pollUnsafe()), [owner])
    assert.deepEqual(interruptors(yield* E.exit(H.join(observer))), [owner])
    yield* group.join(registry)
    assert.equal(yield* group.size(registry), 0)
    const closed = launch(rejected)
    interruptors(yield* Fiber.await(closed))
    if (group === S) assert.equal(yield* S.run(registry, rejected), closed)
    trace += 'c'
  })))
}

await run(E.scoped(E.gen(function* () {
  const single = yield* H.make()
  const launch = yield* H.runtime(single)()
  const child = launch(E.never, propagate)
  for (const wait of [H.awaitEmpty(single), H.join(single)]) {
    const waiter = yield* E.forkChild(wait, { startImmediately: true })
    yield* Fiber.interrupt(waiter)
    interruptors(waiter.pollUnsafe())
    assert.equal(child.pollUnsafe(), undefined)
  }
  yield* H.clear(single)
  const aborted = launch(E.never, { ...propagate, signal: AbortSignal.abort() })
  assert.deepEqual(interruptors(yield* Fiber.await(aborted)), [])
  assert.deepEqual(interruptors(yield* E.exit(H.join(single))), [])
  trace += 'a'
})))
await run(E.scoped(E.gen(function* () {
  const members = yield* M.make()
  yield* M.run(members, 25, E.andThen(E.yieldNow, E.succeed(25)))
  yield* M.awaitEmpty(members)
  yield* M.run(members, 23, E.andThen(E.yieldNow, E.fail(23)))
  trace += yield* E.flip(M.join(members))
})))
assert.equal(unexpected, 0)
assert.equal(trace, '41717scca23')
console.log('Effect registry trace', trace)
const file = 'tests/pass/fiber_registry.derp'
const native = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', file] : ['test', file], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_REGISTRY: trace }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
assert.match(native.stdout + native.stderr, /^PASS fiber_registry$/m)
