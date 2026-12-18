import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, Cause, Context, Deferred, Duration, Effect:E, Exit, Fiber, Request, RequestResolver:R, ScopedCache:C, Tracer } =
  await import(req.resolve('effect'))
const lines = []
const record = (...row) => lines.push(['services',...row].join('/'))
const Caller = Context.Service('resolver-services/caller')
const Region = Context.Service('resolver-services/region')
const Read = Request.tagged('Read')
const write = Request.tagged('Write')
const start = effect => E.forkChild(effect,{startImmediately:true})
const provide = (effect,n) => E.provideService(effect,Caller,n)
const submit = (resolver,id,n) => provide(E.request(Read({id}),resolver),n)
const context = (effect,n) => provide(effect,n).pipe(
  E.provideService(Tracer.ParentSpan,Tracer.externalSpan({spanId:String(n+1),traceId:'test'}))
)
const construct = effect => E.provideService(context(effect,1),Region,3)
const code = ctx => 100*Context.get(ctx,Caller)+10*Context.get(ctx,Region)+Number(Context.get(ctx,Tracer.ParentSpan).spanId)

await E.runPromise(E.gen(function* () {
  let total = 0
  const entry = Request.makeEntry({
    request:Read({id:7}),context:Context.make(Caller,4),uninterruptible:false,
    completeUnsafe:exit => { total += Exit.isSuccess(exit) ? exit.value : exit.cause.reasons[0].error }
  })
  yield* Request.completeEffect(entry,E.succeed(entry.request.id+Context.get(entry.context,Caller)))
  yield* Request.completeEffect(entry,E.fail(12))
  const defect = yield* E.exit(Request.completeEffect(entry,E.die(13)))
  const cancelled = yield* E.exit(Request.completeEffect(entry,E.failCause(Cause.interrupt())))
  assert(Exit.hasInterrupts(cancelled))
  record(total,defect.cause.reasons[0].defect)

  let yields = 0
  const resolver = R.makeWith({
    batchKey:entry => Math.floor(entry.request.id/10),
    preCheck:entry => {
      if (entry.request.id === 2) entry.uninterruptible = true
      return true
    },
    delay:E.never,
    collectWhile:entries => Array.from(entries).at(-1).request.id < 4,
    runAll:(entries,key) => E.gen(function* () {
      const caller = yield* Caller
      yield* E.yieldNow
      yields += caller
      assert.deepEqual(entries.map(e=>e.request.id),key === 0 ? [2,3,4] : [11])
      for (const e of entries) {
        if (e.request.id === 4) return yield* E.fail(44)
        yield* Request.completeEffect(e,E.succeed(caller*100 + Context.get(e.context,Caller)*10 + entries.length))
      }
    })
  })
  const opening = yield* start(submit(resolver,1,5))
  const protectedCaller = yield* start(submit(resolver,2,6))
  yield* Fiber.interrupt(protectedCaller)
  yield* Fiber.interrupt(opening)
  const prefix = yield* start(submit(resolver,3,7))
  const other = yield* submit(resolver,11,2)
  const suffix = yield* E.exit(submit(resolver,4,8))
  record(other,yield* Fiber.join(prefix),suffix.cause.reasons[0].error,yields)

  yields = 0
  const tag = entries => E.gen(function* () {
    const caller = yield* Caller
    yield* E.yieldNow
    yields += caller
    return entries.map(e=>caller*10 + Context.get(e.context,Caller))
  })
  const family = R.fromEffectTagged()({
    Read:tag,
    Write:entries => E.ensuring(tag(entries),E.die(42))
  }).pipe(R.setDelayEffect(E.never),R.batchN(3))
  const first = yield* start(submit(family,1,3))
  const bad = yield* start(E.exit(provide(E.request(write({id:2}),family),5)))
  const last = yield* submit(family,1,7)
  record(yield* Fiber.join(first),last,(yield* Fiber.join(bad)).cause.reasons[0].defect,yields)

  let windows = 0, policies = 0
  const timeToLive = () => { policies++; return Duration.infinity }
  const grouped = R.makeWith({
    batchKey:() => 0,delay:E.never,
    collectWhile:entries => Array.from(entries)[0].request.id === 1 && entries.size < 2,
    runAll:entries => E.gen(function* () {
      windows++
      if (entries[0].request.id === 2) return yield* E.fail(22)
      for (const e of entries) yield* Request.succeed(e,code(e.context))
    })
  })
  const requests = yield* construct(R.asCache(grouped,{capacity:3,timeToLive}))
  const one = Read({id:1}), two = Read({id:2})
  yield* Cache.set(requests,one,91)
  yield* Cache.set(requests,two,92)
  const left = yield* start(context(requests.lookup(one),4))
  const right = yield* context(requests.lookup(one),6)
  const failure = yield* E.exit(context(requests.lookup(two),7))
  assert.equal(failure.cause.reasons[0].error,22)
  const fresh = yield* context(requests.lookup(Read({id:3})),8)
  assert.deepEqual(Array.from(yield* Cache.keys(requests),q=>q.id),[1,2])
  record(yield* Fiber.join(left),right,fresh,yield* Cache.get(requests,one),yield* Cache.get(requests,two),
    windows,policies,yield* Cache.size(requests))

  policies = 0
  let releases = 0
  const started = yield* Deferred.make()
  yield* E.scoped(E.gen(function* () {
    const cache = yield* construct(C.makeWith({capacity:2,timeToLive,lookup:k=>E.gen(function* () {
      const value = code(yield* E.context())
      yield* E.addFinalizer(exit=>E.sync(()=>{ releases += value + (Exit.hasInterrupts(exit) ? 10000 : 0) }))
      if (value === 632) return yield* E.fail(66)
      if (value === 832) {
        yield* Deferred.succeed(started,undefined)
        return yield* E.never
      }
      return value
    })}))
    const before = yield* C.get(cache,1)
    const fresh = yield* E.scoped(context(cache.lookup(1),4).pipe(E.tap(()=>E.sync(()=>assert.equal(releases,0)))))
    const closed = releases
    const denied = yield* E.scoped(E.exit(context(cache.lookup(1),6)))
    assert.equal(denied.cause.reasons[0].error,66)
    const failed = releases
    const pending = yield* start(E.scoped(context(cache.lookup(1),8)))
    yield* Deferred.await(started)
    yield* Fiber.interrupt(pending)
    record(before,fresh,closed,failed,releases,yield* C.get(cache,1),yield* C.size(cache),policies)
  }))
  record(releases)

  let calls = 0
  const scalar = yield* Cache.make({capacity:1,lookup:k=>E.sync(()=>k+calls++)})
  record(yield* Cache.get(scalar,7),yield* scalar.lookup(7),yield* Cache.get(scalar,7),calls)
}).pipe(E.timeout(8000)))

const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/resolver_services.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/6 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => line.startsWith('services/')),lines)
console.log('PASS resolver services and direct cache lookup',lines.join(' '))
