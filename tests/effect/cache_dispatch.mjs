import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, ScopedCache:C, Context, Deferred, Effect:E, Exit, Fiber, Request, RequestResolver:R, Tracer } =
  await import(req.resolve('effect'))
const start = effect => E.forkChild(effect,{startImmediately:true})
const Read = Request.tagged('Read')
const Tenant = Context.Service('cache/dispatch/tenant')
const Region = Context.Service('cache/dispatch/region')
const provide = (effect,n) => effect.pipe(
  E.provideService(Tenant,n),
  E.provideService(Tracer.ParentSpan,Tracer.externalSpan({spanId:String(n+1),traceId:'test'}))
)
const construct = effect => E.provideService(provide(effect,1),Region,3)
const code = ctx => 100*Context.get(ctx,Tenant) + 10*Context.get(ctx,Region) + Number(Context.get(ctx,Tracer.ParentSpan).spanId)
const traces = []
const record = (...values) => traces.push(['cache',...values].join('/'))

await E.runPromise(E.gen(function* () {
  const first = yield* Deferred.make()
  const third = yield* Deferred.make()
  const finish = yield* Deferred.make()
  const release = yield* Deferred.make()
  let calls = 0
  const cached = yield* R.withCache(R.make(entries => E.gen(function* () {
    const n = ++calls
    if (n === 1) {
      yield* Deferred.succeed(first,undefined)
      yield* Deferred.await(finish)
    }
    if (n === 2) return yield* E.fail(n*10 + (yield* Tenant))
    if (n === 3) {
      yield* Deferred.succeed(third,undefined)
      yield* Deferred.await(release)
      return yield* E.fail(n)
    }
    entries[0].completeUnsafe(Exit.succeed(n*10 + (yield* Tenant)))
  })).pipe(R.batchN(1)),{capacity:2})
  const get = (id,caller) => provide(E.request(Read({id}),cached),caller)
  const abandoned = yield* start(get(1,1))
  yield* Deferred.await(first)
  yield* Fiber.interrupt(abandoned)
  const b = yield* E.flip(get(2,2))
  assert.equal(b,22)
  const blocked = yield* start(get(3,3))
  yield* Deferred.await(third)
  const joined = yield* start(get(1,9))
  assert.equal(calls,3)
  yield* Deferred.succeed(release,undefined)
  assert.deepEqual(yield* E.exit(Fiber.join(blocked)),Exit.fail(3))
  yield* Deferred.succeed(finish,undefined)
  const a = yield* Fiber.join(joined)
  record(b,a,yield* get(1,4),calls)

  for (const strategy of ['lru','fifo']) {
    let checks = 0, loads = 0
    const resolver = yield* R.withCache(R.makeWith({
      batchKey:() => 0, delay:E.void, collectWhile:() => false,
      preCheck:() => { checks++; return true },
      runAll:() => E.fail(++loads)
    }),{capacity:2,strategy})
    for (const id of [1,2,1,3,1]) {
      const result = yield* E.exit(E.request(Read({id}),resolver))
      record(id,result.cause.reasons[0].error,checks)
    }
  }

  let lookups = 0, retired = 0
  const loading = yield* Deferred.make()
  const cache = yield* construct(Cache.makeWith(id => E.gen(function* () {
    lookups++
    const value = code(yield* E.context())
    if (id === 2 && value === 435) {
      yield* Deferred.succeed(loading,undefined)
      yield* E.onInterrupt(E.never,() => E.sync(() => { retired = value }))
    }
    return value
  }),{capacity:2}))
  const initial = yield* provide(Cache.get(cache,1),4)
  const hit = yield* provide(Cache.get(cache,1),6)
  const refresh = yield* provide(Cache.refresh(cache,1),6)
  record(initial,hit,refresh,lookups)
  const late = yield* start(provide(Cache.get(cache,2),4))
  yield* Deferred.await(loading)
  yield* Fiber.interrupt(late)
  assert.equal(yield* Cache.has(cache,2),false)
  record(retired,yield* provide(Cache.get(cache,2),6),lookups)

  const started = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const finished = yield* Deferred.make()
  let attempts = 0
  const resolver = R.make(entries => E.gen(function* () {
    const n = attempts++
    if (n === 0) {
      yield* Deferred.succeed(started,undefined)
      yield* Deferred.await(resume)
    }
    entries[0].completeUnsafe(Exit.succeed(code(entries[0].context)))
    if (n === 0) yield* Deferred.succeed(finished,undefined)
  })).pipe(R.batchN(1))
  const outer = yield* construct(R.asCache(resolver,{capacity:2}))
  const item = Read({id:1})
  const pending = yield* start(provide(Cache.get(outer,item),4))
  yield* Deferred.await(started)
  yield* Fiber.interrupt(pending)
  assert.equal(yield* Cache.has(outer,item),false)
  const fresh = yield* provide(Cache.get(outer,item),6)
  yield* Deferred.succeed(resume,undefined)
  yield* Deferred.await(finished)
  record(fresh,yield* Cache.get(outer,item),attempts)
}).pipe(E.timeout(5000)))

const defects = result => result.cause.reasons.map(reason => reason.defect)
const closed = await E.runPromiseExit(E.scoped(E.gen(function* () {
  let gate, count
  const cache = yield* construct(C.make({
    capacity:2,
    lookup:k => E.gen(function* () {
      for (const n of [k*2,k*2+1]) {
        yield* E.addFinalizer(status => E.gen(function* () {
          assert(Exit.isSuccess(status))
          if (n%2 === 1) {
            if (++count === 2) yield* Deferred.succeed(gate,undefined)
            yield* Deferred.await(gate)
          }
          return yield* E.die(code(yield* E.context())*10+n)
        }))
      }
      return code(yield* E.context())
    })
  }))
  for (const round of [0,1]) {
    count = 0
    gate = yield* Deferred.make()
    for (const k of [1,2]) yield* provide(C.get(cache,k),3+k+round)
    yield* C.get(cache,1)
    if (round === 0) {
      record(...defects(yield* E.exit(C.invalidateAll(cache))))
      assert.equal(yield* C.size(cache),0)
    }
  }
})))
record(...defects(closed))
const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/cache_dispatch.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/5 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('cache/')),traces)
console.log('PASS cache dispatch, cancellation, service contexts and concurrent releases',traces.length,'traces')
