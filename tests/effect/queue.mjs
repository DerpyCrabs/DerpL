import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Effect, Exit, Fiber, Option, Queue } = await import(req.resolve('effect'))

// Inputs are single digits. Keep a rejected suffix (34) distinct from two
// successful takes (3,4), and normal completion distinct from an interruption.
const format = exit => {
  if (Exit.isFailure(exit)) {
    if (Cause.hasInterruptsOnly(exit.cause)) return 'I'
    assert.equal(exit.cause.reasons.length, 1)
    const [reason] = exit.cause.reasons
    assert(Cause.isFailReason(reason))
    return Cause.isDone(reason.error) ? 'D' : 'F' + reason.error
  }
  const value = exit.value
  if (Array.isArray(value)) return value.join('') || '_'
  if (Option.isOption(value)) return Option.isNone(value) ? 'n' : String(value.value)
  if (typeof value === 'boolean') return value ? '+' : '-'
  return value === undefined ? 'A' : String(value)
}

// Each child runs to its first suspension before the parent continues.
// Check the registration itself, not just that the child has started.
const blocked = Effect.fnUntraced(function* (queue, field, operation) {
  const count = queue.state[field].size
  const fiber = yield* Effect.forkChild(operation, { startImmediately: true })
  assert.equal(fiber.pollUnsafe(), undefined)
  assert.equal(queue.state[field].size, count + 1, field)
  return fiber
})

const traces = {}
const compare = async (group, expected, scenario) => {
  const events = []
  const record = operation => Effect.map(Effect.exit(operation), exit => events.push(format(exit)))
  await Effect.runPromise(Effect.gen(() => scenario(record)).pipe(Effect.timeout(5000)))
  const actual = events.join(',')
  assert.equal(actual, expected, group)
  traces['DERP_QUEUE_' + group] = actual
}

await compare('BUFFER', 'n,_,5,1,1,2,345,_,34,-,12,_,+,45', function* (record) {
  const q = yield* Queue.unbounded()
  yield* record(Queue.poll(q))
  yield* record(Queue.offerAll(q, [1, 2, 3, 4, 5]))
  yield* record(Queue.size(q))
  yield* record(Queue.peek(q))
  yield* record(Queue.poll(q))
  yield* record(Queue.take(q))
  yield* record(Queue.clear(q))
  yield* record(Queue.clear(q))
  for (const make of [Queue.dropping, Queue.sliding]) {
    const limited = yield* make(2)
    yield* record(Queue.offerAll(limited, [1, 2, 3, 4]))
    yield* record(Queue.offer(limited, 5))
    yield* record(Queue.takeAll(limited))
  }
})

await compare('BATCH', '+,_,12,_,1,+,3,D,_,A', function* (record) {
  const q = yield* Queue.bounded(3)
  yield* record(Queue.offer(q, 1))
  const pair = yield* blocked(q, 'takers', Queue.takeBetween(q, 2, 2))
  yield* record(Queue.offerAll(q, [2, 3]))
  yield* record(Fiber.join(pair))
  yield* record(Queue.takeBetween(q, 0, 2))
  yield* record(Queue.size(q))
  const tail = yield* blocked(q, 'takers', Queue.takeBetween(q, 3, 3))
  yield* record(Queue.end(q))
  yield* record(Fiber.join(tail))
  yield* record(Queue.take(q))
  yield* record(Queue.clear(q))
  yield* record(Queue.await(q))
})

await compare('CLOSE', '+,+,-,67,1,2,3,4,_,+,A,-', function* (record) {
  const q = yield* Queue.bounded(1)
  yield* record(Queue.offer(q, 1))
  const batch = yield* blocked(q, 'offers', Queue.offerAll(q, [2, 3]))
  const single = yield* blocked(q, 'offers', Queue.offer(q, 4))
  const done = yield* blocked(q, 'awaiters', Queue.await(q))
  yield* record(Queue.end(q))
  yield* record(Queue.offer(q, 5))
  yield* record(Queue.offerAll(q, [6, 7]))
  // Closing retains already blocked sends in their original order.
  for (let i = 0; i < 4; i++) {
    assert.equal(done.pollUnsafe(), undefined)
    yield* record(Queue.take(q))
  }
  yield* record(Fiber.join(batch))
  yield* record(Fiber.join(single))
  yield* record(Fiber.join(done))
  yield* record(Queue.end(q))
})

await compare('FAIL', '+,+,-,1,1,F7,F7,F7,n,F7', function* (record) {
  const q = yield* Queue.bounded(2)
  yield* record(Queue.offer(q, 1))
  yield* record(Queue.fail(q, 7))
  yield* record(Queue.fail(q, 8))
  yield* record(Queue.peek(q))
  yield* record(Queue.take(q))
  yield* record(Queue.take(q))
  yield* record(Queue.peek(q))
  yield* record(Queue.clear(q))
  yield* record(Queue.poll(q))
  yield* record(Queue.await(q))
})

await compare('STOP', '1,+,34,-,0,I,I,-', function* (record) {
  const q = yield* Queue.bounded(1)
  const batch = yield* blocked(q, 'offers', Queue.offerAll(q, [1, 2, 3, 4]))
  yield* record(Queue.take(q))
  const single = yield* blocked(q, 'offers', Queue.offer(q, 5))
  // Item 2 has moved into the buffer. Shutdown discards it and returns
  // only the suffix that never entered the queue to the blocked producer.
  yield* record(Queue.shutdown(q))
  yield* record(Fiber.join(batch))
  yield* record(Fiber.join(single))
  yield* record(Queue.size(q))
  yield* record(Queue.take(q))
  yield* record(Queue.await(q))
  yield* record(Queue.shutdown(q))
})

