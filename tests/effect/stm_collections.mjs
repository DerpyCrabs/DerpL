import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Result, Option, Hash, Chunk, Stream, Fiber, TxHashMap: M, TxHashSet: S,
  TxPriorityQueue: P, TxChunk: C, TxQueue: Q, TxRef: R, TxSubscriptionRef: Sub, TxPubSub: Bus,
  TxSemaphore: Sem, TxReentrantLock: Lock, TxDeferred: D } = await import(req.resolve('effect'))
const traces = {}
const run = async (label, scenario) => {
  const values = await Effect.runPromise(Effect.gen(scenario).pipe(Effect.scoped, Effect.timeout('5 seconds')))
  if (label) traces['DERP_STM_' + label] = values.join(',')
}

await run('MAP', function* () {
  const map = yield* M.fromIterable([[1, 9], [2, 20], [1, 10]])
  const right = yield* M.empty()
  const t = [yield* M.size(map)]
  t.push(Option.getOrThrow(yield* M.modify(map, 1, n => n + 1)))
  assert(Option.isNone(yield* M.modify(map, 8, n => n + 1)))
  yield* M.modifyAt(map, 3, n => Option.some(Option.getOrElse(n, () => 30)))
  assert(yield* M.hasHash(map, 3, Hash.hash(3)))
  t.push(Option.getOrThrow(yield* M.getHash(map, 3, Hash.hash(3))))
  t.push(yield* M.reduce(map, 0, (a, v) => a + v))
  yield* M.setMany(right, [[3, 31], [4, 40]])
  yield* M.union(map, yield* M.snapshot(right))
  const before = yield* M.entries(map)
  const keys = yield* M.keys(map)
  const values = yield* M.values(map)
  assert.deepEqual(before, keys.map((k, i) => [k, values[i]]))
  t.push(values.reduce((a, v) => a + v, 0))
  t.push(...Option.getOrThrow(yield* M.findFirst(map, (v, k) => v === 31 && k > 1)))
  assert.equal(yield* M.hasBy(map, v => v === 0), false)
  const even = yield* M.filterMap(map, (v, k) => k % 2 === 0 ? Result.succeed(2 * v) : Result.fail(0))
  t.push(Option.getOrThrow(yield* M.get(even, 2)), Option.getOrThrow(yield* M.get(even, 4)))
  const out = yield* M.flatMap(right, (v, k) => Effect.succeed(k === 3 ? map : right))
  t.push(yield* M.size(out))
  const sum = yield* R.make(0)
  yield* M.forEach(out, (v, k) => M.remove(out, k).pipe(Effect.andThen(R.update(sum, n => n + v))))
  assert(yield* M.isEmpty(out))
  t.push(yield* R.get(sum))
  yield* M.removeMany(map, [2, 1, 2, 9])
  t.push(before.length - (yield* M.size(map)), Option.getOrThrow(yield* M.get(map, 4)))
  yield* M.modifyAt(map, 3, () => Option.none())
  t.push(yield* M.size(map))
  yield* M.clear(map)
  assert.equal(before.length, 4)
  assert(yield* M.isEmpty(map))
  const options = yield* M.make([1, Option.none()], [2, Option.some(3)])
  assert.deepEqual(yield* M.entries(yield* M.compact(options)), [[2, 3]])
  return t
})

await run('SET', function* () {
  const left = yield* S.make(1, 2, 3, 1)
  const right = yield* S.fromIterable([3, 4, 5])
  const union = yield* S.union(left, right)
  assert(yield* S.isSubset(left, union))
  assert.equal(yield* S.isSubset(left, right), false)
  const sum = set => S.reduce(set, 0, (a, key) => a + key)
  const trace = [yield* S.size(union), yield* sum(union)]
  const small = yield* S.map(yield* S.filter(union, v => v > 1), v => v % 3)
  trace.push(yield* S.size(small))
  assert(yield* S.some(union, v => v === 4))
  assert(yield* S.every(union, v => v < 6))
  trace.push(...Array.from(yield* S.toHashSet(union)).filter(k => k === 4))
  trace.push(...Array.from(yield* S.toHashSet(yield* S.intersection(left, right))))
  trace.push(yield* sum(yield* S.difference(left, right)), yield* S.size(left), yield* S.size(right))
  assert(yield* S.remove(small, 0))
  assert.equal(yield* S.remove(small, 0), false)
  return trace
})

