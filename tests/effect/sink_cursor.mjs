import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Sink, Option } = await import(req.resolve('effect'))
const input = S.fromArrays([1, 2, 3], [4, 5, 6])
const trace = await E.runPromise(E.scoped(E.gen(function* () {
  let out = ''
  for (const sink of [Sink.head(), Sink.last(), Sink.find(n => n === 4), Sink.find(() => false),
    Sink.some(n => n === 4), Sink.every(n => n < 4)]) {
    const [result,rest] = yield* S.peel(input,sink)
    out += (Option.isOption(result) ? Option.getOrElse(result,() => 0) : result ? 'T' : 'F') + '/'
    out += (yield* S.runCollect(rest)).join('') + '|'
  }
  const numbers = input.pipe(S.map(n => n / 4))
  const count = yield* S.run(numbers,Sink.count)
  const sum = yield* S.run(numbers,Sink.sum)
  assert.equal(count,yield* S.runCount(numbers))
  assert.equal(sum,yield* S.runSum(numbers))
  assert.equal(Option.getOrThrow(yield* S.runHead(input)),1)
  assert.equal(Option.getOrThrow(yield* S.runLast(input)),6)
  return out + count + '/' + sum * 100
})))
assert.equal(trace,'1/23456|6/|4/56|0/|T/56|F/56|6/525')
console.log('Sink selection, quantifiers, leftover cursor and projected numeric totals',trace)
const result = spawnSync(process.env.DERP || 'bin/derp',testArgs('tests/pass/sink_cursor.derp'),{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{...process.env,DERP_SINK_CURSOR:trace}
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status,0)
for (const name of ['projection','retry','cancel']) {
  assert.match(result.stdout + result.stderr,new RegExp('^PASS sink_cursor_' + name + '$','m'))
}
