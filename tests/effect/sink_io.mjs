import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Exit, Queue, PubSub, Stream: S, Sink } = await import(req.resolve('effect'))
const err = exit => exit.cause.reasons[0].error

const trace = await E.runPromise(E.scoped(E.gen(function* () {
  let queue = '', pubsub = '', lazy = '', writer = '', scoped = '', take = ''
  const data = S.make(1, 2, 3, 4)
  for (let mode = 0; mode < 5; mode++) {
    const q = yield* (mode === 3 ? Queue.dropping(2) : mode === 4 ? Queue.sliding(2) : Queue.bounded(4))
    const input = mode === 1 || mode === 2 ? S.concat(data, S.fail(7)) : data
    const result = yield* E.exit(mode === 2 ? S.runIntoQueue(input, q) : S.run(input, Sink.fromQueue(q)))
    assert.equal(Exit.isFailure(result), mode === 1)
    if (mode === 1) {
      queue += (yield* Queue.takeAll(q)).join('')
      assert.equal(yield* Queue.offer(q, 9), true)
      queue += 'O'
    } else {
      const read = yield* E.exit(S.runForEach(S.fromQueue(q), x => E.sync(() => { queue += x })))
      queue += Exit.isFailure(read) ? err(read) : 'E'
    }
    queue += '|'
  }
  for (let mode = 0; mode < 4; mode++) {
    const bus = yield* PubSub.bounded({ capacity: 4, replay: 2 })
    const sub = yield* PubSub.subscribe(bus)
    const input = mode % 2 ? S.concat(data, S.fail(8)) : data
    const result = yield* E.exit(mode < 2 ? S.run(input, Sink.fromPubSub(bus)) :
      S.runIntoPubSub(input, bus, { shutdownOnEnd: true }))
    if (Exit.isFailure(result)) pubsub += 'F'
    if (yield* PubSub.isShutdown(bus)) pubsub += 'X'
    else {
      pubsub += (yield* PubSub.takeAll(sub)).join('')
      pubsub += (yield* S.runCollect(S.take(S.fromPubSub(bus), 2))).join('')
    }
    pubsub += '|'
  }
  for (const end of [Exit.succeed(undefined), Exit.fail(7)]) {
    const bus = yield* PubSub.bounded({ capacity: 4, replay: 1 })
    yield* PubSub.publish(bus, [3])
    yield* PubSub.end(bus, end)
    const result = yield* E.exit(S.runForEach(S.fromPubSubTake(bus), x => E.sync(() => { pubsub += x })))
    pubsub += (Exit.isFailure(result) ? err(result) : 'E') + '|'
  }
  for (let mode = 0; mode < 4; mode++) {
    const stream = S.suspend(() => {
      lazy += 'O'
      return S.unwrap(mode === 1 ? E.fail(8) : E.succeed(
        mode === 2 ? S.concat(S.make(2), S.fail(9)) : mode === 3 ? S.empty : S.make(2)))
    })
    const result = yield* E.exit(S.runForEach(stream, x => E.sync(() => { lazy += x })))
    if (Exit.isFailure(result)) lazy += err(result)
    lazy += '|'
  }
  for (let mode = 0; mode < 3; mode++) {
    const sink = Sink.suspend(() => {
      lazy += 'A'
      return Sink.unwrap(mode === 2 ? E.fail(7) : E.succeed(mode === 0 ? Sink.sum : Sink.succeed(10)))
    })
    const result = yield* E.exit(S.run(S.make(1, 2, 3), sink))
    lazy += (Exit.isFailure(result) ? err(result) : result.value) + '|'
  }
  for (let mode = 0; mode < 6; mode++) {
    const writable = new WritableStream({
      write(x, controller) {
        writer += x
        if (mode === 3) throw 6
        if (mode === 5) setImmediate(() => controller.error('X'))
      },
      close() {
        writer += 'C'
        if (mode === 4) throw 7
      }
    })
    // Observe the writer methods. A Web stream already in its errored
    // state suppresses the underlying destination's abort hook.
    const getWriter = writable.getWriter.bind(writable)
    writable.getWriter = () => {
      const handle = getWriter()
      const abort = handle.abort.bind(handle)
      handle.abort = reason => { writer += 'A'; return abort(reason) }
      return handle
    }
    const input = mode === 2 ? S.concat(S.make(1), S.fail(5)) :
      mode === 5 ? S.concat(S.make(1), S.never) : S.make(1)
    const result = yield* E.exit(S.run(input, Sink.fromWritableStream({
      evaluate: () => writable, onError: x => x, closeOnDone: mode !== 1
    })))
    assert.equal(writable.locked, false)
    writer += 'R'
    if (Exit.isFailure(result)) writer += err(result)
    writer += '|'
  }
  for (const early of [false, true]) {
    const source = S.concat(data, S.fail(7))
    for (const intoTopic of [false, true]) {
      yield* E.scoped(E.gen(function* () {
        const input = intoTopic
          ? S.fromPubSubTake(yield* S.toPubSubTake(source, { capacity: 1, replay: 1 }))
          : S.fromQueue(yield* S.toQueue(source, { capacity: 1 }))
        const result = yield* E.exit(S.runForEach(early ? S.take(input, 1) : input, x => E.sync(() => { scoped += x })))
        if (Exit.isFailure(result)) scoped += err(result)
        scoped += '|'
      }))
    }
  }
  for (const terminal of [S.make(Exit.succeed(undefined)), S.make(Exit.fail(7)), S.fail(8)]) {
    const source = S.flattenTake(S.concat(S.make([1]), terminal))
    const result = yield* E.exit(S.runForEach(source, n => E.sync(() => { take += n })))
    take += (Exit.isFailure(result) ? err(result) : 'E') + '|'
  }
  return { DERP_SINK_IO_TAKE: take, DERP_SINK_IO_SCOPED: scoped, DERP_SINK_IO_QUEUE: queue, DERP_SINK_IO_PUBSUB: pubsub,
    DERP_SINK_IO_LAZY: lazy, DERP_SINK_IO_WRITER: writer }
})).pipe(E.timeout(5000)))

console.log(trace)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/sink_io.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, ...trace }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['queue', 'pubsub', 'delayed', 'writer', 'tcp', 'cancel_owners', 'scoped', 'writer_interrupt', 'take', 'queue_limit']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS sink_io_' + name + '$', 'm'))
}
