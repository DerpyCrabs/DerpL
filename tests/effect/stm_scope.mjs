import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Exit, TxSemaphore:S, TxReentrantLock:L, TxSubscriptionRef:R, TxPubSub:P, TxQueue:Q } =
  await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const env = { ...process.env }
env.DERP_TX_LOCK = await run(E.gen(function* () {
  const semaphore = yield* S.make(3)
  const lock = yield* L.make()
  const trace = []
  const outer = yield* E.exit(E.scoped(E.gen(function* () {
    yield* S.withPermitScoped(semaphore)
    yield* S.withPermitScoped(semaphore)
    trace.push(yield* S.available(semaphore))
    const inner = yield* E.exit(E.scoped(E.gen(function* () {
      trace.push(yield* L.readLock(lock), yield* L.writeLock(lock), yield* L.writeLock(lock))
      return yield* E.fail('inner')
    })))
    assert(Exit.hasFails(inner) && !Exit.hasDies(inner))
    assert.equal(yield* L.locked(lock), false)
    trace.push('-', yield* S.available(semaphore))
    return yield* E.fail('outer')
  })))
  assert(Exit.isFailure(outer))
  trace.push(yield* S.available(semaphore))
  return trace.join('')
}))
env.DERP_TX_SUBSCRIBE = await run(E.gen(function* () {
  const topic = yield* P.bounded(2)
  const ref = yield* R.make(3)
  const trace = []
  for (let i = 0; i < 2; i++) {
    yield* E.scoped(E.gen(function* () {
      const events = yield* P.subscribe(topic)
      const changes = yield* R.changes(ref)
      yield* R.set(ref, 4 + i)
      yield* P.publish(topic, 8 + i)
      trace.push(yield* Q.take(changes), yield* Q.take(events), yield* Q.take(changes))
    }))
    yield* P.publish(topic, 0)
    assert.equal(yield* P.size(topic), 0)
  }
  return trace.join('')
}))
assert.equal(env.DERP_TX_LOCK, '1112-13')
assert.equal(env.DERP_TX_SUBSCRIBE, '384495')
console.log('Scoped STM leases and subscriptions', env.DERP_TX_LOCK, env.DERP_TX_SUBSCRIBE)
const native = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri','--test','tests/pass/stm_scope.derp'] : ['test', 'tests/pass/stm_scope.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['scoped_permits_and_locks','scoped_tx_subscriptions','tx_scope_cancel','tx_scope_failed_close']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
