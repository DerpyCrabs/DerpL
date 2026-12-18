import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Result, Option, Hash, Chunk, Stream, Fiber, TxHashMap: M, TxHashSet: S,
  TxPriorityQueue: P, TxChunk: C, TxQueue: Q, TxRef: R, TxSubscriptionRef: Sub, TxPubSub: Bus,
  TxSemaphore: Sem, TxReentrantLock: Lock, TxDeferred: D } = await import(req.resolve('effect'))

await Effect.runPromise(Effect.gen(function* () {
  const ref = yield* Sub.make(1)
  const bus = ref.pubsub
  const slow = yield* Sub.changes(ref)
  yield* R.set(ref.ref, 2)
  const raw = yield* Bus.subscribe(bus)
  yield* Bus.publish(bus, 3)
  const late = yield* Sub.changes(ref)
  const values = [4, 4, 5, 6, 7]
  for (const n of values) yield* Sub.set(ref, n)
  yield* Effect.exit(Effect.tx(Effect.gen(function* () {
    yield* Sub.set(ref, 8)
    yield* Q.take(slow)
    yield* Bus.shutdown(bus)
    return yield* Effect.fail(9)
  })))
  assert.equal(yield* Sub.get(ref), 7)
  assert.equal(yield* Bus.size(bus), 7)
  assert.deepEqual([...yield* Q.takeBetween(slow, 2, 2)], [1, 3])
  assert.equal(yield* Q.take(raw), 3)
  assert.equal(yield* Q.take(late), 2)
  yield* Effect.tx(Bus.releaseSubscriber(bus, slow))
  const extra = yield* Sub.changes(ref)
  const all = yield* R.get(bus.subscribersRef)
  assert.equal(all.length, 3)
  assert.equal(all[0], raw)
  assert.equal(yield* Q.size(raw), 5)
  assert.equal(yield* Q.take(extra), 7)
  for (const q of [raw, late]) assert.deepEqual([...yield* Q.takeBetween(q, 5, 5)], values)
  yield* Bus.shutdown(bus)
  assert(yield* R.get(bus.shutdownRef))
  assert(yield* Q.isShutdown(late))
  assert.equal((yield* R.get(bus.subscribersRef)).length, 3)
  yield* Sub.update(ref, n => n + 1)
  assert.equal(yield* Sub.get(ref), 8)
  const last = yield* Sub.changes(ref)
  assert.equal(yield* Q.take(last), 8)

  const map = yield* M.empty()
  const set = yield* S.empty()
  const heap = yield* P.empty((a, b) => a < b ? -1 : a === b ? 0 : 1)
  yield* P.offerAll(heap, [8, 3])
  const chunk = yield* C.empty()
  const lock = yield* Lock.make()
  const sem = yield* Sem.make(2)
  const done = yield* D.make()
  const refs = [map.ref, set.ref, heap.ref, chunk.ref, lock.stateRef]
  const snapshots = yield* Effect.forEach(refs, r => R.get(r))
  yield* M.set(map, 8, 7)
  yield* S.add(set, 3)
  yield* Lock.acquireRead(lock)
  yield* C.append(chunk, 1)
  assert.equal(yield* P.take(heap), 3)
  for (const [i, r] of refs.entries()) yield* R.set(r, snapshots[i])
  yield* R.set(sem.permitsRef, 4)
  yield* Sem.releaseN(sem, 1)
  yield* R.set(done.ref, Option.some(Result.succeed(9)))
  assert.deepEqual([yield* M.size(map), yield* S.size(set), yield* P.peek(heap),
    yield* C.size(chunk), yield* Lock.readLocks(lock), yield* Sem.available(sem), yield* D.await(done)],
  [0, 0, 3, 0, 0, 2, 9])
}).pipe(Effect.scoped, Effect.timeout('5 seconds')))
const trace = await Effect.runPromise(Effect.gen(function* () {
  const ref = yield* Sub.make(2)
  const listeners = () => ref.pubsub.subscribersRef.value.length
  const values = []
  const failed = yield* Effect.flip(Effect.scoped(Effect.gen(function* () {
    const sub = yield* Sub.changes(ref)
    yield* Effect.tx(Effect.gen(function* () {
      values.push(yield* Sub.modify(ref,n => [(n + 1) * 10,n + 1]),
        yield* Sub.getAndSet(ref,5),yield* Sub.getAndUpdate(ref,n => n + 1),
        yield* Sub.updateAndGet(ref,n => n - 4))
      yield* Sub.update(ref,n => n)
    }))
    yield* Effect.flip(Effect.tx(Effect.gen(function* () {
      yield* Sub.set(ref,99)
      yield* Q.take(sub)
      return yield* Effect.fail('rollback')
    })))
    assert.equal(ref.ref.version,0)
    assert.equal(yield* Sub.get(ref),2)
    values.push(...yield* Q.takeN(sub,6))
    assert(Option.isNone(yield* Q.poll(sub)))
    return yield* Effect.fail('scope')
  })))
  assert.equal(failed,'scope')
  assert.equal(listeners(),0)
  const changes = Sub.changesStream(ref)
  const seen = []
  const error = yield* Effect.flip(Stream.runForEach(changes,n => {
    assert.equal(listeners(),1)
    seen.push(n)
    return n === 2 ? Sub.set(ref,7) : Effect.fail(8)
  }))
  assert.deepEqual(seen,[2,7])
  assert.equal(error,8)
  assert.equal(listeners(),0)
  const child = yield* Effect.forkChild(Stream.runForEach(changes,() => Effect.void),{ startImmediately: true })
  assert.equal(listeners(),1)
  yield* Fiber.interrupt(child)
  assert.equal(listeners(),0)
  const shutdown = yield* Effect.exit(Stream.runForEach(changes,n => {
    assert.equal(n,7)
    return Bus.shutdown(ref.pubsub)
  }))
  assert(Exit.hasInterrupts(shutdown))
  assert.equal(listeners(),0)
  return [...values,ref.ref.version].join(',')
}).pipe(Effect.timeout('5 seconds')))
const args = process.argv.includes('--miri') ? ['miri','--test','tests/pass/stm_cells.derp'] : ['test','tests/pass/stm_cells.derp','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
assert.match(output,/^PASS scoped_changes$/m)
assert.deepEqual(output.split(/\r?\n/).filter(s => /^[0-9,]+$/.test(s)),[trace])
process.stdout.write(output)
