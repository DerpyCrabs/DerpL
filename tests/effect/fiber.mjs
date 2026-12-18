import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Deferred, Effect, Exit, Fiber, Option, Scope } = await import(req.resolve('effect'))
const releases = []
const scope = Scope.makeUnsafe('sequential')
const scoped = Effect.runFork(Effect.ensuring(Effect.never, Effect.sync(() => releases.push('interrupted'))))
Fiber.runIn(scoped, scope)
Effect.runSync(Scope.addFinalizer(scope, Effect.sync(() => releases.push('finalizer'))))
Fiber.runIn(scoped, scope)
await Effect.runPromise(Scope.close(scope, Exit.void).pipe(Effect.timeout(5000)))
assert.deepEqual(releases, ['interrupted', 'finalizer'])

const observed = []
const publishing = Effect.runFork(Effect.never)
const removeFirst = publishing.addObserver(() => {
  observed.push(1)
  removeFirst()
})
publishing.addObserver(() => observed.push(2))
publishing.interruptUnsafe()
assert.deepEqual(observed, [1, 2])

await Effect.runPromise(Effect.gen(function* () {
  const fork = work => Effect.forkChild(work, { startImmediately: true })
  const jobs = [yield* fork(Effect.never), yield* fork(Effect.never)]
  const counts = () => jobs.map(f => f._observers?.length ?? 0)
  const before = counts()
  const waiting = yield* fork(Fiber.joinAll(jobs))
  assert.deepEqual(counts(), before.map(n => n + 1))
  yield* Fiber.interrupt(waiting)
  assert.deepEqual(counts(), before)
  yield* Fiber.interruptAll(jobs)

  for (const sender of [undefined, 0]) {
    const release = yield* Deferred.make()
    let cleaned = false
    const worker = yield* fork(Effect.onInterrupt(Effect.never, () =>
      Effect.andThen(Deferred.await(release), Effect.sync(() => { cleaned = true }))))
    yield* Effect.forkChild(Deferred.succeed(release, undefined))
    const once = (function* () { yield worker })()
    if (sender === undefined) yield* Fiber.interruptAll(once)
    else yield* Fiber.interruptAllAs(once, sender)
    assert(cleaned)
    const exit = worker.pollUnsafe()
    assert(Exit.hasInterrupts(exit))
    assert.deepEqual([...Cause.interruptors(exit.cause)], [sender ?? (yield* Effect.fiberId)])
  }
}).pipe(Effect.timeout(5000)))

