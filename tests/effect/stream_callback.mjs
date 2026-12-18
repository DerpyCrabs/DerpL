import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Exit, Queue: Q, PubSub } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const scope = []
await run(S.runForEach(S.callback(queue => E.gen(function* () {
  yield* E.addFinalizer(() => E.sync(() => scope.push('/')))
  for (const n of [1, 2, 3]) yield* Q.offer(queue, n)
  yield* Q.end(queue)
}), { bufferSize: 0 }), n => E.sync(() => scope.push(n))))
let registered
let removed = 0
const target = {
  addEventListener(type, listener, options) {
    registered = [type, listener, options]
    listener('x')
    listener('y')
  },
  removeEventListener(...args) {
    assert.deepEqual(args, registered)
    removed++
  }
}
assert.deepEqual(await run(S.runCollect(S.fromEventListener(target, 'item', { once: true }))), ['x'])
assert.equal(removed, 1)
const prefix = []
const ended = await run(E.exit(S.runForEach(S.callback(queue =>
  E.andThen(Q.offer(queue, 5), E.fail(6))), n => E.sync(() => prefix.push(n)))))
assert.ok(Exit.isFailure(ended) && Cause.hasFails(ended.cause))
assert.deepEqual([...prefix, ended.cause.reasons[0].error], [5, 6])
const source = S.fromArrays([1, 2], [3, 4])
const chunks = await run(S.runCollect(S.chunks(S.bufferArray(source, { capacity: 1 }))))
assert.deepEqual(await run(S.runCollect(S.buffer(source, { capacity: 1 }))), [1, 2, 3, 4])
await run(E.gen(function* () {
  const sub = yield* S.toPubSub(S.make(12, 13), { capacity: 2, replay: 2, shutdownOnEnd: false })
  const reader = yield* PubSub.subscribe(sub)
  assert.deepEqual([yield* PubSub.take(reader), yield* PubSub.take(reader)], [12, 13])
  assert.equal(yield* PubSub.isShutdown(sub), false)
  const bad = yield* S.toPubSub(S.fail(39), { capacity: 2 })
  yield* PubSub.awaitShutdown(bad)
}))
const traces = { scope: scope.join(''), buffer: chunks.map(c => c.join('') + '/').join('') }
console.log('Stream callback release, once, failure, raw topics and chunk buffering', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_CALLBACK_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_callback.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_callback_scope', 'stream_callback_once', 'stream_callback_failures',
  'stream_buffer_chunks', 'stream_raw_pubsub']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
