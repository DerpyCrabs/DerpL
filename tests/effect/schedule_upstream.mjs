import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testArgs } from './backend.mjs'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Deferred, Duration, Effect, Fiber, Schedule } = await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))

function boundaries(policy, calendar = false) {
  const values = [calendar ? 'cron' : 'interval']
  for (const now of [1999.999999, 1999.9999992, 1999.9999996, 1999.9999999999998,
    2000, 2000.0000002, 2000.0000008, 2000.000001]) {
    const step = Effect.runSync(Schedule.toStep(policy))
    if (!calendar) Effect.runSync(step(1000, undefined))
    const [out, delay] = Effect.runSync(step(now, undefined))
    values.push((calendar ? Duration.toNanosUnsafe(out) : out) + '/' + Duration.toNanosUnsafe(delay))
  }
  return values.join(' ')
}

const expected = [
  boundaries(Schedule.fixed('1 second')),
  boundaries(Schedule.windowed('1 second')),
  boundaries(Schedule.cron('* * * * * *', 'UTC'), true)
]

async function endOfTime() {
  const result = await Effect.runPromise(Effect.gen(function* () {
    const latch = yield* Deferred.make()
    const worker = yield* Deferred.await(latch).pipe(
      Effect.repeat(Schedule.cron('0 0 4 8-14 * *', 'UTC')),
      Effect.forkChild
    )
    yield* TestClock.adjust(Infinity)
    yield* Deferred.succeed(latch, undefined)
    return yield* Fiber.join(worker)
  }).pipe(Effect.provide(TestClock.layer())))
  assert.equal(Duration.toNanosUnsafe(result), 0n)
}
await endOfTime()

const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/schedule_upstream.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
assert.deepEqual(output.split('\n').filter(line => /^(interval|cron) /.test(line)), expected)
assert.match(output, /^PASS schedule_cron_end_of_time$/m)
console.log('PASS Schedule virtual timestamps and UTC cron completion')
