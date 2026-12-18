import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Exit, Result } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const source = S.range(1, 6).pipe(S.rechunk(1))
const readAll = streams => E.all(streams.map(s => S.runCollect(s)), { concurrency: 'unbounded' })
const split = n => n % 2 === 0 ? Result.succeed(String(n)) : Result.fail(n)
const halves = await run(E.flatMap(S.partitionEffect(source, n => E.succeed(split(n)), { capacity: 3 }), readAll))
assert.deepEqual(halves, await run(E.flatMap(S.partition(source, split), readAll)))
assert.deepEqual(halves, await run(E.flatMap(S.partitionQueue(source, split), qs => readAll(qs.map(q => S.fromQueue(q))))))
const readers = await run(E.flatMap(S.broadcastN(source, { n: 3, capacity: 1 }), readAll))
const counts = await run(E.forEach([Number.NaN, -1, 0.5, 1.9, 2.9], n =>
  E.map(S.broadcastN(S.empty, { n, capacity: 1 }), streams => streams.length)))
assert.deepEqual(counts, [0, 0, 0, 1, 2])
const groups = []
const ended = await run(E.exit(S.groupBy(S.concat(source, S.fail(7)), n => E.succeed([n % 2, String(n)]), { bufferSize: 3 })
  .pipe(S.runForEach(([k, sub]) => E.map(S.runCollect(sub), values => groups.push(k + '=' + values.join('')))))))
assert.ok(Exit.isFailure(ended) && Cause.hasFails(ended.cause))
const traces = {
  counts: counts.join(''),
  partition: halves.map(v => v.join('')).join('/'),
  broadcast: readers[0].map((_, i) => readers.map(v => v[i]).join('')).join(''),
  keys: [...groups, ended.cause.reasons[0].error].join('/')
}
console.log('Stream partitions, group keys and reserved readers', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_GROUP_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_groups.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_partition', 'stream_partition_cancel', 'stream_groups', 'stream_group_expiry',
  'stream_broadcast_counts', 'stream_broadcast_reserved', 'stream_broadcast_closed']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