const byTens = (a, b) => Math.sign(Math.floor(a / 10) - Math.floor(b / 10))
await run('ORDER', function* () {
  const q = yield* P.fromIterable(byTens, [21, 11, 22])
  yield* P.offer(q, 23)
  yield* P.offerAll(q, [12, 31, 24, 13])
  const trace = [yield* P.peek(q), Option.getOrThrow(yield* P.peekOption(q)), ...yield* P.toArray(q)]
  assert.deepEqual(yield* P.takeUpTo(q, 0), [])
  trace.push(...yield* P.takeUpTo(q, 2))
  yield* P.removeIf(q, v => v === 22)
  yield* P.retainIf(q, v => v < 30)
  trace.push(...yield* P.takeAll(q))
  assert(Option.isNone(yield* P.takeOption(q)) && Option.isNone(yield* P.peekOption(q)))
  const seq = yield* C.fromIterable([1, 2, 3])
  yield* C.concat(seq, seq)
  yield* C.slice(seq, 1, 5)
  trace.push(yield* C.modify(seq, xs => [Chunk.size(xs), Chunk.append(xs, 4)]))
  yield* C.prependAll(seq, Chunk.make(8, 9))
  yield* C.filter(seq, v => v % 2 === 0)
  yield* C.map(seq, v => v * 2)
  trace.push(...yield* C.get(seq))
  yield* C.slice(seq, 5, 1)
  assert(yield* C.isEmpty(seq))
  return trace
})

await run('BROADCAST', function* () {
  const ref = yield* Sub.make(4)
  const sub = yield* Sub.changes(ref)
  const trace = [yield* Sub.getAndSet(ref, 8), yield* Sub.getAndUpdate(ref, v => v + 1),
    yield* Sub.updateAndGet(ref, v => v * 2), ...yield* Q.takeBetween(sub, 4, 4)]
  const stream = Sub.changesStream(ref).pipe(Stream.take(2), Stream.tap(v => v === 18 ? Sub.set(ref, 21) : Effect.void))
  assert.deepEqual(Array.from(yield* Stream.runCollect(stream)), [18, 21])
  const bus = yield* Bus.sliding(2)
  const fast = yield* Bus.subscribe(bus)
  const slow = yield* Bus.subscribe(bus)
  assert(yield* Bus.publishAll(bus, [1, 2]))
  assert(yield* Bus.isFull(bus))
  trace.push(yield* Q.take(fast))
  assert(yield* Bus.publish(bus, 3))
  trace.push(yield* Q.take(slow), yield* Q.take(fast), yield* Q.take(slow))
  yield* Effect.tx(Bus.releaseSubscriber(bus, fast))
  assert(yield* Bus.isEmpty(bus))
  yield* Bus.shutdown(bus)
  yield* Bus.awaitShutdown(bus)
  assert(yield* Bus.isShutdown(bus))
  assert.equal(yield* Bus.publishAll(bus, []), false)
  const q = yield* Q.dropping(2)
  assert(yield* Q.isOpen(q))
  assert.deepEqual(yield* Q.offerAll(q, [7, 8, 9]), [9])
  assert(yield* Q.isFull(q))
  yield* Q.end(q)
  assert(yield* Q.isClosing(q))
  yield* Q.clear(q)
  assert(yield* Q.isShutdown(q))
  return trace
})

