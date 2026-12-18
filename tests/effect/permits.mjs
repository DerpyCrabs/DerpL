import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Deferred, Semaphore, PartitionedSemaphore, Tracer, Fiber, Option, PubSub, Scope } =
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
    assert(Exit.hasInterrupts(spans[1].status.exit))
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
  const debt = yield* Semaphore.make(3)
  yield* debt.take(3)
  yield* debt.resize(1)
  assert.equal(yield* debt.takeIfAvailable(0), false)
  assert(Option.isNone(yield* debt.withPermitsIfAvailable(0)(Effect.void)))
  const earlier = yield* start(debt.take(1))
  const zero = yield* start(debt.take(0))
  values.push(-(yield* debt.release(1)))
  assert.equal(zero.pollUnsafe(), undefined)
  assert.equal(yield* debt.release(1), 0)
  values.push(yield* Fiber.join(zero))
  assert.equal(earlier.pollUnsafe(), undefined)
  assert.equal(yield* debt.release(1), 1)
  yield* Fiber.join(earlier)
  values.push(yield* debt.releaseAll)

  const prefix = yield* PartitionedSemaphore.make({ permits: 2 })
  yield* prefix.take(0, 1)
  const head = yield* start(prefix.take(1, 2))
  const turns = []
  const same = yield* start(prefix.withPermit(1)(Effect.sync(() => turns.push(1))))
  const other = yield* start(prefix.withPermit(2)(Effect.sync(() => turns.push(2))))
  yield* Fiber.interrupt(head)
  yield* Fiber.joinAll([same, other])
  values.push(turns.join(''))
  for (const partitioned of [false, true]) {
    const pool = partitioned ? PartitionedSemaphore.makeUnsafe({ permits: 1 }) : Semaphore.makeUnsafe(1)
    yield* (partitioned ? PartitionedSemaphore.take(pool, 0, 1) : Semaphore.take(pool, 1))
    const keys = [5, 3, 3, 7, 5, 7]
    const pending = []
    const entered = []
    for (const [id, key] of keys.entries()) {
      const n = id === 0 ? 2 : 1
      const body = Effect.sync(() => entered.push(id))
      pending.push(yield* start(partitioned
        ? PartitionedSemaphore.withPermits(pool, key, n, body)
        : Semaphore.withPermits(pool, n, body)))
    }
    yield* Fiber.interrupt(pending[3])
    yield* pool.release(1)
    yield* Fiber.joinAll([pending[1], pending[2], pending[4], pending[5]])
    assert.equal(pending[0].pollUnsafe(), undefined)
    yield* Fiber.interrupt(pending[0])
    values.push(entered.join(''))
  }
  return values.join('/')
}).pipe(Effect.timeout(5000)))
// Reset changes admission immediately. The live finalizer still runs.
await Effect.runPromise(Effect.gen(function* () {
  const gate = yield* Semaphore.make(1)
  yield* Effect.scoped(Effect.gen(function* () {
    yield* gate.takeScoped(1)
    assert.equal(yield* gate.releaseAll, 1)
  }))
  assert.equal(yield* gate.release(0), 2)
  const large = yield* Semaphore.make(2 ** 63)
  yield* large.take(2 ** 63)
  yield* large.resize(0)
  assert.equal(yield* large.release(0), -(2 ** 63))
  assert.equal(yield* large.release(2 ** 63), 0)
}))

const mixed = await Effect.runPromise(Effect.gen(function* () {
  const gate = yield* Semaphore.make(1)
  const values = [yield* gate.release(1)]
  assert(yield* gate.takeIfAvailable(1))
  yield* Effect.scoped(Effect.gen(function* () {
    yield* gate.takeScoped(1)
    values.push(yield* gate.release(1))
  }))
  values.push(yield* gate.release(0), yield* gate.releaseAll)
  return values.join('')
}).pipe(Effect.timeout(5000)))

// PartitionedSemaphore.test.ts L142, including observation before the join.
const interruptedCredit = await Effect.runPromise(Effect.gen(function* () {
  const gate = yield* PartitionedSemaphore.make({ permits: 4 })
  yield* gate.take(1, 3)
  const waiter = yield* start(gate.take(2, 3))
  yield* gate.release(1)
  const values = [yield* gate.available]
  waiter.interruptUnsafe()
  values.push(yield* gate.available, Number(Option.isSome(yield* gate.withPermitsIfAvailable(2)(Effect.void))),
    yield* gate.release(2))
  assert(Exit.isFailure(yield* Fiber.await(waiter)))
  yield* gate.take(3, 4)
  return values.join('')
}).pipe(Effect.timeout(5000)))

