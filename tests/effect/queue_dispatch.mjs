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
  const mixed = Cause.fromReasons([Cause.makeFailReason(Cause.Done(5)), Cause.makeFailReason(6), Cause.makeInterruptReason(1)])
  const filtered = Pull.filterDone(mixed)
  assert(Result.isFailure(filtered))
  assert.deepEqual(filtered.failure.reasons.map(r => r._tag), ['Fail', 'Interrupt'])
  const ring = yield* Q.sliding(4)
  for (let n = 1; n <= 7; ++n) assert(Q.offerUnsafe(ring, n))
  assert.deepEqual(MutableList.toArrayN(Q.asDequeue(ring).messages, 3), [4, 5, 6])
  assert.equal(Q.takeUnsafe(ring).value, 4)
  assert.deepEqual(MutableList.toArray(ring.messages), [5, 6, 7])
  return out
}).pipe(E.timeout('5 seconds')))
const result = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/queue_dispatch.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_QUEUE_DISPATCH: trace }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['queue_dispatch_burst', 'queue_dispatch_terminal', 'queue_dispatch_owner', 'queue_dispatch_snapshot', 'queue_dispatch_drop']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
