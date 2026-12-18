import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect:E, Scope, Chunk, Cause, Option, Equal, Hash, HashMap, TxRef:R, TxChunk:C, TxHashMap:M,
  TxHashSet:S, TxQueue:Q, TxPubSub:B, TxReentrantLock:L } = await import(req.resolve('effect'))
const atomic = body => E.tx(E.gen(body))
class Key {
  constructor(n) { this.n = n }
  [Hash.symbol]() { return 7 }
  [Equal.symbol](other) { return other instanceof Key && this.n % 10 === other.n % 10 }
}
const key = n => new Key(n)

const identity = E.runSync(E.gen(function* () {
  const first = { value: NaN }
  const other = { ...first }
  const map = yield* M.make([key(1),first],[key(2),first])
  const right = yield* M.make([key(21),first])
  const seq = yield* C.fromIterable([1,2])
  const record = () => E.gen(function* () {
    return [map.ref.version,seq.ref.version,...(yield* M.keys(map)).map(k => k.n)]
  })
  const size = yield* atomic(function* () {
    yield* M.set(map,key(11),first)
    yield* M.setMany(map,[[key(12),first]])
    yield* M.union(map,yield* M.snapshot(right))
    assert.equal(Option.getOrThrow(yield* M.modify(map,key(11),v => v)),first)
    const n = yield* C.modify(seq,xs => [Chunk.size(xs),xs])
    const tx = yield* E.Transaction
    assert(tx.journal.get(map.ref).written && tx.journal.get(seq.ref).written)
    return n
  })
  const start = yield* record()
  yield* atomic(function* () {
    yield* M.set(map,key(11),other)
    yield* C.update(seq,xs => Chunk.fromIterable(Array.from(xs)))
  })
  const changed = yield* record()
  yield* atomic(function* () {
    assert.equal(Option.getOrThrow(yield* M.get(map,key(1))),other)
    yield* M.setMany(map,[[key(12),other]])
    yield* M.union(map,yield* M.snapshot(right))
    assert.equal(Option.getOrThrow(yield* M.modify(map,key(1),() => other)),first)
    yield* M.modifyAt(map,key(31),() => Option.some(first))
    yield* C.modify(seq,xs => [undefined,Chunk.fromIterable(Array.from(xs))])
  })
  assert.equal(Option.getOrThrow(yield* M.get(map,key(2))),other)
  return [size,...start.slice(0,3),...changed.slice(0,3),...yield* record()]
}))

const sets = E.runSync(E.gen(function* () {
  const a = yield* S.fromIterable([1,2,3].map(key))
  const b = yield* S.fromIterable([12,4].map(key))
  const digits = set => S.reduce(set,0,(n,k) => n*100+k.n)
  assert.equal(yield* E.flip(atomic(function* () {
    const set = yield* S.union(a,b)
    yield* S.add(set,key(8))
    return yield* E.fail('abort')
  })),'abort')
  const union = yield* S.union(a,b)
  return yield* atomic(function* () {
    const common = yield* S.intersection(a,b)
    const diff = yield* S.difference(a,b)
    const kept = yield* S.filter(union,k => k.n !== 2)
    const mapped = yield* S.map(kept,k => k.n === 3 ? key(11) : k)
    assert(yield* S.has(mapped,key(21)))
    yield* S.add(common,key(22))
    const d = yield* digits(union)
    assert(yield* S.remove(union,key(11)))
    return [d,yield* digits(common),yield* digits(diff),yield* digits(kept),yield* digits(mapped),
      yield* digits(a),yield* digits(union),union.ref.version]
  })
}))

