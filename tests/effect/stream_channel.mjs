import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Queue: Q, Exit, Stream: S, Channel: C, Sink, Pull } = await import(req.resolve('effect'))
const traces = await E.runPromise(E.scoped(E.gen(function* () {
  const values = S.fromArrays([], [1, 2, 3], [4, 5, 6])
  const [prefix, remaining] = yield* S.peel(values, Sink.take(1))
  assert.equal(remaining.channel, S.toChannel(remaining))
  let channel = prefix.join('') + '|'
  yield* C.runForEach(remaining.channel, chunk => E.sync(() => { channel += chunk.join('') + '|' }))
  let queues = ''
  for (const mode of [0, 1, 2]) {
    const source = C.concat(C.fromArray([4, 4, 4]), mode === 1 ? C.fail(7) : C.end({ result: 4 }))
    const q = yield* C.toQueue(source, { capacity: 1 })
    while (true) {
      const result = yield* E.exit(Q.take(q))
      if (Exit.isFailure(result)) {
        queues += Pull.isDoneCause(result.cause) ? 'E' : result.cause.reasons[0].error
        break
      }
      queues += result.value
      if (mode === 2) break
    }
    queues += '|'
  }
  return { DERP_STREAM_CHANNEL: channel, DERP_CHANNEL_QUEUES: queues }
})).pipe(E.timeout('5 seconds')))
console.log('Stream channel, leftovers and typed queue traces', traces)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_channel.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, ...traces }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['resume', 'release', 'queue']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS stream_channel_' + name + '$', 'm'))
}
