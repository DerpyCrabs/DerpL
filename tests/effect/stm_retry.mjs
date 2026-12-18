import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Fiber, Option, TxRef: R, TxHashMap: M, TxHashSet: S, TxChunk: C,
  TxPriorityQueue: P, TxDeferred: D, TxSemaphore: Sem, TxQueue: Q, TxPubSub: B,
  TxSubscriptionRef: Sub, Equal, Hash } = await import(req.resolve('effect'))

class Key {
  constructor(n) { this.n = n }
  [Hash.symbol]() { return this.n % 10 }
  [Equal.symbol](other) { return other instanceof Key && this.n % 10 === other.n % 10 }
}
const atomic = body => E.tx(E.gen(body))
const before = (a, b) => Math.sign(Math.floor(a / 10) - Math.floor(b / 10))
const expected = await E.runPromise(E.gen(function* () {
  const traces = []
  const k = new Key(1)
  const alias = new Key(11)
  const map = yield* M.make([k,2])
  const set = yield* S.make(k)
  const seq = yield* C.fromIterable([1,2])
  const empty = yield* P.empty(before)
  const sem = yield* Sem.make(1)
  const queue = yield* Q.dropping(1)
  yield* Q.offer(queue,3)
  const refs = [map.ref,set.ref,seq.ref,empty.ref,sem.permitsRef,queue.items.ref]
  const count = yield* atomic(function* () {
    const tx = yield* E.Transaction
    yield* M.remove(map,new Key(2))
    yield* S.remove(set,new Key(2))
    yield* P.peekOption(empty)
    yield* C.get(seq)
    assert(refs.slice(0,4).every(r => !tx.journal.get(r).written))
    yield* M.set(map,alias,2)
    assert(tx.journal.get(map.ref).written)
    yield* M.setMany(map,[[k,2]])
    yield* M.removeMany(map,[new Key(3)])
    yield* M.union(map,yield* M.snapshot(map))
    yield* S.add(set,alias)
    assert(Option.isNone(yield* P.takeOption(empty)))
    assert.deepEqual(yield* P.takeUpTo(empty,0),[])
    assert.equal(yield* C.size(seq),2)
    yield* C.slice(seq,0,9)
    assert.equal(yield* Sem.tryAcquireN(sem,2),false)
    assert.equal(yield* Q.offer(queue,4),false)
    E.runSync(atomic(function* () {
      yield* S.add(set,alias)
      yield* M.modify(map,k,v => v)
      yield* C.size(seq)
    }))
    assert.equal(tx.attempt,1)
    assert.equal((yield* M.keys(map))[0],k)
    assert.equal(Array.from(yield* S.toHashSet(set))[0],k)
    return refs.filter(r => tx.journal.get(r).written).length
  })
  traces.push([count,...refs.map(r => r.version)].join(''))

  const done = yield* D.make()
  const failed = yield* E.flip(atomic(function* () {
    yield* Sem.acquire(sem)
    assert(yield* D.fail(done,7))
    return yield* D.await(done)
  }))
  assert.equal(failed,7)
  assert(Option.isNone(yield* D.poll(done)))
  assert.equal(yield* Sem.available(sem),1)
  yield* atomic(function* () {
    assert(yield* D.succeed(done,4))
    assert.equal(yield* D.fail(done,9),false)
    assert.equal(yield* D.await(done),4)
  })
  const waiting = yield* E.forkChild(atomic(function* () {
    const tx = yield* E.Transaction
    const n = yield* D.await(done)
    if (tx.attempt === 1) return yield* E.txRetry
    assert.equal(tx.retryReason,'retry')
    return [tx.attempt,n,done.ref.version,done.ref.pending.size].join('')
  }), { startImmediately: true })
  assert.equal(done.ref.pending.size,1)
  assert.equal(yield* D.fail(done,8),false)
  traces.push(yield* Fiber.join(waiting))

  const priority = yield* P.fromIterable(before,[31,21,11,22])
  const order = []
  yield* P.retainIf(priority,n => { order.push(n); return true })
  assert.equal(priority.ref.version,1)
  yield* P.offer(priority,23)
  yield* P.removeIf(priority,n => n < 20)
  traces.push(order.join('') + '/' + (yield* P.takeAll(priority)).join(''))

  const delivery = []
  for (const make of [B.unbounded,B.bounded,B.sliding,B.dropping]) {
    const bus = yield* make(2)
    const one = yield* B.subscribe(bus)
    const two = yield* B.subscribe(bus)
    assert(yield* B.publishAll(bus,[1,2]))
    const attempts = yield* atomic(function* () {
      const tx = yield* E.Transaction
      assert.equal((yield* R.get(bus.subscribersRef)).length,2)
      const n = yield* Q.peek(one)
      assert.equal(tx.attempt,1)
      assert.equal(E.runSync(Q.take(two)),1)
      assert.equal(yield* Q.take(one),n)
      return tx.attempt
    })
    delivery.push(attempts)
    assert.equal(yield* E.flip(atomic(function* () {
      yield* Q.shutdown(one)
      assert.equal(yield* B.publish(bus,3),false)
      yield* B.releaseSubscriber(bus,one)
      yield* B.acquireSubscriber(bus)
      return yield* E.fail(7)
    })),7)
    assert.equal(yield* Q.peek(one),2)
    assert.equal(yield* Q.size(two),1)
    yield* Q.shutdown(one)
    yield* Q.awaitCompletion(one)
    assert.equal(yield* B.publish(bus,3),false)
    assert.equal(yield* B.size(bus),2)
    assert.equal((yield* R.get(bus.subscribersRef)).length,2)
    yield* E.tx(B.releaseSubscriber(bus,one))
    const extra = yield* B.subscribe(bus)
    assert(yield* Q.isShutdown(one))
    assert.equal(yield* Q.isShutdown(extra),false)
    delivery.push(...yield* Q.takeAll(two))
  }
  traces.push(delivery.join(''))
  const ref = yield* Sub.make(4)
  const listener = yield* Sub.changes(ref)
  yield* B.publishAll(ref.pubsub,[5,6,7])
  assert.equal(yield* E.flip(atomic(function* () {
    yield* Q.take(listener)
    yield* B.releaseSubscriber(ref.pubsub,listener)
    yield* B.acquireSubscriber(ref.pubsub)
    for (let i=0;i<18;i++) yield* Sub.set(ref,i)
    return yield* E.fail(1)
  })),1)
  yield* Sub.set(ref,8)
  traces.push((yield* Q.takeN(listener,5)).join(''))
  return traces
}).pipe(E.scoped,E.timeout('5 seconds')))

const path = 'tests/pass/stm_retry.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri','--test',path] : ['test',path,'--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['identity_writes','deferred_retry_and_failure','stable_predicate_order',
  'independent_subscriber_journals','changes_drain_rollback']) {
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
}
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[0-9/]+$/.test(s)),expected)
console.log('PASS transactional write identities, retry and independent subscribers',...expected)
