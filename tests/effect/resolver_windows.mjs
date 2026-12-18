import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Request, RequestResolver:R, ScopedCache:C, Cache, Context, Exit, Deferred, Fiber, Semaphore, Tracer } =
  await import(req.resolve('effect'))
const start = effect => E.forkChild(effect,{startImmediately:true})
const Tenant = Context.Service('cache/windows/tenant')
const Region = Context.Service('cache/windows/region')
const provide = (effect,tenant,parent) => effect.pipe(
  E.provideService(Tenant,tenant),
  E.provideService(Tracer.ParentSpan,Tracer.externalSpan({spanId:String(parent),traceId:'test'}))
)
const construct = effect => provide(effect,1,3).pipe(E.provideService(Region,2))
const code = ctx => 100*Context.get(ctx,Tenant) + 10*Context.get(ctx,Region) + Number(Context.get(ctx,Tracer.ParentSpan).spanId)
const traces = []
const record = (...values) => traces.push(['trace',...values].join('/'))

await E.runPromise(E.scoped(E.gen(function* () {
  // A zero TTL shares only pending lookups. Limit admissions to the
  // loader with a semaphore so the third key waits behind the first two.
  const pool = yield* Semaphore.make(2)
  const release = yield* Deferred.make()
  const cancelled = yield* Deferred.make()
  let calls = 0
  const flights = yield* Cache.make({
    capacity:3,timeToLive:0,
    lookup:key => pool.withPermit(E.gen(function* () {
      calls++
      if (key === 2) yield* Deferred.await(release)
      if (key === 1 && calls === 2) yield* E.onInterrupt(E.never,()=>Deferred.succeed(cancelled,true))
      return key*10
    }))
  })
  const kept = yield* start(Cache.get(flights,2))
  const active = yield* start(Cache.get(flights,1))
  const queued = yield* start(Cache.get(flights,3))
  const follower = yield* start(Cache.get(flights,1))
  yield* Fiber.interrupt(follower)
  assert.equal(yield* Deferred.isDone(cancelled),false)
  yield* Fiber.interrupt(queued)
  assert.equal(calls,2)
  yield* Fiber.interrupt(active)
  yield* Deferred.await(cancelled)
  assert.equal(yield* Cache.get(flights,1),10)
  assert.equal(yield* Cache.get(flights,1),10)
  yield* Deferred.succeed(release,undefined)
  record(calls,yield* Fiber.join(kept))

  const Lookup = Request.tagged('Lookup')
  const item = Lookup({id:1})
  let loads = 0
  const resolver = R.fromFunction(entry => { loads++; return code(entry.context) })
  const cached = yield* construct(R.asCache(resolver,{capacity:2,requireServicesAt:'construction'}))
  const a = yield* Cache.get(cached,item)
  const b = yield* provide(Cache.get(cached,item),4,5)
  const c = yield* provide(Cache.refresh(cached,item),4,5)
  record(a,b,c,loads)

  const started = yield* Deferred.make()
  let interrupted = 0, closed = 0
  const resources = yield* construct(C.make({
    capacity:2,
    lookup:() => E.gen(function* () {
      const value = code(yield* E.context())
      yield* E.addFinalizer(exit => E.gen(function* () {
        const captured = code(yield* E.context())
        if (Exit.isSuccess(exit)) closed = captured
        else interrupted = captured
      }))
      if (value === 623) {
        yield* Deferred.succeed(started,undefined)
        yield* E.never
      }
      return value
    })
  }))
  const acquired = yield* provide(C.get(resources,1),4,5)
  const refresh = yield* start(provide(C.refresh(resources,1),6,7))
  yield* Deferred.await(started)
  yield* Fiber.interrupt(refresh)
  assert.equal(closed,0)
  const previous = yield* C.get(resources,1)
  yield* C.invalidate(resources,1)
  record(acquired,previous,interrupted,closed)

  const entered = yield* Deferred.make()
  const resume = yield* Deferred.make()
  let attempts = 0
  const grouped = R.makeGrouped({
    key:entry => entry.request.id%2,
    resolver:entries => E.gen(function* () {
      const call = ++attempts
      if (call === 1) {
        yield* Deferred.succeed(entered,undefined)
        yield* Deferred.await(resume)
      }
      entries[0].completeUnsafe(Exit.succeed(call))
    })
  }).pipe(R.batchN(1))
  const cache = yield* R.asCache(grouped,{capacity:2})
  const first = yield* start(Cache.get(cache,item))
  yield* Deferred.await(entered)
  assert.equal(yield* Cache.get(cache,Lookup({id:3})),2)
  assert.equal(yield* Cache.get(cache,Lookup({id:2})),3)
  assert.equal(yield* Cache.has(cache,item),false)
  const replay = yield* Cache.get(cache,item)
  yield* Deferred.succeed(resume,undefined)
  record(yield* Fiber.join(first),replay,yield* Cache.get(cache,item),attempts)

  const firstStarted = yield* Deferred.make()
  const finish = yield* Deferred.make()
  let count = 0
  const lru = yield* R.withCache(R.make(entries => E.gen(function* () {
    const call = ++count
    if (call === 1) {
      yield* Deferred.succeed(firstStarted,undefined)
      yield* Deferred.await(finish)
    }
    entries[0].completeUnsafe(Exit.succeed(call))
  })).pipe(R.batchN(1)),{capacity:2})
  const get = id => E.request(Lookup({id}),lru)
  const original = yield* start(get(1))
  yield* Deferred.await(firstStarted)
  assert.equal(yield* get(2),2)
  const duplicate = yield* start(get(1))
  assert.equal(yield* get(3),3)
  assert.equal(yield* get(2),2)
  yield* Deferred.succeed(finish,undefined)
  assert.equal(yield* Fiber.join(duplicate),1)
  assert.equal(yield* Fiber.join(original),1)
  record(yield* get(1),count)
})).pipe(E.timeout(5000)))

const args = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
const out = execFileSync(process.env.DERP ?? 'bin/derp',[...args,'tests/pass/resolver_windows.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/5 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('trace/')),traces)
process.stdout.write(out)
