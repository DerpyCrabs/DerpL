import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, Latch: L } = await import(req.resolve('effect'))
const start = effect => E.forkChild(effect, { startImmediately: true })
const trace = await E.runPromise(E.gen(function* () {
  const values = []
  const bit = v => values.push(v ? '1' : '0')
  const gate = yield* L.make()
  bit(gate.isOpen())
  bit(yield* gate.close)
  bit(yield* L.release(gate))
  const first = yield* start(gate.await)
  const another = yield* start(L.await(gate))
  bit(yield* gate.release)
  bit(L.isOpen(gate))
  let secondReady = false
  const second = yield* start(gate.whenOpen(E.sync(() => { secondReady = true })))
  yield* Fiber.join(first)
  yield* Fiber.join(another)
  assert(!secondReady)
  bit(yield* L.open(gate))
  bit(yield* gate.open)
  bit(yield* gate.release)
  bit(gate.isOpen())
  yield* L.whenOpen(gate)(E.sync(() => bit(gate.closeUnsafe())))
  bit(gate.isOpen())
  yield* Fiber.join(second)
  assert(secondReady)
  const reentrant = L.makeUnsafe(true)
  assert.equal(L.closeUnsafe(reentrant), true)
  let calls = 0
  const body = reentrant.whenOpen(E.sync(() => { calls++; L.closeUnsafe(reentrant) }))
  const cancelled = yield* start(body)
  const a = yield* start(body)
  const b = yield* start(body)
  yield* Fiber.interrupt(cancelled)
  assert(L.openUnsafe(reentrant))
  yield* Fiber.join(a)
  yield* Fiber.join(b)
  assert.equal(calls, 2)
  assert(!L.isOpen(reentrant))
  return values.join('')
}))
const result = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/latch.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_LATCH: trace }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['latch_generations', 'latch_concurrent', 'latch_lifetime']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
