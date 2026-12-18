import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Deferred, Effect: E, Exit, Fiber, MutableList, PubSub: P, Scope } = await import(req.resolve('effect'))

class Strategy extends P.BackPressureStrategy {
  initial = true
  hold = true
  spaces = 0
  calls = 0
  stopped = 0

  completeSubscribersUnsafe(atomic, subscribers) {
    if (!this.hold) super.completeSubscribersUnsafe(atomic, subscribers)
  }

  completePollersUnsafe(atomic, subscribers, sub, pollers) {
    if (this.initial) {
      this.initial = false
      Deferred.doneUnsafe(MutableList.take(pollers), Exit.succeed(42))
    } else if (pollers.length && !sub.isEmpty()) {
      Deferred.doneUnsafe(MutableList.take(pollers), Exit.succeed(sub.poll() + 10))
      this.onPubSubEmptySpaceUnsafe(atomic, subscribers)
    } else {
      super.completePollersUnsafe(atomic, subscribers, sub, pollers)
    }
  }

  onPubSubEmptySpaceUnsafe(atomic, subscribers) {
    this.spaces++
    super.onPubSubEmptySpaceUnsafe(atomic, subscribers)
  }

  handleSurplus(atomic, subscribers, suffix, ...args) {
    this.calls++
    if (suffix[0] === 6) return E.succeed(false)
    if (suffix[0] !== 4) return super.handleSurplus(atomic, subscribers, suffix, ...args)
    assert.deepEqual(suffix, [4, 5])
    assert.equal(subscribers.size, 1)
    const [[cursor, queues]] = subscribers
    assert.equal(cursor.size(), 1)
    assert.equal([...queues][0].length, 1)
    assert(atomic.isFull())
    this.hold = false
    this.completeSubscribersUnsafe(atomic, subscribers)
    assert.equal([...queues][0].length, 0)
    assert(atomic.isFull())
    atomic.slide()
    assert(atomic.publish(suffix[0] + suffix[1]))
    this.completeSubscribersUnsafe(atomic, subscribers)
    assert.equal(subscribers.size, 0)
    return E.succeed(true)
  }

  get shutdown() {
    return E.andThen(super.shutdown, E.sync(() => { this.stopped++ }))
  }
}

const trace = await E.runPromise(E.scoped(E.gen(function* () {
  const values = []
  const strategy = new Strategy()
  const bus = yield* P.make({
    atomicPubSub: () => P.makeAtomicBounded({ capacity: 1, replay: 2 }),
    strategy: () => strategy
  })
  const fast = yield* P.subscribe(bus)
  assert(P.isPubSub(bus) && P.isSubscription(fast))
  const payload = { data: 7 }
  assert.equal(bus['~effect/PubSub']._A(payload), payload)
  assert.equal(fast['~effect/PubSub/Subscription']._A(payload), payload)
  const scope = yield* Scope.make()
  const slow = yield* Scope.provide(scope)(P.subscribe(bus))
  values.push(yield* P.take(fast))
  const reader = yield* E.forkChild(P.take(fast), { startImmediately: true })
  assert(yield* P.publishAll(bus, [3, 4, 5]))
  values.push(yield* Fiber.join(reader), yield* P.take(fast), yield* P.take(slow))
  const late = yield* Scope.provide(scope)(P.subscribe(bus))
  assert.equal(late.replayWindow.remaining, 2)
  values.push(yield* P.take(late), yield* P.take(late))
  yield* Scope.close(scope, Exit.void)
  assert.equal(yield* P.publishAll(bus, [7, 6]), false)
  assert.equal(P.publishUnsafe(bus, 8), false)
  const writer = yield* E.forkChild(P.publish(bus, 8), { startImmediately: true })
  assert.equal(strategy.publishers.length, 1)
  values.push(yield* P.take(fast))
  assert(yield* Fiber.join(writer))
  values.push(yield* P.take(fast))
  assert(yield* P.end(bus, 99))
  assert.equal(strategy.stopped, 0)
  values.push(yield* P.take(fast))
  yield* P.shutdown(bus)
  yield* P.shutdown(bus)
  values.push(strategy.calls, strategy.spaces, strategy.stopped)
  return values.join('/')
})).pipe(E.timeout('5 seconds')))
console.log('Effect custom strategy, pollers, replay and shutdown', trace)

class Paused extends P.BackPressureStrategy {
  onPubSubEmptySpaceUnsafe() {}
}

const publishers = await E.runPromise(E.scoped(E.gen(function* () {
  const strategy = new Paused()
  const topic = yield* P.make({
    atomicPubSub: () => P.makeAtomicBounded(1),
    strategy: () => strategy
  })
  const sub = yield* P.subscribe(topic)
  const start = task => E.forkChild(task, { startImmediately: true })
  const batch = yield* start(P.publishAll(topic, [1, 2, 3]))
  const cancelled = yield* start(P.publish(topic, 4))
  const final = yield* start(P.publish(topic, 5))
  const entries = MutableList.toArray(strategy.publishers)
  const values = entries.map(([value]) => value)
  assert.deepEqual(entries.map(([, , last]) => last), [false, true, true, true])
  assert.equal(entries[0][1], entries[1][1])
  assert.notEqual(entries[2][1], entries[3][1])
  cancelled.interruptUnsafe()
  assert(!MutableList.toArray(strategy.publishers).some(([, key]) => key === entries[2][1]))
  values.push(yield* P.take(sub))
  assert.equal(yield* P.size(topic), 0)
  assert.equal(strategy.publishers.length, 3)
  const [value, completion] = MutableList.toArray(strategy.publishers)[2]
  assert(topic.pubsub.publish(value + 10))
  strategy.completeSubscribersUnsafe(topic.pubsub, topic.subscribers)
  strategy.removeUnsafe(completion)
  assert(Deferred.doneUnsafe(completion, Exit.succeed(true)))
  assert(!Deferred.doneUnsafe(completion, Exit.succeed(false)))
  strategy.removeUnsafe(entries[0][1])
  assert(Deferred.doneUnsafe(entries[0][1], Exit.succeed(false)))
  assert.equal(strategy.publishers.length, 0)
  assert.equal(yield* Fiber.join(batch), false)
  assert(yield* Fiber.join(final))
  values.push(yield* P.take(sub))
  assert(yield* P.end(topic, 9))
  yield* P.shutdown(topic)
  return values.join('/')
})).pipe(E.timeout('5 seconds')))

const projected = await E.runPromise(E.scoped(E.gen(function* () {
  const topic = yield* P.bounded({ capacity: 2, replay: 1 })
  assert(yield* P.publish(topic, 4))
  const sub = yield* P.subscribe(topic)
  const peer = yield* P.subscribe(topic)
  assert(yield* P.publish(topic, 5))
  assert(yield* P.end(topic, 6))
  const wider = (yield* P.takeBetween(sub, 3, 3)).map(value => ({ _tag: 'Number', value }))
  return [...wider.map(message => message.value), yield* P.take(peer)].join('/')
})).pipe(E.timeout('5 seconds')))

const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/pubsub_custom.derp'] : ['test', 'tests/pass/pubsub_custom.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_CUSTOM_PUBSUB: trace, DERP_PUBLISHERS: publishers, DERP_PROJECT_CURSOR: projected }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['pubsub_payload', 'pubsub_custom_strategy', 'pubsub_custom_scope', 'pubsub_custom_publishers', 'pubsub_project_cursor']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
