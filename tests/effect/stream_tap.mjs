import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Sink, Deferred, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const rendezvous = await run(E.gen(function* () {
  const ack = yield* Deferred.make()
  let observed = 0
  const observer = Sink.forEach(n => E.gen(function* () {
    if (n === 1) yield* Deferred.await(ack)
    observed += n
  }))
  const values = yield* S.runCollect(S.make(1,2,3).pipe(
    S.rechunk(1), S.tapSink(observer), S.tap(n => n === 1 ? Deferred.succeed(ack,undefined) : E.void)
  ))
  return values.join('') + '/' + observed
}))
let first
const earlyValues = await run(S.runCollect(S.make(1,2,3,4).pipe(
  S.rechunk(1), S.tapSink(Sink.take(1).pipe(Sink.mapEffect(xs => E.sync(() => { first = xs[0] }))))
)))
const early = earlyValues.join('') + '/' + first
const failure = await run(E.exit(S.runDrain(S.tapSink(S.empty,Sink.take(1).pipe(Sink.mapEffect(() => E.fail(42)))))))
assert.ok(Exit.isFailure(failure))
const code = String(failure.cause.reasons[0].error)
assert.deepEqual([rendezvous,early,code],['123/6','1234/1','42'])
console.log('Stream.tapSink rendezvous, early observer completion and failure at EOF', rendezvous, early, code)
const result = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/stream_tap.derp'), {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{ ...process.env, DERP_TAP_RENDEZVOUS:rendezvous, DERP_TAP_EARLY:early, DERP_TAP_FAILURE:code }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status,0)
for (const name of ['rendezvous','early','failure','writable','cancel']) {
  assert.match(result.stdout + result.stderr,new RegExp('^PASS stream_tap_' + name + '$','m'))
}