const partitionReturn = await Effect.runPromise(Effect.gen(function* () {
  const gate = yield* PartitionedSemaphore.make({ permits: 1 })
  const values = yield* gate.withPermit(1)(Effect.gen(function* () {
    return [yield* gate.release(1), yield* gate.available,
      Number(Option.isSome(yield* gate.withPermitsIfAvailable(1)(Effect.void)))]
  }))
  return [...values, yield* gate.available].join('')
}).pipe(Effect.timeout(5000)))
assert.equal(interruptedCredit, '0214')
assert.equal(partitionReturn, '1111')

const balance = await Effect.runPromise(Effect.gen(function* () {
  const values = []
  const gate = yield* Semaphore.make(2)
  yield* gate.take(2)
  yield* gate.resize(0)
  for (const n of [0, 1, 4]) values.push(yield* gate.release(n))
  yield* gate.resize(1)
  assert(yield* gate.takeIfAvailable(4))
  values.push(yield* gate.release(4), yield* gate.releaseAll)
  const oversized = yield* start(gate.take(3))
  yield* gate.release(2)
  yield* Fiber.join(oversized)
  values.push(yield* gate.release(3))
  const partitions = yield* PartitionedSemaphore.make({ permits: 2 })
  values.push(yield* partitions.release(9))
  yield* partitions.take(0, 2)
  const first = yield* start(partitions.take(1, 2))
  const second = yield* start(partitions.take(2, 2))
  values.push(yield* partitions.release(5))
  yield* Fiber.joinAll([first, second])
  values.push(yield* partitions.available, yield* partitions.release(9))
  return values.join('')
}).pipe(Effect.timeout(5000)))
const liveReset = await Effect.runPromise(Effect.gen(function* () {
  const values = []
  const gate = yield* Semaphore.make(3)
  yield* Effect.scoped(Effect.gen(function* () {
    yield* gate.takeScoped(2)
    yield* gate.take(1)
    values.push(yield* Semaphore.release(gate, 2))
    const result = yield* Effect.exit(gate.withPermitsIfAvailable(2)(Effect.gen(function* () {
      yield* gate.resize(1)
      values.push(yield* gate.release(0), yield* Semaphore.releaseAll(gate), yield* gate.releaseAll)
      assert(yield* gate.takeIfAvailable(1))
      return yield* Effect.fail(42)
    })))
    assert.equal(Option.getOrThrow(Exit.findErrorOption(result)), 42)
    values.push(yield* gate.release(0))
  }))
  values.push(yield* gate.release(0), yield* gate.releaseAll)
  return values.join('')
}).pipe(Effect.timeout(5000)))

const broadcast = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const gate = yield* Semaphore.make(2)
  const bus = yield* PubSub.bounded(1)
  const fast = yield* PubSub.subscribe(bus)
  const worker = yield* start(Semaphore.withPermits(gate, 2, Effect.scoped(Effect.gen(function* () {
    yield* PubSub.subscribe(bus)
    yield* Effect.never
  }))))
  assert(yield* PubSub.publish(bus, 1))
  const values = [yield* PubSub.take(fast)]
  const writer = yield* start(PubSub.publish(bus, 2))
  const entered = []
  const run = n => start(Semaphore.withPermits(gate, n, Effect.sync(() => entered.push(n))))
  const head = yield* run(3)
  const small = yield* run(1)
  assert.equal(yield* gate.release(1), 1)
  yield* Fiber.join(small)
  values.push(yield* gate.release(0))
  assert.equal(head.pollUnsafe(), undefined)
  assert.equal(writer.pollUnsafe(), undefined)
  yield* Fiber.interrupt(worker)
  yield* Fiber.join(head)
  assert(yield* Fiber.join(writer))
  values.push(entered.join(''), yield* PubSub.take(fast), yield* gate.release(0), yield* gate.releaseAll)
  yield* PubSub.shutdown(bus)
  return values.join('/')
})).pipe(Effect.timeout(5000)))

