import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Stream: S, Sink, Channel: C, Result, Cause, Exit } = await import(req.resolve('effect'))
const digits = (s, n) => 10 * s + n
const describe = result => Exit.isSuccess(result) ? 'E' : result.cause.reasons.map(reason =>
  reason._tag === 'Fail' ? 'F' + reason.error : reason._tag === 'Die' ? 'D' + reason.defect : 'I').join('')

const traces = await E.runPromise(E.scoped(E.gen(function* () {
  let channel = ''
  for (const [capacity, bad] of [[0, false], [1, false], [2, true], ['unbounded', true]]) {
    const source = C.concat(C.fromArray([1, 2, 3]), bad ? C.fail(7) : C.end(4))
    const downstream = C.identity().pipe(C.map(n => 2 * n), C.mapDone(n => 10 + n), C.catch(e => C.end(20 + e)))
    const done = yield* C.runDrain(C.pipeTo(C.buffer(source, { capacity }), downstream).pipe(
      C.tap(n => E.sync(() => { channel += n }))))
    channel += '/' + done + '|'
  }
  let groups = ''
  const source = S.fromArrays([1, 2, 3], [4, 5, 6])
  for (const [input, size] of [
    [source, 2], [source, 4], [S.empty, 2], [S.concat(source, S.fail(7)), 4],
    [S.concat(source, S.die(8)), 4], [S.concat(source, S.failCause(Cause.interrupt(9))), 4],
    [S.fail(7), 2], [source, -1]
  ]) {
    const sink = Sink.foldUntil(() => 0, Math.abs(size), (s, n) =>
      size < 0 && n === 5 ? E.fail(9) : E.succeed(digits(s, n)))
    const exit = yield* E.exit(S.runForEach(S.transduce(input, sink), v => E.sync(() => { groups += v + '/' })))
    groups += describe(exit) + '|'
  }
  let sink = ''
  for (const until of [false, true]) {
    for (const ignore of [false, true]) {
      let mapped = 0
      const first = (until ? Sink.takeUntilEffect(n => E.succeed(n === 3)) : Sink.takeWhileEffect(n => E.succeed(n < 3))).pipe(
        Sink.mapInputEffect(n => E.sync(() => { mapped++; return n + 1 })),
        Sink.mapEffect(xs => E.succeed(xs.reduce(digits, 0))),
        Sink.mapLeftover(n => n + 1)
      )
      const both = (ignore ? Sink.ignoreLeftover(first) : first).pipe(
        Sink.flatMap(n => Sink.as(Sink.take(0), n)),
        Sink.flatMap(n => Sink.foldUntil(() => n, 2, (s, x) => E.succeed(digits(s, x)))),
        Sink.mapEffectEnd(([s, tail]) => E.succeed([[s, tail ?? []]]))
      )
      const [value, rest] = yield* S.run(source, both)
      sink += value + '/' + rest.join('') + '/' + mapped + '|'
    }
  }
  for (const failure of [Cause.fail(7), Cause.die(8), Cause.interrupt(2),
    Cause.fromReasons([Cause.makeFailReason(7), Cause.makeDieReason(8)])]) {
    const stage = Sink.takeUntilEffect(n => n === 2 ? E.failCause(failure) : E.succeed(false)).pipe(
      Sink.mapError(e => e + 2),
      Sink.orElse(code => Sink.reduce(() => code, digits))
    )
    const result = yield* E.exit(S.run(source, stage))
    sink += (Exit.isSuccess(result) ? result.value : describe(result)) + '|'
  }
  const nonPulling = Sink.take(1).pipe(
    Sink.flatMap(xs => Sink.fromEffectEnd(E.succeed([xs[0] + 1, [8, 9]]))),
    Sink.mapEnd(([value, rest]) => [value + '/' + rest.join('')])
  )
  sink += yield* S.run(source, nonPulling)
  let pairs = ''
  const left = S.filterMap(S.fromArrays([2, 4], [1, 2, 3], [5, 7, 9]),
    n => n % 2 ? Result.succeed(2 * n) : Result.fail(n))
  const zipped = S.zip(left, S.fromArrays([1, 2, 3], [4]))
  yield* S.runForEachArray(zipped, chunk => E.sync(() => { pairs += chunk.flat().join('') + '|' }))
  return { channel, groups, sink, pairs }
})).pipe(E.timeout('5 seconds')))
console.log('Buffered channel, transducer, dependent sinks and filtered zip', traces)
const env = { ...process.env }
for (const [key, value] of Object.entries(traces)) env['DERP_STAGES_' + key.toUpperCase()] = value
const file = 'tests/pass/stream_stages.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['channel', 'pressure', 'groups', 'sink', 'cancel', 'parked', 'pairs']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS stream_stages_' + name + '$', 'm'))
}
