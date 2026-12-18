import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers/promises'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Stream: S, Channel: C, Exit, Cause, Pull, Context, Fiber, Sink } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const traces = []
let returns = 0
const iterable = (mode, started) => ({
  [Symbol.asyncIterator] () {
    if (mode === 4) throw 14
    let i = 0
    return {
      async next () {
        if (mode === 2) {
          started.resolve()
          return new Promise(() => {})
        }
        if (mode === 3 && i === 1) throw 7
        return ++i === 3 ? { done: true, value: 9 } : { done: false, value: i }
      },
      async return () {
        returns += mode === 2 ? 10 : 1
        if (mode === 2) return new Promise(() => {})
        return { done: true }
      }
    }
  }
})
const mapError = n => n + 10
let channel = ''
for (const array of [false, true]) {
  const make = array ? C.fromAsyncIterableArray : C.fromAsyncIterable
  await run(E.gen(function* () {
    const pull = yield* C.toPullScoped(make(iterable(0), mapError), yield* E.scope)
    for (const i of [1, 2]) {
      const item = yield* pull
      assert.deepEqual(item, array ? [i] : i)
      channel += array ? item[0] : item
    }
    const exit = yield* E.exit(pull)
    assert.ok(Exit.isFailure(exit) && Pull.isDoneCause(exit.cause))
    channel += exit.cause.reasons[0].error.value + '/'
  }))
}
for (const mode of [1, 2, 3, 4]) {
  const started = Promise.withResolvers()
  const source = S.fromAsyncIterable(iterable(mode, started), mapError)
  const drain = S.runForEach(mode === 1 ? S.take(source, 1) : source, item => E.sync(() => { channel += item }))
  if (mode === 2) {
    const fiber = E.runFork(drain)
    await started.promise
    await run(Fiber.interrupt(fiber))
  } else {
    const exit = await E.runPromiseExit(drain)
    if (Exit.isFailure(exit)) channel += Cause.squash(exit.cause)
  }
  channel += '/'
}
traces.push(channel + returns)

let locks = 0
let lockTrace = ''
for (const mode of [0, 1, 2, 3, 4]) {
  const input = new ReadableStream({
    start (controller) {
      if (mode === 3) return controller.error(8)
      controller.enqueue(5)
      if (mode === 2) controller.close()
    },
    cancel () {
      locks += 10
      if (mode === 4) throw 4
    }
  })
  const stream = S.fromReadableStream({ evaluate: () => input, onError: mapError, releaseLockOnEnd: mode === 1 })
  const exit = await E.runPromiseExit(S.runForEach(mode === 2 ? stream : S.take(stream, 1),
    value => E.sync(() => { lockTrace += value })))
  assert.equal(input.locked, false)
  locks++
  if (Exit.isFailure(exit)) {
    if (mode === 4) {
      assert.equal(Cause.squash(exit.cause), 4)
      assert.ok(Cause.hasDies(exit.cause))
      lockTrace += Cause.squash(exit.cause)
    } else lockTrace += Cause.squash(exit.cause)
  }
  lockTrace += '/' + locks + '/'
}
const rejected = new ReadableStream({
  start (controller) { controller.enqueue(5) },
  cancel () { locks += 10; throw 4 }
})
const lockExit = await E.runPromiseExit(E.scoped(E.gen(function* () {
  const channel = C.fromReadableStream({ evaluate: () => rejected, onError: mapError })
  const pull = yield* C.toPullScoped(channel, yield* E.scope)
  assert.deepEqual(yield* pull, [5])
  return 'owned'
})))
assert.equal(rejected.locked, false)
assert.ok(Exit.isFailure(lockExit) && Cause.hasDies(lockExit.cause))
traces.push(lockTrace + Cause.squash(lockExit.cause) + '/' + ++locks)

const service = Context.Service('bridgeFeed')
const context = Context.make(service, [['1', '2'], ['3', '4']])
const next = async reader => {
  const result = await reader()
  return result.done ? '/' : result.value
}
let pressure = ''
let sizes = 0
for (const mode of [0, 1, 2]) {
  let pulls = 0
  const stream = S.fromPull(E.map(service, chunks => E.suspend(() => {
    const chunk = chunks[pulls++]
    return chunk ? E.succeed(chunk) : Cause.done()
  })))
  const strategy = { highWaterMark: mode === 1 ? 0 : 1.25, size: item => { sizes++; return item.length * 0.75 } }
  const reader = mode === 0
    ? S.toAsyncIterableWith(stream, context)[Symbol.asyncIterator]()
    : S.toReadableStreamWith(stream, context, { strategy }).getReader()
  const take = () => next(() => mode === 0 ? reader.next() : reader.read())
  await setImmediate()
  pressure += pulls
  for (let i = 0; i < 2; i++) {
    pressure += await take()
    await setImmediate()
    pressure += pulls
  }
  pressure += await take() + await take() + await take()
  assert.equal(pulls, 3)
}
traces.push(pressure + sizes)

