import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Deferred, Effect, Exit, Option, Stream } = await import(req.resolve('effect'))
const actual = await Effect.runPromise(Effect.gen(function* () {
  const trace = []
  for (const unordered of [false, true]) {
    const second = yield* Deferred.make()
    const source = Stream.make(1, 2).pipe(Stream.mapEffect((n, i) => {
      if (i === 0) return Deferred.await(second).pipe(Effect.as(n))
      return unordered ? Effect.succeed(n) : Deferred.succeed(second, 1).pipe(Effect.as(n))
    }, { concurrency: 2, unordered }))
    let digits = 0
    yield* Stream.runForEach(source, n => {
      digits = digits * 10 + n
      return unordered && n === 2 ? Deferred.succeed(second, 1) : Effect.void
    })
    trace.push(digits)
  }
  let released = 0
  const children = Array.from({ length: 4 }, (_, i) =>
    Stream.make(10 * i + 1, 10 * i + 2).pipe(Stream.ensuring(Effect.sync(() => { released++ }))))
  const latest = [0, 0, 0, 0]
  yield* Stream.runForEach(Stream.mergeAll(children, { concurrency: 2, bufferSize: 0 }), value => {
    const i = Math.floor(value / 10)
    latest[i] = latest[i] * 100 + value
    return Effect.void
  })
  // Interleaving across sources is unspecified, per-source order is observable.
  trace.push(...latest, released)
  for (const unordered of [false, true]) {
    const source = Stream.concat(Stream.make(1, 2), Stream.fail(17)).pipe(
      Stream.mapEffect(n => Effect.succeed(n), { concurrency: 3, unordered }))
    let sent = 0
    const terminal = yield* Effect.exit(Stream.runForEach(source, n => Effect.sync(() => { sent += n })))
    trace.push(sent, Option.getOrThrow(Exit.findErrorOption(terminal)))
  }
  for (const haltStrategy of ['left', 'right', 'either']) {
    const [left, right] = haltStrategy === 'right' ? [Stream.never, Stream.empty] : [Stream.empty, Stream.never]
    assert.deepEqual(yield* Stream.runCollect(Stream.merge(left, right, { haltStrategy })), [])
  }
  const failed = Stream.make(1, 2).pipe(Stream.mapEffect(
    n => n === 1 ? Effect.never : Effect.fail(9), { concurrency: 2 }))
  const exit = yield* Effect.exit(Stream.runCollect(failed))
  assert.equal(Option.getOrThrow(Exit.findErrorOption(exit)), 9)
  return trace.join(' ')
}).pipe(Effect.timeout(5000)))
assert.equal(actual, '12 21 102 1112 2122 3132 4 3 17 3 17')
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_concurrent.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_STREAM: actual },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['effect_stream', 'merge_halt_interrupts_blocked_inner', 'ordered_failure_wakes_driver']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
