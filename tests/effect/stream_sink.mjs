import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Option, Sink, Stream } = await import(req.resolve('effect'))
const actual = await Effect.runPromise(Effect.gen(function* () {
  const trace = []
  const digits = ns => ns.reduce((a, n) => 10 * a + n, 0)
  const pair = Sink.mapEnd(([value, tail]) => [[value, digits(tail ?? [])]])
  let mapped = 0
  const prefix = Sink.takeWhileEffect(n => Effect.succeed(n < 4)).pipe(
    Sink.mapInputEffect(n => Effect.sync(() => { mapped++; return n + 1 })),
    Sink.mapEffect(xs => Effect.succeed(digits(xs))),
    Sink.mapLeftover(n => n + 1),
    Sink.flatMap(prefix => Sink.map(Sink.take(0), empty => prefix + empty.length)),
    Sink.flatMap(prefix => Sink.foldUntil(() => prefix, 2, (s, n) => Effect.succeed(10 * s + n))),
    pair
  )
  trace.push(...yield* Stream.run(Stream.make(1, 2, 3, 4, 5, 6), prefix), mapped)
  const source = Stream.concat(Stream.make(1, 2, 3), Stream.make(4, 5, 6))
  for (const ignore of [false, true]) {
    const first = Sink.takeUntilEffect(n => Effect.succeed(n === 2))
    const both = Sink.flatMap(ignore ? Sink.ignoreLeftover(first) : first, xs =>
      Sink.reduceWhileEffect(() => digits(xs), s => s < 1000, (s, n) => Effect.succeed(10 * s + n)))
    trace.push(...yield* Stream.run(source, pair(both)))
  }
  let steps = 0
  const failed = Sink.takeWhileEffect(n => {
    steps++
    return n === 3 ? Effect.fail(9) : Effect.succeed(true)
  })
  const terminal = yield* Effect.exit(Stream.run(source, failed))
  trace.push(steps, Option.getOrThrow(Exit.findErrorOption(terminal)))
  const recover = Sink.orElse(Sink.takeWhileEffect(n => n === 2 ? Effect.fail(9) : Effect.succeed(true)),
    code => Sink.map(Sink.collect(), tail => [code, digits(tail)]))
  trace.push(...yield* Stream.run(source, recover))
  const broken = yield* Effect.exit(Stream.run(Stream.concat(Stream.make(1), Stream.fail(7)), recover))
  trace.push(Option.getOrThrow(Exit.findErrorOption(broken)))
  return trace.join(' ')
}).pipe(Effect.timeout(5000)))
assert.equal(actual, '2367 8 6 1234 56 1245 6 3 9 9 456 7')
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_sink_composition.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_SINK: actual },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['effect_sink_composition', 'suspended_owners', 'mapper_errors', 'sticky_end_and_budget']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
