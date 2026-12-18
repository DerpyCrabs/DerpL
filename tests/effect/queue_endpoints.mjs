import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Queue: Q, Fiber } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const trace = await run(E.gen(function* () {
  const q = yield* Q.bounded(2)
  const tx = Q.asEnqueue(q)
  const rx = Q.asDequeue(q)
  const first = yield* E.forkChild(Q.take(rx), { startImmediately: true })
  assert.equal(q.state.takers.size, 1)
  assert.ok(Q.offerUnsafe(tx, 1))
  assert.ok(Q.offerUnsafe(tx, 2))
  assert.equal(tx.messages.length, 2)
  assert.equal(rx.capacity, 2)
  assert.equal(tx.state._tag, 'Open')
  assert.equal(tx.scheduleRunning, true)
  assert.equal(q.state.takers.size, 1)
  Q.flushUnsafe(tx)
  assert.equal(q.state.takers.size, 0)
  assert.equal(q.state._tag, 'Open')
  const a = yield* Fiber.join(first)
  assert.ok(yield* Q.fail(tx, 7))
  assert.equal(rx.state._tag, 'Closing')
  const b = yield* Q.take(rx)
  assert.equal(rx.state._tag, 'Done')
  assert.equal(yield* E.flip(Q.await(rx)), 7)
  const zero = yield* Q.bounded(0)
  const next = yield* E.forkChild(Q.take(zero), { startImmediately: true })
  assert.ok(Q.offerUnsafe(zero, 3))
  assert.equal(zero.state.takers.size, 0)
  assert.equal(yield* Fiber.join(next), 3)
  const nextQueue = yield* Q.bounded(1)
  const idle = yield* E.forkChild(Q.take(nextQueue), { startImmediately: true })
  assert.ok(Q.offerUnsafe(nextQueue, 3))
  yield* Q.flush(nextQueue)
  assert.equal(nextQueue.state.takers.size, 0)
  assert.equal(yield* Fiber.join(idle), 3)
  const dropping = yield* Q.dropping(1)
  const suffix = Q.offerAllUnsafe(dropping, ['1', '2', '3'])
  assert.deepEqual(suffix, ['2', '3'])
  assert.equal(yield* Q.take(dropping), '1')
  assert.deepEqual(Q.offerAllUnsafe(dropping, suffix), ['3'])
  assert.equal(Q.offerUnsafe(dropping, '3'), false)
  yield* Q.end(dropping)
  assert.deepEqual(yield* Q.collect(dropping), ['2'])
  return [a, b].join('')
}))
assert.equal(trace, '12')
console.log('Effect scoped endpoints, taker release, rendezvous and leftovers', trace)
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/queue_endpoints.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_RELEASE_TRACE: trace }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['release_pass', 'batch_error_and_rendezvous', 'batch_leftovers', 'capabilities']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS queue_' + name + '$', 'm'))
}
