import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Exit, Fiber, PubSub: P, Scope } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const waiter = sub => E.forkChild(P.take(sub), { startImmediately: true })
const trace = await run(E.gen(function* () {
  const topic = yield* P.make({
    atomicPubSub: () => P.makeAtomicBounded({ capacity: 3, replay: 1 }),
    strategy: () => new P.BackPressureStrategy()
  })
  const sub = yield* P.subscribe(topic)
  const peer = yield* P.subscribe(topic)
  const a = yield* waiter(sub)
  const b = yield* waiter(sub)
  const c = yield* waiter(sub)
  assert.equal(sub.pollers.length, 3)
  b.interruptUnsafe()
  assert.equal(sub.pollers.length, 2)
  assert(yield* P.publishAll(topic, [1, 2, 3]))
  assert.equal(yield* P.remaining(sub), 1)
  assert.equal(yield* P.remaining(peer), 3)
  assert(yield* P.isFull(topic))
  const events = [yield* Fiber.join(a), Exit.hasInterrupts(yield* Fiber.await(b)) ? 9 : 0, yield* Fiber.join(c)]
  assert.equal(yield* P.take(sub), 3)
  assert.deepEqual(yield* P.takeAll(peer), [1, 2, 3])
  for (const [Strategy, second, last] of [
    [P.DroppingStrategy, 9, 1], [P.BackPressureStrategy, 2, 3], [P.SlidingStrategy, 3, 3]
  ]) {
    const bus = yield* P.make({
      atomicPubSub: () => P.makeAtomicBounded({ capacity: 1, replay: 1 }),
      strategy: () => new Strategy()
    })
    const reader = yield* P.subscribe(bus)
    const first = yield* waiter(reader)
    const next = yield* waiter(reader)
    assert.equal(yield* P.publishAll(bus, [1, 2, 3]), Strategy !== P.DroppingStrategy)
    assert(yield* P.end(bus, 9))
    assert.equal(yield* Fiber.join(first), 1)
    assert.equal(yield* Fiber.join(next), second)
    if (Strategy === P.BackPressureStrategy) assert.equal(yield* P.take(reader), 3)
    assert.equal(yield* P.take(reader), 9)
    const late = yield* P.subscribe(bus)
    assert.equal(yield* P.take(late), last)
    yield* P.shutdown(bus)
  }
  const bus = yield* P.make({ atomicPubSub: () => P.makeAtomicUnbounded(), strategy: () => new P.BackPressureStrategy() })
  const scope = yield* Scope.make()
  const reader = yield* Scope.provide(scope)(P.subscribe(bus))
  const blocked = yield* waiter(reader)
  const waiting = yield* E.forkChild(P.takeAll(reader), { startImmediately: true })
  yield* Scope.close(scope, Exit.void)
  yield* reader.shutdownHook.await
  assert.ok(Exit.hasInterrupts(yield* Fiber.await(blocked)))
  assert.ok(Exit.hasInterrupts(yield* Fiber.await(waiting)))
  const late = yield* P.subscribe(bus)
  assert.ok(yield* P.publish(bus, 7))
  assert.equal(yield* P.take(late), 7)
  for (const local of [true, false]) {
    const subject = yield* P.bounded(1)
    const group = yield* Scope.make()
    const subscription = yield* Scope.provide(group)(P.subscribe(subject))
    const waiters = [yield* waiter(subscription), yield* waiter(subscription)]
    assert.equal(subscription.pollers.length, 2)
    if (local) yield* Scope.close(group, Exit.void)
    assert(P.endUnsafe(subject, 7))
    assert.equal(subscription.pollers.length, 0)
    yield* P.shutdown(subject)
    for (const fiber of waiters) {
      if (local) assert(Exit.hasInterrupts(yield* Fiber.await(fiber)))
      else assert.equal(yield* Fiber.join(fiber), 7)
    }
  }
  const handoff = yield* P.bounded(1)
  const cursor = yield* P.subscribe(handoff)
  const writer = yield* E.forkChild(P.publishAll(handoff, [4, 5, 6]), { startImmediately: true })
  assert.equal(handoff.strategy.publishers.length, 2)
  writer.interruptUnsafe()
  assert.equal(handoff.strategy.publishers.length, 0)
  assert.equal(yield* P.take(cursor), 4)
  assert.equal(yield* P.remaining(cursor), 0)
  assert(Exit.hasInterrupts(yield* Fiber.await(writer)))
  return events.join('')
}))
assert.equal(trace, '192')
console.log('Effect shared subscription, cancelled middle reader and overflow', trace)
const native = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/pubsub_readers.derp'] : ['test', 'tests/pass/pubsub_readers.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_POLLER_TRACE: trace }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['readers_fifo', 'interrupted_writer', 'readers_strategy', 'readers_shutdown', 'runtime_capacity', 'detach_and_end']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS pubsub_' + name + '$', 'm'))
}
