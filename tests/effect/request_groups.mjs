import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, Context, Deferred, Effect:E, Equal, Exit, Fiber, Hash, MutableHashMap, Option,
  Request, RequestResolver:R, ScopedCache:C } = await import(req.resolve('effect'))
const lines = []
const record = (...row) => lines.push(['groups',...row].join('/'))
const Caller = Context.Service('request-groups/caller')
const start = effect => E.forkChild(effect,{startImmediately:true})
const submit = (resolver,id,caller) => E.provideService(E.request(new Get({id}),resolver),Caller,caller)
const entry = (map,k) => Option.getOrThrow(MutableHashMap.get(map,k))
class Get extends Request.TaggedClass('Get') {}
class Route extends Request.Class {}
class Alternate extends Request.Class {}
const route = id => new Route({name:'east',path:[Math.floor(id/10)]})

await E.runPromise(E.scoped(E.gen(function* () {
  const a = route(11), b = route(12), c = route(21)
  const d = new Alternate({path:b.path,name:b.name})
  assert(Equal.equals(a,b) && !Equal.equals(a,c) && Equal.equals(a,d))
  assert.equal(Hash.hash(a),Hash.hash(d))
  const longer = new Route({name:'east',path:[1,7]})
  assert(!Equal.equals(a,longer))
  const left = new Route({stops:[a]}), right = new Alternate({stops:[d]})
  assert(Equal.equals(left,right) && Equal.equals(right,left))
  assert.equal(Hash.hash(left),Hash.hash(right))
  assert(!Equal.equals(new Route({stops:[c]}),right))
  assert(!Equal.equals(left,new Alternate({stops:undefined})))
  record(a.name.length,a.path.length,longer.path.length)

  const projected = new Set()
  let started = 0, stopped = 0, yields = 0
  const stop = yield* Deferred.make()
  const resolver = R.makeWith({
    batchKey:() => 0,
    preCheck:e => { if (e.request.id === 12) e.uninterruptible = true; return true },
    collectWhile:entries => Array.from(entries).at(-1).request.id !== 14,
    delay:E.gen(function* () {
      const caller = yield* Caller
      started += caller
      if (caller === 8) return
      yield* E.onInterrupt(E.never,() => E.gen(function* () {
        stopped += caller
        if (stopped === 12) yield* Deferred.succeed(stop,undefined)
      }))
    }),
    runAll:(entries,key) => E.gen(function* () {
      const caller = yield* Caller
      yield* E.yieldNow
      yields++
      assert.deepEqual(entries.map(e=>e.request.id),caller === 3 ? [12,13,14] : [21])
      for (const e of entries) {
        const value = key.path[0]*1000+caller*100+Context.get(e.context,Caller)*10+entries.length
        yield* Request.succeed(e,value)
      }
    })
  }).pipe(R.grouped(e => { projected.add(e); return route(e.request.id) }))
  const opening = yield* start(submit(resolver,11,3))
  const keep = yield* start(submit(resolver,12,4))
  yield* Fiber.interrupt(keep)
  yield* Fiber.interrupt(opening)
  const first = yield* start(submit(resolver,13,5))
  const other = yield* submit(resolver,21,8)
  const last = yield* submit(resolver,14,6)
  record(yield* Fiber.join(first),last,other)
  const orphan = yield* start(submit(resolver,1,9))
  yield* Fiber.interrupt(orphan)
  yield* Deferred.await(stop)
  record(projected.size,started,stopped,yields)

  const gate = yield* Deferred.make()
  const scalar = yield* Cache.make({capacity:3,lookup:k=>E.as(Deferred.await(gate),k*10)})
  const caller = yield* start(Cache.get(scalar,1))
  const old = entry(scalar.map,1)
  assert.equal(old.fiber.pollUnsafe(),undefined)
  yield* Cache.set(scalar,1,99)
  yield* Deferred.succeed(gate,undefined)
  assert.equal(yield* old.await(),10)
  assert.equal(yield* old.await(),10)
  assert.equal(old.fiber.pollUnsafe().value,10)
  record(yield* Fiber.join(caller),yield* Cache.get(scalar,1),yield* Cache.size(scalar))

  let releases = 0
  const scoped = yield* C.make({capacity:3,lookup:k=>E.gen(function* () {
    const caller = yield* Caller
    yield* E.addFinalizer(status=>E.sync(()=>{ releases += Exit.hasInterrupts(status) ? caller*10 : caller }))
    if (k === 1) yield* E.never
    return caller*10+k
  })})
  const waiting = yield* start(E.provideService(C.get(scoped,1),Caller,3))
  const pending = entry(scoped.state.map,1)
  assert(!Deferred.isDoneUnsafe(pending.deferred))
  yield* Fiber.interrupt(pending.fiber)
  assert(Exit.hasInterrupts(yield* E.exit(Deferred.await(pending.deferred))))
  assert(Exit.hasInterrupts(yield* Fiber.await(waiting)))
  assert.equal(yield* C.size(scoped),0)
  const value = yield* E.provideService(C.get(scoped,2),Caller,7)
  const ready = entry(scoped.state.map,2)
  yield* C.set(scoped,2,99)
  assert.equal(ready.scope.state._tag,'Closed')
  record(value,(yield* Deferred.await(ready.deferred))+7,releases,yield* C.size(scoped))

  const base = R.makeGrouped({
    key:e=>route(e.request.id),
    resolver:(entries,key)=>E.gen(function* () {
      const caller = yield* Caller
      for (const e of entries) yield* Request.succeed(e,caller+key.path[0])
    })
  })
  for (const target of [base,R.setDelay(base,1)]) record(yield* submit(target,41,7))

  const jobs = yield* Cache.make({capacity:2,lookup:()=>E.never})
  const observer = yield* start(Cache.get(jobs,1))
  const detached = entry(jobs.map,1)
  yield* Cache.set(jobs,1,22)
  yield* Fiber.interrupt(detached.fiber)
  assert(Exit.hasInterrupts(yield* E.exit(detached.await())))
  record(Number(Exit.hasInterrupts(yield* Fiber.await(observer))),yield* Cache.get(jobs,1))

  const dispatch = yield* Deferred.make(), finish = yield* Deferred.make()
  const groupedCache = yield* R.asCache(R.make(entries => E.gen(function* () {
    assert.deepEqual(entries.map(e=>e.request.id),[1,2])
    yield* Deferred.succeed(dispatch,undefined)
    yield* Deferred.await(finish)
    for (const e of entries) yield* Request.succeed(e,e.request.id*10)
  })).pipe(R.setDelayEffect(E.never),R.batchN(2)),{capacity:3})
  const get = id => Cache.get(groupedCache,new Get({id}))
  let interruptedKeys = 0, sibling
  for (const id of [9,1]) {
    const waiting = yield* start(get(id))
    if (id === 1) {
      sibling = yield* start(get(2))
      yield* Deferred.await(dispatch)
    }
    const job = entry(groupedCache.map,new Get({id}))
    assert.equal(job.fiber.pollUnsafe(),undefined)
    yield* Fiber.interrupt(job.fiber)
    assert(Exit.hasInterrupts(yield* E.exit(job.await())))
    if (Exit.hasInterrupts(yield* Fiber.await(waiting))) interruptedKeys += id
    assert.equal(yield* Cache.size(groupedCache),id === 1 ? 1 : 0)
  }
  yield* Cache.set(groupedCache,new Get({id:1}),77)
  yield* Deferred.succeed(finish,undefined)
  record(interruptedKeys,yield* Fiber.join(sibling),yield* get(1),yield* Cache.size(groupedCache))
})).pipe(E.timeout(8000)))

const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/request_groups.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/7 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('groups/')),lines)
console.log('PASS grouped requests and detached cache entries',lines.join(' '))
