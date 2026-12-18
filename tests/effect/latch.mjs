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
const turns = E.runSync(E.gen(function* () {
  const values = []
  const ready = fiber => values.push(Number(fiber.pollUnsafe() !== undefined))
  const dispatcher = yield* E.withFiber(fiber => E.succeed(fiber.currentDispatcher))
  const gate = L.makeUnsafe()
  assert(yield* gate.release)
  const a = yield* start(gate.await)
  assert(yield* gate.release)
  const b = yield* start(gate.await)
  const cancelled = yield* start(gate.await)
  assert(yield* gate.open)
  yield* Fiber.interrupt(cancelled)
  assert(!L.openUnsafe(gate))
  values.push(Number(gate.isOpen()))
  ready(a)
  ready(b)
  assert(gate.closeUnsafe())
  const c = yield* start(gate.await)
  assert(gate.openUnsafe())
  ready(a)
  ready(b)
  ready(c)
  assert(gate.closeUnsafe())
  const d = yield* start(gate.await)
  assert(yield* gate.release)
  const e = yield* start(gate.await)
  dispatcher.flush()
  ready(d)
  ready(e)
  assert(L.openUnsafe(gate))
  return values.join('')
}))
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/latch.derp'] : ['test', 'tests/pass/latch.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_LATCH: trace, DERP_LATCH_TURNS: turns }, encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['latch_generations', 'latch_concurrent', 'latch_lifetime', 'latch_scheduled', 'latch_reentrant_close', 'latch_interrupted_flush', 'latch_release_twice']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