const actual = await Effect.runPromise(Effect.gen(function* () {
  const running = yield* Deferred.make()
  let finalizers = 0
  const blocked = yield* Effect.forkChild(Deferred.succeed(running, 1).pipe(
    Effect.andThen(Effect.never),
    Effect.ensuring(Effect.sync(() => { finalizers++ }))
  ))
  yield* Deferred.await(running)
  const failed = yield* Effect.forkChild(Effect.fail(9))
  const error = yield* Effect.exit(Fiber.joinAll([blocked, failed]))
  const trace = [Option.getOrThrow(Exit.findErrorOption(error))]
  if (blocked.pollUnsafe() === undefined) trace.push('pending')
  yield* Fiber.interruptAll([blocked, failed])
  const [first, second] = yield* Fiber.awaitAll([blocked, failed])
  if (Exit.hasInterrupts(first)) trace.push('interrupted')
  if (Option.getOrThrow(Exit.findErrorOption(second)) === 9) trace.push('failed')
  trace.push(finalizers)
  const a = yield* Effect.forkChild(Effect.succeed(42))
  const b = yield* Effect.forkChild(Effect.succeed(6))
  trace.push(...(yield* Fiber.joinAll([a, b])))
  trace.push(yield* Fiber.join(a), yield* Fiber.join(a))
  return trace.join(' ')
}).pipe(Effect.timeout(5000)))
assert.equal(actual, '9 pending interrupted failed 1 42 6 42 42')
const independent = await Effect.runPromise(Effect.gen(function* () {
  const gate = yield* Deferred.make()
  const first = yield* Effect.forkChild(Effect.never, { startImmediately: true })
  const second = yield* Effect.forkChild(Effect.andThen(Deferred.await(gate), Effect.fail(9)),
    { startImmediately: true })
  const jobs = [first, second]
  const trace = ['mixed']
  const timed = yield* Effect.timeoutOption(Fiber.joinAll(jobs), 0)
  assert(Option.isNone(timed))
  const cancelled = yield* Effect.forkChild(Fiber.joinAll(jobs), { startImmediately: true })
  yield* Fiber.interrupt(cancelled)
  assert(Exit.hasInterrupts(yield* Fiber.await(cancelled)))
  assert(jobs.every(f => f.pollUnsafe() === undefined))
  trace.push('cancelled')
  const waiter = yield* Effect.forkChild(Fiber.joinAll(jobs), { startImmediately: true })
  yield* Deferred.succeed(gate, undefined)
  const failed = yield* Fiber.await(waiter)
  trace.push(Option.getOrThrow(Exit.findErrorOption(failed)))
  if (first.pollUnsafe() === undefined) trace.push('pending')
  yield* Fiber.interruptAllAs(jobs, 71)
  const [a, b] = yield* Fiber.awaitAll(jobs)
  trace.push(...Cause.interruptors(a.cause), Option.getOrThrow(Exit.findErrorOption(b)))
  const prior = yield* Effect.forkChild(Effect.fail(-7), { startImmediately: true })
  const both = yield* Effect.exit(Fiber.joinAll([prior, second]))
  trace.push(Option.getOrThrow(Exit.findErrorOption(both)))
  const number = yield* Effect.forkChild(Effect.succeed(42))
  const flag = yield* Effect.forkChild(Effect.succeed(true))
  trace.push(...(yield* Fiber.joinAll([number, flag])))
  assert.deepEqual(yield* Fiber.joinAll([]), [])
  const slow = yield* Deferred.make()
  const other = yield* Effect.forkChild(Deferred.await(slow), { startImmediately: true })
  const repeated = [number, other, other, number]
  const duplicates = yield* Effect.forkChild(Fiber.joinAll(repeated), { startImmediately: true })
  assert.equal(duplicates.pollUnsafe(), undefined)
  yield* Deferred.succeed(slow, 6)
  const values = yield* Fiber.join(duplicates)
  assert.deepEqual(yield* Fiber.joinAll(repeated), values)
  assert.deepEqual((yield* Fiber.awaitAll(repeated)).map(exit => exit.value), values)
  trace.push(...values)
  return trace.join(' ')
}).pipe(Effect.timeout(5000)))
assert.equal(independent, 'mixed cancelled 9 pending 71 9 -7 42 true 42 6 6 42')
const cancellation = await Effect.runPromise(Effect.gen(function* () {
  const child = yield* Effect.forkChild(Effect.never, {startImmediately:true})
  const group = Array(40).fill(child)
  let stopped = 0
  for (const wait of [Fiber.joinAll, Fiber.awaitAll]) {
    const observer = yield* Effect.forkChild(wait(group), {startImmediately:true})
    yield* Fiber.interrupt(observer)
    if (Exit.hasInterrupts(yield* Fiber.await(observer))) stopped++
    assert.equal(child.pollUnsafe(),undefined)
  }
  yield* Fiber.interruptAll(group)
  assert(Exit.hasInterrupts(yield* Fiber.await(child)))
  return `group ${group.length} ${stopped} pending`
}).pipe(Effect.timeout(5000)))
assert.equal(cancellation,'group 40 2 pending')
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/fiber.derp'] : ['test', 'tests/pass/fiber.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_FIBER: actual },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS effect_fiber$/m)
assert.match(result.stdout + result.stderr, /^PASS independent_fibers$/m)
assert.ok(result.stdout.split('\n').includes(independent), result.stdout)
assert.match(result.stdout + result.stderr, /^PASS cancelled_large_wait$/m)
assert.ok(result.stdout.split('\n').includes(cancellation),result.stdout)
