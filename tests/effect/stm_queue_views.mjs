import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect:E, TxQueue:Q, TxPubSub:B, TxSubscriptionRef:Sub, TxPriorityQueue:P,
  TxRef:R, TxChunk:C, Chunk, Option } = await import(req.resolve('effect'))
const atomic = body => E.tx(E.gen(body))
const join = (...batches) => batches.map(a => a.join('')).join('/')

const expected = await E.runPromise(E.gen(function* () {
  const traces = []
  const q = yield* Q.unbounded()
  const drop = yield* Q.dropping(3)
  const zero = yield* Q.sliding(0)
  yield* Q.offerAll(q,[1,2,3,4,5])
  const replace = () => atomic(function* () {
    yield* C.set(q.items,Chunk.make(6,7))
    yield* Q.end(q)
  })
  assert.equal(yield* E.flip(atomic(function* () {
    yield* replace()
    assert(yield* Q.isClosing(q))
    yield* Q.clear(q)
    yield* Q.awaitCompletion(q)
    return yield* E.fail(8)
  })),8)
  traces.push(yield* atomic(function* () {
    assert.equal(yield* Q.size(q),5)
    const view = Chunk.toArray(Chunk.take(yield* C.get(q.items),2))
    const first = yield* Q.takeN(q,3)
    const rest = yield* Q.clear(q)
    yield* replace()
    const tail = yield* Q.takeBetween(q,8,9)
    yield* Q.awaitCompletion(q)
    assert(yield* Q.isDone(q))
    yield* R.set(q.stateRef,{ _tag:'Open' })
    yield* C.set(q.items,Chunk.make(8,9))
    const fresh = yield* Q.clear(q)
    assert.deepEqual(yield* Q.offerAll(drop,[2,3,4,5]),[5])
    assert(yield* Q.isFull(drop))
    assert(yield* Q.isFull(zero))
    yield* Q.offerAll(zero,[8,9])
    return join(view,first,rest,tail,fresh,yield* Q.takeN(drop,5),yield* Q.clear(zero))
  }))

  const p = yield* P.fromIterable((a,b) => Math.sign(Math.floor(a/10)-Math.floor(b/10)),[21,11,22])
  assert.equal(yield* E.flip(atomic(function* () {
    yield* P.offer(p,1)
    assert.equal(yield* P.take(p),1)
    return yield* E.fail(7)
  })),7)
  traces.push(yield* atomic(function* () {
    assert.equal(yield* P.size(p),3)
    assert.equal(yield* P.peek(p),11)
    yield* P.offer(p,23)
    yield* P.offerAll(p,[12,31,24,13])
    const original = yield* R.get(p.ref)
    const all = yield* P.toArray(p)
    yield* P.retainIf(p,n => n < 20)
    yield* P.offer(p,14)
    yield* R.set(p.ref,original)
    const first = yield* P.takeUpTo(p,4)
    yield* P.removeIf(p,n => n === 23)
    const rest = yield* P.takeAll(p)
    assert(Option.isNone(yield* P.takeOption(p)))
    return join(all,first,rest)
  }))

  const bus = yield* B.unbounded()
  const one = yield* atomic(function* () {
    const a = yield* B.acquireSubscriber(bus)
    yield* B.acquireSubscriber(bus)
    assert(yield* B.publishAll(bus,[1,2]))
    assert.deepEqual(yield* Q.offerAll(a,[3,4]),[])
    assert(yield* B.publish(bus,5))
    return a
  })
  assert.equal(yield* E.flip(atomic(function* () {
    yield* B.releaseSubscriber(bus,one)
    const extra = yield* B.acquireSubscriber(bus)
    yield* Q.offerAll(extra,[0,1,2,3,4,5,6,7,8])
    for (let i=0;i<18;i++) yield* B.publish(bus,i)
    return yield* E.fail(7)
  })),7)
  traces.push(yield* atomic(function* () {
    const subs = yield* R.get(bus.subscribersRef)
    assert.equal(subs.length,2)
    assert.equal(yield* B.size(bus),5)
    const view = Chunk.toArray(yield* C.get(one.items))
    assert(yield* Q.end(one))
    assert.equal(yield* B.publish(bus,6),false)
    assert(yield* Q.isClosing(one))
    const closed = yield* Q.takeBetween(one,8,9)
    yield* Q.awaitCompletion(one)
    yield* B.releaseSubscriber(bus,one)
    const fresh = yield* B.acquireSubscriber(bus)
    yield* B.releaseSubscriber(bus,one)
    assert.equal(yield* Q.offer(one,8),false)
    assert(Option.isNone(yield* Q.poll(one)))
    assert(yield* Q.offer(fresh,7))
    assert(yield* B.publish(bus,8))
    const second = yield* Q.takeN(subs[1],5)
    const own = yield* Q.clear(fresh)
    yield* B.shutdown(bus)
    const late = yield* B.acquireSubscriber(bus)
    assert(yield* Q.offer(late,9))
    assert.equal(yield* B.publish(bus,0),false)
    return join(view,closed,second,own,yield* Q.clear(late))
  }))

  const limited = yield* B.dropping(3)
  const empty = yield* B.dropping(0)
  const ref = yield* Sub.make(1)
  assert.equal(yield* B.isFull(empty),false)
  const z = yield* B.subscribe(empty)
  assert(yield* B.isFull(empty))
  assert.equal(yield* Q.offer(z,1),false)
  const a = yield* B.subscribe(limited)
  const b = yield* B.subscribe(limited)
  assert(yield* Q.offer(a,1))
  assert.equal(yield* B.publishAll(limited,[2,3,4]),false)
  assert(yield* Q.isFull(a))
  const left = yield* Sub.changes(ref)
  const right = yield* Sub.changes(ref)
  yield* Sub.set(ref,2)
  assert(yield* Q.offer(right,3))
  yield* Sub.set(ref,4)
  traces.push(join(yield* Q.takeN(a,99),yield* Q.clear(b),yield* Q.takeN(left,3),yield* Q.takeN(right,4)))
  return traces
}).pipe(E.scoped,E.timeout('5 seconds')))

const path = 'tests/pass/stm_queue_views.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri')
  ? ['miri','--test',path] : ['test',path,'--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['queue_views','priority_growth','subscriber_growth','subscriber_capacity']) {
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
}
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[0-9/]+$/.test(s)),expected)
console.log('PASS transactional queue views, priority growth and subscriptions',...expected)
