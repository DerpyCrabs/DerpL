import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const root = fileURLToPath(new URL('../..', import.meta.url))
const ts = req('typescript')
const types = ts.createProgram([resolve(root, 'tests/effect/fixtures/channel_types.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(types)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Channel: C, Sink, Stream, Context, Cause, Pull, Scope, Unify } = await import(req.resolve('effect'))
const outer = Context.Service('channel-plan-outer')
const local = Context.Service('channel-plan-local')
const run = (effect, env = 3) => E.runPromise(effect.pipe(E.scoped, E.provideService(outer, env), E.timeout('5 seconds')))
const convert = C.identity().pipe(
  C.mapInputError(n => E.map(E.service(outer), env => n + env)),
  C.mapEffect(n => n === 11 ? E.fail(33) : E.map(E.service(outer), env => n * env)),
  C.mapDoneEffect(n => n === 8 ? E.fail(44) : E.map(E.service(outer), env => n + env))
)
let live = 0
const cursor = C.fromTransform((read, scope) => E.gen(function* () {
  const offset = yield* E.service(local)
  if (offset === 2) return yield* E.fail(7)
  let count = 0
  live++
  yield* Scope.addFinalizer(scope, E.sync(() => { live-- }))
  return Pull.catchDone(
    E.flatMap(read, n => E.map(E.service(local), delta => { count++; return n + delta })),
    n => Cause.done(n + count)
  )
})).pipe(
  C.mapInputError(e => E.succeed(e ? 9 : 6)),
  C.provideServiceEffect(local, E.flatMap(E.service(outer), n => n ? E.succeed(n + 1) : E.fail(8)))
)
const scale = Context.Service('channel-scale')
const program = C.pipeTo(cursor, C.provideServiceEffect(convert, outer, E.map(E.service(scale), n => n + 1)))
assert.ok(C.isChannel(program) && !Sink.isSink(program))
let typed = ''
for (let mode = 0; mode < 8; mode++) {
  await run(E.gen(function* () {
    let calls = 0
    const read = E.suspend(() => {
      assert.equal(live, 1)
      if (++calls === 1) return E.succeed(mode === 4 ? 7 : 1)
      return mode === 3 ? E.fail(true) : Cause.done(mode === 5 ? 7 : 5)
    })
    const pull = yield* C.toTransform(program)(read, yield* E.scope)
    if (mode === 6) return
    for (;;) {
      const [tag, value] = yield* E.catch(
        Pull.catchDone(E.map(pull, n => ['', n]), n => E.succeed(['/', n])),
        e => E.succeed(['!', e])
      )
      typed += tag + value
      if (tag || mode === 7) break
    }
    assert.equal(calls, mode < 2 ? 0 : mode === 4 || mode === 7 ? 1 : 2)
  }).pipe(E.provideService(scale, 2)), mode < 2 ? mode : 3)
  assert.equal(live, 0)
  typed += '|'
}
let protectedTrace = ''
const downstream = C.identity().pipe(C.mapEffect(() => E.fail(55)), C.mapDoneEffect(n => E.map(E.service(scale), delta => n + delta)))
for (const input of [C.fail(9), C.succeed(2), C.end(5)]) {
  const piped = C.pipeToOrFail(C.pipeTo(input, convert), downstream)
  protectedTrace += await run(E.provideService(E.catch(C.runDrain(piped), E.succeed), scale, 1)) + '|'
}

const head = Sink.fromTransform(read => E.gen(function* () {
  const [value = 0, ...suffix] = yield* Pull.catchDone(read, () => E.succeed([]))
  if (value === 7) return yield* E.fail(12)
  return [value, suffix.length ? suffix : undefined]
}))
const mapped = head.pipe(
  Sink.mapInputArrayEffect(batch => batch.includes(9) ? E.fail(11) : E.map(E.service(outer), env => batch.map(n => n + env))),
  Sink.mapEffectEnd(([value, rest]) => value === 8 ? E.fail(13) : E.map(E.service(outer), env => [value + env, rest?.map(n => n * 2)])),
  Sink.mapError(e => e * 10),
  Sink.toChannel, Sink.fromChannel
)
assert.ok(Sink.isSink(mapped) && !C.isChannel(mapped))
let sink = ''
for (const batch of [[1, 2, 3], [1, 2, 9], [5, 2, 3], [6, 2, 3], 'source', []]) {
  if (batch === 'source') {
    sink += '?' + await run(E.flip(Stream.run(Stream.fail(47), mapped)), 2) + '|'
    continue
  }
  sink += await run(E.gen(function* () {
    const read = batch.length ? E.succeed(batch) : Cause.done()
    return yield* E.match(mapped.transform(read, yield* E.scope), {
      onSuccess: ([result, rest]) => result + '/' + (rest ?? []).join(''),
      onFailure: e => '!' + e
    })
  }), 2) + '|'
}

const alternate = Context.Service('channel-alternate')
let alternatives = ''
for (const first of [true, false]) {
  const choice = Unify.unify(first ? convert : C.provideServiceEffect(convert, outer, E.map(E.service(alternate), n => n + 1)))
  const selected = Unify.unify(first ? head : Sink.mapEffect(head, value => E.map(E.service(alternate), env => value + env)))
  assert.ok(C.isChannel(choice) && Sink.isSink(selected))
  alternatives += await run(E.provideService(C.runDrain(C.pipeTo(C.end(5), choice)), alternate, 5))
  alternatives += await run(E.provideService(Stream.run(Stream.empty, selected), alternate, 7)) + '|'
}
// Both sides register against the same scope. Reject writer.closed only
// once the second pull has started, without ever making input readable.
let writable = ''
for (const mode of [0, 1, 2, 3, 4, 5, 6]) {
  const cleanup = mode >= 3 && mode <= 5
  const release = id => exit => E.suspend(() => {
    assert.equal(exit._tag === 'Success', mode === 0 || mode === 4)
    writable += id
    return cleanup ? E.die(id) : E.void
  })
  let controller
  const target = new WritableStream({
    start (c) { controller = c },
    write (n) { writable += n },
    close () { writable += 3 }
  })
  const lock = target.getWriter.bind(target)
  target.getWriter = () => {
    const writer = lock()
    const unlock = writer.releaseLock.bind(writer)
    writer.releaseLock = () => { writable += 5; unlock() }
    writer.abort = cause => {
      assert.equal(Cause.squash(cause), mode === 1 || mode === 5 ? 5 : 8)
      writable += 4
      return Promise.reject(99)
    }
    return writer
  }
  const input = C.fromTransform((_, scope) => E.gen(function* () {
    yield* Scope.addFinalizerExit(scope, release(6))
    let reads = 0
    return E.suspend(() => {
      if (++reads === 1) return E.succeed([1])
      assert.equal(reads, 2)
      if (mode === 0 || mode === 4) return Cause.done()
      if (mode === 1 || mode === 5) return E.fail(5)
      setImmediate(() => controller.error(8))
      return E.never
    })
  }))
  const destination = Sink.fromWritableStream({ evaluate: () => target, onError: e => e })
  const stage = Sink.fromTransform((read, scope) => E.andThen(
    Scope.addFinalizerExit(scope, release(7)), destination.transform(read, scope)
  )).pipe(
    Sink.mapInputArrayEffect(batch => E.succeed(batch.map(n => n * 2))),
    Sink.mapError(n => n + 10), Sink.toChannel, Sink.fromChannel
  )
  const action = mode === 6 ? C.runDrain(C.pipeTo(input, Sink.toChannel(stage))) : Stream.run(Stream.fromChannel(input), stage)
  const exit = await E.runPromiseExit(action.pipe(E.timeout('3 seconds')))
  assert.equal(target.locked, false)
  if (exit._tag === 'Failure') {
    for (const reason of exit.cause.reasons) {
      writable += Cause.isDieReason(reason) ? '!' + reason.defect : '?' + reason.error
    }
  }
  writable += '|'
}
let interrupted = ''
for (const channel of [false, true]) {
  const input = C.fromTransform((_, scope) => E.gen(function* () {
    yield* Scope.addFinalizerExit(scope, exit => E.sync(() => {
      assert.ok(exit.cause.reasons.every(Cause.isInterruptReason))
      interrupted += '6'
    }))
    return E.succeed([1])
  }))
  const destination = Sink.fromTransform((read, scope) => E.gen(function* () {
    yield* Scope.addFinalizerExit(scope, exit => E.sync(() => {
      assert.ok(exit.cause.reasons.every(Cause.isInterruptReason))
      interrupted += '7'
    }))
    yield* read
    return yield* E.interrupt
  }))
  const action = channel ? C.runDrain(C.pipeTo(input, Sink.toChannel(destination)))
    : Stream.run(Stream.fromChannel(input), destination)
  const exit = await E.runPromiseExit(action)
  assert.ok(exit.cause.reasons.every(Cause.isInterruptReason))
  interrupted += '|'
}
let unified = ''
let sinkUnified = ''
const leftChannel = C.identity().pipe(
  C.mapInputError(e => E.map(E.service(outer), n => e.left + n)),
  C.mapEffect(x => E.map(E.service(outer), n => x.left * n)),
  C.mapDoneEffect(d => E.map(E.service(outer), n => d.left + n))
)
const rightChannel = C.identity().pipe(
  C.mapInputError(e => E.succeed(e.right ? 61 : 60)),
  C.mapEffect(x => E.map(E.service(alternate), n => x.right + n)),
  C.mapDoneEffect(d => E.map(E.service(alternate), n => d.right * n))
)
const leftSink = Sink.mapInput(head, x => x.left)
const rightSink = Sink.fromTransform(read => E.gen(function* () {
  const [value, ...rest] = (yield* read).map(x => x.right)
  if ((yield* alternate) === 0) return yield* E.fail(true)
  return [value, rest]
}))
for (const first of [true, false]) {
  const channel = Unify.unify(first ? leftChannel : rightChannel)
  const stage = Unify.unify(first ? leftSink : rightSink)
  assert.ok(C.isChannel(channel) && !E.isEffect(channel) && !Sink.isSink(channel))
  assert.ok(Sink.isSink(stage) && !E.isEffect(stage) && !C.isChannel(stage))
  for (const fail of [false, true]) {
    const input = C.concat(C.succeed({ left: 4, right: 2 }),
      fail ? C.fail({ left: 9, right: true }) : C.end({ left: 5, right: 6 }))
    await run(E.provideService(E.gen(function* () {
      const pull = yield* C.toPull(C.pipeTo(input, channel))
      unified += yield* pull
      unified += yield* E.catch(Pull.catchDone(pull, n => E.succeed('/' + n)), e => E.succeed('!' + e))
      unified += '|'
    }), alternate, 5))
  }
  for (const mode of [0, 1, 2]) {
    const source = mode === 2 ? Stream.fail(47) :
      Stream.fromIterable([mode === 1 ? 7 : 1, 2, 3].map(left => ({ left, right: 6 })))
    const end = Sink.mapEnd(stage, ([value, rest]) => [[value, rest]])
    sinkUnified += await run(Stream.run(source, end).pipe(
      E.provideService(alternate, mode === 1 ? 0 : 5),
      E.match({ onSuccess: ([value, rest]) => value + '/' + rest.join(''),
        onFailure: e => (e === 47 ? '?' : '!') + Number(e) })
    )) + '|'
  }
}
const expected = [typed, protectedTrace, sink, alternatives, writable, interrupted, unified, sinkUnified]
const file = 'tests/pass/channel_plan.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['typed', 'protected', 'sink', 'alternatives', 'writable', 'interrupted', 'unify', 'sink_unify']) {
  assert.match(combined, new RegExp('^PASS channel_plan_' + name + '$', 'm'))
}
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/!?|]+$/.test(line)), expected)
