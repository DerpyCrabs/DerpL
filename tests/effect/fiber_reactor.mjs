import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Effect: E, Exit, Fiber, Queue } = await import(req.resolve('effect'))
const trace = await E.runPromise(E.gen(function* () {
  const queue = yield* Queue.bounded(1)
  let finalized = 0
  // The live clock yields for sleep(0). Park the take for one turn as well,
  // then make the queue readable and interrupt before either turn runs.
  const read = E.andThen(E.yieldNow, Queue.take(queue))
  const first = yield* E.forkChild(E.ensuring(E.timeoutOption(read, 0),
    E.sync(() => { finalized++ })), { startImmediately: true })
  assert.equal(first.pollUnsafe(), undefined)
  assert(Queue.offerUnsafe(queue, 42))
  first.interruptUnsafe(7)
  const joined = yield* E.exit(Fiber.join(first))
  assert(Exit.isFailure(joined) && Cause.hasInterruptsOnly(joined.cause))
  const published = first.pollUnsafe()
  const count = finalized
  const next = yield* E.forkChild(read, { startImmediately: true })
  const value = yield* Fiber.join(next)
  assert.equal(finalized, count)
  assert.equal(published, yield* Fiber.await(first))
  return [joined.cause.reasons[0].fiberId, count, value, yield* Queue.size(queue)].join(' ')
}).pipe(E.timeout(5000)))
assert.equal(trace, '7 1 42 0')
console.log('Effect reactor', trace)

const output = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/fiber_reactor.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_FIBER_REACTOR: trace }
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status, 0)
assert.match(output.stdout + output.stderr, /^PASS fiber_reactor_reuse$/m)
assert.match(output.stdout + output.stderr, /^PASS fiber_reactor_pair$/m)
