// Test the live capacity and replay window independently. The final message
// is sticky, and it is not part of nonblocking reads or subscription size.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Deferred, Effect, Exit, Fiber, MutableList, PubSub, Scope } = await import(req.resolve('effect'))
const reference = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const values = []
  const record = xs => values.push(xs.join(','))
  const topic = yield* PubSub.sliding({ capacity: 2, replay: 3 })
  assert(yield* PubSub.publishAll(topic, [1, 2, 3, 4]))
  assert(yield* PubSub.isEmpty(topic))
  const slow = yield* PubSub.subscribe(topic)
  record(yield* PubSub.takeUpTo(slow, 1))
  const fast = yield* PubSub.subscribe(topic)
  record(yield* PubSub.takeAll(fast))
  assert(yield* PubSub.publishAll(topic, [5, 6]))
  assert.equal(yield* PubSub.take(fast), 5)
  assert.equal(PubSub.publishUnsafe(topic, 7), false)
  assert(yield* PubSub.publishAll(topic, [7, 8]))
  const late = yield* PubSub.subscribe(topic)
  assert(yield* PubSub.publish(topic, 9))
  record([yield* PubSub.size(topic), yield* PubSub.remaining(slow), yield* PubSub.remaining(fast), yield* PubSub.remaining(late)])
  assert(yield* PubSub.end(topic, 90))
  assert.equal(PubSub.endUnsafe(topic, 91), false)
  assert.equal(yield* PubSub.publish(topic, 10), false)
  record(yield* PubSub.takeAll(slow))
  record(yield* PubSub.takeAll(fast))
  record(yield* PubSub.takeAll(late))
  assert.deepEqual(yield* PubSub.takeUpTo(late, 4), [])
  assert.equal(yield* PubSub.remaining(late), 0)
  record(yield* PubSub.takeBetween(late, 3, 5))
  const after = yield* PubSub.subscribe(topic)
  record(yield* PubSub.takeAll(after))
  record(yield* PubSub.takeAll(after))
  yield* PubSub.shutdown(topic)
  yield* PubSub.awaitShutdown(topic)
  assert(yield* PubSub.isShutdown(topic))
  assert.equal(PubSub.remainingUnsafe(slow)._tag, 'None')

  const dropping = yield* PubSub.dropping({ capacity: 2, replay: 4 })
  const a = yield* PubSub.subscribe(dropping)
  assert.equal(yield* PubSub.publishAll(dropping, [10, 11, 12]), false)
  assert.equal(yield* PubSub.publish(dropping, 13), false)
  assert.equal(yield* PubSub.isFull(dropping), true)
  const b = yield* PubSub.subscribe(dropping)
  record(yield* PubSub.takeUpTo(a, 4))
  record(yield* PubSub.takeUpTo(b, 4))

  const free = yield* PubSub.unbounded({ replay: 2 })
  for (let i = 1; i <= 21; i++) yield* PubSub.publish(free, i)
  const backlog = yield* PubSub.subscribe(free)
  assert(yield* PubSub.publishAll(free, Array.from({ length: 28 }, (_, i) => i + 22)))
  const newReader = yield* PubSub.subscribe(free)
  record(yield* PubSub.takeBetween(backlog, 30, 30))
  record(yield* PubSub.takeAll(newReader))

  const bounded = yield* PubSub.bounded(1)
  const scope = yield* Scope.make()
  const sub = yield* PubSub.subscribe(bounded).pipe(Effect.provideService(Scope.Scope, scope))
  assert(yield* PubSub.publish(bounded, 1))
  const stale = yield* Effect.forkChild(PubSub.publish(bounded, 2), { startImmediately: true })
  const waiting = yield* Effect.forkChild(PubSub.publishAll(bounded, [3, 4]), { startImmediately: true })
  const queued = () => MutableList.toArray(bounded.strategy.publishers).map(([v, _, last]) => [v, last])
  assert.deepEqual(queued(), [[2, true], [3, false], [4, true]])
  yield* Fiber.interrupt(stale)
  assert.deepEqual(queued(), [[3, false], [4, true]])
  const first = yield* PubSub.take(sub)
  assert.deepEqual(queued(), [[4, true]])
  record([first, ...yield* PubSub.takeBetween(sub, 2, 2)])
  assert.deepEqual(queued(), [])
  assert(yield* Fiber.join(waiting))
  assert(yield* PubSub.publish(bounded, 5))
  const detached = yield* Effect.forkChild(PubSub.publish(bounded, 6), { startImmediately: true })
  yield* Scope.close(scope, Exit.void)
  assert(yield* Fiber.join(detached))
  assert.equal(yield* PubSub.size(bounded), 0)
  const subscriber = yield* PubSub.subscribe(bounded)
  assert(yield* PubSub.publish(bounded, 7))
  const blocked = yield* Effect.forkChild(PubSub.publish(bounded, 8), { startImmediately: true })
  assert(yield* PubSub.end(bounded, 9))
  assert.equal(yield* Fiber.join(blocked), false)
  record(yield* PubSub.takeBetween(subscriber, 2, 2))
  for (const mode of ['dropping', 'bounded', 'sliding']) {
    const bus = yield* PubSub[mode]({ capacity: 1, replay: 1 })
    const sub = yield* PubSub.subscribe(bus)
    const waiting = yield* Effect.forkChild(PubSub.take(sub), { startImmediately: true })
    assert.equal(yield* PubSub.publishAll(bus, [1, 2]), mode !== 'dropping')
    assert.equal(yield* Fiber.join(waiting), 1)
    assert.deepEqual(yield* PubSub.takeUpTo(sub, 2), mode === 'dropping' ? [] : [2])
    const late = yield* PubSub.subscribe(bus)
    assert.equal(yield* PubSub.take(late), mode === 'dropping' ? 1 : 2)
  }
  const wake = yield* PubSub.bounded(4)
  const reader = yield* PubSub.subscribe(wake)
  const one = yield* Effect.forkChild(PubSub.takeBetween(reader, 1, 3), { startImmediately: true })
  yield* PubSub.publishAll(wake, [7, 8, 9])
  assert.deepEqual(yield* Fiber.join(one), [7])
  assert.deepEqual(yield* PubSub.takeAll(reader), [8, 9])
  const all = yield* Effect.forkChild(PubSub.takeAll(reader), { startImmediately: true })
  yield* PubSub.publishAll(wake, [7, 8, 9])
  assert.deepEqual(yield* Fiber.join(all), [7, 8, 9])
  const interrupted = yield* Effect.forkChild(PubSub.take(reader), { startImmediately: true })
  yield* PubSub.shutdown(wake)
  assert(Exit.hasInterrupts(yield* Fiber.await(interrupted)))
  return values.join('/')
})).pipe(Effect.timeout(5000)))

