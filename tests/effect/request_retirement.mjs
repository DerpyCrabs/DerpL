import assert from 'node:assert/strict'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect:E, Exit, Cache, Context, ScopedCache:C, Request:Q, RequestResolver:R, Equal, Hash } = await import(req.resolve('effect'))
function identityProperties() {
  const key = Symbol('key')
  class Lookup extends Q.Class {}
  const first = new Lookup({id:1,[key]:2})
  assert.equal(first[key],2)
  const get = () => assert.fail('ignored field read')
  const inherited = Object.create(Object.getPrototypeOf(first))
  Object.defineProperties(inherited,{ inherited:{get,enumerable:true}, [Symbol()]:{get,enumerable:true} })
  Object.setPrototypeOf(first,inherited)
  Object.defineProperties(first,{ hidden:{get},[Symbol()]:{get} })
  const same = new Lookup({id:1,[key]:2})
  const different = new Lookup({id:1,[key]:3})
  assert(Equal.equals(first,same))
  assert.equal(Hash.hash(first),Hash.hash(same))
  assert(!Equal.equals(first,different))
  assert.notEqual(Hash.hash(first),Hash.hash(different))
  assert(!Equal.equals(first,new Lookup({id:1,[Symbol('key')]:2})))
}
identityProperties()

async function completedRequestLifetime() {
  class GetNameById extends Q.TaggedClass('GetNameById') {}
  let submitted
  let reference
  const resolver = R.make(entries => E.sync(() => {
    assert.equal(entries.length,1)
    const { request } = entries[0]
    if (request.id === 0) {
      assert.equal(submitted.deref(),request)
      reference = new WeakRef(request)
    }
    entries[0].completeUnsafe(Exit.succeed(''))
  }))
  const submit = () => {
    const request = new GetNameById({id:0})
    submitted = new WeakRef(request)
    return E.runPromise(E.request(request,resolver))
  }
  assert.equal(await submit(),'')
  // WeakRef targets survive until the end of the current job.
  let collect = globalThis.gc
  if (!collect) {
    setFlagsFromString('--expose_gc')
    try { collect = runInNewContext('gc') } finally { setFlagsFromString('--no-expose_gc') }
  }
  for (let i=0; i<8; i++) {
    await new Promise(resolve => setImmediate(resolve))
    collect()
    if (!reference.deref()) break
  }
  assert.equal(reference.deref(),undefined)
  assert.equal(await E.runPromise(E.request(new GetNameById({id:1}),resolver)),'')
}
await completedRequestLifetime()

const input = (ids,selection,weight) => ({ ids,selection,weight })
const read = Q.tagged('Read')
const write = Q.tagged('Write')
const queries = [
  read(input([3,4], [1,2], 0)),
  read({ weight:-0, selection:[1,2], ids:[3,4] }),
  write(input([3,4], [1,2], 0)),
  read(input([4,3], [1,2], 0)),
  read(input([3,4], [1,3], 0)),
  read(input([3,4], [1,2], null)),
  read(input([3,4], 'All', NaN)),
  read(input([3,4], 'All', NaN))
]
assert.equal(Object.getPrototypeOf(queries[0]), Q.RequestPrototype)
assert(Q.isRequest(queries[0]) && !Q.isRequest({ ...queries[0] }))
assert(Equal.equals(Q.of()(), Q.of()()))
for (const [a,b] of [[0,1],[6,7]]) {
  assert(Equal.equals(queries[a],queries[b]))
  assert.equal(Hash.hash(queries[a]),Hash.hash(queries[b]))
}
const answers = await E.runPromise(E.gen(function* () {
  let caller = 0
  let loads = 0
  const cache = yield* Cache.make({ capacity:8, lookup:() => E.sync(() => { loads++; return caller }) })
  assert.equal('~effect/ScopedCache' in cache,false)
  const replies = []
  for (const request of queries) {
    caller++
    replies.push(yield* Cache.get(cache,request))
  }
  assert.equal(loads,6)
  return replies.join('')
}))
assert.equal(answers,'11345677')

const tenant = Context.Service('cache/retirement')
const releases = []
let bulkStart
const defects = exit => exit.cause.reasons.map(reason => reason.defect)
const outcome = await E.runPromiseExit(E.scoped(E.gen(function* () {
  const cache = yield* C.makeWith({
    capacity:2,
    timeToLive: (_,key) => key === 9 ? 0 : Infinity,
    lookup:key => E.gen(function* () {
      const current = yield* tenant
      for (const id of [key * 10,key * 10 + 1]) {
        yield* E.addFinalizer(status => E.gen(function* () {
          const code = (yield* tenant) * 100 + id
          releases.push((Exit.isSuccess(status) ? '+' : '-') + code)
          if (id % 10 === 1 || id === 70) yield* E.die(code)
        }))
      }
      if (key === 7) return yield* E.fail(7)
      return current * 100 + key
    })
  })
  assert.equal(cache['~effect/ScopedCache'],'~effect/ScopedCache')
  assert.equal(yield* C.get(cache,1),101)
  assert.deepEqual(defects(yield* E.exit(E.provideService(C.refresh(cache,1),tenant,2))),[111])
  assert.equal((yield* C.getSuccess(cache,1)).value,201)
  assert.deepEqual(defects(yield* E.exit(C.set(cache,1,91))),[211])
  assert.equal((yield* C.getSuccess(cache,1)).value,91)
  yield* C.invalidate(cache,1)
  yield* C.invalidate(cache,1)
  assert.equal(yield* C.get(cache,2),102)
  assert.deepEqual(defects(yield* E.exit(C.invalidateWhen(cache,2,v => v === 102))),[121])
  assert.deepEqual(yield* E.exit(C.get(cache,7)),Exit.fail(7))
  assert.deepEqual(defects(yield* E.exit(C.invalidate(cache,7))),[171,170])
  assert.equal(yield* C.size(cache),0)
  assert.equal(yield* C.get(cache,9),109)
  assert.equal(yield* C.has(cache,9),false)
  for (const key of [3,4,5]) assert.equal(yield* C.get(cache,key),100 + key)
  assert.equal(yield* C.get(cache,4),104)
  bulkStart = releases.length
  assert.deepEqual(defects(yield* E.exit(C.invalidateAll(cache))),[151,141])
  assert.equal(yield* C.size(cache),0)
  // The DerpL visitor pins this owner until it returns.
  assert.equal(yield* C.get(cache,6),106)
  assert.deepEqual(defects(yield* E.exit(C.invalidate(cache,6))),[161])
  assert.equal(yield* C.get(cache,8),108)
  return yield* E.fail(77)
})).pipe(E.provideService(tenant,1)))
assert.deepEqual(defects(outcome),[77,181])
assert.equal(releases.length,20)
const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/request_retirement.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/2 passed, 0 failed/)
const [observed,...actual] = out.split('\n').filter(line => /^[-+]?\d+$/.test(line))
assert.equal(observed,answers)
// Bulk entry scopes can interleave. Check each generation's LIFO order.
const ordered = xs => [
  ...xs.slice(0,bulkStart),
  ...xs.slice(bulkStart,bulkStart+4).filter(x => x.startsWith('+15')),
  ...xs.slice(bulkStart,bulkStart+4).filter(x => x.startsWith('+14')),
  ...xs.slice(bulkStart+4)
]
assert.equal(actual.length,releases.length)
assert.deepEqual(ordered(actual),ordered(releases))
console.log('PASS structural request keys and',releases.length,'scoped cache releases')
