import { testArgs } from './backend.mjs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Option, Stream, Sink } = await import(req.resolve('effect'))
const digits = ns => ns.reduce((a, n) => 10 * a + n, 0)
const trace = []
const pair = sink => Sink.mapEnd(sink, ([result, rest]) => [[result, digits(rest ?? [])]])
for (const input of [Stream.empty, Stream.range(1, 6, 3)]) {
  for (const sink of [Sink.head(), Sink.find(x => x === 2), Sink.findEffect(x => Effect.succeed(x === 4)),
    Sink.find(() => false), Sink.last()]) {
    const [out, rest] = await Effect.runPromise(Stream.run(input, pair(sink)))
    trace.push(Option.getOrElse(out, () => 0), rest)
  }
  for (const sink of [Sink.some(x => x === 2), Sink.every(x => x < 2)]) {
    const [out, rest] = await Effect.runPromise(Stream.run(input, pair(sink)))
    trace.push(Number(out), rest)
  }
  for (const sink of [Sink.count, Sink.sum, Sink.reduceArray(() => 0, (a, ns) => a + digits(ns)),
    Sink.reduceWhileArray(() => 0, a => a < 100, (a, ns) => a + digits(ns)),
    Sink.reduceWhileArrayEffect(() => 0, a => a < 100, (a, ns) => Effect.succeed(a + digits(ns))),
    Sink.reduceWhileArray(() => 8, () => false, () => 0)]) {
    trace.push(await Effect.runPromise(Stream.run(input, sink)))
  }
  for (const run of [Stream.runCount, Stream.runSum]) trace.push(await Effect.runPromise(run(input)))
  for (const run of [Stream.runHead, Stream.runLast]) trace.push(Option.getOrElse(await Effect.runPromise(run(input)), () => 0))
}
const first = Sink.flatMap(Sink.head(), () =>
  Sink.reduceWhileArray(() => 0, a => a === 0, (a, ns) => digits(ns)))
trace.push(await Effect.runPromise(Stream.run(Stream.range(1, 6, 3), first)))
const result = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/sink_reduce.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_REDUCE: trace.join(' ') }
})
assert.match(result, /^PASS sink_reduce$/m)
console.log('Sink reduction results', trace.length)