const refill = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  class Strategy extends PubSub.BackPressureStrategy {
    handleSurplus(atomic, subscribers, suffix, ...args) {
      const delegate = atomic.isFull() && suffix[0] === 2 ? new PubSub.DroppingStrategy()
        : suffix[0] === 3 ? new PubSub.SlidingStrategy() : undefined
      if (delegate) return delegate.handleSurplus(atomic, subscribers, suffix, ...args)
      return super.handleSurplus(atomic, subscribers, suffix, ...args)
    }
  }
  const bus = yield* PubSub.make({
    atomicPubSub: () => PubSub.makeAtomicBounded({ capacity: 1, replay: 2 }),
    strategy: () => new Strategy()
  })
  const scope = yield* Scope.make()
  const fast = yield* PubSub.subscribe(bus)
  yield* Scope.provide(scope)(PubSub.subscribe(bus))
  assert.equal(yield* PubSub.publishAll(bus, [1, 2]), false)
  assert.equal(PubSub.publishUnsafe(bus, 3), false)
  assert(yield* PubSub.publishAll(bus, [3, 4]))
  const events = [yield* PubSub.take(fast)]
  const writer = yield* Effect.forkChild(PubSub.publishAll(bus, [5, 6]), { startImmediately: true })
  const handoff = yield* Effect.forkChild(PubSub.take(fast), { startImmediately: true })
  assert.equal(bus.strategy.publishers.length, 2)
  assert.equal(fast.pollers.length, 1)
  yield* Scope.close(scope, Exit.void)
  assert.equal(bus.strategy.publishers.length, 0)
  assert.equal(fast.pollers.length, 0)
  assert.equal(PubSub.sizeUnsafe(bus), 1)
  assert(PubSub.endUnsafe(bus, 9))
  assert(yield* Fiber.join(writer))
  events.push(yield* Fiber.join(handoff), yield* PubSub.takeBetween(fast, 2, 2))
  const late = yield* PubSub.subscribe(bus)
  events.push(yield* PubSub.takeAll(late))

  const cancel = yield* PubSub.bounded({ capacity: 1, replay: 4 })
  const reader = yield* PubSub.subscribe(cancel)
  const batch = yield* Effect.forkChild(PubSub.publishAll(cancel, [1, 2, 3]), { startImmediately: true })
  assert.equal(yield* PubSub.take(reader), 1)
  assert.equal(cancel.strategy.publishers.length, 1)
  assert.equal(PubSub.sizeUnsafe(cancel), 1)
  yield* Fiber.interrupt(batch)
  assert.deepEqual(yield* PubSub.takeUpTo(reader, 3), [2])
  assert.deepEqual(yield* PubSub.takeAll(yield* PubSub.subscribe(cancel)), [1, 2])
  return events.join('/')
})).pipe(Effect.timeout(5000)))

