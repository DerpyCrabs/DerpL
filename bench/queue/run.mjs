// Run from the repository root with taskset -c 4 node bench/queue/run.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Queue } = await import(req.resolve('effect'))
const rounds = 4096
const time = (batch, count) => Effect.runPromise(Effect.gen(function* () {
  const q = yield* Queue.bounded(64)
  const start = process.hrtime.bigint()
  let sum = 0
  for (let wave = 0; wave < count; wave++) {
    const base = wave * 64
    if (batch) {
      const inputs = []
      for (let i = 1; i <= 64; i++) inputs.push(base + i)
      yield* Queue.offerAll(q, inputs)
      const items = yield* Queue.takeN(q, 64)
      assert.equal(items.length, 64)
      for (const value of items) sum += value
    } else {
      for (let i = 1; i <= 64; i++) yield* Queue.offer(q, base + i)
      for (let i = 1; i <= 64; i++) sum += yield* Queue.take(q)
    }
  }
  const elapsed = process.hrtime.bigint() - start
  assert.equal(sum, count * 64 * (count * 64 + 1) / 2)
  assert.equal(Queue.sizeUnsafe(q), 0)
  return Number(elapsed)
}))
execFileSync(process.env.DERP || 'bin/derp', ['build', '--release', 'bench/queue/main.derp', '-o', 'target/queue-bench'], {stdio:'inherit'})
const samples = execFileSync('target/queue-bench', {encoding:'utf8'}).trim().split(/\s+/).map(Number)
assert.equal(samples.length, 10)
function report(runtime, batch, times) {
  const ns = times.map(t => t / (rounds * 64))
  console.log({ runtime, batch, ns, median: ns.toSorted((a,b) => a - b)[2] })
}
for (const batch of [false, true]) {
  report('DerpL release', batch, samples.splice(0, 5))
  await time(batch, 256)
  const times = []
  for (let i = 0; i < 5; i++) times.push(await time(batch, rounds))
  report('Effect ' + req('effect/package.json').version + ' / Node ' + process.version, batch, times)
}
