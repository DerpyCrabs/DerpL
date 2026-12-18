import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Queue: Q, Exit, PubSub, Channel: C } = await import(req.resolve('effect'))
const traces = await E.runPromise(E.scoped(E.gen(function* () {
  let callback = '', topic = ''
  for (const mode of [0, 1, 2]) {
    const constructor = mode === 1 ? C.callbackArray : C.callback
    let released = false
    const source = constructor(q => E.gen(function* () {
      const remaining = yield* Q.offerAll(q, [1, 2, 3])
      assert.deepEqual(remaining, mode === 1 ? [3] : [])
      if (mode === 2) return yield* E.fail(7)
      yield* E.addFinalizer(() => E.sync(() => { released = true }))
      yield* Q.end(q)
      assert(!released)
    }), { bufferSize: 2, strategy: mode === 1 ? 'dropping' : 'suspend' })
    const exit = yield* E.exit(C.runForEach(source, n => E.sync(() => {
      assert(!released)
      callback += mode === 1 ? n.join('') : n
    })))
    if (Exit.isFailure(exit)) callback += exit.cause.reasons[0].error
    assert.equal(released, mode !== 2)
    if (released) callback += 'R'
    callback += '|'
  }
  for (const scalar of [false, true]) {
    for (const shutdownOnEnd of [false, true]) {
      let finished = false
      const source = C.concat(scalar ? C.fromArray([1, 2, 3]) : C.succeed([1, 2, 3]),
        C.endSync(() => { finished = true; return 8 }))
      const make = scalar ? C.toPubSub : C.toPubSubArray
      const bus = yield* make(source, { capacity: 3, replay: 2, shutdownOnEnd })
      if (shutdownOnEnd) yield* PubSub.awaitShutdown(bus)
      while (!finished) yield* E.yieldNow
      if (yield* PubSub.isShutdown(bus)) topic += 'X'
      else topic += (yield* PubSub.takeAll(yield* PubSub.subscribe(bus))).join('')
      topic += '|'
    }
  }
  return { DERP_CHANNEL_CB: callback, DERP_RAW_TOPIC: topic }
})).pipe(E.timeout('5 seconds')))
console.log('Channel callbacks and raw topics', traces)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_callback.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, ...traces }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['batches', 'cutoff', 'topics']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS channel_callback_' + name + '$', 'm'))
}
