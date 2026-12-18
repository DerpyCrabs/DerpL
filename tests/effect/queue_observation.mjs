import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Queue: Q, MutableList, Option, Fiber } = await import(req.resolve('effect'))
const start = task => E.forkChild(task, { startImmediately: true })
const env = { ...process.env }
await E.runPromise(E.gen(function* () {
  const q = yield* Q.bounded(0)
  const item = { id: 7 }
  const reader = yield* start(Q.peek(q))
  assert(yield* Q.offer(q, item))
  const projected = yield* Fiber.join(reader)
  const size = yield* Q.size(q)
  const taken = Option.getOrThrow(yield* Q.poll(q))
  assert.equal(projected, item)
  assert.equal(taken, item)
  env.DERP_QUEUE_PROJECT = [projected.id, size, taken.id].join('')

  assert(Option.isNone(yield* Q.poll(q)))
  const writer = yield* start(Q.offer(q, 8))
  const waiting = yield* start(Q.peek(q))
  assert.equal(q.state.takers.size, 1)
  yield* Fiber.interrupt(waiting)
  env.DERP_QUEUE_CANCEL = [q.state.takers.size, q.state.offers.size, Option.getOrThrow(yield* Q.poll(q))].join('')
  assert(yield* Fiber.join(writer))
  assert(yield* Q.fail(q, 9))
  assert(Option.isNone(yield* Q.poll(q)))
  assert.equal(yield* E.flip(Q.peek(q)), 9)

  const queue = yield* Q.bounded(4)
  const tx = Q.asEnqueue(queue)
  const rx = Q.asDequeue(queue)
  yield* Q.offerAll(tx, [3, 4, 5])
  const trace = [Option.getOrThrow(yield* Q.poll(rx))]
  MutableList.prependAll(tx.messages, [1, 2])
  trace.push(...MutableList.toArray(rx.messages))
  MutableList.filter(rx.messages, (v, i) => {
    if (i !== 1 && v !== 5) return true
    trace.push(v)
    return false
  })
  assert.equal(tx.messages.length, 2)
  yield* Q.end(tx)
  trace.push(...yield* Q.collect(rx))
  assert(Option.isNone(yield* Q.poll(rx)))
  env.DERP_QUEUE_MESSAGES = trace.join('')

  const scheduled = yield* Q.bounded(1)
  assert(Option.isNone(yield* Q.poll(scheduled)))
  assert(Q.offerUnsafe(scheduled, 1) && (yield* Q.fail(scheduled, 2)))
  assert.equal(Option.getOrThrow(yield* Q.poll(scheduled)), 1)
  assert(Option.isNone(yield* Q.poll(scheduled)))
}).pipe(E.timeout('5 seconds')))

const path = 'tests/pass/queue_observation.derp'
const run = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (run.error) throw run.error
process.stdout.write(run.stdout)
process.stderr.write(run.stderr)
assert.equal(run.status, 0)
for (const name of ['project_pending', 'poll_cancel', 'message_edits', 'scheduled_poll']) {
  assert.match(run.stdout + run.stderr, new RegExp('^PASS queue_' + name + '$', 'm'))
}
