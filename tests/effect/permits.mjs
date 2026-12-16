import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Deferred, Semaphore, PartitionedSemaphore, Tracer, Fiber, Option } =
  await import(req.resolve('effect'))
const start = effect => Effect.forkChild(effect, { startImmediately: true })
const trace = await Effect.runPromise(Effect.gen(function* () {
  const values = []
  const cell = yield* Deferred.make()
  assert(!Deferred.isDoneUnsafe(cell))
  assert(Option.isNone(yield* Deferred.poll(cell)))
  const cancelled = yield* start(Deferred.await(cell))
  const reader = yield* start(Deferred.await(cell))
  yield* Fiber.interrupt(cancelled)
  let calls = 0
  const evaluate = Effect.sync(() => 40 + ++calls)
  assert(yield* Deferred.complete(cell, evaluate))
  assert.equal(yield* Deferred.complete(cell, evaluate), false)
  assert(yield* Deferred.isDone(cell))
  values.push(yield* Fiber.join(reader), yield* Deferred.await(cell), calls)
  assert.equal(yield* Deferred.into(evaluate, cell), false)
  values.push(calls)
  const each = Deferred.makeUnsafe()
  assert(yield* Deferred.completeWith(each, evaluate))
  values.push(yield* Deferred.await(each), yield* Deferred.await(each))
  const failed = yield* Deferred.make()
  assert(yield* Deferred.failSync(failed, () => 53))
  const failure = yield* Effect.exit(Deferred.await(failed))
  values.push(Option.getOrThrow(Exit.findErrorOption(failure)))
  const died = yield* Deferred.make()
  assert(yield* Deferred.dieSync(died, () => 54))
  assert(Exit.hasDies(yield* Effect.exit(Deferred.await(died))))
  const interrupted = yield* Deferred.make()
  assert(yield* Deferred.interruptWith(interrupted, 55))
  assert(Exit.hasInterrupts(yield* Effect.exit(Deferred.await(interrupted))))
  const combined = yield* Deferred.make()
  const cause = Cause.combine(Cause.fail(56), Cause.die(57))
  assert(yield* Deferred.failCauseSync(combined, () => cause))
  const exit = yield* Effect.exit(Deferred.await(combined))
  assert.deepEqual(exit.cause.reasons, cause.reasons)

  const gate = yield* Semaphore.make(0)
  const big = yield* start(gate.take(3))
  const small = yield* start(gate.take(1))
  yield* gate.resize(1)
  values.push(yield* Fiber.join(small))
  assert.equal(big.pollUnsafe(), undefined)
  assert.equal(yield* gate.takeIfAvailable(1), false)
  yield* gate.resize(4)
  values.push(yield* Fiber.join(big))
  yield* gate.resize(1)
  assert.equal(yield* gate.release(1), -2)
  assert.equal(yield* gate.takeIfAvailable(1), false)
  values.push(yield* gate.releaseAll)
  yield* Effect.scoped(Effect.gen(function* () {
    yield* gate.takeScoped(1)
    assert(Option.isNone(yield* gate.withPermitsIfAvailable(1)(Effect.succeed(2))))
  }))
  assert(Option.isSome(yield* gate.withPermitsIfAvailable(1)(Effect.succeed(3))))
  assert(Exit.isFailure(yield* Effect.exit(gate.withPermit(Effect.fail('error')))))
  assert(yield* gate.takeIfAvailable(1))
  const waiter = yield* start(gate.take(1))
  yield* Fiber.interrupt(waiter)
  assert.equal(yield* gate.releaseAll, 1)
  const spans = []
  const base = yield* Effect.tracer
  const tracer = Tracer.make({ ...base, span(options) {
    const span = base.span(options)
    spans.push(span)
    return span
  } })
  const traced = Semaphore.withPermitsTraced(gate, 1, 'admission')
  yield* Effect.gen(function* () {
    yield* traced(Effect.void)
    assert.equal(spans.length, 0)
    yield* gate.take(1)
    const blocked = yield* start(traced(Effect.sync(() => spans[0].status._tag)))
    yield* gate.release(1)
    assert.equal(yield* Fiber.join(blocked), 'Ended')
    assert.equal(spans[0].name, 'admission')
    yield* gate.take(1)
    const abandoned = yield* start(traced(Effect.void))
    yield* Fiber.interrupt(abandoned)
    assert.equal(spans[1].status._tag, 'Ended')
  }).pipe(Effect.withTracer(tracer))

  const rotating = yield* PartitionedSemaphore.make({ permits: 1 })
  yield* rotating.take(1, 1)
  const order = []
  const workers = []
  for (const key of [9, 9, 2, 2, 3, 3]) {
    workers.push(yield* start(rotating.withPermit(key)(Effect.sync(() => order.push(key)))))
  }
  yield* rotating.release(1)
  yield* Fiber.joinAll(workers)
  values.push(...order)
  const quota = PartitionedSemaphore.makeUnsafe({ permits: 3 })
  assert.equal(quota.capacity, 3)
  yield* quota.take(1, 2)
  const partial = yield* start(quota.take(2, 3))
  values.push(yield* quota.available)
  const follower = yield* start(quota.take(3, 1))
  yield* quota.release(1)
  assert.equal(follower.pollUnsafe(), undefined)
  assert(Option.isNone(yield* quota.withPermitsIfAvailable(1)(Effect.void)))
  yield* Fiber.interrupt(partial)
  yield* Fiber.join(follower)
  values.push(yield* quota.available)
  yield* quota.release(2)
  values.push(yield* quota.available)
  return values.join('/')
}).pipe(Effect.timeout(5000)))
const result = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/permits.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_PERMITS_TRACE: trace },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS permits_reference$/m)
