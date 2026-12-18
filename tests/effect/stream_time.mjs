import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Schedule } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const collect = stream => run(S.runCollect(stream))
const debounce = []
await run(S.runForEach(S.debounce(S.concat(S.make(1, 2, 3), S.fail(17)), '1 minute'),
  n => E.sync(() => { debounce.push(n) })).pipe(E.catch(e => E.sync(() => { debounce.push(e) }))))
const fallback = await collect(S.timeoutOrElse(S.concat(S.make(2), S.never), {
  duration: '20 millis', orElse: () => S.make(9)
}))
const enforce = await collect(S.throttleEffect(S.fromArrays([2], [2], [1], [3]), {
  units: 3, duration: '1 hour', burst: 1, strategy: 'enforce', cost: ([n]) => E.succeed(n)
}))
const ready = S.concat(S.make(1), S.fromEffect(E.delay(E.succeed(2), '70 millis')))
const groups = (await collect(S.groupedWithin(S.concat(ready, S.make(3, 4)), 2, '15 millis')))
  .map(chunk => chunk.reduce((a, n) => 10 * a + n, 0))
const twice = Schedule.recurs(2)
let calls = 0
const schedule = [
  ...await collect(S.fromEffectSchedule(E.sync(() => ++calls), twice)),
  ...await collect(S.repeatElements(S.make(5, 7), twice)),
  ...await collect(S.schedule(S.make(11, 12, 13, 14), twice))
]
const repeat = await collect(S.repeat(S.make(1, 2), twice))
const traces = { debounce, fallback, enforce, groups, schedule, repeat }
console.log('Stream timing and finite schedules', traces)
const env = { ...process.env }
for (const [k, values] of Object.entries(traces)) env['DERP_TIMED_' + k.toUpperCase()] = values.join('/')
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_time.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['stream_debounce_failure', 'stream_timeout_switch', 'stream_rate_limit', 'stream_grouped_within', 'stream_recurrence', 'stream_repeat_source']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