await run('PERMITS', function* () {
  const sem = yield* Sem.make(3)
  const empty = yield* Sem.make(0)
  assert.equal(yield* Sem.tryAcquire(empty), false)
  assert.equal(yield* Sem.tryAcquireN(sem, 4), false)
  yield* Sem.acquire(sem)
  assert(yield* Sem.tryAcquireN(sem, 2))
  const trace = [yield* Sem.available(sem)]
  yield* Sem.releaseN(sem, 1000)
  trace.push(yield* Sem.available(sem))
  const lock = yield* Lock.make()
  trace.push(yield* Lock.releaseRead(lock), yield* Lock.acquireRead(lock),
    yield* Lock.acquireWrite(lock), yield* Lock.acquireWrite(lock))
  assert(yield* Lock.locked(lock))
  const stranger = yield* Effect.forkChild(Lock.releaseWrite(lock))
  assert.equal(yield* Fiber.join(stranger), 0)
  trace.push(yield* Lock.writeLocks(lock), yield* Lock.releaseWrite(lock),
    yield* Lock.releaseWrite(lock), yield* Lock.releaseRead(lock))
  assert.equal(yield* Lock.locked(lock), false)
  const done = yield* D.make()
  assert(yield* D.done(done, Result.fail(9)))
  assert.equal(yield* D.succeed(done, 2), false)
  assert.deepEqual(yield* Effect.exit(D.await(done)), Exit.fail(9))
  return trace
})

await run(null, function* () {
  const q = yield* P.empty(byTens)
  const probe = yield* R.make(0)
  const map = yield* M.empty()
  const waiter = yield* Effect.forkChild(Effect.tx(Effect.gen(function* () {
    yield* R.update(probe, v => v + 1)
    yield* M.set(map, 1, 10)
    const head = yield* P.peek(q)
    assert.equal(head, 12)
    yield* R.update(probe, v => v + 1)
    return yield* P.take(q)
  })), { startImmediately: true })
  assert.equal(probe.pending.size, 1)
  assert.equal(yield* R.get(probe), 0)
  assert(yield* M.isEmpty(map))
  const abort = yield* Effect.exit(Effect.tx(P.offer(q, 99).pipe(Effect.andThen(Effect.fail(9)))))
  assert.deepEqual(abort, Exit.fail(9))
  assert(yield* P.isEmpty(q))
  yield* P.offerAll(q, [22, 12, 13])
  assert.equal(yield* Fiber.join(waiter), 12)
  assert.equal(probe.pending.size, 0)
  assert.equal(probe.version, 1)
  assert.equal(yield* R.get(probe), 2)
  const blockedPermit = yield* Sem.make(0)
  const pending = yield* Effect.forkChild(Effect.tx(Effect.gen(function* () {
    yield* R.update(probe, v => v + 1)
    yield* M.remove(map, 1)
    yield* Sem.acquire(blockedPermit)
  })), { startImmediately: true })
  assert.equal(probe.pending.size, 1)
  yield* Fiber.interrupt(pending)
  assert.equal(probe.pending.size, 0)
  assert.equal(yield* R.get(probe), 2)
  assert.equal(Option.getOrThrow(yield* M.get(map, 1)), 10)
  const bus = yield* Bus.bounded(2)
  const fast = yield* Bus.subscribe(bus)
  const slow = yield* Bus.subscribe(bus)
  yield* Bus.publish(bus, 1)
  assert.equal(yield* Q.take(fast), 1)
  const send = Effect.tx(R.update(probe, v => v + 1).pipe(Effect.andThen(Bus.publishAll(bus, [2, 3]))))
  const blocked = yield* Effect.forkChild(send, { startImmediately: true })
  assert.equal(probe.pending.size, 1)
  assert(Option.isNone(yield* Q.poll(fast)))
  assert.equal(yield* R.get(probe), 2)
  assert.equal(yield* Q.take(slow), 1)
  assert(yield* Fiber.join(blocked))
  for (const listener of [fast, slow]) assert.deepEqual(yield* Q.takeN(listener, 2), [2, 3])
  assert.equal(yield* R.get(probe), 3)
})

const result = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri','--test','tests/pass/stm_collections.derp'] : ['test', 'tests/pass/stm_collections.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, ...traces }
})
for (const name of ['map_composition', 'set_outputs', 'stable_order', 'priority_rollback_wake',
  'broadcast_changes', 'broadcast_backpressure', 'permits_and_locks', 'wrapped_removals']) {
  assert.match(result, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS Effect transactional collections', Object.keys(traces).length, 'traces and retry checks')