let interrupt = ''
for (const throwing of [false, true]) {
  let released = 0
  const started = Promise.withResolvers()
  const stream = S.fromEffect(E.andThen(E.sync(() => started.resolve()), E.never))
    .pipe(S.ensuring(E.sync(() => released++)))
  const iter = S.toAsyncIterable(stream)[Symbol.asyncIterator]()
  const pending = iter.next()
  await started.promise
  if (throwing) await iter.throw(8).catch(error => { interrupt += error })
  else await iter.return()
  await iter.return()
  assert.ok((await pending).done)
  interrupt += released + await next(() => iter.next())
}
for (const cancel of [false, true]) {
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const stream = S.concat(S.fromArrays(['1', '2']), S.fromEffect(E.andThen(E.sync(() => started.resolve()), E.never)))
    .pipe(S.ensuring(E.sync(() => stopped.resolve())))
  const controller = new AbortController()
  const reader = S.toReadableStreamWith(stream, Context.empty(), {
    strategy: { highWaterMark: 3 }, signal: controller.signal
  }).getReader()
  await started.promise
  if (cancel) await reader.cancel()
  else controller.abort()
  await stopped.promise
  if (!cancel) interrupt += await next(() => reader.read()) + await next(() => reader.read())
  interrupt += await next(() => reader.read())
}
traces.push(interrupt)

const failed = S.concat(S.fromArrays(['1', '2']), S.fail(7))
const readable = await run(S.toReadableStreamEffect(failed, { strategy: { highWaterMark: 3 } }))
const reader = readable.getReader()
await assert.rejects(reader.closed, error => error === 7)
let failures = ''
for (let i = 0; i < 2; i++) await reader.read().catch(error => { failures += error })
const iterator = (await run(S.toAsyncIterableEffect(failed)))[Symbol.asyncIterator]()
failures += '/' + await next(() => iterator.next()) + await next(() => iterator.next())
await iterator.next().catch(error => { failures += error })
traces.push(failures + await next(() => iterator.next()))

let captured = ''
for (const n of [2, 5]) {
  const stream = S.unwrap(E.map(service, value => S.make(value, value + 1)))
  const build = n === 2 ? S.toAsyncIterableEffect(stream) : S.toReadableStreamEffect(stream, { strategy: { highWaterMark: 0 } })
  const output = await run(E.provideService(build, service, n))
  for await (const item of output) captured += item
  captured += '/'
}
traces.push(captured)

let writer = ''
for (const sink of [false, true]) {
  for (const mode of sink ? [0, 1, 2, 3, 4] : [0, 1, 2, 3, 4, 5]) {
    const destination = new WritableStream({
      write (value) {
        writer += value
        if (mode === 3) throw 6
      },
      close () {
        writer += '3'
        if (mode === 4) throw 7
      }
    })
    const get = destination.getWriter.bind(destination)
    destination.getWriter = () => {
      const handle = get()
      const release = handle.releaseLock.bind(handle)
      const abort = handle.abort.bind(handle)
      if (mode === 5) Object.defineProperty(handle, 'ready', { get: () => Promise.reject(8) })
      handle.abort = async reason => {
        writer += '4'
        await abort(reason).catch(() => {})
        throw 99
      }
      handle.releaseLock = () => { writer += '5'; release() }
      return handle
    }
    const options = { evaluate: () => destination, closeOnDone: mode !== 1, onError: e => e }
    const program = sink
      ? S.run(S.concat(S.make(1, 2), mode === 2 ? S.fail(5) : S.empty), Sink.fromWritableStream(options))
      : C.runDrain(C.pipeTo(C.concat(C.succeed([1, 2]), mode === 2 ? C.fail(5) : C.end('42')), C.fromWritableStream(options)))
    const exit = await run(E.exit(program))
    assert.equal(destination.locked, false)
    writer += '/' + (Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value ?? '') + '/'
  }
}
traces.push(writer)

const file = 'tests/pass/stream_bridges.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file]
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['channel', 'lock', 'pressure', 'interrupt', 'failure', 'context', 'writer']) {
  assert.match(combined, new RegExp('^PASS bridges_' + name + '$', 'm'))
}
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/]+$/.test(line)).sort(), traces.sort())
