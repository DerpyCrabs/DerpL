import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Sink, Option } = await import(req.resolve('effect'))
const input = S.fromArrays([1, 2, 3], [4, 5, 6])
const plus = (n, x) => E.succeed(n + x)
const trace = await E.runPromise(E.scoped(E.gen(function* () {
  let out = ''
  for (const sink of [
    Sink.foldUntil(() => 0, 0, plus),
    Sink.foldUntil(() => 0, 4, plus),
    Sink.reduceWhileEffect(() => 0, n => n < 5, plus),
    Sink.findEffect(n => E.succeed(n === 4)),
    Sink.fold(() => 0, () => false, plus),
    ...[1, 10].map(limit => Sink.reduceWhileArrayEffect(() => 0, n => n < limit,
      (n, xs) => E.succeed(n + xs.reduce((a, b) => a + b)))),
    Sink.foldArray(() => 0, () => false, (n, xs) => E.succeed(n + xs.reduce((a, b) => a + b))),
    Sink.reduceWhileArray(() => 0, () => false, (n, xs) => n + xs.length),
    Sink.reduceArray(() => 0, (n, xs) => n + xs.reduce((a, b) => a + b))
  ]) {
    const [result, tail] = yield* S.peel(input, sink)
    out += (Option.isOption(result) ? Option.getOrThrow(result) : result) + '/'
    out += (yield* S.runCollect(tail)).join('') + '|'
  }
  return out
})))
console.log('Sink dynamic peel and leftover trace', trace)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/sink_peel_dynamic.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DERP_PEEL_DYNAMIC: trace }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['dynamic', 'cancel']) assert.match(result.stdout + result.stderr, new RegExp('^PASS sink_peel_' + name + '$', 'm'))
