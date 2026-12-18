import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Fiber, Deferred, Context, Clock, Cause, Exit, Option } = await import(req.resolve('effect'))
const expected = []

let schedule = ''
for (const stop of [true, false]) {
  const turns = []
  const scheduler = {
    executionMode: 'async', shouldYield: () => false,
    makeDispatcher: () => ({ scheduleTask: (run, priority) => turns.push({ run, priority }) })
  }
  let child
  const parent = E.runFork(E.gen(function* () {
    child = yield* E.forkDetach(E.as(E.yieldNowWith(-3), 42))
    yield* E.never
  }), { scheduler })
  assert.equal(child.pollUnsafe(), undefined)
  if (stop) child.interruptUnsafe(77)
  while (turns.length) {
    const { run, priority } = turns.shift()
    schedule += priority + ','
    run()
  }
  const exit = child.pollUnsafe()
  if (stop) {
    assert.deepEqual([...Cause.interruptors(exit.cause)], [77])
    schedule += 'I/'
  } else schedule += exit.value
  parent.interruptUnsafe()
}
expected.push(schedule)

expected.push(await E.runPromise(E.gen(function* () {
  const gate = yield* Deferred.make()
  const key = Context.Service('turns/note')
  const note = { code: 12345, label: true, detail: [11, 12, 13] }
  const target = yield* E.forkChild(E.uninterruptible(Deferred.await(gate)), { startImmediately: true })
  for (let n = 0; n < 2; n++) target.interruptUnsafe(5, Context.make(key, note))
  for (const id of [6, 7, 8, 6]) target.interruptUnsafe(id)
  const sender = yield* E.forkChild(Fiber.interruptAs(target, 9, Context.make(key, note)), { startImmediately: true })
  assert.equal(sender.pollUnsafe(), undefined)
  yield* Deferred.succeed(gate, 0)
  yield* Fiber.join(sender)
  const exit = target.pollUnsafe()
  assert(Exit.isFailure(exit))
  target.interruptUnsafe(10)
  return exit.cause.reasons.map(reason => {
    const field = Context.getOption(Cause.reasonAnnotations(reason), key)
    if (Option.isSome(field)) assert.deepEqual(field.value, note)
    return reason.fiberId + (Option.isSome(field) ? '+' : '')
  }).join('')
})))

expected.push(await E.runPromise(E.gen(function* () {
  let calls = 0, timestamps = 0
  const key = Context.Service('turns/cache')
  const gate = yield* Deferred.make()
  const [get, invalidate] = yield* E.cachedInvalidateWithTTL(E.gen(function* () {
    const n = ++calls
    const service = yield* key
    if (n < 3) yield* Deferred.await(gate)
    return n + service
  }), 5)
  const read = (service, ms) => E.provideService(E.provideService(get, key, service), Clock.Clock, {
    currentTimeMillisUnsafe: () => { if (ms === 10) timestamps++; return ms }
  })
  const a = yield* E.forkChild(read(10, 10), { startImmediately: true })
  yield* invalidate
  const b = yield* E.forkChild(read(20, 10), { startImmediately: true })
  yield* invalidate
  const fresh = yield* read(30, 10)
  yield* Deferred.succeed(gate, 0)
  const runs = [fresh, yield* Fiber.join(a), yield* Fiber.join(b), yield* read(40, 14), yield* read(40, 15)]
  assert.equal(timestamps, 1)
  return runs.join('')
})))

expected.push(await E.runPromise(E.gen(function* () {
  let n = 0, samples = 0
  const read = (get, time) => E.provideService(get, Clock.Clock, {
    currentTimeMillisUnsafe: () => { if (time === 20) samples++; return time }
  })
  const zero = yield* E.cachedWithTTL(E.suspend(() => ++n === 1 ? E.interrupt : E.succeed(n)), 0)
  const forever = yield* E.cached(E.sync(() => ++n))
  const first = yield* E.exit(read(zero, 20))
  assert(Exit.isFailure(first) && Cause.hasInterrupts(first.cause))
  const trace = [0, yield* read(zero, 20), yield* read(zero, 14), yield* read(zero, 20),
    yield* read(forever, 20), yield* read(forever, 20)]
  assert.equal(samples, 3)
  return trace.join('')
})))

let collected = ''
for (const concurrency of [1, 2]) {
  const inputs = [1, 2, 3, 4].map(n => E.succeed(n))
  const fails = E.all([...inputs, E.fail(7)], { concurrency })
  assert.equal(await E.runPromise(E.flip(fails)), 7)
  const values = await E.runPromise(E.all([...inputs, E.succeed(true)], { concurrency }))
  const results = await E.runPromise(E.all([...inputs, E.fail(7)], { concurrency, mode: 'result' }))
  collected += values.slice(0, 4).join('') + (values[4] ? 'T' : 'F') + results[4].failure
}
expected.push(collected)
const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_turns.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 90000
})
if (result.error) throw result.error
assert.equal(result.status, 0, result.stdout + result.stderr)
for (const trace of expected) assert.ok(result.stdout.split('\n').includes(trace), [trace, result.stdout])
assert.match(result.stdout, /5 passed, 0 failed/)
console.log('PASS queued turns, annotated interruptions, detached loads and positional collection', ...expected)
