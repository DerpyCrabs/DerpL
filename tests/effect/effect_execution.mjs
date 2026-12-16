import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Duration, Option, Clock } = await import(req.resolve('effect'))
let calls = 0
const n = await E.runPromise(E.eventually(E.suspend(() => ++calls < 4 ? E.fail(3) : E.succeed(calls))))
let steps = 0
const end = await E.runPromiseExit(E.forever(E.suspend(() => ++steps === 5 ? E.fail(9) : E.succeed('iteration'))))
const expected = [n, steps, end.cause.reasons[0].error, E.runSync(E.as(E.succeed(8), 7))].join('')
assert.equal(E.runSync(E.isSuccess(E.succeed(8))), true)
assert.equal(E.runSync(E.isFailure(E.fail(2))), true)
assert.equal(E.runSyncExit(E.isSuccess(E.die(3))).cause.reasons[0].defect, 3)
assert.equal((await E.runPromiseExit(E.eventually(E.die(6)))).cause.reasons[0].defect, 6)
let nanos = 1n
const clock = { monotonicTimeNanosUnsafe() { const n = nanos; nanos += 7n; return n } }
const timed = E.runSync(E.provideService(E.timed(E.succeed('measured')), Clock.Clock, clock))
assert.equal(Duration.toNanosUnsafe(timed[0]), 7n)
assert.equal(timed[1], 'measured')
assert.equal(await E.runPromise(E.delay(E.succeed(3), 2)), 3)
let started = false
assert(Option.isNone(await E.runPromise(E.timeoutOption(E.delay(E.sync(() => { started = true }), 1000), 1))))
assert(!started)
assert(Option.isNone(await E.runPromise(E.timeoutOption(E.never, 1))))
const stdout = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/effect_execution.derp'] : ['test','tests/pass/effect_execution.derp','--sanitize'],
  {cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'})
assert.deepEqual(stdout.split('\n').filter(line => /^[0-9]+$/.test(line)), [expected])
assert.match(stdout, /^PASS delay_cancellation$/m)
console.log('PASS timed ownership, control flow and cancellation', expected)
