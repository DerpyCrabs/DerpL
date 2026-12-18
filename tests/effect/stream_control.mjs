import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Deferred: D, Cause, Exit, Result } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const values = stream => run(S.runCollect(stream))
async function controlled(mode) {
  return run(E.gen(function*() {
    const gate = yield* D.make()
    const first = S.fromEffect(E.gen(function*() {
      yield* D.succeed(gate, 7)
      yield* E.sleep('10 millis')
      return 1
    }))
    return yield* S.runCollect(mode(S.concat(first, S.make(2)), D.await(gate)))
  }))
}
const fiber = (await Promise.all([S.haltWhen, S.interruptWhen, S.mergeEffect].map(controlled))).map(x => x.join('') + '/').join('')
const failed = await run(E.exit(S.runDrain(S.mergeEffect(S.never, E.fail(41)))))
assert.ok(Exit.isFailure(failed) && Cause.hasFails(failed.cause))
assert.equal(failed.cause.reasons[0].error, 41)
assert.deepEqual(await values(S.mergeLeft(S.make(1, 2), S.never)), [1, 2])
assert.deepEqual(await values(S.mergeRight(S.never, S.make(1, 2))), [1, 2])
assert.deepEqual(await values(S.drainFork(S.make(1, 2), S.never)), [1, 2])
const tagged = await values(S.mergeResult(S.make(1), S.fromEffect(E.delay(E.succeed(2), '10 millis'))))
assert.ok(Result.isSuccess(tagged[0]) && Result.isFailure(tagged[1]))
const alternate = (flag, left, right) => E.map(flag ? left : right, value => [value, !flag])
const combine = (await values(S.combine(S.make(1, 2), S.make(10, 20), () => true, alternate))).join('/') + '/'
const chunks = (await values(S.combineArray(S.make(1, 2), S.make(3, 4), () => true, alternate).pipe(S.chunks))).map(items => items.join('') + '/').join('')
const traces = { fiber, combine, chunks }
console.log('Stream control boundaries and custom combinations', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_CONTROL_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_control.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_control_fiber', 'stream_control_background_failure', 'stream_control_merged',
  'stream_control_combine', 'stream_control_chunks', 'stream_control_admission']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
