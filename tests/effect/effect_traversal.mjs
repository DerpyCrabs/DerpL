import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Deferred: D, Fiber, Result, Cause } = await import(req.resolve('effect'))
const run = f => E.runPromise(E.timeout(E.gen(f), '5 seconds'))
const options = { concurrency: 2 }
const inputs = [0, 1, 2, 3, 4, 5, 6]
const refill = await run(function* () {
  const gate = yield* D.make()
  let released = 0
  const tracked = effect => E.ensuring(effect, E.sync(() => { released++ }))
  const values = yield* E.forEach(inputs, n => tracked(E.gen(function* () {
    if (n === 0) yield* D.await(gate)
    if (n === 6) yield* D.succeed(gate, undefined)
    return n + 1
  })), options)
  const classify = n => n === 20 ? E.die(9) : n % 2 === 0 ? E.fail(n) : E.succeed(n + 1)
  const results = yield* E.all([10, 11, 12, 13, 14].map(n => tracked(classify(n))), { ...options, mode: 'result' })
  const discard = { ...options, discard: true }
  assert.equal(yield* E.forEach(inputs.slice(0, 4), n => tracked(E.succeed(n)), discard), undefined)
  assert.equal(yield* E.forEach([], () => E.die(1), discard), undefined)
  let pulls = 0
  const died = yield* E.exit(E.all([18, 19, 20, 21, 22].map(n => E.suspend(() => {
    pulls++
    return classify(n)
  })), { concurrency: 0, mode: 'result', discard: true }))
  assert.equal(died.cause.reasons[0].defect, 9)
  assert.equal(pulls, 3)
  return [values.join(''), results.map(r => Result.isSuccess(r) ? 'S' + r.success : 'F' + r.failure).join(''), released].join('/')
})

let cleanup = ''
for (const mode of [0, 1, 2, 3, 4]) cleanup += await run(function* () {
  const ready = yield* D.make()
  const cancel = yield* D.make()
  let closed = 0
  let senders
  let pulls = 0
  const task = n => {
    pulls++
    if (n === 0) return E.onInterrupt(E.andThen(D.succeed(ready, undefined), E.never), ids => E.gen(function* () {
      senders = [...ids]
      closed++
      if (mode === 1 || mode === 4) return yield* E.fail(8)
      if (mode >= 2) return yield* E.die(8)
    }))
    if (n === 4) return E.andThen(D.await(ready),
      mode === 3 ? E.andThen(D.succeed(cancel, undefined), E.never) : mode === 4 ? E.die(7) : E.fail(7))
    return E.succeed(n)
  }
  const work = mode === 4
    ? E.all(inputs.map(n => E.suspend(() => task(n))), { ...options, mode: 'result' })
    : E.forEach(inputs, task, { ...options, discard: mode === 1 })
  const child = yield* E.forkChild(work)
  if (mode === 3) {
    yield* D.await(cancel)
    yield* Fiber.interrupt(child)
  }
  const exit = yield* Fiber.await(child)
  assert.equal(closed, 1)
  assert.equal(pulls, 5)
  assert.deepEqual(senders, [child.id])
  return exit.cause.reasons.map(r => r._tag === 'Interrupt' ? 'I' : r._tag === 'Fail' ? 'F' + r.error : 'D' + r.defect).join('') + '/'
})
assert.equal(refill, '1234567/F10S12F12S14F14/16')
assert.equal(cleanup, 'F7/F7F8/D7D8/ID8/D7/')
const selected = await run(function* () {
  const values = inputs.slice(0, 6)
  function* gated(f) {
    const gate = yield* D.make()
    return yield* f(values, n => E.gen(function* () {
      if (n === 0) yield* D.await(gate)
      if (n === 5) yield* D.succeed(gate, undefined)
      if (f === E.filter) return n % 2 === 0
      return n % 2 === 0 ? Result.succeed(n + 1) : Result.fail(n)
    }), options)
  }
  const ordered = yield* gated(E.filter)
  const finished = yield* gated(E.filterMapEffect)
  const classify = n => n === 20 ? E.die(99) : n % 2 === 0 ? E.fail(n) : E.succeed(n + 1)
  const mixed = values.map(n => n + 10)
  const [ok, bad] = yield* E.partition(mixed, classify, options)
  const discard = { ...options, discard: true }
  const failures = yield* E.flip(E.validate(mixed, classify, discard))
  const died = yield* E.exit(E.validate([18, 19, 20], classify, discard))
  assert.equal(died.cause.reasons[0].defect, 99)
  assert.equal(yield* E.validate([1, 3], classify, discard), undefined)
  return [ordered, finished, ok, bad, [], failures, []].map(part => part.join('')).join('/')
})
assert.equal(selected, '024/351/121416/101214//101214/')
let iterable = ''
for (const concurrency of [1, 2, 'unbounded']) {
  for (const mode of [0, 1, 2]) {
    let pulls = 0
    function* jobs() {
      pulls++
      yield E.fail(7)
      pulls++
      yield mode === 1 ? E.die(8) : E.succeed(2)
      while (pulls < 4) yield E.as(E.yieldNow, ++pulls)
    }
    const result = await E.runPromiseExit(E.all(jobs(), { concurrency, mode: 'result', discard: mode === 2 }))
    if (result._tag === 'Failure') iterable += 'D' + result.cause.reasons[0].defect
    else if (mode === 2) assert.equal(result.value, undefined)
    else iterable += result.value.map(r => Result.isSuccess(r) ? 'S' + r.success : 'F' + r.failure).join('')
    iterable += pulls + '/'
  }
  const empty = await E.runPromiseExit(E.replicateEffect(E.failCause(Cause.empty), 4, { concurrency, discard: true }))
  assert.deepEqual(empty.cause.reasons, [])
}
const path = 'tests/pass/effect_traversal.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.deepEqual(proc.stdout.split('\n').filter(line => /^[0-9SFID/]+$/.test(line)), [refill, cleanup, selected, iterable])
for (const name of ['effect_refill', 'effect_traversal_cleanup', 'effect_parallel_selection', 'effect_iterable_results']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS Effect traversal', refill, cleanup, selected, iterable)
