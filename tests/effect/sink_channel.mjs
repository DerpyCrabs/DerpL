import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Sink, Channel: C, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const source = S.fromArrays([1, 2, 3], [4])
const roundtrip = sink => Sink.fromChannel(Sink.toChannel(sink))
assert.equal(await run(S.run(source, roundtrip(Sink.sum))), 10)
const chunk = Sink.fromTransform(Ep => E.map(Ep, ([head, ...tail]) => [String(head), tail.map(String)]))
const suffix = await run(S.run(S.make(1, 2, 3), Sink.flatMap(roundtrip(chunk),
  first => Sink.map(Sink.collect(), rest => first + '/' + rest.join('')))))
const collected = await run(S.run(source, Sink.make()(
  S.filter(n => n % 2 === 0), S.map(n => n * 2), S.runCollect)))
const batch = []
await run(S.runForEachArray(source, values => E.sync(() => batch.push(values.join('') + '/'))))
for (const [stream, sink, error] of [[S.fail(8), Sink.sum, 8], [source, Sink.fail(9), 9]]) {
  const result = await run(E.exit(S.run(stream, roundtrip(sink))))
  assert.ok(Exit.isFailure(result))
  assert.equal(result.cause.reasons[0].error, error)
}
let reads = 0
const result = await run(E.exit(E.timeout(S.run(S.fromEffect(E.sync(() => ++reads)), Sink.never), '10 millis')))
assert.ok(Exit.isFailure(result))
assert.equal(reads, 0)
assert.equal(await run(C.runDrain(C.drain(C.fromEffectDone(E.succeed('terminal'))))), 'terminal')
assert.equal(await run(C.runDrain(C.fromEffectDrain(E.succeed('discard')))), undefined)
const traces = { suffix, batch: batch.join(''), pipeline: collected.join('') }
console.log('Sink transform, channel completion, pipeline, nonempty chunks and failure isolation', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_SINK_CHANNEL_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/sink_channel.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['sink_channel_transform', 'sink_channel_round_trip', 'sink_channel_failure', 'sink_channel_never', 'sink_channel_owned_terminal', 'sink_channel_pipeline']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
