import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Fiber, PubSub, Scheduler } = await import(req.resolve('effect'))

// Follow data properties only. A payload hidden beyond a cursor still counts.
function retains(root, value) {
  const reachable = new Set([root])
  for (const object of reachable) {
    for (const key of Reflect.ownKeys(object)) {
      const child = Object.getOwnPropertyDescriptor(object, key)?.value
      if (child === value) return true
      if (child !== null && typeof child === 'object') reachable.add(child)
    }
  }
  return false
}

for (const drain of [true, false]) {
  const topic = PubSub.makeAtomicUnbounded({ replay: 1 })
  const first = {}, expired = {}, latest = {}
  topic.publish(first)
  const window = topic.replayWindow()
  const dropped = topic.replayBuffer.head
  assert(retains(dropped, first))
  if (drain) assert.equal(window.take(), first)
  topic.publish(expired)
  assert(!retains(dropped, first))
  assert(!retains(dropped, expired))
  assert(retains(window, expired))
  topic.publish(latest)
  assert(!retains(window, expired))
  if (!drain) assert.equal(window.take(), first)
  assert.equal(window.take(), undefined)
  assert(!retains(window, first))
}

const start = op => Effect.forkChild(op.pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 3)),
  { startImmediately: true })
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  for (const batch of [false, true]) {
    const topic = yield* PubSub.unbounded()
    const sub = yield* PubSub.subscribe(topic)
    const take = batch ? PubSub.takeAll : PubSub.take
    const method = batch ? 'pollUpTo' : 'poll'
    const poll = sub.subscription[method].bind(sub.subscription)
    let checked = false
    sub.subscription[method] = (...args) => {
      checked = true
      return poll(...args)
    }
    const fiber = yield* start(take(sub))
    assert(checked)
    assert.equal(fiber.pollUnsafe(), undefined)
    assert.equal(sub.pollers.length, 0)
    assert(PubSub.publishUnsafe(topic, 1))
    assert(PubSub.endUnsafe(topic, 0))
    assert.deepEqual([yield* Fiber.join(fiber), yield* take(sub)], batch ? [[1], [0]] : [1, 0])
    assert.equal(sub.pollers.length, 0)
  }
  const topic = yield* PubSub.bounded(1)
  const sub = yield* PubSub.subscribe(topic)
  assert(yield* PubSub.publish(topic, 1))
  const handle = topic.strategy.handleSurplus.bind(topic.strategy)
  let full = false
  topic.strategy.handleSurplus = (...args) => {
    full = true
    return handle(...args)
  }
  const writer = yield* start(PubSub.publish(topic, 2))
  assert(full)
  assert.equal(writer.pollUnsafe(), undefined)
  assert.equal(topic.strategy.publishers.length, 0)
  assert(PubSub.endUnsafe(topic, 0))
  yield* Effect.yieldNow
  assert.deepEqual([yield* PubSub.take(sub), yield* PubSub.take(sub)], [1, 0])
  assert.equal(yield* Fiber.join(writer), false)
  assert.equal(topic.strategy.publishers.length, 0)
})).pipe(Effect.timeout('5 seconds')))
console.log('Effect 4.2.1 replay reachability and end during reader and writer registration passed')
