import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Stream, Option, Sink, Result } = await import(req.resolve('effect'))
const digit = (n, v) => n * 10 + v
const number = values => values.reduce(digit, 0)
const orZero = n => Option.getOrElse(n, () => 0)
const source = (count, fail) => {
  const values = count === 0 ? Stream.empty : Stream.range(1, count, 2)
  return fail ? Stream.concat(values, Stream.fail(9)) : values
}
const traces = []
async function collect(stream, encode = v => v) {
  const values = []
  const exit = await Effect.runPromiseExit(Stream.runForEach(stream, n => Effect.sync(() => values.push(encode(n)))))
  traces.push(values.map(n => n + ',').join('') + (Exit.isFailure(exit) ? '!' : '.'))
}
for (const fail of [false, true]) {
  for (const n of [0, 1, 3, 4, 5, 8]) {
    const input = source(n, fail)
    for (const step of [0, 1, 2, 3, 5]) {
      await collect(step === 1 ? Stream.sliding(input, 3) : Stream.slidingSize(input, 3, step), number)
    }
    await collect(Stream.zipWithPreviousAndNext(input), ([left, v, right]) => orZero(left) * 100 + v * 10 + orZero(right))
    await collect(Stream.zipWithNext(input), ([v, right]) => v * 10 + orZero(right))
    await collect(Stream.zipWithPrevious(input), ([left, v]) => orZero(left) * 10 + v)
    await collect(Stream.groupAdjacentBy(input, v => Math.floor(v / 3)), ([key, values]) => values.reduce(digit, key))
  }
  const split = Stream.fromArrays([0, 1], [2, 0], [0, 3, 4, 0], [5], [6])
  await collect(Stream.split(fail ? Stream.concat(split, Stream.fail(8)) : split, x => x === 0), number)
}
const windows = traces.splice(0)
for (const fail of [false, true]) {
  for (const n of [0, 1, 5]) {
    const input = source(n, fail)
    await collect(Stream.intersperse(input, 0))
    await collect(Stream.intersperseAffixes(input, { start: 8, middle: 0, end: 9 }))
  }
  const left = source(2, fail)
  const right = Stream.range(5, 9)
  const picks = Stream.make(false, false, true, true, true, true, true, false)
  const few = Stream.take(picks, 3)
  await collect(Stream.interleave(left, right))
  for (const decisions of [picks, few, Stream.concat(few, Stream.fail(8))]) {
    await collect(Stream.interleaveWith(left, right, decisions))
  }
}
const interleave = traces.splice(0)
for (const mode of [0, 1, 2]) {
  const input = source(5, mode === 1)
  const halt = { onHalt: n => [n + 100] }
  const item = (sum, n) => [sum + n, n % 2 ? [sum + n, n] : []]
  const chunk = (sum, batch) => {
    const value = number(batch)
    return [sum + value, value === 12 ? [] : [sum + value]]
  }
  const indexed = (batch, i) => [number(batch) + i * 100]
  if (mode === 0) {
    await collect(Stream.mapAccum(input, () => 0, item, halt))
    await collect(Stream.mapAccumArray(input, () => 0, chunk, halt))
    await collect(Stream.mapArray(input, indexed))
  } else {
    await collect(Stream.mapAccumEffect(input, () => 0, (s, n) =>
      mode === 2 && n === 4 ? Effect.fail(4) : Effect.succeed(item(s, n)), halt))
    await collect(Stream.mapAccumArrayEffect(input, () => 0, (s, batch) =>
      mode === 2 && number(batch) === 34 ? Effect.fail(4) : Effect.succeed(chunk(s, batch)), halt))
    await collect(Stream.mapArrayEffect(input, (batch, i) =>
      mode === 2 && i === 1 ? Effect.fail(4) : Effect.succeed(indexed(batch, i))))
  }
  const pages = Stream.paginate(0, n => mode === 2 && n === 2 ? Effect.fail(4) : Effect.succeed([
    n === 1 || (n === 3 && mode === 0) ? [n, n + 1] : [], n === 3 ? Option.none() : Option.some(n + 1)
  ]))
  await collect(Stream.flattenArray(Stream.chunks(pages)))
  await collect(Stream.accumulate(input), number)
  await collect(Stream.grouped(input, 3), number)
}
const sinkTrace = await Effect.runPromise(Effect.gen(function* () {
  let out = ''
  const source = Stream.fromArrays([1, 2, 3, 4], [5, 6, 7, 8])
  const filter = n => n === 3 ? Result.fail(n) : Result.succeed(n + 1)
  const convert = chunk => [0, ...chunk.toReversed()]
  for (const [mode, sink] of [
    Sink.take(0), Sink.take(3), Sink.takeWhile(n => n !== 3), Sink.takeUntil(n => n === 3),
    Sink.takeWhileFilter(filter), Sink.takeWhileFilterEffect(n => Effect.succeed(filter(n))),
    Sink.takeWhileFilterEffect(n => n === 3 ? Effect.fail(7) : Effect.succeed(filter(n))),
    Sink.take(3)
  ].entries()) {
    const mapped = mode < 5
      ? Sink.mapInputArray(sink, convert)
      : Sink.mapInputArrayEffect(sink, ns => mode === 7 ? Effect.fail(8) : Effect.succeed(convert(ns)))
    const pair = Sink.mapEnd(mapped, ([prefix, tail]) => [[number(prefix), number(tail ?? [])]])
    const exit = yield* Effect.exit(Stream.run(source, pair))
    if (Exit.isFailure(exit)) out += Option.getOrThrow(Exit.findErrorOption(exit)) + '!'
    else out += exit.value.join('/') + '.'
  }
  for (const sink of [
    Sink.forEach(n => Effect.sync(() => { out += n })),
    Sink.forEachWhile(n => Effect.sync(() => { out += n; return n !== 2 })),
    Sink.forEachArray(ns => Effect.sync(() => { out += number(ns) + ',' })),
    Sink.forEachWhileArray(ns => Effect.sync(() => { out += number(ns) + ','; return false }))
  ]) {
    const end = yield* Stream.run(Stream.range(1, 6, 3), Sink.mapEnd(sink, ([, tail]) => [tail?.length ?? 0]))
    assert.equal(end, 0)
    out += '.'
  }
  return out
}))
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_windows.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_WINDOW_TRACE: windows.join(''), DERP_WINDOW_SINK: sinkTrace, DERP_INTERLEAVE_TRACE: interleave.join(''), DERP_MAP_ACCUM_TRACE: traces.join('') }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['stream_windows', 'stream_interleave', 'stream_map_accum', 'stream_map_sink', 'stream_window_owners', 'stream_sink_window_owners']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
console.log('Stream window comparisons', windows.length + interleave.length + traces.length + 12)
