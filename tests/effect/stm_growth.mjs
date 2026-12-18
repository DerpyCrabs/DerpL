import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, TxHashMap: M, TxHashSet: S, TxChunk: C, TxRef: R, HashSet, Chunk, Result, Option } =
  await import(req.resolve('effect'))
const atomic = body => E.tx(E.gen(body))
const versions = (...collections) => collections.map(c => c.ref.version)

const growth = E.runSync(E.gen(function* () {
  const map = yield* M.make([1,10],[2,20])
  const other = yield* M.make([2,21],[3,30])
  const left = yield* S.fromHashSet(HashSet.make(1,2,3))
  const right = yield* S.fromIterable([3,4,5])
  const seq = yield* C.fromIterable([1,2,3])
  const merge = () => E.gen(function* () {
    const combined = yield* S.union(left,right)
    yield* R.set(left.ref,yield* S.toHashSet(combined))
  })
  assert.equal(yield* E.flip(atomic(function* () {
    yield* M.setMany(map,[[3,3],[4,4],[5,5]])
    yield* merge()
    yield* C.concat(seq,seq)
    assert.deepEqual([yield* M.size(map),yield* S.size(left),yield* C.size(seq)],[5,5,6])
    return yield* E.fail(9)
  })),9)
  const snapshot = yield* atomic(function* () {
    assert.deepEqual([yield* M.size(map),yield* S.size(left),yield* C.size(seq)],[2,3,3])
    yield* M.union(map,yield* M.snapshot(other))
    yield* M.setMany(map,[[4,40],[5,50],[6,60]])
    yield* M.removeMany(map,[1,4,9])
    const before = yield* M.entries(map)
    const projected = yield* M.filterMap(map,v => Result.succeed(v+1))
    assert.equal(Option.getOrThrow(yield* M.get(projected,2)),22)
    const target = yield* M.flatMap(other,() => E.succeed(map))
    yield* M.forEach(target,(_,k) => M.remove(target,k))
    assert.deepEqual([yield* M.size(target),before.length],[0,4])
    yield* merge()
    assert(yield* S.has(yield* S.map(right,k => k+1),6))
    yield* C.concat(seq,seq)
    const raw = yield* R.get(seq.ref)
    yield* C.prependAll(seq,Chunk.make(8,9))
    yield* C.slice(seq,0,1)
    yield* R.set(seq.ref,raw)
    assert.equal(yield* C.modify(seq,xs => [Chunk.size(xs),Chunk.append(xs,4)]),6)
    return yield* C.get(seq)
  })
  const committed = versions(map,left,seq)
  yield* C.slice(seq,1,6)
  yield* C.filter(seq,x => x !== 2)
  yield* C.map(seq,x => x*2)
  assert.deepEqual(Array.from(yield* C.get(seq)),[6,2,6])
  return [yield* M.reduce(map,0,(sum,v) => sum+v),yield* S.size(left),yield* C.size(seq),
    ...committed,Array.from(snapshot).join('')].join(',')
}))

const conflict = E.runSync(E.gen(function* () {
  const item = { code: 1, enabled: true }
  const changed = { code: 2, enabled: false }
  const map = yield* M.make([1,item],[2,item])
  const set = yield* S.make(1,2)
  const seq = yield* C.fromIterable([1,2])
  const attempt = yield* atomic(function* () {
    const tx = yield* E.Transaction
    assert(tx.attempt <= 2)
    assert.deepEqual([yield* M.size(map),yield* S.size(set),yield* C.size(seq)],[2,2,2])
    yield* M.set(map,3,item)
    yield* S.add(set,3)
    yield* C.append(seq,3)
    const checkpoint = yield* R.get(map.ref)
    yield* M.set(map,4,item)
    yield* R.set(map.ref,checkpoint)
    E.runSync(atomic(function* () {
      assert.deepEqual([yield* M.size(map),yield* S.size(set),yield* C.size(seq)],[2,2,2])
      if (tx.attempt === 1) return yield* M.set(map,1,changed)
      yield* M.modify(map,1,v => v)
      yield* M.union(map,yield* M.snapshot(map))
      yield* M.setMany(map,[[1,changed]])
      yield* S.add(set,2)
      yield* C.modify(seq,xs => [Chunk.size(xs),xs])
      const raw = yield* R.get(seq.ref)
      yield* C.append(seq,9)
      yield* R.set(seq.ref,raw)
    }))
    return tx.attempt
  })
  assert.equal(attempt,2)
  assert.equal(Option.getOrThrow(yield* M.get(map,1)),changed)
  assert(Option.isNone(yield* M.get(map,4)))
  assert.deepEqual([yield* M.size(map),yield* S.size(set),yield* C.size(seq)],[3,3,3])
  return versions(map,set,seq).join('')
}))

const empty = E.runSync(E.gen(function* () {
  const map = yield* M.empty()
  const set = yield* S.empty()
  const seq = yield* C.empty()
  yield* atomic(function* () {
    yield* M.clear(map)
    yield* S.clear(set)
    yield* C.appendAll(seq,Chunk.make(1,2,3))
    yield* C.slice(seq,3,3)
  })
  return versions(map,set,seq).join('')
}))

const file = 'tests/pass/stm_growth.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri')
  ? ['miri','--test',file] : ['test',file,'--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (proc.error) throw proc.error
const output = proc.stdout + proc.stderr
assert.equal(proc.status,0,output)
for (const name of ['collection_growth','collection_conflict','empty_collection_versions']) assert.match(output,new RegExp('^PASS ' + name + '$','m'))
assert.deepEqual(proc.stdout.split(/\r?\n/).filter(s => /^[0-9,]+$/.test(s)),[growth,conflict,empty])
console.log('PASS transactional growth, aliasing, rollback and compound conflicts',growth,conflict,empty)
