import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Exit, Deferred } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const refs = []
await run(E.gen(function* () {
  let starts = 0
  let closes = 0
  const source = S.concat(S.fromEffect(E.sync(() => ++starts)), S.never)
    .pipe(S.ensuring(E.sync(() => closes++)))
  const shared = yield* S.share(source, { capacity: 2, replay: 1 })
  assert.equal(starts, 0)
  for (const n of [1, 2]) {
    yield* E.scoped(E.gen(function* () {
      const first = yield* S.toPull(shared)
      refs.push(...yield* first)
      refs.push(...yield* S.runCollect(S.take(shared, 1)))
      assert.equal(closes, n - 1)
    }))
    assert.equal(closes, n)
  }
}))
await run(E.gen(function* () {
  let starts = 0
  const finished = yield* Deferred.make()
  const source = S.concat(S.fromEffect(E.sync(() => ++starts)), S.never)
    .pipe(S.ensuring(Deferred.succeed(finished, undefined)))
  const shared = yield* S.share(source, { capacity: 2, replay: 1, idleTimeToLive: '100 millis' })
  for (const n of [1, 1, 2]) {
    if (n === 2) yield* Deferred.await(finished)
    assert.deepEqual(yield* S.runCollect(S.take(shared, 1)), [n])
  }
}))
await run(E.gen(function* () {
  let starts = 0
  const source = S.concat(S.fromEffect(E.sync(() => { starts++; return 3 })), S.fail(17))
  const shared = yield* S.share(source, { capacity: 1, replay: 1, idleTimeToLive: '1 second' })
  for (let i = 0; i < 2; i++) {
    const seen = []
    const result = yield* E.exit(S.runForEach(shared, n => E.sync(() => seen.push(n))))
    assert.ok(Exit.isFailure(result) && Cause.hasFails(result.cause))
    assert.deepEqual([...seen, result.cause.reasons[0].error], [3, 17])
  }
  assert.equal(starts, 1)
}))
const traces = { refs: refs.join('') }
console.log('Stream share acquisition, replay, last release, idle expiry and sticky failure', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_SHARE_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_share.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_share_refcount', 'stream_share_ttl', 'stream_share_terminal', 'stream_share_concurrent']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
