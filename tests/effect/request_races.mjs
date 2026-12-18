import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, Context, Deferred, Duration, Effect:E, Equal, Exit, Fiber, Hash, MutableHashMap:Map,
  Option, Request:Q, RequestResolver:R, Schema, Scope, ScopedCache:C } = await import(req.resolve('effect'))
const { Persistence, Persistable } = await import(req.resolve('effect/persistence'))
const lines = []
const record = (...values) => lines.push(['race',...values].join('/'))
const fork = effect => E.forkChild(effect,{startImmediately:true})
const physical = (map,id) => Option.getOrThrow(Map.get(map,id))

// Resolve the installed declarations as a consumer. The negative assignments
// keep each covariant channel independently observable, including services.
const ts = req(process.env.TYPESCRIPT || 'typescript')
const programOptions = {strict:true,skipLibCheck:true,noEmit:true,types:[],target:ts.ScriptTarget.ESNext,
  module:ts.ModuleKind.NodeNext,moduleResolution:ts.ModuleResolutionKind.NodeNext}
const host = ts.createCompilerHost(programOptions)
const source = resolve(modules,'../request-channels.mts')
const read = host.readFile
host.readFile = file => file === source ? `
import type * as Q from "effect/Request"
type Read = Q.Request<number, "bad", "caller">
type Wide = Q.Request<number | boolean, "bad" | "late", "caller" | "base">
declare const read: Read
const widened: Wide = read
const variance: Q.Variance<number | boolean, "bad" | "late", "caller" | "base"> = read
const family: Q.Any[] = [read,widened]
declare const wide: Wide
// @ts-expect-error Cannot drop a success alternative
const success: Q.Request<number, "bad" | "late", "caller" | "base"> = wide
// @ts-expect-error Cannot drop an error alternative
const failure: Q.Request<number | boolean, "bad", "caller" | "base"> = wide
// @ts-expect-error Cannot drop a service alternative
const services: Q.Request<number | boolean, "bad" | "late", "caller"> = wide
// @ts-expect-error A record needs a request brand
const plain: Q.Any = {input: 8}
` : read(file)
const program = ts.createProgram([source],programOptions,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d=>ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

class Get extends Q.TaggedClass('Get') { price() { return this.id * 3 } }
class Annotated extends Q.Class {}
const get = new Get({id:8}), other = new Annotated({_tag:'Get',id:8})
const constructed = Q.tagged('Get')({id:8})
assert(Q.isRequest(get) && Q.isRequest(other) && !Q.isRequest({...other}))
assert.equal(get['~effect/Request'],other['~effect/Request'])
assert.deepEqual(Object.keys(get['~effect/Request']).sort(),['_A','_E','_R'])
assert(Q.RequestPrototype.isPrototypeOf(get) && Q.RequestPrototype.isPrototypeOf(other))
assert(Equal.equals(get,other) && Equal.equals(other,get) && Equal.equals(other,constructed))
assert.equal(Hash.hash(get),Hash.hash(other))
assert(!Equal.equals(get,new Annotated({_tag:'Put',id:8})))
record(get.price(),other.id)

await E.runPromise(E.scoped(E.gen(function* () {
  const who = Context.Service('request-races/Caller')
  const later = []
  let checks = 0, runs = 0
  const base = R.makeWith({
    batchKey:()=>0, delay:E.yieldNow, collectWhile:()=>false,
    preCheck(e) {
      checks++
      if (Context.get(e.context,who) === 0) return true
      later.push(e)
      return false
    },
    runAll:entries => E.sync(()=>{
      runs++
      entries[0].completeUnsafe(Exit.succeed(51))
    })
  })
  const resolver = yield* R.withCache(base,{capacity:4})
  const request = n => E.provideService(E.request(new Get({id:5}),resolver),who,n)
  const abandoned = yield* fork(request(1))
  yield* Fiber.interrupt(abandoned)
  const first = yield* fork(request(2))
  const second = yield* fork(E.exit(request(3)))
  assert.equal(later.length,3)
  later[0].completeUnsafe(Exit.succeed(999))
  later[2].completeUnsafe(Exit.fail(33))
  later[2].completeUnsafe(Exit.succeed(999))
  assert.equal(first.pollUnsafe(),undefined)
  assert.deepEqual(yield* Fiber.join(second),Exit.fail(33))
  later[1].completeUnsafe(Exit.succeed(22))
  assert.equal(yield* Fiber.join(first),22)
  record(yield* request(0),yield* request(4),checks,runs,later.filter((_,i)=>[abandoned,first,second][i].pollUnsafe() === undefined).length)

  const waiting = []
  const outer = yield* R.asCache(R.makeWith({
    batchKey:()=>0, delay:E.yieldNow, collectWhile:()=>false,
    preCheck(e) { waiting.push(e); return false },
    runAll:()=>E.die('unexpected dispatch')
  }),{capacity:4,timeToLive:exit=>exit.value===0 ? Duration.zero : Duration.infinity})
  const key = new Get({id:1})
  yield* Cache.set(outer,key,10)
  const a = yield* fork(Cache.refresh(outer,key))
  const b = yield* fork(Cache.refresh(outer,key))
  assert.equal(yield* Cache.get(outer,key),10)
  yield* Cache.set(outer,key,71)
  waiting[1].completeUnsafe(Exit.succeed(20))
  let total = yield* Fiber.join(b)
  assert.equal(yield* Cache.get(outer,key),20)
  yield* Cache.invalidate(outer,key)
  waiting[0].completeUnsafe(Exit.succeed(30))
  total += yield* Fiber.join(a)
  const last = yield* Cache.get(outer,key)
  const zero = yield* fork(Cache.refresh(outer,key))
  yield* Cache.set(outer,key,99)
  waiting[2].completeUnsafe(Exit.succeed(0))
  total += yield* Fiber.join(zero)
  assert.equal(yield* Cache.size(outer),0)
  const absent = yield* fork(Cache.refresh(outer,key))
  yield* Cache.set(outer,key,88)
  waiting[3].completeUnsafe(Exit.succeed(40))
  total += yield* Fiber.join(absent)
  record(total,last,yield* Cache.get(outer,key),waiting.length)

  const gate = yield* Deferred.make()
  const cache = yield* Cache.make({capacity:3,lookup:()=>Deferred.await(gate)})
  const reader = yield* fork(Cache.get(cache,1))
  const old = physical(cache.map,1)
  Map.remove(cache.map,1)
  assert.equal(Map.size(cache.map),0)
  assert.equal(old.fiber.pollUnsafe(),undefined)
  yield* Cache.set(cache,1,91)
  const events = []
  old.fiber.addObserver(()=>events.push(999))()
  old.fiber.addObserver(exit=>events.push(exit.value))
  old.fiber.addObserver(exit=>events.push(exit.value))
  yield* Deferred.succeed(gate,17)
  assert.equal(yield* old.await(),17)
  old.fiber.addObserver(exit=>events.push(exit.value))
  assert.deepEqual(events,[17,17,17])
  assert.deepEqual(old.fiber.pollUnsafe(),Exit.succeed(17))
  record(events.reduce((a,b)=>a+b),yield* Fiber.join(reader),yield* Cache.get(cache,1),Map.size(cache.map))

  const blocked = yield* Deferred.make()
  const releases = []
  const release = n => E.sync(()=>{ releases.push(n) })
  const scoped = yield* C.make({capacity:3,lookup:()=>E.gen(function* () {
    const n = yield* who
    yield* E.addFinalizer(()=>release(n))
    if (n === 3) { yield* Deferred.await(blocked); return yield* E.fail(7) }
    return n*10
  })})
  const readScoped = yield* fork(E.exit(E.provideService(C.get(scoped,1),who,3)))
  const held = physical(scoped.state.map,1)
  let observed = 0
  held.fiber.addObserver(()=>{ if (Deferred.isDoneUnsafe(held.deferred)) observed = Context.get(held.fiber.context,who) })
  yield* Deferred.succeed(blocked,true)
  assert.deepEqual(yield* Fiber.join(readScoped),Exit.fail(7))
  yield* Fiber.await(held.fiber)
  yield* Scope.addFinalizer(held.scope,release(4))
  yield* Scope.close(held.scope,Exit.void)
  yield* Scope.close(held.scope,Exit.void)
  assert.deepEqual(releases,[4,3])
  assert.equal(held.scope.state._tag,'Closed')
  assert.deepEqual(yield* E.exit(C.get(scoped,1)),Exit.fail(7))
  const fresh = yield* E.provideService(C.refresh(scoped,1),who,5)
  yield* C.invalidate(scoped,1)
  record(observed,fresh,Number(releases.join('')))

  const Stored = Persistable.Class()('Replies',{primaryKey:({id})=>String(id),success:Schema.Int,error:Schema.Int})
  const keys = [1,2,3,4].map(id=>new Stored({id}))
  const options = {storeId:'replies',timeToLive:(_exit,k)=>k.id===3 ? Duration.zero : Duration.infinity}
  const store = yield* (yield* Persistence.Persistence).make({storeId:options.storeId})
  yield* store.setMany(keys.slice(0,3).map(k=>[k,Exit.succeed(k.id*10)]))
  const unlock = yield* Deferred.make()
  const saved = keys.map(()=>Deferred.makeUnsafe())
  let loads = 0
  const loader = R.make(entries=>E.gen(function* () {
    loads++
    const entry = entries[0], k = entry.request.id
    if (k === 1) yield* Deferred.await(unlock)
    if (k === 2 || k === 4) return yield* E.fail(77)
    yield* Q.succeed(entry,k*10+1)
  }))
  const persisted = yield* R.persisted(loader,{...options,staleWhileRevalidate:()=>true})
  let successful = 0
  const tracked = R.makeWith({...persisted,runAll:(entries,k)=>E.tap(persisted.runAll(entries,k),
    ()=>E.sync(()=>{ successful++ }))})
  const retained = yield* R.withCache(R.around(tracked,entries=>E.succeed(entries[0].request.id),
    (_,id)=>Deferred.succeed(saved[id-1],true)),{capacity:5})
  const lookup = id=>E.request(new Stored({id}),retained)
  const initial = yield* lookup(1)
  const duplicate = yield* lookup(1)
  yield* Deferred.succeed(unlock,true)
  yield* Deferred.await(saved[0])
  const updated = yield* lookup(1)
  const stale = yield* lookup(2)
  yield* Deferred.await(saved[1])
  assert.deepEqual(yield* E.exit(lookup(2)),Exit.fail(77))
  assert.equal(yield* lookup(3),30)
  yield* Deferred.await(saved[2])
  const uncached = yield* lookup(3)
  assert.deepEqual(yield* E.exit(lookup(4)),Exit.fail(77))
  yield* Deferred.await(saved[3])
  record(initial,duplicate,updated,stale,uncached,loads,successful)
  assert.equal(successful,4)
  assert.deepEqual(yield* store.getMany(keys),[Exit.succeed(11),Exit.fail(77),Exit.succeed(30),Exit.fail(77)])
})).pipe(E.provide(Persistence.layerMemory),E.timeout(10000)))
const output = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/fixtures/request_races'],{
  encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url)),timeout:60000
})
assert.match(output,/6 passed, 0 failed/)
assert.deepEqual(output.split('\n').filter(line=>line.startsWith('race/')),lines)
console.log('PASS request channels, deferred checks, refresh order, entry observers, scoped resources and persisted replies',lines.join(' '))
