import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Exit, Fiber, HashMap, Scope, TxReentrantLock: L, TxRef: R } = await import(req.resolve('effect'))
const run = body => E.runPromise(E.gen(body).pipe(E.timeout('5 seconds')))
const atomic = body => E.tx(E.gen(body))
const record = (trace,lock) => E.gen(function* () {
  const reads = yield* L.readLocks(lock)
  const writes = yield* L.writeLocks(lock)
  assert.equal(yield* L.locked(lock),reads !== 0 || writes !== 0)
  assert.equal(yield* L.readLocked(lock),reads !== 0)
  assert.equal(yield* L.writeLocked(lock),writes !== 0)
  assert.equal(lock.stateRef.pending.size,0)
  trace.push(reads,writes,lock.stateRef.version)
})
const blocked = (lock,action) => E.gen(function* () {
  const child = yield* E.forkChild(action,{ startImmediately: true })
  assert.equal(lock.stateRef.pending.size,1)
  yield* Fiber.interrupt(child)
  assert(Exit.isFailure(yield* Fiber.await(child)))
})

const scopes = await run(function* () {
  const trace = []
  const lock = yield* L.make()
  assert.equal(yield* L.acquireRead(lock),1)
  assert.equal(yield* E.flip(E.scoped(E.gen(function* () {
    const scope = yield* E.scope
    assert.equal(yield* L.readLock(lock),2)
    for (let i=0;i<6;i++) assert.equal(E.runSync(Scope.provide(L.readLock(lock),scope)),1)
    yield* record(trace,lock)
    assert.equal(yield* E.flip(atomic(function* () {
      assert.equal(yield* L.releaseRead(lock),1)
      assert.equal(yield* L.releaseRead(lock),0)
      return yield* E.fail('rollback')
    })),'rollback')
    yield* atomic(function* () {
      const original = yield* R.get(lock.stateRef)
      assert.equal(HashMap.size(original.readers),7)
      assert.equal(yield* L.acquireRead(lock),3)
      const saved = (yield* E.Transaction).journal.get(lock.stateRef).value
      assert.equal(yield* L.acquireRead(lock),4)
      yield* R.set(lock.stateRef,saved)
      assert.equal(yield* L.readLocks(lock),9)
      yield* R.set(lock.stateRef,original)
    })
    yield* blocked(lock,L.writeLock(lock))
    yield* record(trace,lock)
    return yield* E.fail('close')
  }))),'close')
  yield* record(trace,lock)
  yield* E.scoped(E.gen(function* () {
    assert.equal(yield* L.writeLock(lock),1)
    yield* E.uninterruptible(E.gen(function* () {
      assert.equal(yield* L.writeLock(lock),2)
      assert.equal(yield* L.readLock(lock),2)
    }))
    assert.equal(E.runSync(L.releaseRead(lock)),0)
    assert.equal(E.runSync(L.releaseWrite(lock)),0)
    yield* blocked(lock,L.withReadLock(lock,E.void))
    yield* blocked(lock,L.withWriteLock(lock,E.void))
    yield* record(trace,lock)
    assert.equal(yield* E.flip(L.withWriteLock(lock,L.withReadLock(lock,E.gen(function* () {
      yield* record(trace,lock)
      return yield* E.fail(9)
    })))),9)
    yield* record(trace,lock)
  }))
  yield* record(trace,lock)
  assert.equal(yield* L.releaseRead(lock),0)
  assert.equal(yield* L.withLock(lock,E.as(record(trace,lock),7)),7)
  yield* record(trace,lock)
  return trace.join(',') + ','
})

const retry = await run(function* () {
  const trace = []
  const lock = yield* L.make()
  yield* L.acquireRead(lock)
  yield* blocked(lock,E.scoped(L.writeLock(lock)))
  yield* record(trace,lock)
  const writer = yield* E.forkChild(E.scoped(L.writeLock(lock)),{ startImmediately: true })
  assert.equal(lock.stateRef.pending.size,1)
  assert.equal(yield* L.releaseRead(lock),0)
  assert.equal(yield* Fiber.join(writer),1)
  yield* record(trace,lock)
  return trace.join(',') + ','
})

const file = 'tests/pass/stm_lock.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri')
  ? ['miri','--test',file] : ['test',file], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['lock_fiber_scopes','lock_writer_retry']) assert.match(output,new RegExp('^PASS ' + name + '$','m'))
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[0-9,]+$/.test(s)),[scopes,retry])
console.log('PASS transactional fiber lock ownership, growth, cleanup and retry',scopes,retry)
