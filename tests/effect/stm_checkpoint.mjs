import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect:E, Fiber, Chunk, Hash, Equal, HashMap, Option, TxChunk:C, TxHashMap:M,
  TxHashSet:S, TxPriorityQueue:P, TxRef:R } = await import(req.resolve('effect'))
const atomic = body => E.tx(E.gen(body))
class Key {
  constructor(n) { this.n = n }
  [Hash.symbol]() { return 7 }
  [Equal.symbol](other) { return other instanceof Key && this.n === other.n }
}
const key = n => new Key(n)
const versions = (...items) => items.map(x => x.ref.version)

const tables = E.runSync(E.gen(function* () {
  const source = yield* M.make([key(3),30],[key(1),10])
  const saved = yield* atomic(function* () {
    yield* M.set(source,key(2),20)
    const snapshot = yield* M.snapshot(source)
    yield* M.clear(source)
    yield* M.set(source,key(8),80)
    return snapshot
  })
  const map = yield* M.empty()
  const other = yield* M.empty()
  const set = yield* S.make(key(3),key(1),key(2))
  const copy = yield* S.empty()
  const members = yield* S.toHashSet(set)
  yield* S.clear(set)
  assert.equal(yield* E.flip(atomic(function* () {
    yield* R.set(map.ref,saved)
    yield* R.set(set.ref,members)
    assert.equal(Option.getOrThrow(yield* M.get(map,key(2))),20)
    assert(yield* S.has(set,key(2)))
    return yield* E.fail(9)
  })),9)
  assert.deepEqual([yield* M.size(map),yield* S.size(set)],[0,0])
  yield* atomic(function* () {
    yield* R.set(map.ref,saved)
    yield* R.set(other.ref,saved)
    yield* R.set(set.ref,members)
    yield* R.set(copy.ref,members)
  })
  yield* atomic(function* () {
    yield* M.remove(map,key(3))
    yield* R.set(map.ref,saved)
    assert((yield* E.Transaction).journal.get(map.ref).written)
    yield* M.set(other,key(3),33)
    yield* S.remove(set,key(1))
  })
  assert.equal(Option.getOrThrow(HashMap.get(saved,key(3))),30)
  assert(yield* S.has(copy,key(1)))
  assert(!(yield* S.has(set,key(1))))
  return [...(yield* M.keys(map)).map(k => k.n),Option.getOrThrow(yield* M.get(map,key(3))),
    Option.getOrThrow(yield* M.get(other,key(3))),...versions(map,other,set,copy)]
}))

const slices = E.runSync(E.gen(function* () {
  const before = (a,b) => Math.sign(Math.floor(a/10)-Math.floor(b/10))
  const source = yield* P.fromIterable(before,[22,11,21,31])
  const dst = yield* P.empty(before)
  const seq = yield* C.fromIterable([31,11])
  const saved = yield* R.get(source.ref)
  yield* P.takeAll(source)
  yield* R.set(dst.ref,saved)
  yield* C.set(seq,saved)
  yield* atomic(function* () {
    assert.deepEqual(yield* P.takeUpTo(dst,-3),[])
    assert((yield* E.Transaction).journal.get(dst.ref).written)
    yield* C.slice(seq,-2,2)
    yield* C.slice(seq,-(2 ** 63),2 ** 63 - 1)
  })
  const current = versions(seq,dst)
  return yield* atomic(function* () {
    yield* C.slice(seq,-2,1)
    const first = Chunk.toArray(yield* C.get(seq))
    yield* C.slice(seq,-3,-1)
    const second = yield* C.size(seq)
    yield* C.take(seq,-1)
    const third = yield* C.size(seq)
    yield* C.set(seq,saved)
    yield* C.drop(seq,-3)
    assert.equal(yield* C.get(seq),saved)
    yield* C.slice(seq,3,-2)
    assert.equal(yield* C.size(seq),0)
    yield* P.offer(dst,23)
    const all = yield* P.takeAll(dst)
    return [...current,first.length,first[2],second,third,...all.slice(1,4),Chunk.toArray(saved)[3]]
  })
}))

const conflict = E.runSync(E.gen(function* () {
  const seq = yield* C.fromIterable([1,2,3])
  const saved = yield* C.get(seq)
  yield* C.set(seq,Chunk.make(8,9))
  const result = yield* atomic(function* () {
    const tx = yield* E.Transaction
    assert(tx.attempt <= 2)
    assert.equal(yield* C.size(seq),2)
    yield* C.set(seq,saved)
    const pinned = yield* R.get(seq.ref)
    yield* C.append(seq,4)
    yield* R.set(seq.ref,pinned)
    if (tx.attempt === 1) E.runSync(C.set(seq,Chunk.make(6,7)))
    return [tx.attempt,seq.ref.version,Chunk.toArray(yield* C.get(seq))[2]]
  })
  yield* atomic(function* () {
    yield* C.set(seq,saved)
    E.runSync(C.set(seq,saved))
    assert.equal((yield* E.Transaction).attempt,1)
  })
  return [...result,seq.ref.version]
}))

const retry = await E.runPromise(E.gen(function* () {
  const seq = yield* C.fromIterable([1,2])
  const saved = yield* C.get(seq)
  const reader = yield* E.forkChild(atomic(function* () {
    const tx = yield* E.Transaction
    assert.equal(Chunk.size(yield* C.get(seq)),2)
    if (tx.attempt === 1) {
      yield* C.set(seq,saved)
      yield* C.append(seq,3)
      return yield* E.txRetry
    }
    assert.equal(tx.retryReason,'retry')
    return yield* C.get(seq)
  }),{ startImmediately:true })
  assert.equal(seq.ref.pending.size,1)
  yield* C.set(seq,saved)
  return [Chunk.size(yield* Fiber.join(reader)),seq.ref.version]
}).pipe(E.timeout('5 seconds')))

const file = 'tests/pass/stm_checkpoint.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri')
  ? ['miri','--test',file] : ['test',file], {
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8', timeout:30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['portable_tables','priority_and_signed_slices','restore_conflict','restore_retry']) {
  assert.match(output,new RegExp('^PASS ' + name + '$','m'))
}
const expected = [tables,slices,conflict,retry].map(values => values.join(','))
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[0-9,]+$/.test(s)),expected)
console.log('PASS transactional checkpoints, signed slices, conflict and retry',...expected)
