import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Deferred, Channel: C, Exit, Duration, Option, Stream: S, Schedule, Sink } = await import(req.resolve('effect'))
const expected = await E.runPromise(E.gen(function* () {
  const traces = []
  for (const mode of ['normal', 'end', 'source', 'schedule', 'empty']) {
    let steps = ''
    let output = ''
    const source = mode === 'empty' ? S.empty :
      S.concat(S.make(1, 2, 3, 4, 5), mode === 'source' ? S.fail(55) : S.make(6, 7, 8))
    const step = yield* Schedule.toStep(Schedule.recurs(0))
    const schedule = Schedule.fromStep(E.succeed((now, previous) => E.suspend(() => {
      steps += (Option.getOrNull(previous)?.join('') ?? 0) + '/'
      if (mode === 'end') return step(now, previous)
      if (mode === 'schedule') return E.fail(81)
      return E.succeed([1, Duration.seconds(5)])
    })))
    yield* S.runForEach(S.aggregateWithin(source, Sink.take(2), schedule),
      values => E.sync(() => { output += values.join('') + '/' })
    ).pipe(E.catch(e => E.sync(() => { output += e })))
    traces.push(output + '|' + steps)
  }
  const input = S.fromArrays([1, 2], [3, 4, 5])
  const delayed = S.concat(S.make(1, 2), S.unwrap(E.delay(E.succeed(S.make(3, 4, 5)), 40)))
  for (const stream of [
    S.aggregate(input, Sink.take(4)),
    S.groupedWithin(delayed, 4, 4),
    S.groupedWithin(input, 0, 5000),
    S.groupedWithin(input, 4, 5000)
  ]) {
    const groups = yield* S.runCollect(stream)
    traces.push(groups.map(group => group.join('') + '/').join(''))
  }
  for (const mode of ['late', 'failure', 'stop', 'end']) {
    const gate = yield* Deferred.make()
    const tail = S.unwrap(E.as(Deferred.await(gate), mode === 'failure' ? S.fail(9) : S.make(3, 4, 5, 6, 7)))
    const schedule = mode === 'end' ? Schedule.recurs(0) : Schedule.fromStep(E.succeed((now, previous) =>
      E.succeed([1, Option.isNone(previous) ? Duration.millis(20) : Duration.seconds(5)])))
    const stream = S.aggregateWithin(S.concat(S.make(1, 2), tail), Sink.take(3), schedule)
    let output = ''
    yield* S.runForEach(mode === 'stop' ? S.take(stream, 1) : stream, group => {
      output += group.join('') + '/'
      return mode === 'stop' ? E.void : Deferred.succeed(gate, undefined)
    }).pipe(E.catch(e => E.sync(() => { output += e })))
    traces.push(output)
  }
  let writer = ''
  for (const mode of ['close', 'open', 'source', 'write', 'closeError', 'pending']) {
    let controller
    const writable = new WritableStream({
      start(c) { controller = c },
      write(n) {
        writer += n
        if (mode === 'write') throw 6
      },
      close() {
        writer += 'C'
        if (mode === 'closeError') throw 7
      }
    })
    const getWriter = writable.getWriter.bind(writable)
    writable.getWriter = () => {
      const handle = getWriter()
      const abort = handle.abort.bind(handle)
      handle.abort = reason => { writer += 'A'; return abort(reason) }
      return handle
    }
    const tail = mode === 'source' ? C.fail(5) : mode === 'pending'
      ? C.suspend(() => { controller.error(8); return C.never }) : C.end(42)
    const input = C.concat(C.succeed([1, 1, 1]), tail)
    const sink = C.fromWritableStream({ evaluate: () => writable, onError: e => e, closeOnDone: mode !== 'open' })
    const result = yield* E.exit(C.runDrain(C.pipeTo(input, sink)))
    assert.equal(writable.locked, false)
    writer += 'R' + (Exit.isFailure(result) ? result.cause.reasons[0].error : result.value) + '|'
  }
  traces.push(writer)
  return traces
}).pipe(E.timeout('5 seconds')))
const file = 'tests/pass/stream_aggregate.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['schedule', 'timers', 'failures', 'concurrent', 'writable', 'poll']) assert.match(combined, new RegExp('^PASS aggregate_' + name + '$', 'm'))
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/|ACR]+$/.test(line)), expected)