const lifecycle = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const topic = yield* PubSub.sliding({ capacity: 2, replay: 3 })
  yield* PubSub.publishAll(topic, [1, 2, 3])
  const sub = yield* PubSub.subscribe(topic)
  const scope = yield* Scope.make()
  const peer = yield* Scope.provide(scope)(PubSub.subscribe(topic))
  const trace = [sub.replayWindow.take()]
  yield* PubSub.publishAll(topic, [4, 5, 6])
  trace.push(...sub.replayWindow.takeN(8))
  assert.equal(sub.replayWindow.remaining, 0)
  assert.equal(peer.replayWindow.remaining, 3)
  peer.replayWindow.close()
  assert.equal(peer.replayWindow.remaining, 0)
  trace.push(yield* PubSub.take(peer))
  yield* Scope.close(scope, Exit.void)
  assert(peer.shutdownFlag.current && !topic.shutdownFlag.current)
  assert(PubSub.endUnsafe(topic, 9))
  trace.push(topic.ended.current.value, peer.ended.current.value)
  trace.push(...yield* PubSub.takeAll(sub))
  yield* PubSub.shutdown(topic)
  assert(sub.shutdownFlag.current && topic.shutdownFlag.current && topic.shutdownHook.isOpen())
  trace.push(sub.ended.current.value, topic.ended.current.value)
  return trace.join('')
})))

const settled = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  class CutShort extends PubSub.BackPressureStrategy {
    completeSubscribersUnsafe(atomic, subscribers) {
      const head = MutableList.toArray(this.publishers)[0]
      if (head && head[0] === 3 && head[2]) {
        this.removeUnsafe(head[1])
        assert(Deferred.doneUnsafe(head[1], Exit.succeed(false)))
      }
      super.completeSubscribersUnsafe(atomic, subscribers)
    }
  }
  const topic = yield* PubSub.make({
    atomicPubSub: () => PubSub.makeAtomicBounded({ capacity: 1, replay: 3 }),
    strategy: () => new CutShort()
  })
  const sub = yield* PubSub.subscribe(topic)
  const batch = yield* Effect.forkChild(PubSub.publishAll(topic, [1, 2, 3]), { startImmediately: true })
  const next = yield* Effect.forkChild(PubSub.publish(topic, 4), { startImmediately: true })
  const values = [yield* PubSub.take(sub)]
  assert.equal(topic.strategy.publishers.length, 1)
  values.push(yield* PubSub.take(sub))
  assert.equal(topic.strategy.publishers.length, 0)
  values.push(yield* PubSub.take(sub))
  assert.equal(yield* Fiber.join(batch), false)
  assert(yield* Fiber.join(next))
  values.push(yield* PubSub.takeAll(yield* PubSub.subscribe(topic)))
  yield* PubSub.shutdown(topic)
  return values.join('/')
})).pipe(Effect.timeout(5000)))

const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/pubsub.derp'] : ['test', 'tests/pass/pubsub.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_PUBSUB_TRACE: reference, DERP_PUBSUB_REFILL: refill, DERP_PUBSUB_LIFECYCLE: lifecycle, DERP_PUBSUB_SETTLE: settled },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS pubsub_reference$/m)
assert.match(result.stdout + result.stderr, /^PASS pubsub_strategy_refill$/m)
assert.match(result.stdout + result.stderr, /^PASS pubsub_refill_prefix$/m)
assert.match(result.stdout + result.stderr, /^PASS pubsub_lifecycle$/m)
assert.match(result.stdout + result.stderr, /^PASS pubsub_settle_during_refill$/m)
