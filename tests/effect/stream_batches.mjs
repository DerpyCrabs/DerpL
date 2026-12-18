import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Channel: C, Exit } = await import(req.resolve('effect'))
const input = fail => {
  const values = S.fromArrays([1, 2], [], [3, 4, 5, 6, 7], [8, 9])
  return fail ? S.concat(values, S.fail(7)) : values
}
const collect = (source, end = '') => E.gen(function* () {
  let out = ''
  const result = yield* E.exit(S.runForEach(S.chunks(source), xs => E.sync(() => { out += xs.join('') + '.' })))
  return out + (Exit.isFailure(result) ? result.cause.reasons[0].error : end) + '|'
})
const traces = await E.runPromise(E.gen(function* () {
  let chunks = '', tails = ''
  for (const fail of [false, true]) {
    for (const size of [0, 2, 4, 12]) chunks += yield* collect(S.rechunk(input(fail), size), 6)
  }
  for (const op of [S.takeRight, S.dropRight]) {
    for (const fail of [false, true]) {
      for (const size of [0, 1, 3, 6, Number.MAX_SAFE_INTEGER]) tails += yield* collect(op(input(fail), size))
    }
  }
  const snapshots = yield* S.runCollect(S.accumulate(S.fromArrays([1, 2], [3, 4], [5])))
  const range = yield* S.runCollect(S.chunks(S.range(1, 4099)))
  assert.equal(S.DefaultChunkSize, 4096)
  assert.equal(C.DefaultChunkSize, S.DefaultChunkSize)
  assert.deepEqual(range.map(chunk => chunk.length), [4096, 3])
  const lengths = []
  function* generate() { for (let n = 1; n <= 4099; n++) yield n; return 61 }
  const end = yield* C.runForEach(C.fromIteratorArray(generate), items => E.sync(() => lengths.push(items.length)))
  assert.equal(end, 61)
  assert.deepEqual(lengths, [4096, 3])
  return { DERP_CHUNKS: chunks, DERP_TAIL_BATCHES: tails, DERP_PREFIXES: snapshots.map(xs => xs.join('')).join('.') }
}))
console.log('Stream chunk comparisons', traces)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_batches.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, ...traces }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['dynamic', 'suffix', 'default', 'prefix', 'release']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS stream_batches_' + name + '$', 'm'))
}
