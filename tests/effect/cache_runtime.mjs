import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cache, Context, Deferred, Effect:E, Exit, Fiber, Request, RequestResolver:R, ScopedCache:C, Cause } =
  await import(req.resolve('effect'))
const lines = []
const record = (...row) => lines.push(['runtime',...row].join('/'))
const Caller = Context.Service('cache-runtime/caller')
const Read = Request.tagged('Read')
const provide = (effect,n) => E.provideService(effect,Caller,n)
const fork = effect => E.forkChild(effect,{startImmediately:true})
const send = (resolver,n) => provide(E.request(Read({id:7}),resolver),n)
const group = resolver => R.batchN(R.setDelayEffect(resolver,E.never),3)
const defects = failed => failed.cause.reasons.map(reason => {
  assert.equal(reason._tag,'Die')
  return reason.defect
})

await E.runPromise(E.gen(function* () {
  const replies = []
  const entry = Request.makeEntry({
    request:Read({id:8}),context:Context.make(Caller,7),uninterruptible:false,
    completeUnsafe:exit => replies.push(Exit.isSuccess(exit) ? exit.value :
      exit.cause.reasons[0].error ?? exit.cause.reasons[0].defect)
  })
  entry.uninterruptible = true
  yield* Request.succeed(entry,'ready')
  yield* Request.fail(entry,12)
  yield* Request.failCause(entry,Cause.die(13))
  yield* Request.complete(entry,Exit.fail(14))
  lines.push('/'+replies.join('/'))

  let starts = 0, ends = 0, yields = 0
  const release = yield* Deferred.make()
  const resolver = group(R.fromEffect(entry => E.gen(function* () {
    const n = yield* Caller
    starts++
    yield* E.yieldNow
    yields += n
    if (n === 1) yield* Deferred.await(release)
    if (n === 3) return yield* E.fail(33)
    return 10*n+entry.request.id
  }).pipe(E.ensuring(E.sync(() => ends++)))))
  const slow = yield* fork(send(resolver,1))
  const fast = yield* fork(send(resolver,2))
  const last = yield* E.exit(send(resolver,3))
  assert.equal(last.cause.reasons[0].error,33)
  const quick = yield* Fiber.join(fast)
  assert.equal(ends,2)
  yield* Deferred.succeed(release,undefined)
  record(yield* Fiber.join(slow),quick,starts,ends,yields)

  const entered = yield* Deferred.make()
  let cleaned = 0, retired = 0
  const lookup = (k,n) => E.gen(function* () {
    if (n === 3) return yield* E.fail(33)
    if (n === 5) {
      yield* Deferred.succeed(entered,undefined)
      yield* E.never
    }
    return 10*n+k
  }).pipe(E.onExit(exit => {
    if (Exit.hasInterrupts(exit)) cleaned = n
    return n === 4 ? E.die(44) : E.void
  }))
  yield* E.scoped(E.gen(function* () {
    const cache = yield* provide(C.makeWith({capacity:3,lookup:k => E.gen(function* () {
      const n = yield* Caller
      yield* E.addFinalizer(exit => E.sync(() => {
        retired += (Exit.hasInterrupts(exit) ? 100 : 10)*n+k
      }))
      return yield* lookup(k,n)
    })}),2)
    const prior = yield* C.get(cache,1)
    const pending = yield* fork(provide(C.refresh(cache,1),5))
    yield* Deferred.await(entered)
    yield* Fiber.interrupt(pending)
    assert.equal((yield* C.getSuccess(cache,1)).value,prior)
    record(prior,cleaned,retired)
    const denied = yield* E.exit(provide(C.get(cache,2),3))
    assert.equal(denied.cause.reasons[0].error,33)
    assert.equal(yield* C.invalidateWhen(cache,2,() => assert.fail()),false)
    const bad = yield* E.exit(provide(C.get(cache,3),4))
    const checked = yield* E.exit(C.invalidateWhen(cache,3,() => assert.fail()))
    assert.deepEqual(defects(bad),defects(checked))
    record(...defects(checked),yield* C.size(cache))
    assert.equal(yield* C.invalidateWhen(cache,1,() => {
      E.runSync(C.set(cache,1,91))
      return true
    }),false)
    const values = yield* C.values(cache)
    yield* C.invalidateAll(cache)
    record(values.reduce((a,b) => a+b,0),yield* C.size(cache),retired)
  }))

  const shared = yield* Cache.make({capacity:2,lookup:k => lookup(k,k)})
  const value = yield* Cache.get(shared,2)
  assert.deepEqual(defects(yield* E.exit(Cache.get(shared,4))),[44])
  assert.equal(yield* Cache.invalidateWhen(shared,4,() => assert.fail()),false)
  assert.equal(yield* Cache.has(shared,4),true)
  assert.equal(yield* Cache.invalidateWhen(shared,2,() => {
    E.runSync(Cache.set(shared,2,89))
    return true
  }),false)
  const values = Array.from(yield* Cache.values(shared))
  yield* Cache.invalidateAll(shared)
  record(value,values.reduce((a,b) => a+b,0),yield* Cache.size(shared))

  let calls = 0
  const sync = group(R.around(R.fromFunction(entry => {
    calls++
    const n = Context.get(entry.context,Caller)
    if (n === 2) throw 12
    return n*10+entry.request.id
  }),entries => E.succeed(entries.length),(_,size) => E.die(10+size)))
  const prefix = yield* fork(send(sync,1))
  const failed = yield* fork(E.exit(send(sync,2)))
  const suffix = yield* E.exit(send(sync,3))
  assert.deepEqual(defects(yield* Fiber.join(failed)),defects(suffix))
  record(yield* Fiber.join(prefix),...defects(suffix),calls)
}).pipe(E.timeout(8000)))

const out = execFileSync(process.env.DERP ?? 'bin/derp',['miri','--test','tests/pass/cache_runtime.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:60000
})
assert.match(out,/5 passed, 0 failed/)
assert.deepEqual(out.split('\n').filter(line => /^(runtime)?\//.test(line)),lines)
console.log('PASS request and cache runtime',lines.join(' '))
