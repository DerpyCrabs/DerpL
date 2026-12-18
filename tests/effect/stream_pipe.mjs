import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Channel: C, Sink, Result, Cause, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const collect = stream => run(S.runCollect(stream))
const source = S.concat(S.fromArrays([1, 2], [3]), S.fail(17))
const receiver = C.identity().pipe(
  C.map(chunk => chunk.map(n => n * 2)),
  C.catch(error => C.fromArray([[error], [41]]))
)
const recovery = await collect(S.pipeThroughChannel(source, receiver))
const strict = await run(E.exit(S.runCollect(S.pipeThroughChannelOrFail(source, receiver))))
assert.ok(Exit.isFailure(strict) && Cause.hasFails(strict.cause))
const input = S.fromArrays([1, 2, 3, 4], [5])
const suffix = await run(E.scoped(E.gen(function* () {
  const [values, tail] = yield* S.peel(input, Sink.take(2))
  const rest = yield* S.runCollect(tail)
  const leftover = yield* S.runCollect(S.pipeThrough(input, Sink.take(2)))
  return [values.reduce((sum, n) => sum + n, 0), ...rest, ...leftover]
})))
const branches = S.empty.pipe(
  S.orElseIfEmpty(() => S.concat(S.make(1), S.fail(7))),
  S.catchIf(error => error === 7, error => S.concat(S.make(error), S.die(12))),
  S.catchDefect(defect => S.make(defect))
)
const switched = await collect(branches)
const hooks = []
const observed = S.make('owner', 'owner').pipe(
  S.onStart(E.sync(() => { hooks.push(11) })),
  S.onFirst(() => E.sync(() => { hooks.push(12) })),
  S.tap(item => E.suspend(() => {
    hooks.push(item.length)
    return hooks.length === 4 ? E.fail(7) : E.void
  })),
  S.tapError(error => E.suspend(() => { hooks.push(error); return E.fail(19) }))
)
const failed = await run(E.result(S.runDrain(observed)))
assert.ok(Result.isFailure(failed) && failed.failure === 19)
const result = (await collect(S.result(S.concat(S.make(1, 2), S.fail(8))))).map(
  wrapped => Result.isSuccess(wrapped) ? wrapped.success : -wrapped.failure
)
const traces = { recovery, suffix, switch: switched, hooks, result }
console.log('Stream channel, sink suffix and cause transitions', traces)
const env = { ...process.env }
for (const [k, values] of Object.entries(traces)) env['DERP_PIPE_' + k.toUpperCase()] = values.join('/')
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_pipe.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_pipe_continue', 'stream_pipe_strict', 'stream_peel_and_pipe', 'stream_switch_cause', 'stream_observe_exit', 'stream_materialize']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
