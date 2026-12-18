import { testArgs } from './backend.mjs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Stream } = await import(req.resolve('effect'))
const traces = []
async function collect(source) {
  const values = []
  const exit = await Effect.runPromiseExit(Stream.runForEach(source, n => Effect.sync(() => values.push(n))))
  traces.push(values.join(',') + (Exit.isFailure(exit) ? '!' : '.'))
}
const input = Stream.range(1, 5, 2)
for (const [keep, until, excludeLast = false] of [
  [Stream.takeWhile, false], [Stream.takeUntil, true], [Stream.takeUntil, true, true],
  [Stream.dropWhile, false], [Stream.dropUntil, true]
]) {
  let calls = 0
  await collect(keep(input, (x, i) => {
    assert.equal(i, calls++)
    return until ? x === 3 : x < 3
  }, { excludeLast }))
  assert.equal(calls, 3)
}
for (const f of [Stream.takeWhileEffect, Stream.takeUntilEffect, Stream.dropWhileEffect, Stream.dropUntilEffect]) {
  await collect(f(input, x => x === 3 ? Effect.fail('stop') :
    Effect.succeed(f === Stream.takeWhileEffect || f === Stream.dropWhileEffect)))
}
for (const n of [0, 2, 6]) {
  for (const f of [Stream.takeRight, Stream.dropRight]) {
    await collect(f(input, n))
    await collect(f(Stream.concat(input, Stream.fail('stop')), n))
  }
}
await collect(Stream.map(Stream.zipWithIndex(Stream.take(Stream.drop(Stream.iterate(2, n => n * 2), 1), 3)),
  ([x, i]) => x + i))
await collect(Stream.unfold(3, x => Effect.succeed(x ? [x, x - 1] : undefined)))
await collect(Stream.scan(input, () => 10, (a, x) => a + x))
await collect(Stream.scanEffect(input, () => 10, (a, x) => x === 3 ? Effect.fail('stop') : Effect.succeed(a + x)))
await collect(Stream.changes(Stream.make(1, 1, 2, 1, 1)))
await collect(Stream.changesWith(input, (candidate, last) => candidate === last + 1))
for (const size of [1, 2]) {
  await collect(Stream.changesWithEffect(Stream.range(1, 5, size), (x, last) =>
    x === 4 ? Effect.fail('stop') : Effect.succeed(x === last + 1)))
}
await collect(Stream.takeWhileEffect(input, x => x === 4 ? Effect.fail('stop') : Effect.succeed(true)))
await collect(Stream.dropUntilEffect(input, x => Effect.succeed(x === 3)))
const result = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_select.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SELECT: traces.join('') }
})
assert.match(result, /^PASS stream_select$/m)
console.log('Stream selection comparisons', traces.length)
