import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Schedule, Channel: C, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const channel = C.Do.pipe(C.bind('a', () => C.fromArray([1, 2])),
  C.bind('b', row => C.succeed(row.a + 1)), C.let('c', row => row.a + row.b))
const stream = S.Do.pipe(S.bind('a', () => S.make(1, 2)),
  S.bind('b', row => S.succeed(row.a + 1)), S.bindEffect('c', row => E.succeed(row.a + row.b)))
const records = await run(C.runCollect(channel))
assert.deepEqual(records, await run(S.runCollect(stream)))
for (const [m, source] of [[S, S.make(1, 2)], [C, C.fromArray([1, 2])]]) {
  const withField = m.let(m.bindTo(source, 'a'), 'b', row => row.a + 1)
  assert.deepEqual(await run(m.runCollect(withField)), [{ a: 1, b: 2 }, { a: 2, b: 3 }])
  const result = await run(E.exit(E.timeout(m.runDrain(m.never), '10 millis')))
  assert.ok(Exit.isFailure(result))
}
const schedule = C.fromSchedule(Schedule.recurs(2))
const tick = (await run(C.runCollect(schedule))).join('') + '/' + await run(C.runDrain(schedule))
const paced = C.schedule(C.fromArray([1, 2, 3]), Schedule.recurs(1))
assert.deepEqual(await run(C.runCollect(paced)), [1])
assert.equal(await run(C.runDrain(paced)), 1)
const effects = S.take(S.forever(S.flattenEffect(S.make(E.succeed(3), E.succeed(4)))), 5)
assert.deepEqual(await run(S.runCollect(S.as(effects, 8))), [8, 8, 8, 8, 8])
const traces = {
  rows: records.map(({ a, b, c }) => String(a) + b + c + '/').join(''),
  tick, forever: (await run(S.runCollect(effects))).join('')
}
console.log('Stream and channel bindings, effect projection, finite scheduling and repetition', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_CHANNEL_BIND_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_bind.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['channel_bind_records', 'channel_bind_concurrent', 'channel_bind_failures', 'channel_scheduled', 'channel_repeated']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
