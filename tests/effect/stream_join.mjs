import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const collect = stream => run(S.runCollect(stream))
const delayed = n => S.fromEffect(E.delay(E.succeed(n), '20 millis'))
const latest = (await collect(S.zipLatestAll(S.make(1, 2, 3), S.make(5), delayed(9))))
  .map(([a, b, c]) => 100 * a + 10 * b + c)
assert.deepEqual(await collect(S.zipLatest(S.never, S.empty)), [])
const race = await collect(S.raceAll(S.fail(13), S.empty, S.never, S.make(7, 8)))
const failed = await run(E.exit(S.runDrain(S.race(S.fail(17), S.fail(19)))))
assert.ok(Exit.isFailure(failed) && Cause.hasFails(failed.cause))
assert.deepEqual(failed.cause.reasons.map(reason => reason.error), [17, 19])
const combine = (a, b) => 10 * a + b
const zip = await collect(S.zipWith(S.fromArrays([1, 2, 3], [4, 5]), S.fromArrays([1, 2], [3, 4]), combine))
const cross = await collect(S.crossWith(S.make(1, 2), S.make(3, 4), combine))
const switched = await collect(S.switchMap(S.make(1, 2, 3), n => n === 3 ? S.make(3) : S.never))
const traces = { latest, race, zip, cross, switch: switched }
console.log('Stream joins, first success and switch', traces)
const env = { ...process.env }
for (const [k, values] of Object.entries(traces)) env['DERP_JOIN_' + k.toUpperCase()] = values.join('/')
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_join.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_latest_barrier', 'stream_race_success', 'stream_zip_chunks', 'stream_cross_restart', 'stream_switch_map', 'stream_latest_reactor', 'stream_join_cancellation']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
