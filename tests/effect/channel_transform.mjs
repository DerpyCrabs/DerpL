import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Channel: C, Deferred, Result, Stream: S, Cause, Exit, Sink } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const transform = C.fromTransformStream({
  evaluate: () => new TransformStream({
    transform(value, out) { out.enqueue(value * 2) },
    flush(out) { out.enqueue(9) }
  }),
  onError: () => 17
})
const values = await run(C.runCollect(C.pipeTo(C.fromArray([[1, 2]]), transform)))
assert.deepEqual(values, [[2], [4], [9]])
const failure = await run(E.result(C.runDrain(C.pipeTo(C.fail(1), transform))))
assert.ok(Result.isFailure(failure))
assert.equal(failure.failure, 1)
let joined = false
const end = await run(E.gen(function* () {
  const started = yield* Deferred.make()
  const child = C.fromEffectDone(E.as(Deferred.await(started), 'terminal'))
  const concurrent = C.embedInput(child, upstream => E.gen(function* () {
    const value = yield* upstream
    assert.equal(value, 7)
    yield* Deferred.succeed(started, undefined)
    yield* E.never
  }).pipe(E.ensuring(E.sync(() => { joined = true }))))
  return yield* C.runDrain(C.pipeTo(C.succeed(7), concurrent))
}))
assert.equal(end, 'terminal')
assert.ok(joined)

// Compare the values, lock protocol and typed exits of each run.
let trace = ''
let streamTrace = ''
for (let mode = 0; mode <= 9; mode++) {
  let output = ''
  let cancels = 0
  let closes = 0
  let releases = 0
  let instance
  let controller
  const early = mode >= 1 && mode <= 3
  const stage = C.fromTransformStream({
    evaluate () {
      const pair = new TransformStream({
        start (c) { controller = c },
        transform (n, out) {
          if (mode === 5) throw 5
          out.enqueue(n * 2)
          if (n === 2) out.enqueue(5)
        },
        flush (out) {
          if (mode === 6) throw 6
          out.enqueue(9)
        },
        cancel () {
          if (mode === 3) throw 3
        }
      })
      instance = pair
      const getReader = pair.readable.getReader.bind(pair.readable)
      pair.readable.getReader = () => {
        const reader = getReader()
        const cancel = reader.cancel.bind(reader)
        reader.cancel = () => { if (early) cancels++; return cancel() }
        return reader
      }
      const get = pair.writable.getWriter.bind(pair.writable)
      pair.writable.getWriter = () => {
        const writer = get()
        const release = writer.releaseLock.bind(writer)
        const close = writer.close.bind(writer)
        if (mode === 9) Object.defineProperty(writer, 'ready', { get: () => Promise.reject(9) })
        writer.close = () => { closes++; return close() }
        writer.releaseLock = () => {
          releases++
          release()
          if (mode === 7) void pair.writable.close()
        }
        return writer
      }
      return pair
    },
    closeOnDone: mode !== 7, releaseLockOnEnd: mode === 2, onError: e => e + 10
  })
  const source = mode === 4 ? S.fail(4) : mode === 8 ? S.fromEffect(E.suspend(() => { controller.error(8); return E.never })) : early ? S.concat(S.make(1), S.never) : S.make(1, 2)
  const stream = S.pipeThroughChannel(source, stage)
  const exit = await E.runPromiseExit(S.runForEach(early ? S.take(stream, 1) : stream, n => E.sync(() => { output += n })).pipe(E.timeout('3 seconds')))
  if (Exit.isFailure(exit)) {
    assert.equal(Cause.hasDies(exit.cause), mode === 3)
    output += Cause.squash(exit.cause)
  }
  if ([0, 3, 4, 5].includes(mode)) streamTrace += output + '/'
  trace += output + '/' + cancels + closes + releases + '/'
  assert.equal(instance.readable.locked, false)
  assert.equal(instance.writable.locked, false)
}

assert.equal(trace, '2459/011/2/101/2/001/23/101/4/001/15/001/24516/011/2459/001/18/001/19/001/')

let sinkTrace
{
  const transform = new TransformStream({
    transform (n, out) { out.enqueue(n * 2) },
    cancel () { throw 3 }
  })
  const channel = C.fromTransformStream({ evaluate: () => transform, onError: e => e + 10 })
  const stream = S.pipeThroughChannel(S.concat(S.make(1), S.never), channel)
  const writable = new WritableStream({ write () { throw 42 } })
  const sink = Sink.fromWritableStream({ evaluate: () => writable, onError: e => e })
  const exit = await E.runPromiseExit(S.run(stream, sink).pipe(E.timeout('3 seconds')))
  assert.ok(Exit.isFailure(exit) && exit.cause.reasons.every(Cause.isDieReason))
  assert.equal(transform.readable.locked || transform.writable.locked || writable.locked, false)
  sinkTrace = exit.cause.reasons.map(reason => reason.defect + '/').join('')
  assert.equal(sinkTrace, '42/3/')
}

const file = 'tests/pass/channel_transform.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file]
const native = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000,
  env: { ...process.env, DERP_CHANNEL_TRANSFORM_VALUES: values.flat().join('') }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
const combined = native.stdout + native.stderr
for (const name of ['channel_transform_pump', 'channel_transform_failures', 'channel_transform_open',
  'channel_embed_cancel', 'channel_transform_blocked_writer', 'channel_duplex', 'stream_duplex',
  'channel_duplex_interrupt', 'channel_duplex_sink']) {
  assert.match(combined, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/]+$/.test(line)).sort(), [trace, streamTrace, sinkTrace].sort())