await compare('ZERO', '0,1,+,+,2,+,+,3,4', function* (record) {
  const q = yield* Queue.bounded(0)
  const sender = yield* blocked(q, 'offers', Queue.offer(q, 1))
  yield* record(Queue.size(q))
  yield* record(Queue.poll(q))
  yield* record(Fiber.join(sender))
  const receiver = yield* blocked(q, 'takers', Queue.take(q))
  yield* record(Queue.offer(q, 2))
  yield* record(Fiber.join(receiver))
  const first = yield* blocked(q, 'takers', Queue.take(q))
  const second = yield* blocked(q, 'takers', Queue.take(q))
  yield* record(Queue.offer(q, 3))
  // Observe each receiver by registration order. Finish the first handoff
  // before making the next offer so no wake-up race can hide a FIFO defect.
  const received = yield* Fiber.await(first)
  assert.equal(second.pollUnsafe(), undefined)
  yield* record(Queue.offer(q, 4))
  yield* record(received)
  yield* record(Fiber.join(second))
})

await compare('CANCEL', '1,I,2,n,+,I,A', function* (record) {
  const q = yield* Queue.bounded(1)
  const batch = yield* blocked(q, 'offers', Queue.offerAll(q, [1, 2, 3, 4]))
  yield* record(Queue.take(q))
  yield* Fiber.interrupt(batch)
  yield* record(Fiber.join(batch))
  assert.equal(q.state.offers.size, 0)
  yield* record(Queue.clear(q))
  yield* record(Queue.poll(q))

  const rendezvous = yield* Queue.bounded(0)
  const sender = yield* blocked(rendezvous, 'offers', Queue.offer(rendezvous, 5))
  yield* record(Queue.end(rendezvous))
  const done = yield* blocked(rendezvous, 'awaiters', Queue.await(rendezvous))
  yield* Fiber.interrupt(sender)
  yield* record(Fiber.join(sender))
  yield* record(Fiber.join(done))
})

await compare('DIRECT', '34,+,1,+,23,_,+,45,D,+,F7,+,I', function* (record) {
  const q = yield* Queue.make({capacity: 2})
  yield* record(Effect.succeed(Queue.offerAllUnsafe(q, [1, 2, 3, 4])))
  yield* record(Effect.succeed(Queue.isFullUnsafe(q)))
  yield* record(Queue.takeUnsafe(q))
  yield* record(Effect.succeed(Queue.offerUnsafe(q, 3)))
  yield* record(Queue.takeN(q, 5))
  assert.equal(Queue.takeUnsafe(q), undefined)
  yield* record(Queue.offerAll(q, [4, 5]))
  yield* record(Queue.into(Effect.succeed(42), q))
  yield* record(Queue.collect(q))
  yield* record(Queue.takeAll(q))
  const failed = yield* Queue.unbounded()
  yield* record(Queue.into(Effect.fail(7), failed))
  yield* record(Queue.collect(failed))
  const stopped = yield* Queue.bounded(2)
  yield* record(Queue.interrupt(stopped))
  yield* record(Queue.take(stopped))
})

await compare('MIDDLE', 'I,1,2,+,+', function* (record) {
  const q = yield* Queue.bounded(0)
  const first = yield* blocked(q, 'offers', Queue.offer(q, 1))
  const middle = yield* blocked(q, 'offers', Queue.offer(q, 5))
  const last = yield* blocked(q, 'offers', Queue.offer(q, 2))
  yield* Fiber.interrupt(middle)
  yield* record(Fiber.join(middle))
  yield* record(Queue.take(q))
  yield* record(Queue.take(q))
  yield* record(Fiber.join(first))
  yield* record(Fiber.join(last))
})

await compare('ELIGIBLE', '+,1,_,23', function* (record) {
  const q = yield* Queue.bounded(2)
  const pair = yield* blocked(q, 'takers', Queue.takeN(q, 2))
  const one = yield* blocked(q, 'takers', Queue.take(q))
  yield* record(Queue.offer(q, 1))
  yield* record(Fiber.join(one))
  assert.equal(pair.pollUnsafe(), undefined)
  yield* record(Queue.offerAll(q, [2, 3]))
  yield* record(Fiber.join(pair))
})

await compare('SEALED', '1,+,+,-,234,F7,F7,1,+,+,-,34,F7,F7', function* (record) {
  for (const capacity of [0, 1]) {
    const q = yield* Queue.bounded(capacity)
    const writer = yield* blocked(q, 'offers', Queue.offerAll(q, [1, 2, 3, 4]))
    yield* record(Queue.take(q))
    yield* record(Queue.fail(q, 7))
    const done = yield* blocked(q, 'awaiters', Queue.await(q))
    yield* record(Queue.shutdown(q))
    yield* record(Queue.shutdown(q))
    assert.equal(Queue.sizeUnsafe(q), 0)
    yield* record(Fiber.join(writer))
    yield* record(Fiber.join(done))
    yield* record(Queue.clear(q))
  }
})

const result = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/async_queue.derp'] : ['test', 'tests/pass/async_queue.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, ...traces }
})
for (const name of [
  'effect_queue', 'queue_reuse', 'queue_batch_storage', 'queue_batch_pressure', 'queue_partial_batches',
  'queue_registration', 'queue_producer_take', 'queue_producer_reentry', 'queue_cancel_producers',
  'queue_cancel_reader', 'queue_cancel_buffered', 'queue_cancel_rendezvous', 'queue_await_terminal',
  'queue_interrupt_drain', 'queue_shutdown_results', 'queue_clear_defect', 'queue_end_take',
  'queue_stream_end', 'queue_fail_drain', 'queue_zero_drain'
]) {
  assert.match(result, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('Queue comparisons', Object.keys(traces).length)
