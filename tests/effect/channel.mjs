import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Channel: C, Result: R, Option: O, Exit, Cause } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const hooks = [0, 0, 0, 0]
const observe = ch => ch.pipe(
  C.onStart(E.sync(() => { hooks[0]++ })),
  C.onFirst(() => E.sync(() => { hooks[1]++ })),
  C.onEnd(E.sync(() => { hooks[2]++ })),
  C.onError(() => E.sync(() => { hooks[3]++ }))
)
const source = (items, done) => observe(C.fromIterator(function* () {
  yield* items
  return done
})).pipe(
  C.filterMapEffect(n => E.succeed(n % 2 ? R.succeed(2 * n) : R.fail(n))),
  C.mapDoneEffect(n => E.succeed(n + 2))
)
const series = observe(C.fail(19)).pipe(
  C.catchIf(e => e === 19, () => observe(C.empty)),
  C.orElseIfEmpty(() => source([1, 2, 3], 7)),
  C.concatWith(done => source([done], 10))
)
const values = []
const done = await run(C.runDrain(C.tap(series, v => E.sync(() => { values.push(v) }))))
const branches = [...values, done, ...hooks, values.length]
const chunks = C.fromIteratorArray(function* () { yield* [2, 4, 6, 7, 9, 10, 11]; return 41 }, 3).pipe(
  C.filterMapArrayEffect(n => E.succeed(n % 2 ? R.succeed(n * 2) : R.fail(n))),
  C.flattenArray
)
const chunkValues = await run(C.runCollect(chunks))
const chunkSum = await run(C.runFoldEffect(chunks, () => 0, (total, n) => E.succeed(total + n)))
const chunkTrace = [...chunkValues, chunkSum, await run(C.runDrain(chunks))]
const flat = C.fromIterator(function* () { yield* [2, 4, 6]; return 5 }).pipe(
  C.flatMap(v => C.fromArray([v, v + 1]))
)
const expanded = [O.getOrThrow(await run(C.runHead(flat))), O.getOrThrow(await run(C.runLast(flat))), await run(C.runDrain(flat))]
const protectedChannel = C.pipeToOrFail(C.fail(10), C.catch(C.identity(), () => C.succeed(0)))
const failure = await run(E.exit(C.runDrain(protectedChannel)))
assert.ok(Exit.isFailure(failure) && Cause.hasFails(failure.cause))
const scan = C.scanEffect(C.map(C.succeed(4), n => n * 2), 3, (total, n) => E.succeed(total + n))
assert.deepEqual(await run(C.runCollect(scan)), [3, 11])
console.log('Channel sequencing, hooks, chunks and nested completion', branches, chunkTrace, expanded)
const checked = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_CHANNEL_SERIES: branches.join('/'), DERP_CHANNEL_CHUNKS: chunkTrace.join('/'), DERP_CHANNEL_FLAT: expanded.join('/') }
})
if (checked.error) throw checked.error
process.stdout.write(checked.stdout)
process.stderr.write(checked.stderr)
assert.equal(checked.status, 0)
for (const name of ['channel_series', 'channel_chunks_and_sink', 'channel_flatten', 'channel_recovery']) {
  assert.match(checked.stdout + checked.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
const hosted = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_hosted.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (hosted.error) throw hosted.error
process.stdout.write(hosted.stdout)
process.stderr.write(hosted.stderr)
assert.equal(hosted.status, 0)
for (const name of ['channel_queue', 'channel_pubsub', 'channel_interrupt', 'channel_halt_and_close', 'channel_cancel_pending']) {
  assert.match(hosted.stdout + hosted.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
