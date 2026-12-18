import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Queue, Scope, Sink, Stream } = await import(req.resolve('effect'))
const show = exit => exit.cause
  ? exit.cause.reasons.map(r => r._tag[0] + (r.error ?? r.defect)).join('')
  : String(exit.value)

let expected = ''
for (const capacity of [0, 1]) {
  for (const reject of [false, true]) {
    for (const cleanup of [false, true]) {
      let reads = 0, producer, queue, ended = false
      // Queue.offer registers its waiter before notifying the supervisor.
      const supervisor = {
        onStart() {},
        onBlock(fiber, target) {
          if (fiber === producer && Queue.isQueue(target)) queue = target
        },
        onUnblock() {},
        onEnd(fiber) { if (fiber === producer) ended = true }
      }
      const source = Stream.fromEffectRepeat(E.withFiber(fiber => {
        producer = fiber
        return E.succeed([++reads, 0])
      })).pipe(Stream.flattenArray)
      const sink = Sink.fromTransform((pull, scope) => E.gen(function* () {
        yield* Scope.addFinalizerExit(scope, exit => E.suspend(() => {
          assert.equal(queue.state.offers.size, 1)
          assert.equal(queue.messages.length, capacity)
          assert.equal(ended, false)
          expected += queue.messages.length + show(exit)
          return cleanup ? E.die(9) : E.void
        }))
        const [head, ...rest] = yield* pull
        assert.deepEqual(rest, [0])
        while (reads < capacity + 2 || !queue?.state.offers?.size) yield* E.yieldNow
        if (reject) return yield* E.fail(7)
        return [head, rest]
      }))
      const buffered = Stream.bufferArray(source, { capacity })
      const exit = await E.runPromiseExit(Stream.run(buffered, sink).pipe(E.withSupervisor(supervisor), E.timeout(5000)))
      assert.equal(reads, capacity + 2)
      assert.equal(ended, true)
      assert.equal(queue.state._tag, 'Done')
      assert.equal(queue.messages.length, 0)
      expected += '/' + show(exit) + '|'
    }
  }
}

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/stream_buffer_sink.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
assert.match(combined, /^PASS stream_buffer_sink$/m)
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9FD/|]+$/.test(line)), [expected])
