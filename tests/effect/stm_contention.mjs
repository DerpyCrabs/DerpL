import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, TxRef: R, TxQueue: Q, Fiber, Cause, Exit } = await import(req.resolve('effect'))
const atomic = body => E.tx(E.gen(body))

const expected = await E.runPromise(E.gen(function* () {
  const a = yield* R.make(3)
  const b = yield* R.make(4)
  const other = yield* R.make(0)
  const queue = yield* Q.bounded(1)
  yield* Q.interrupt(queue)
  const counts = () => [a,b,queue.stateRef,other].map(r => r.pending.size)
  const survivor = yield* E.forkChild(atomic(function* () {
    const tx = yield* E.Transaction
    assert.equal(yield* R.get(a), 3)
    const n = yield* R.get(b)
    if (tx.attempt === 1) {
      yield* atomic(function* () {
        yield* R.set(a, 91)
        yield* R.update(a, v => v + 1)
        assert.equal(yield* R.get(a), 92)
      })
      yield* E.exit(E.txRetry)
      return yield* Q.take(queue)
    }
    assert.equal(tx.retryReason, 'retry')
    yield* R.set(a, n + 1)
    return tx.attempt
  }), { startImmediately: true })
  assert.deepEqual(counts(), [1,1,1,0])
  const key = a.pending.keys().next().value
  const victim = yield* E.forkChild(atomic(function* () {
    const tx = yield* E.Transaction
    yield* R.set(b, 81)
    yield* R.set(a, 82)
    if (tx.attempt === 1) {
      yield* R.get(other)
      E.runSync(R.set(other, 1))
      yield* E.exit(E.txRetry)
      return yield* E.interrupt
    }
    assert.equal(tx.attempt, 2)
    assert.equal(tx.retryReason, 'retry')
    return yield* E.txRetry
  }), { startImmediately: true })
  while (a.pending.size < 2) yield* E.yieldNow
  const trace = counts()
  yield* Fiber.interrupt(victim)
  const exit = yield* Fiber.await(victim)
  assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert(a.pending.has(key) && b.pending.has(key) && queue.stateRef.pending.has(key))
  trace.push(...counts(), a.value, b.value)
  yield* R.set(b, 6)
  trace.push(yield* Fiber.join(survivor), ...counts(), a.value, b.value, a.version, b.version)
  const plain = yield* E.exit(Q.take(queue))
  assert(Exit.isFailure(plain) && Cause.hasInterruptsOnly(plain.cause))
  return trace.join(' ')
}).pipe(E.timeout(5000)))

const path = 'tests/pass/stm_contention.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri','--test',path] : ['test',path], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.match(proc.stdout + proc.stderr, /^PASS overlapping_retry_sets$/m)
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^\d[\d ]+$/.test(s)), [expected])
console.log('PASS overlapping STM retry sets, cancellation and nested rollback', expected)