const queue = E.runSync(E.gen(function* () {
  const q = yield* Q.sliding(1)
  const open = yield* atomic(function* () {
    yield* C.set(q.items,Chunk.make(1,2,3))
    assert(!(yield* E.Transaction).journal.has(q.stateRef))
    return yield* R.get(q.stateRef)
  })
  const saved = yield* atomic(function* () {
    assert(yield* Q.offer(q,4))
    return yield* C.get(q.items)
  })
  yield* R.set(q.stateRef,{ _tag:'Done',cause:Cause.fail(7) })
  assert.equal(yield* E.flip(atomic(function* () {
    yield* R.set(q.stateRef,open)
    yield* C.set(q.items,Chunk.make(9))
    return yield* E.fail('abort')
  })),'abort')
  assert(Option.isNone(yield* Q.poll(q)))
  assert.equal(yield* E.flip(Q.take(q)),7)
  const before = [q.items.ref.version,q.stateRef.version,yield* Q.size(q)]
  yield* atomic(function* () {
    yield* R.set(q.stateRef,open)
    yield* C.set(q.items,Chunk.make(8,9))
    yield* C.set(q.items,saved)
  })
  return yield* atomic(function* () {
    const first = yield* Q.take(q)
    yield* R.set(q.stateRef,{ _tag:'Closing',cause:Cause.fail(Cause.Done()) })
    const rest = yield* Q.takeBetween(q,4,5)
    assert(yield* Q.isDone(q))
    return [...before,q.items.ref.version,q.stateRef.version,first,rest.join('')]
  })
}))

const membership = E.runSync(E.gen(function* () {
  const bus = yield* B.unbounded()
  const q = yield* Q.dropping(1)
  const [a,b] = yield* atomic(function* () {
    const a = yield* B.acquireSubscriber(bus)
    const b = yield* B.acquireSubscriber(bus)
    assert(yield* B.publish(bus,1))
    return [a,b]
  })
  const saved = yield* R.get(bus.subscribersRef)
  assert.equal(yield* E.flip(atomic(function* () {
    yield* R.set(bus.subscribersRef,[q])
    assert(yield* B.publish(bus,8))
    return yield* E.fail('abort')
  })),'abort')
  const initial = bus.subscribersRef.version
  yield* atomic(function* () {
    assert.equal(yield* Q.size(q),0)
    yield* R.set(bus.subscribersRef,[b,q,b])
    assert.equal(yield* B.publishAll(bus,[2,3]),false)
  })
  return yield* atomic(function* () {
    const version = bus.subscribersRef.version
    const n = yield* B.size(bus)
    yield* R.set(bus.subscribersRef,saved)
    assert(yield* B.publish(bus,4))
    const left = yield* Q.clear(a)
    const right = yield* Q.clear(b)
    const x = yield* Q.take(q)
    yield* R.set(bus.subscribersRef,[b,b,q])
    yield* B.releaseSubscriber(bus,a)
    yield* B.releaseSubscriber(bus,b)
    assert.deepEqual(yield* R.get(bus.subscribersRef),[q])
    yield* B.shutdown(bus)
    assert(yield* Q.isDone(q))
    return [initial,version,n,left.join(''),right.join(''),x]
  })
}))

const lock = E.runSync(E.gen(function* () {
  const source = yield* L.make()
  const target = yield* L.make()
  yield* R.set(target.stateRef,yield* R.get(source.stateRef))
  assert.equal(target.stateRef.version,0)
  yield* L.acquireRead(source)
  const saved = yield* E.scoped(E.gen(function* () {
    const scope = yield* E.scope
    E.runSync(Scope.provide(L.readLock(source),scope))
    yield* L.acquireRead(source)
    return yield* R.get(source.stateRef)
  }))
  const single = yield* R.get(source.stateRef)
  yield* R.set(target.stateRef,saved)
  const result = yield* atomic(function* () {
    const total = yield* L.readLocks(target)
    yield* R.set(target.stateRef,single)
    const depth = yield* L.acquireWrite(target)
    yield* R.set(target.stateRef,saved)
    return [total,depth,yield* L.writeLocks(target)]
  })
  return [HashMap.size(saved.readers),Math.max(...HashMap.toValues(saved.readers)),...result,target.stateRef.version]
}))

const file = 'tests/pass/stm_revisions.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri')
  ? ['miri','--test',file] : ['test',file], {
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8', timeout:30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['collection_identity','fresh_sets','queue_cells','subscriber_list','lock_revision']) {
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
}
const expected = [identity,sets,queue,membership,lock].map(values => values.join(','))
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[0-9,]+$/.test(s)),expected)
console.log('PASS transactional identity and owned revisions',...expected)
