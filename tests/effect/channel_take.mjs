import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Exit, Channel: C, Deferred, Fiber } = await import(req.resolve('effect'))
const traces = await E.runPromise(E.scoped(E.gen(function* () {
  let topic = '', recv = ''
  for (const fail of [false, true]) {
    const gate = yield* Deferred.make()
    let reads = 0
    const source = C.fromEffectTake(E.andThen(Deferred.await(gate), E.sync(() => {
      reads++
      if (reads === 1) return [1, 2]
      if (reads === 2) return [3, 4]
      return fail ? Exit.fail(7) : Exit.succeed(55)
    })))
    const bus = yield* C.toPubSubTake(source, { capacity: 1, replay: 1 })
    const drain = E.gen(function* () {
      const result = yield* E.exit(C.runForEach(C.fromPubSubTake(bus), pair =>
        E.sync(() => { topic += pair.join('') })))
      topic += (Exit.isFailure(result) ? result.cause.reasons[0].error : result.value) + '|'
    })
    const first = yield* E.forkChild(drain, { startImmediately: true })
    yield* Deferred.succeed(gate, undefined)
    yield* Fiber.join(first)
    yield* drain
    assert.equal(reads, 3)
  }
  for (const packet of [Exit.succeed('D'), Exit.fail(7)]) {
    const result = yield* E.exit(C.runForEach(C.flattenTake(C.fromArray([[3], packet, [4]])), pair =>
      E.sync(() => { assert.deepEqual(pair, [3]); if (!recv) recv += 'V' })))
    recv += Exit.isFailure(result) ? result.cause.reasons[0].error : result.value
  }
  const receiveFailure = yield* E.exit(C.runDrain(C.fromEffectTake(E.fail(8))))
  recv += receiveFailure.cause.reasons[0].error
  return { DERP_TAKE_TOPIC: topic, DERP_TAKE_RECV: recv }
})).pipe(E.timeout('5 seconds')))
console.log('Channel topic and packet traces', traces)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/channel_take.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, ...traces }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['topic', 'interruption', 'owners']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS channel_take_' + name + '$', 'm'))
}
