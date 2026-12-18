import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Clock, Cause, Duration, Effect: E, Fiber } = await import(req.resolve('effect'))
const expected = []

function fixed(wall, ticks) {
  const ms = () => Number(wall / 1000000n - (wall % 1000000n < 0n ? 1n : 0n))
  return {
    currentTimeMillisUnsafe: ms, currentTimeMillis: E.sync(ms),
    currentTimeNanosUnsafe: () => wall, currentTimeNanos: E.succeed(wall),
    monotonicTimeNanosUnsafe: () => ticks, monotonicTimeNanos: E.succeed(ticks),
    sleep: duration => E.sync(() => expected.push('deadline ' + (ticks + Duration.toNanosUnsafe(duration))))
  }
}

const sample = Clock.clockWith(clock => E.gen(function* () {
  assert.equal(yield* Clock.Clock, clock)
  const direct = [clock.currentTimeMillisUnsafe(), clock.currentTimeNanosUnsafe(), clock.monotonicTimeNanosUnsafe()]
  assert.deepEqual([yield* clock.currentTimeMillis, yield* clock.currentTimeNanos, yield* clock.monotonicTimeNanos], direct)
  const current = [yield* Clock.currentTimeMillis, yield* Clock.currentTimeNanos, yield* Clock.monotonicTimeNanos]
  assert.deepEqual(current, direct)
  expected.push('time ' + current.join(' '))
}))
E.runSync(E.provideService(E.gen(function* () {
  yield* sample
  yield* E.provideService(sample, Clock.Clock, fixed(-1n, 57n))
  yield* sample
}), Clock.Clock, fixed(1700000000123456789n, 41n)))
E.runSync(E.provideService(E.sleep(Duration.nanos(999999n)), Clock.Clock, fixed(-999999877n, 2n ** 64n - 1000000n)))

const live = E.runSync(Clock.Clock)
let completed = 0
const pause = delay => E.andThen(live.sleep(delay), E.sync(() => { completed++ }))
const tasks = []
const zero = E.runFork(pause(Duration.zero), { scheduler: {
  executionMode: 'async', shouldYield: () => false,
  makeDispatcher: () => ({ scheduleTask: f => tasks.push(f) })
} })
assert.equal(zero.pollUnsafe(), undefined)
const yields = tasks.length
assert.equal(yields, 1)
tasks.shift()()
assert.equal(zero.pollUnsafe()._tag, 'Success')
const start = live.monotonicTimeNanosUnsafe()
await E.runPromise(pause(Duration.nanos(500001n)))
assert(live.monotonicTimeNanosUnsafe() >= start)
const waiting = E.runFork(pause(Duration.seconds(30)))
assert.equal(waiting.pollUnsafe(), undefined)
waiting.interruptUnsafe(77)
const exit = await E.runPromise(Fiber.await(waiting))
assert(Cause.hasInterruptsOnly(exit.cause))
assert.equal(completed, 2)
expected.push(['sleep', yields, completed, ...Cause.interruptors(exit.cause)].join(' '))

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/clock.derp'],
  { cwd: root, encoding: 'utf8', timeout: 30000 })
for (const name of ['clock_readings', 'clock_wall_jump', 'clock_wait_requests', 'clock_sleep_interruption']) {
  assert(output.split('\n').includes('PASS ' + name), output)
}
assert.deepEqual(output.split('\n').filter(line => /^(time|deadline|sleep) /.test(line)), expected)
console.log('PASS Clock', expected.join(' / '))
