import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Exit, Channel, Pull, Context } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const feed = S.fromArrays([1, 2], [3, 4])
const iterator = S.toAsyncIterable(feed)[Symbol.asyncIterator]()
const responses = await Promise.all(Array.from({ length: 6 }, () => iterator.next()))
assert.deepEqual(responses.map(r => r.done), [false, false, false, false, true, true])
const chunks = responses.filter(r => !r.done).map(r => r.value)
assert.deepEqual(await Array.fromAsync(S.toReadableStream(feed)), chunks)
let opens = 0
let closes = 0
async function * input () {
  opens++
  try { yield 1; yield 2; return 9 } finally { closes++ }
}
assert.deepEqual(await run(S.runCollect(S.take(S.fromAsyncIterable(input(), e => e), 1))), [1])
assert.equal(closes, 1)
await run(E.gen(function* () {
  const pull = yield* Channel.toPullScoped(Channel.fromAsyncIterable(input(), e => e), yield* E.scope)
  assert.deepEqual([yield* pull, yield* pull], [1, 2])
  const end = yield* E.exit(pull)
  assert.ok(Exit.isFailure(end) && Pull.isDoneCause(end.cause))
  assert.equal(end.cause.reasons[0].error.value, 9)
}))
assert.equal(opens, 2)
assert.equal(closes, 2)
for (const unlock of [false, true]) {
  let cancelled = 0
  const stream = new ReadableStream({
    start (controller) { controller.enqueue('a'); controller.enqueue('b') },
    cancel () { cancelled++ }
  })
  const source = S.fromReadableStream({ evaluate: () => stream, onError: e => e, releaseLockOnEnd: unlock })
  assert.deepEqual(await run(S.runCollect(S.take(source, 1))), ['a'])
  assert.equal(stream.locked, false)
  assert.equal(cancelled, unlock ? 0 : 1)
  await stream.cancel()
}
const factor = Context.Service('factor')
const services = Context.make(factor, 9)
const envFeed = S.service(factor)
assert.deepEqual(await Array.fromAsync(S.toAsyncIterableWith(envFeed, services)), [9])
assert.deepEqual(await Array.fromAsync(S.toReadableStreamWith(envFeed, services)), [9])
for (const convert of [S.toAsyncIterableEffect, S.toReadableStreamEffect]) {
  const source = await run(E.provideService(convert(envFeed), factor, 9))
  assert.deepEqual(await Array.fromAsync(source), [9])
}
for (const throwing of [false, true]) {
  const started = Promise.withResolvers()
  let released = 0
  const blocked = S.fromEffect(E.andThen(E.sync(() => started.resolve()), E.never))
    .pipe(S.ensuring(E.sync(() => released++)))
  const iter = S.toAsyncIterable(blocked)[Symbol.asyncIterator]()
  const next = iter.next()
  await started.promise
  if (throwing) await assert.rejects(iter.throw(new Error('stop')), /stop/)
  else await iter.return()
  assert.equal((await next).done, true)
  assert.equal(released, 1)
}
const traces = { chunks: chunks.join('') }
console.log('Stream reader serialization, lazy release, iterator return and pending cancellation', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_READER_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_reader.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_reader_chunks', 'stream_reader_early_return', 'stream_reader_timeout_resume',
  'stream_reader_interrupt', 'stream_reader_serial', 'stream_reader_reentrant', 'stream_reader_context']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
