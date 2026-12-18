import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Sink, Result } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const values = stream => run(S.runCollect(stream))
const digits = async stream => (await values(stream)).join('')
const source = S.fromArrays([1, 2], [], [3, 4], [5])
const array = await digits(source.pipe(S.prepend([9]), S.when(E.succeed(true))))
let n = 0
const repeated = S.fromEffectRepeat(E.sync(() => ++n))
const seen = []
await run(S.runForEachWhile(repeated, i => E.sync(() => { seen.push(i); return i < 5 })))
const total = await run(S.runFoldEffect(source, () => 0, (a, b) => E.succeed(a + b)))
assert.equal(total, await run(S.runFold(source, () => 0, (a, b) => a + b)))
const fold = seen.join('') + '/' + total
const prefix = i => i < 5 ? Result.succeed(i * 10) : Result.fail(i)
const filter = await digits(source.pipe(S.filterEffect((v, i) => E.succeed(i % 2 === 0)), S.takeWhileFilter(prefix))) +
  '/' + await digits(S.dropWhileFilter(source, i => i < 3 ? Result.succeed(i) : Result.fail(i)))
const collect = await digits(source.pipe(S.filterMapEffect(i => E.succeed(i === 1 || i === 3 || i === 4 ? Result.succeed(i) : Result.fail(i))), S.collect, S.flattenIterable))
const observer = []
const tapped = S.make(1, 2, 3, 4).pipe(S.tapSink(Sink.forEachWhile(i => E.sync(() => { observer.push(i); return i < 2 }))))
const tap = await digits(tapped) + '/' + observer.join('')
const nested = await digits(S.make(1, 2, 3).pipe(S.map(i => S.make(i, i + 1)), S.flatten, S.map(i => '' + i + i * 2)))
assert.deepEqual(await values(S.fromEffectDrain(E.succeed(12))), [])
assert.deepEqual(await values(S.when(S.fail(12), E.succeed(false))), [])
assert.deepEqual(await values(S.take(S.fromIterableEffectRepeat(E.succeed([1, 2])), 5)), [1, 2, 1, 2, 1])
const traces = { array, fold, filter, collect, tap, nested }
console.log('Stream source, filtering and owned folds', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_SOURCE_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_source.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_source_batch', 'stream_source_once', 'stream_source_failure', 'stream_source_filter',
  'stream_source_fold', 'stream_source_collect', 'stream_source_tap', 'stream_source_nested']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