const atomicScope = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const cell = PubSub.makeAtomicBounded({ capacity: 1, replay: 1 })
  let slides = 0, closed = 0, stopped = 0
  const atomic = {
    capacity: cell.capacity,
    isEmpty: () => cell.isEmpty(),
    isFull: () => cell.isFull(),
    size: () => cell.size(),
    publish: value => cell.publish(value + 10),
    publishAll(values) {
      return cell.publishAll(Array.from(values, v => v + 20)).map(v => v - 20)
    },
    slide() { slides++; cell.slide() },
    replayWindow: () => cell.replayWindow(),
    subscribe() {
      const cursor = cell.subscribe()
      return {
        isEmpty: () => cursor.isEmpty(), size: () => cursor.size(),
        poll: () => cursor.poll(), pollUpTo: n => cursor.pollUpTo(n),
        unsubscribe() { closed++; cursor.unsubscribe() }
      }
    }
  }
  class Replace extends PubSub.BackPressureStrategy {
    handleSurplus(storage, subscribers, suffix, ...args) {
      if (suffix[0] !== 9) return super.handleSurplus(storage, subscribers, suffix, ...args)
      storage.slide()
      assert(storage.publish(9))
      this.completeSubscribersUnsafe(storage, subscribers)
      return Effect.succeed(true)
    }
    get shutdown() { return Effect.andThen(super.shutdown, Effect.sync(() => { stopped++ })) }
  }
  const bus = yield* PubSub.make({ atomicPubSub: () => atomic, strategy: () => new Replace() })
  assert.equal(PubSub.capacity(bus), 1)
  assert(yield* PubSub.publish(bus, 1))
  const scope = yield* Scope.make()
  const sub = yield* Scope.provide(scope)(PubSub.subscribe(bus))
  const writer = yield* start(PubSub.publishAll(bus, [2, 3]))
  assert.equal(writer.pollUnsafe(), undefined)
  assert.equal(yield* PubSub.remaining(sub), 2)
  const values = yield* PubSub.takeAll(sub)
  assert(yield* Fiber.join(writer))
  values.push(yield* PubSub.take(sub))
  assert(PubSub.publishUnsafe(bus, 4))
  assert(!PubSub.publishUnsafe(bus, 9))
  assert(yield* PubSub.publish(bus, 9))
  values.push(yield* PubSub.take(sub))
  yield* Scope.close(scope, Exit.void)
  const next = yield* PubSub.subscribe(bus)
  values.push(next.replayWindow.remaining)
  next.replayWindow.close()
  assert.equal(yield* PubSub.remaining(next), 0)
  const waiting = yield* start(PubSub.take(next))
  assert(PubSub.publishUnsafe(bus, 5))
  values.push(yield* Fiber.join(waiting))
  assert(yield* PubSub.end(bus, 6))
  assert.equal(yield* PubSub.take(next), 6)
  yield* PubSub.shutdown(bus)
  yield* PubSub.shutdown(bus)
  values.push(slides, closed, stopped)
  return values.join('/')
})).pipe(Effect.timeout(5000)))

const widened = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const bus = yield* PubSub.bounded({ capacity: 2, replay: 1 })
  assert(yield* PubSub.publish(bus, 4))
  const sub = yield* PubSub.subscribe(bus)
  const peer = yield* PubSub.subscribe(bus)
  assert(yield* PubSub.publish(bus, 5))
  assert(yield* PubSub.end(bus, 6))
  const widen = sub['~effect/PubSub/Subscription']._A
  const values = [widen(sub.replayWindow.take())]
  assert.equal(yield* PubSub.remaining(sub), 1)
  assert.equal(yield* PubSub.remaining(peer), 2)
  values.push(...(yield* PubSub.takeBetween(sub, 2, 2)).map(widen), widen(yield* PubSub.take(sub)), yield* PubSub.take(peer))
  return values.join('/')
})).pipe(Effect.timeout(5000)))

console.log('Effect scoped coordination', { liveReset, broadcast, atomicScope, widened })
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/permits.derp'] : ['test', 'tests/pass/permits.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_PERMITS_TRACE: trace, DERP_PERMITS_BALANCE: balance, DERP_PERMITS_MIXED: mixed,
    DERP_INTERRUPT_CREDIT: interruptedCredit, DERP_PARTITION_RETURN: partitionReturn,
    DERP_LIVE_RESET: liveReset, DERP_SCOPED_BROADCAST: broadcast, DERP_ATOMIC_SCOPE: atomicScope,
    DERP_WIDENED_CHANNEL: widened },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS permits_reference$/m)
assert.match(result.stdout + result.stderr, /^PASS permits_release_balance$/m)
assert.match(result.stdout + result.stderr, /^PASS permits_signed_boundary$/m)
assert.match(result.stdout + result.stderr, /^PASS permits_mixed_credit$/m)
for (const name of ['partitioned_operations', 'partitioned_resumption', 'partitioned_dispatch',
  'permits_dispatch_if_available', 'partitioned_long_queue', 'partitioned_competition', 'permits_fifo_turn', 'permits_preemption',
  'permits_scoped_ownership', 'partitioned_rounds', 'permits_traced_wait', 'permits_interrupted_credit', 'permits_partition_return', 'permits_live_reset', 'permits_scoped_broadcast', 'pubsub_atomic_scope', 'pubsub_widened_channel']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
