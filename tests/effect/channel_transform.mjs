import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Channel: C, Deferred, Result } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const transform = C.fromTransformStream({
  evaluate: () => new TransformStream({
    transform(value, out) { out.enqueue(value * 2) },
    flush(out) { out.enqueue(9) }
  }),
  onError: () => 17
})
const values = await run(C.runCollect(C.pipeTo(C.fromArray([[1, 2]]), transform)))
assert.deepEqual(values, [[2], [4], [9]])
const failure = await run(E.result(C.runDrain(C.pipeTo(C.fail(1), transform))))
assert.ok(Result.isFailure(failure))
assert.equal(failure.failure, 1)
let joined = false
const end = await run(E.gen(function* () {
  const started = yield* Deferred.make()
  const child = C.fromEffectDone(E.as(Deferred.await(started), 'terminal'))
  const concurrent = C.embedInput(child, upstream => E.gen(function* () {
    const value = yield* upstream
    assert.equal(value, 7)
    yield* Deferred.succeed(started, undefined)
    yield* E.never
  }).pipe(E.ensuring(E.sync(() => { joined = true }))))
  return yield* C.runDrain(C.pipeTo(C.succeed(7), concurrent))
}))
assert.equal(end, 'terminal')
assert.ok(joined)
const traces = { values: values.flat().join('') }
console.log('Embedded input cancellation, scoped transform output, trailer and original failure', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_CHANNEL_TRANSFORM_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/channel_transform.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['channel_transform_pump', 'channel_transform_failures', 'channel_transform_open', 'channel_embed_cancel', 'channel_transform_blocked_writer']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
