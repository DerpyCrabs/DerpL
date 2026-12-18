import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, ScopedCache } = await import(req.resolve('effect'))
const released = []
const orders = []
let acquisitions = 0
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const cache = yield* ScopedCache.make({
    capacity: 3,
    lookup: key => Effect.acquireRelease(
      Effect.sync(() => ({ key, id: ++acquisitions })),
      v => Effect.sync(() => released.push(v.id)))
  })
  for (const k of [1, 3, 5]) yield* ScopedCache.get(cache, k)
  assert(yield* ScopedCache.has(cache, 1))
  assert.equal(yield* ScopedCache.invalidateWhen(cache, 1, v => v.id > 1), false)
  const record = () => Effect.map(ScopedCache.entries(cache), rows => {
    orders.push(rows.reduce((n, [k]) => n * 10 + k, 0))
  })
  yield* record()
  yield* ScopedCache.get(cache, 7)
  assert.deepEqual(released, [1])
  yield* record()
  yield* ScopedCache.get(cache, 3)
  yield* record()
  yield* ScopedCache.refresh(cache, 5)
  assert.deepEqual(released, [1, 3])
  yield* record()
  assert(yield* ScopedCache.invalidateWhen(cache, 7, v => v.id === 4))
  yield* record()
  yield* ScopedCache.invalidateAll(cache)
  assert.equal(yield* ScopedCache.size(cache), 0)
})))
assert.deepEqual(released.sort(), [1, 2, 3, 4, 5])
assert.deepEqual(orders, [135, 357, 573, 573, 53])
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/scoped_cache.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe']
})
assert.match(output, /^PASS effect_lru$/m)
process.stdout.write(output)
