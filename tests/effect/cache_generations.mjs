import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, ScopedCache:C, Cache, Context, Exit, Deferred, Fiber, Request, RequestResolver:R } =
  await import(req.resolve('effect'))
const Tenant = Context.Service('cache/tenant')
const provide = (effect, tenant) => E.provideService(effect, Tenant, { tenant })
const releases = []
const outcome = await E.runPromiseExit(E.scoped(E.gen(function* () {
  const started = yield* Deferred.make()
  const cache = yield* provide(C.makeWith({
    capacity: 2,
    timeToLive: (_, key) => key === 9 ? 0 : Infinity,
    lookup: key => E.gen(function* () {
      const { tenant } = yield* Tenant
      const value = tenant * 10 + key
      for (const id of [value * 10, value * 10 + 1]) {
        yield* E.addFinalizer(status => E.gen(function* () {
          const services = yield* Tenant
          releases.push(String(services.tenant * 1000 + id) + (Exit.isSuccess(status) ? '+' : '-'))
        }))
      }
      if (tenant === 3) return yield* E.fail(73)
      if (tenant === 4) {
        yield* Deferred.succeed(started, undefined)
        yield* E.never
      }
      return value
    })
  }), 1)
  assert.equal(yield* C.get(cache,1), 11)
  assert.equal(yield* provide(C.get(cache,1),2), 11)
  assert.equal(yield* provide(C.refresh(cache,1),2), 21)
  assert.equal(releases.length,2)
  const pending = yield* E.forkChild(provide(C.refresh(cache,1),4),{startImmediately:true})
  yield* Deferred.await(started)
  yield* Fiber.interrupt(pending)
  assert.equal(releases.length,4)
  assert.equal((yield* C.getOption(cache,1)).value,21)
  assert.deepEqual(yield* E.exit(provide(C.refresh(cache,1),3)), Exit.fail(73))
  assert.equal(releases.length,6)
  assert.deepEqual(yield* E.exit(C.get(cache,1)), Exit.fail(73))
  assert.equal(yield* C.invalidateWhen(cache,1,()=>true),false)
  assert.deepEqual(yield* C.keys(cache), [1])
  assert.deepEqual(yield* C.entries(cache), [])
  yield* C.invalidate(cache,1)
  assert.equal(releases.length,8)
  assert.equal(yield* C.get(cache,9),19)
  assert.equal(yield* C.size(cache),1)
  assert.equal(releases.length,8)
  assert.equal(yield* C.has(cache,9),false)
  assert.equal(releases.length,10)
  assert.equal(yield* C.get(cache,2),12)
  assert.equal(yield* C.get(cache,3),13)
  assert.equal(yield* provide(C.get(cache,4),2),24)
  assert.equal(yield* C.has(cache,2),false)
  assert.equal(releases.length,12)
  yield* C.set(cache,3,30)
  assert.equal(releases.length,14)
  assert.equal(yield* C.invalidateWhen(cache,3,v=>v===30),true)
  yield* C.invalidateAll(cache)
  assert.equal(releases.length,16)
  assert.equal(yield* C.get(cache,5),15)
  return yield* E.fail(77)
})).pipe(E.timeout(5000)))
assert.deepEqual(outcome, Exit.fail(77))
assert.equal(releases.length,18)

// DerpL holds a borrow through each visitor. After the visitor returns,
// retirement order agrees with these sequential Effect operations.
await E.runPromise(E.scoped(E.gen(function* () {
  const cache = yield* provide(C.make({
    capacity: 1,
    lookup: key => E.gen(function* () {
      const { tenant } = yield* Tenant
      const value = tenant * 10 + key
      for (const id of [value * 10, value * 10 + 1]) {
        yield* E.addFinalizer(() => E.sync(() => releases.push(String(tenant * 1000 + id) + '+')))
      }
      return value
    })
  }),5)
  assert.equal(yield* C.get(cache,1),51)
  assert.equal(yield* provide(C.refresh(cache,1),6),61)
  assert.equal(yield* C.get(cache,2),52)
  yield* C.invalidateAll(cache)
})))
await E.runPromise(E.gen(function* () {
  const delays = []
  const request = Request.tagged('Read')({id:8})
  const resolver = R.fromFunction(entry => entry.request.id + Context.get(entry.context,Tenant).tenant * 10)
    .pipe(R.setDelayEffect(E.gen(function* () { delays.push((yield* Tenant).tenant) })))
  const cache = yield* provide(R.asCache(resolver,{ capacity:4, requireServicesAt:'construction' }),2)
  assert.equal(yield* Cache.get(cache,request),28)
  assert.equal(yield* provide(Cache.get(cache,request),5),28)
  assert.deepEqual(delays,[2])
  assert.equal(yield* provide(Cache.refresh(cache,request),5),58)
  assert.equal(yield* Cache.get(cache,request),58)
  assert.deepEqual(delays,[2,5])
}).pipe(E.timeout(5000)))

const args = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
const out = execFileSync(process.env.DERP ?? 'bin/derp',[...args,'tests/pass/cache_generations.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/3 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => /^\d+[+-]$/.test(line)),releases)
console.log('PASS cache service capture, delayed resolver and',releases.length,'ordered finalizers')
