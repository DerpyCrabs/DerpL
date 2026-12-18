import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Exit, Stream, Sink, Cause: C, Duration, Clock, Context } = await import(req.resolve('effect'))
const reasons = cause => cause.reasons.map(r => {
  if (r._tag === 'Interrupt') return 'I' + (r.fiberId ?? '')
  return r._tag === 'Die' ? 'D' + r.defect : 'F' + r.error
}).join('')
const pair = Sink.mapEnd(([value, rest]) => [[value, rest ?? []]])
const source = Stream.concat(Stream.make(1, 2, 3), Stream.make(4, 5, 6))
const [recovery, composition, summary, constructors] = await E.runPromise(E.gen(function* () {
  let recovery = ''
  for (let mode = 0; mode < 8; mode++) {
    let closed = ''
    let caught = ''
    const stage = Sink.reduceWhileEffect(() => 0, s => s < 10, (s, n) => {
      if (n === 2) {
        if (mode === 1) return E.fail(7)
        if (mode === 2) return E.die(6)
        if (mode === 3) return E.failCause(C.interrupt(5))
        if (mode === 5) return E.failCause(C.fromReasons([C.makeFailReason(7), C.makeDieReason(6)]))
      }
      return E.succeed(10 * s + n)
    }).pipe(Sink.mapEffect(value => mode === 7 ? E.fail(4) : E.succeed(value)), Sink.onExit(exit => {
      closed += Exit.isSuccess(exit) ? String(exit.value) : reasons(exit.cause)
      return mode >= 4 ? E.fail(9) : E.void
    }), Sink.catch(e => {
      caught += 'T' + e
      return E.succeed(e + 10)
    }), Sink.catchCause(c => {
      caught += 'C' + reasons(c)
      return E.succeed(20)
    }), pair)
    const result = yield* E.exit(Stream.run(mode === 4 ? Stream.fail(8) : source, stage))
    recovery += closed + '/' + caught + '/'
    recovery += (Exit.isFailure(result) ? reasons(result.cause) : result.value[0] + ':' + result.value[1].join('')) + '|'
  }
  const composition = []
  const digits = ns => ns.reduce((a, n) => 10 * a + n, 0)
  const nonPulling = Sink.take(1).pipe(Sink.flatMap(xs =>
    Sink.fromEffectEnd(E.succeed([xs[0], [8, 9]]))), Sink.map(x => x + 1), pair)
  const [value, rest] = yield* Stream.run(source, nonPulling)
  composition.push(value, digits(rest))
  for (const step of [
    Sink.fold(() => 8, s => s < 3, (s, n) => E.succeed(10 * s + n)),
    Sink.foldArray(() => 8, s => s < 3, (s, ns) => E.succeed(10 * s + digits(ns))),
    Sink.reduceWhile(() => 8, s => s < 3, (s, n) => 10 * s + n),
    Sink.reduce(() => 0, (s, n) => 10 * s + n),
    Sink.mapInput(Sink.reduceEffect(() => 0, (s, n) => E.succeed(10 * s + n)), n => n + 1)
  ]) {
    const [value, rest] = yield* Stream.run(source, pair(step))
    composition.push(value, digits(rest))
  }
  const summary = yield* Stream.run(source, Sink.collect())
  for (let mode = 0; mode < 4; mode++) {
    let calls = 0
    let opens = 0
    const action = Sink.fromEffect(E.suspend(() => {
      opens++
      return mode === 3 ? E.fail(9) : E.succeed(12)
    }))
    const measured = Sink.summarized(action, E.suspend(() => {
      calls++
      return mode === calls ? E.fail(7) : E.succeed(calls * 10)
    }), (start, end) => end - start)
    const result = yield* E.exit(Stream.run(source, measured))
    summary.push(opens, calls)
    if (Exit.isSuccess(result)) summary.push(...result.value)
    else summary.push(C.findError(result.cause).success)
  }
  let finalized = 0
  let now = 100n
  const tick = () => { const before = now; now += 7n; return before }
  const clock = { monotonicTimeNanos: E.sync(tick), monotonicTimeNanosUnsafe: tick }
  const measured = Sink.withDuration(Sink.ensuring(Sink.drain, E.sync(() => finalized++)))
  const [unit, elapsed] = yield* Stream.run(source, Sink.provideService(measured, Clock.Clock, clock))
  assert.equal(finalized, 1)
  assert.equal(unit, undefined)
  const timed = yield* Stream.run(source, Sink.provideContext(Sink.timed, Context.make(Clock.Clock, clock)))
  summary.push(Number(Duration.toNanosUnsafe(elapsed)), Number(Duration.toNanosUnsafe(timed)))
  const eof = Sink.drain.pipe(Sink.ensuring(E.fail(7)), Sink.catch(() => E.void),
    Sink.flatMap(() => Sink.reduce(() => 42, () => assert.fail('pull after EOF'))))
  assert.equal(yield* Stream.run(source, eof), 42)
  let constructors = ''
  let ran = 0
  for (const stage of [Sink.succeed(1), Sink.sync(() => ++ran), Sink.fail(2),
    Sink.failSync(() => ++ran), Sink.die(3), Sink.failCause(C.interrupt(4)),
    Sink.failCauseSync(() => C.die(++ran)), Sink.as(Sink.succeed(8), 42)]) {
    const exit = yield* E.exit(Stream.run(Stream.fail(99), stage))
    constructors += (Exit.isSuccess(exit) ? exit.value : reasons(exit.cause)) + ','
  }
  assert.equal(ran, 3)
  return [recovery, composition.join(','), summary.join(','), constructors]
}).pipe(E.timeout(5000)))

const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/sink_exit.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_SINK_RECOVERY: recovery, DERP_SINK_COMPOSITION: composition,
    DERP_SINK_SUMMARY: summary, DERP_SINK_CONSTRUCTORS: constructors },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['sink_recovery', 'sink_non_pulling', 'sink_summary', 'sink_owner_backpressure',
  'sink_recovery_after_end', 'sink_no_pull_constructors']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
