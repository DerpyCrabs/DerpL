import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, TxRef: T, Deferred, Fiber } = await import(req.resolve('effect'))
const a = T.makeUnsafe(3)
const b = T.makeUnsafe(7)
const c = T.makeUnsafe(8)
const version = ref => E.runSync(E.tx(E.gen(function* () {
  const tx = yield* E.Transaction
  yield* T.get(ref)
  return tx.journal.get(ref).version
})))
const attempts = E.runSync(E.tx(E.gen(function* () {
  const tx = yield* E.Transaction
  assert.equal(tx.journal.size, 0)
  const x = yield* T.get(a)
  yield* T.set(b, x + 5)
  yield* T.set(c, 9)
  assert.deepEqual([...tx.journal.keys()], [a, b, c])
  assert.equal(tx.journal.get(a).written, false)
  assert.equal(tx.journal.get(b).written, true)
  assert.equal(tx.journal.get(b).value, x + 5)
  if (tx.attempt === 1) {
    assert.equal(tx.retryReason, undefined)
    assert.equal(tx.elapsed, 0)
    assert.equal(tx.elapsedSincePrevious, 0)
    E.runSync(E.tx(T.set(a, 10)))
    return yield* E.fail('stale computation')
  }
  assert.equal(tx.attempt, 2)
  assert.equal(tx.retryReason, 'conflict')
  assert.equal(tx.elapsed, tx.elapsedSincePrevious)
  assert.equal(tx.elapsed, tx.now - tx.start)
  E.runSync(E.tx(T.set(a, 10)))
  yield* T.set(b, (yield* T.get(b)) + x * 2)
  return tx.attempt
})))
const conflict = [attempts, E.runSync(T.get(a)), version(a), E.runSync(T.get(b)), version(b)]
const ref = T.makeUnsafe(3)
const retry = await E.runPromise(E.gen(function* () {
  const started = yield* Deferred.make()
  const child = yield* E.forkChild(E.tx(E.gen(function* () {
    const state = yield* E.Transaction
    const value = yield* T.get(ref)
    if (state.attempt === 1) {
      yield* Deferred.succeed(started, undefined)
      return yield* E.txRetry
    }
    assert.equal(state.retryReason, 'retry')
    return [state.attempt, value, state.journal.get(ref).version]
  })))
  yield* Deferred.await(started)
  while (ref.pending.size === 0) yield* E.yieldNow
  yield* E.tx(T.set(ref, 3))
  return yield* Fiber.join(child)
}).pipe(E.timeout(3000)))
const floats = [NaN, 0, true].map((x, i) => {
  const item = T.makeUnsafe(x)
  E.runSync(E.tx(T.set(item, [NaN, -0, true][i])))
  return version(item)
})
const bits = new DataView(new ArrayBuffer(8))
bits.setBigUint64(0,0x7ff8000000000001n)
const nan = T.makeUnsafe(bits.getFloat64(0))
bits.setBigUint64(0,0x7ff8000000000003n)
E.runSync(T.set(nan,bits.getFloat64(0)))
bits.setFloat64(0,nan.value)
assert.equal(bits.getBigUint64(0),0x7ff8000000000001n)

const objects = E.runSync(E.gen(function* () {
  const first = { count: 4 }
  const other = { ...first }
  const ref = yield* T.make(first)
  const initial = yield* E.tx(E.gen(function* () {
    const tx = yield* E.Transaction
    assert.equal(ref.value,first)
    assert.equal(tx.journal.size,0)
    yield* T.set(ref,other)
    assert.equal(ref.value,first)
    assert.equal(yield* T.get(ref),other)
    yield* T.update(ref,() => first)
    assert(tx.journal.get(ref).written)
    return ref.version
  }))
  const attempts = yield* E.tx(E.gen(function* () {
    const tx = yield* E.Transaction
    yield* T.get(ref)
    E.runSync(T.update(ref,() => other))
    return tx.attempt
  }))
  const previous = ref.version
  assert.equal(yield* T.modify(ref,v => [v.count,first]),4)
  assert.equal(ref.value,first)
  return [initial,attempts,previous,ref.version]
}))
const pending = await E.runPromise(E.gen(function* () {
  const a = yield* T.make(1)
  const b = yield* T.make(2)
  const child = yield* E.forkChild(E.tx(E.gen(function* () {
    const tx = yield* E.Transaction
    yield* T.get(a)
    yield* T.get(b)
    yield* T.get(a)
    if (tx.attempt === 1) return yield* E.txRetry
    assert.equal(tx.retryReason,'retry')
    return tx.attempt
  })),{ startImmediately: true })
  assert.equal(a.pending.size,1)
  assert.equal(b.pending.size,1)
  const [[key,resume]] = a.pending
  assert.equal(b.pending.get(key),resume)
  resume()
  assert(!b.pending.has(key))
  yield* T.set(b,3)
  return [yield* Fiber.join(child),a.pending.size,b.pending.size,a.version]
}).pipe(E.timeout(3000)))
const path = 'tests/pass/stm_metadata.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
const lines = proc.stdout.split('\n').filter(line => /^[0-9,]+$/.test(line))
assert.deepEqual(lines, [conflict, retry, floats, objects, pending].map(t => t.join(',')))
for (const name of ['journal_conflict', 'optimistic_abort', 'metadata_retry', 'metadata_numbers', 'object_versions', 'pending_keys']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS transaction conflict, retry, timing, same-value writes and cancellation', ...lines)
