import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, Context, Deferred, Duration, Effect:E, Exit, RequestResolver:R, Schema } = await import(req.resolve('effect'))
const { Persistence, Persistable } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Stored',{primaryKey:({id})=>String(id),success:Schema.Int,error:Schema.Int})
const key = id => new Key({id})
const Caller = Context.Service('resolver-store/caller')
const Base = Context.Service('resolver-store/base')
const lines = []
await E.runPromise(E.scoped(E.gen(function* () {
  const options = {storeId:'outer'}
  const store = yield* (yield* Persistence.Persistence).make(options)
  yield* store.setMany([[key(3),Exit.succeed(30)]])
  let loads = 0, checks = 0, yields = 0, ttl = 0
  const saved = [yield* Deferred.make(),yield* Deferred.make(),yield* Deferred.make(),yield* Deferred.make()]
  const released = []
  const base = R.makeWith({
    batchKey:() => 0,
    preCheck:e => {
      checks++
      if (e.request.id === 1) {
        e.completeUnsafe(Exit.succeed(Context.get(e.context,Base)+Context.get(e.context,Caller)))
        return false
      }
      if (e.request.id === 2) { e.completeUnsafe(Exit.fail(22)); return false }
      if (e.request.id === 4) e.uninterruptible = true
      return true
    },
    delay:E.andThen(E.yieldNow,E.sync(() => { yields++ })),
    collectWhile:() => true,
    runAll:entries => E.gen(function* () {
      loads++
      for (const e of entries) {
        const value = Context.get(e.context,Base)+Context.get(e.context,Caller)+e.request.id+(e.uninterruptible ? 100 : 0)
        e.completeUnsafe(Exit.succeed(value))
      }
    })
  })
  const persisted = yield* R.persisted(base,{...options,staleWhileRevalidate:exit=>exit.value===30})
  const resolver = R.around(persisted,entries=>E.succeed(entries[0].request.id),(entries,id) => {
    assert.equal(entries[0].request.id,id)
    released.push(id)
    return Deferred.succeed(saved[released.length-1],true)
  })
  const cache = yield* R.asCache(resolver,{capacity:4,timeToLive:()=>{ ttl++; return Duration.infinity }}).pipe(
    E.provideService(Base,10))
  const get = (id,caller) => E.provideService(Cache.get(cache,key(id)),Caller,caller)
  const first = yield* get(1,4)
  assert.equal(yield* get(1,7),first)
  const direct = yield* E.provideService(cache.lookup(key(1)),Caller,9)
  for (const n of [5,7]) assert.deepEqual(yield* E.exit(get(2,n)),Exit.fail(22))
  const stale = yield* get(3,8)
  yield* Deferred.await(saved[0])
  assert.equal(yield* get(3,9),stale)
  const fresh = yield* E.provideService(Cache.refresh(cache,key(3)),Caller,9)
  yield* Deferred.await(saved[1])
  const miss = yield* get(4,6)
  yield* Deferred.await(saved[2])
  yield* Cache.invalidate(cache,key(4))
  const restored = yield* get(4,1)
  yield* Deferred.await(saved[3])
  assert.deepEqual(released,[3,3,4,4])
  lines.push(['stored',first,direct,stale,fresh,miss,restored,loads,checks,yields,ttl].join('/'))
})).pipe(E.provide(Persistence.layerMemory),E.timeout(8000)))
const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/fixtures/request_cache'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/1 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('stored/')),lines)
console.log('PASS persisted resolver in an outer cache',lines.join(' '))
