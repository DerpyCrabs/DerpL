import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Queue: Q, Exit, Cause, Fiber, Pull, Result, MutableList } = await import(req.resolve('effect'))
const start = effect => E.forkChild(effect, { startImmediately: true })
const trace = await E.runPromise(E.gen(function* () {
  let out = ''
  for (const capacity of [0, 2]) {
    const queue = yield* Q.bounded(capacity)
    const tx = Q.asEnqueue(queue)
    const rx = Q.asDequeue(queue)
    assert.equal(tx.dispatcher, rx.dispatcher)
    const reader = yield* start(Q.take(rx))
    const left = Q.offerAllUnsafe(tx, [1, 2, 3])
    assert.equal(rx.scheduleRunning, true)
    out += rx.messages.length + '' + left.length
    assert(!Q.offerUnsafe(tx, 4))
    assert.equal(tx.state.takers.size, 1)
    if (capacity > 0) {
      Q.flushUnsafe(tx)
      assert(tx.scheduleRunning)
      assert(Q.offerUnsafe(tx, 4))
    }
    tx.dispatcher.flush()
    assert(!tx.scheduleRunning)
    assert.equal(tx.state.takers.size, 0)
    out += yield* Fiber.join(reader)
    Q.endUnsafe(tx)
    while (true) {
      const item = Q.takeUnsafe(rx)
      if (!Exit.isSuccess(item)) break
      out += item.value
    }
    assert.equal(rx.state._tag, 'Done')
    out += '|'
  }
  const queue = yield* Q.bounded(1)
  assert(Q.offerUnsafe(queue, 9))
  Q.failCauseUnsafe(queue, Cause.fail(7))
  let observed = false
  const waiter = yield* start(E.onExit(Q.await(queue), () => E.sync(() => { observed = true })))
  assert.equal(Q.takeUnsafe(queue).value, 9)
  assert.equal(queue.state._tag, 'Done')
  assert(!observed)
  assert(!queue.scheduleRunning)
  assert.equal(Q.takeUnsafe(queue).cause.reasons[0].error, 7)
  queue.dispatcher.flush()
  assert.equal(yield* E.flip(Fiber.join(waiter)), 7)
  assert(observed)
  for (const shutdown of [true, false]) {
    const closing = yield* Q.bounded(1)
    const reader = yield* start(Q.take(closing))
    assert(Q.offerUnsafe(closing, 3))
    assert(Q.failCauseUnsafe(closing, Cause.fail(7)))
    const done = yield* start(Q.await(closing))
    assert.equal(closing.state.takers.size, 1)
    assert.equal(closing.state.awaiters.size, 1)
    if (shutdown) assert(Q.shutdownUnsafe(closing))
    else {
      Q.flushUnsafe(closing)
      assert.equal(done.pollUnsafe(), undefined)
    }
    assert.equal(closing.state._tag, 'Done')
    assert(closing.scheduleRunning)
    assert.equal(Q.takeUnsafe(closing).cause.reasons[0].error, 7)
    closing.dispatcher.flush()
    assert(!closing.scheduleRunning)
    assert.equal(yield* E.flip(Fiber.join(done)), 7)
    if (shutdown) assert.equal(yield* E.flip(Fiber.join(reader)), 7)
    else assert.equal(yield* Fiber.join(reader), 3)
  }
  const mixed = Cause.fromReasons([Cause.makeFailReason(Cause.Done(5)), Cause.makeFailReason(6), Cause.makeInterruptReason(1)])
  const filtered = Pull.filterDone(mixed)
  assert(Result.isFailure(filtered))
  assert.deepEqual(filtered.failure.reasons.map(r => r._tag), ['Fail', 'Interrupt'])
  const ring = yield* Q.sliding(4)
  for (let n = 1; n <= 7; ++n) assert(Q.offerUnsafe(ring, n))
  assert.deepEqual(MutableList.toArrayN(Q.asDequeue(ring).messages, 3), [4, 5, 6])
  assert.equal(Q.takeUnsafe(ring).value, 4)
  assert.deepEqual(MutableList.toArray(Q.asEnqueue(ring).messages), [5, 6, 7])
  MutableList.filter(ring.messages, (n, i) => i !== 1 && n !== 7)
  assert.deepEqual(MutableList.toArray(ring.messages), [5])
  return out
}).pipe(E.timeout('5 seconds')))
const zero = await E.runPromise(E.gen(function* () {
  let out = ''
  for (const make of [Q.dropping, Q.sliding]) {
    const q = yield* make(0)
    const cancelled = yield* start(Q.take(q))
    const reader = yield* start(Q.take(q))
    out += Q.offerAllUnsafe(q, [1, 2, 3]).length
    cancelled.interruptUnsafe()
    assert.equal(q.state.takers.size, 1)
    assert.equal(Q.sizeUnsafe(q), 2)
    assert.equal(Q.offerUnsafe(q, 4), make === Q.sliding)
    assert.equal(q.state.takers.size, make === Q.sliding ? 0 : 1)
    q.dispatcher.flush()
    assert(Exit.hasInterrupts(yield* Fiber.await(cancelled)))
    out += yield* Fiber.join(reader)
    out += Q.sizeUnsafe(q)
    if (make === Q.dropping) assert.equal(Q.takeUnsafe(q).value, 2)
  }
  const q = yield* Q.sliding(0)
  const peek = yield* start(Q.peek(q))
  assert(Q.offerUnsafe(q, 5))
  assert(Q.offerUnsafe(q, 6))
  assert.equal(yield* Fiber.join(peek), 5)
  return out + Q.takeUnsafe(q).value
}).pipe(E.timeout('5 seconds')))
const interrupted = await E.runPromise(E.gen(function* () {
  let out = ''
  for (const capacity of [0, 1]) {
    const q = yield* Q.bounded(capacity)
    const reader = yield* start(Q.take(q))
    assert.deepEqual(Q.offerAllUnsafe(q, [7]), [])
    reader.interruptUnsafe()
    Q.flushUnsafe(q)
    q.dispatcher.flush()
    assert(Exit.hasInterrupts(yield* Fiber.await(reader)))
    out += Q.takeUnsafe(q).value
  }
  for (const capacity of [0, 1]) {
    const q = yield* Q.bounded(capacity)
    const writer = yield* start(Q.offerAll(q, [8, 9]))
    assert.equal(q.state.offers.size, 1)
    assert(Q.endUnsafe(q))
    writer.interruptUnsafe()
    const item = Q.takeUnsafe(q)
    out += Exit.isSuccess(item) ? item.value : 0
    assert(Exit.hasInterrupts(yield* Fiber.await(writer)))
    assert.equal(q.state._tag, 'Done')
  }
  return out
}).pipe(E.timeout('5 seconds')))
assert.equal(interrupted, '7708')
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ? ['miri','--test','tests/pass/queue_dispatch.derp'] : ['test', 'tests/pass/queue_dispatch.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_QUEUE_DISPATCH: trace, DERP_QUEUE_DISPATCH_ZERO: zero, DERP_QUEUE_DISPATCH_INTERRUPTED: interrupted }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of [
  'queue_dispatch_burst', 'queue_dispatch_terminal', 'queue_dispatch_owner', 'queue_dispatch_snapshot',
  'queue_project_owners', 'queue_dispatch_drop', 'queue_dispatch_zero', 'queue_dispatch_closing',
  'queue_dispatch_interrupted', 'queue_dispatch_partial', 'queue_dispatch_notify', 'queue_dispatch_flush',
  'queue_dispatch_empty_flush', 'queue_sliding_handoff', 'queue_zero_buffered_prefix'
]) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
