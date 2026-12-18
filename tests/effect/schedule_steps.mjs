import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schedule: S, Cron, Exit, Result, Duration: D } = await import(req.resolve('effect'))
const parts = []
let taps = 0
let modified = 0
const policy = S.identity().pipe(
  S.modifyDelay(meta => E.succeed(10 + meta.attempt)),
  S.while(meta => meta.attempt <= 2),
  S.tap(() => E.sync(() => { taps++ })),
  S.modifyDelay(meta => E.sync(() => { modified++; return 2 * D.toMillis(meta.duration) })),
  S.map(meta => {
    parts.push(meta.output + '/' + D.toMillis(meta.duration))
    return meta.output * 2
  })
)
const action = E.map(S.CurrentMetadata, meta => meta.output / 2 + 1)
const result = await E.runPromise(E.scheduleFrom(action, 3, policy))
assert.equal(result, 10)
assert.equal(taps, 2)
assert.equal(modified, 2)
assert.deepEqual(parts, ['3/22', '4/24', '5/0'])
let calls = 0
E.runSync(E.schedule(E.sync(() => { calls++ }), S.once))
assert.equal(calls, 1)
E.runSync(E.gen(function* () {
  const passthrough = yield* S.toStepWithSleep(S.passthrough(S.recurs(1)))
  assert.equal(yield* passthrough(9), 9)
  assert.ok(Exit.isFailure(yield* E.exit(passthrough(8))))
  const varied = yield* S.toStep(S.jittered(S.spaced(1000)))
  const [out, delay] = yield* varied(0, undefined)
  assert.equal(out, 0)
  assert.ok(D.toMillis(delay) >= 800 && D.toMillis(delay) <= 1200)
}))
const data = [
  ['* * * * *', 0], ['2/7 0-5 * * * *', 5], ['0 0 29 FeB *', 1709164800],
  ['0 9 * JAN,MAR MON-fri', 0], ['0 0 2 * sun', 0], ['0 0 */2 * sun', 0],
  ['0 0 * * 7', 0], ['45 23 * * *', -2000]
]
const calendar = data.map(([text, now]) => {
  const step = E.runSync(S.toStep(S.cron(text, 'UTC')))
  const [value, delay] = E.runSync(step(now * 1000, undefined))
  assert.equal(D.toMillis(value), D.toMillis(delay))
  return D.toMillis(value) / 1000 + now
})
for (const now of [1774742400, 1792886340, 1792888200, 1792891800]) {
  for (const onDstOverlap of ['earlier', 'later', 'both']) {
    const cron = Cron.parseUnsafe('30 2 * * *', 'Europe/Berlin', { onDstOverlap })
    calendar.push(Cron.next(cron, now * 1000).getTime() / 1000)
  }
}
for (const bad of ['* * * *', '60 * * * *', '*/0 * * * *', '0 9-7 * * *', '0 0 * nov, *', '0 0 * * 8']) {
  assert.ok(Result.isFailure(Cron.parse(bad, 'UTC')))
}
console.log('Effect schedule transformations', parts, 'calendar occurrences', calendar.length)
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/schedule_steps.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SCHEDULE_STEPS: parts.join(',') + ',', DERP_SCHEDULE_CALENDAR: calendar.join(',') + ',' }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['schedule_step_composition', 'schedule_step_errors_and_terminal', 'schedule_step_jitter',
  'schedule_calendar', 'schedule_calendar_errors']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
