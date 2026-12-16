// Fixed-width request waves through the actual resolver, no network or disk.
// Run from the repository root with taskset -c 4 node bench/resolver/run.mjs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Request, RequestResolver } = await import(req.resolve('effect'))
const version = req('effect/package.json').version
class Lookup extends Request.Class {}
const rounds = 200
async function measure(n) {
  let calls = 0
  const resolver = await Effect.runPromise(RequestResolver.withCache(
    RequestResolver.make(entries => Effect.sync(() => {
      assert.equal(entries.length, 128)
      calls++
      for (const entry of entries) entry.completeUnsafe(Exit.succeed(entry.request.id + 1))
    })), { capacity: 0 }))
  let sum = 0
  const start = process.hrtime.bigint()
  await Effect.runPromise(Effect.gen(function* () {
    for (let round = 0; round < n; round++) {
      const tasks = Array.from({ length: 256 }, (_, i) =>
        Effect.request(new Lookup({ id: round * 128 + i % 128 }), resolver))
      const results = yield* Effect.all(tasks, { concurrency: 'unbounded' })
      for (const value of results) sum += value
    }
  }))
  const elapsed = Number(process.hrtime.bigint() - start)
  assert.equal(sum, n * 128 * (n * 128 + 1))
  assert.equal(calls, n)
  return elapsed
}
function report(runtime, samples) {
  assert.equal(samples.length, 5)
  const ns = samples.map(t => t / (rounds * 256))
  console.log({ runtime, ns, median: ns.toSorted((a, b) => a - b)[2] })
}
execFileSync(process.env.DERP || 'bin/derp', ['build', '--release', 'bench/resolver/main.derp', '-o', 'target/resolver-bench'], {stdio:'inherit'})
report('DerpL release', execFileSync('target/resolver-bench', {encoding:'utf8'}).trim().split(/\s+/).map(Number))
await measure(20)
const samples = []
for (let i = 0; i < 5; i++) samples.push(await measure(rounds))
report('Effect ' + version + ' on Node ' + process.version, samples)
