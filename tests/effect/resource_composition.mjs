import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Context:C, Layer:L, LayerMap:M, LayerRef:R, Scope, Exit, Option, Pool:P, Deferred:D } =
  await import(req.resolve('effect'))
const run = effect => E.runPromise(E.timeout(E.scoped(effect),'12 seconds'))
const seed = C.Service('seed'), offset = C.Service('offset'), output = C.Service('output')
const settings = (s,o) => C.add(C.make(seed,s),offset,o)
let closed = 0
const close = id => status => E.sync(() => {
  if (Exit.isFailure(status)) assert.equal(status.cause.reasons[0].error,7)
  closed = closed*10 + id + (Exit.isFailure(status) ? 5 : 0)
})

const factoryTrace = await run(E.gen(function* () {
  let opened = 0, builds = 0
  const dep = L.effect(seed,E.gen(function* () {
    opened++
    yield* E.addFinalizer(close(1))
    return yield* seed
  }))
  const memo = yield* L.makeMemoMap
  const recipe = L.fromBuildMemo((current,scope) => E.gen(function* () {
    builds++
    const pair = yield* L.buildWithMemoMap(L.merge(dep,dep),current,scope)
    yield* Scope.addFinalizerExit(scope,close(2))
    const n = yield* offset
    if (!n) return yield* E.fail(7)
    return C.make(output,2*C.get(pair,seed)+n)
  }))
  const build = (layer,scope,s,o) => E.provideContext(L.buildWithMemoMap(layer,memo,scope),settings(s,o))
  const one = yield* Scope.make(), two = yield* Scope.make(), three = yield* Scope.make()
  let trace = String(C.get(yield* build(recipe,one,3,4),output))
  trace += C.get(yield* build(recipe,two,9,2),output)
  trace += C.get(yield* build(dep,three,9,2),seed)
  yield* Scope.close(one,Exit.void)
  yield* Scope.close(three,Exit.void)
  assert.equal(closed,0)
  assert.equal(builds,1)
  const local = yield* Scope.make()
  trace += C.get(yield* build(L.fresh(recipe),local,9,2),output)
  yield* Scope.close(local,Exit.void)
  trace += closed
  yield* Scope.close(two,Exit.void)
  const retry = yield* Scope.make()
  const rejected = yield* E.exit(build(recipe,retry,1,0))
  assert.equal(rejected.cause.reasons[0].error,7)
  yield* build(recipe,retry,3,4)
  yield* Scope.close(retry,Exit.void)
  assert.equal(builds,4)
  return trace + closed + opened
}))

closed = 0
const client = L.effect(output,E.gen(function* () {
  yield* E.addFinalizer(close(1))
  return 10*(yield* seed)+(yield* offset)
}))
const Clients = M.Service()('clients',{layers:{ one:client },idleTimeToLive:Infinity})
const Current = R.Service()('current',{layer:client,idleTimeToLive:Infinity})
const consume = E.gen(function* () {
  let trace = ''
  assert(Option.isNone(yield* E.scoped(Clients.contextEffectOption('one'))))
  trace += C.get(yield* E.scoped(Clients.contextEffect('one')),output)
  trace += C.get(Option.getOrThrow(yield* E.scoped(Clients.contextEffectOption('one'))),output)
  yield* Clients.invalidate('one')
  trace += yield* E.provideService(E.provide(output,Clients.get('one')),seed,4)
  assert(Option.isNone(yield* E.serviceOption(output)))
  trace += C.get(yield* E.scoped(Current.contextEffect),output)
  yield* E.provideService(Current.refresh,offset,5)
  trace += yield* E.provide(output,Current.get)
  assert(Option.isNone(yield* E.serviceOption(output)))
  yield* Current.invalidate
  return trace + closed
})
const tagTrace = await run(E.provideService(
  E.provide(E.provideContext(consume,settings(9,3)),L.merge(Clients.layerNoDeps,Current.layerNoDeps)),seed,7
)) + closed

let poolTrace = ''
for (const creation of [true,false]) {
  await run(E.gen(function* () {
    const gate = yield* D.make()
    let started = 0
    const pool = yield* P.makeWithTTL({
      min:0,max:2,targetUtilization:0.5,timeToLive:creation ? 250 : 25,
      timeToLiveStrategy:creation ? 'creation' : 'usage',
      acquire:E.gen(function* () {
        if (++started === 1) yield* D.await(gate)
        return 7
      })
    })
    yield* P.use(pool,value => E.gen(function* () {
      assert.equal(value,7)
      if (creation) {
        while (!pool.state.invalidated.size) yield* E.sleep(1)
        const stats = yield* P.stats(pool)
        poolTrace += '' + stats.used + stats.acquiring
      }
    }))
    if (!creation) {
      while ((yield* P.stats(pool)).idle) yield* E.sleep(1)
      const stats = yield* P.stats(pool)
      poolTrace += '' + stats.idle + stats.acquiring
    }
    yield* D.succeed(gate,undefined)
  }))
}
const expected = [factoryTrace,tagTrace,poolTrace]
assert.deepEqual(expected,['101032021212176214','93934373751111111','1101'])
const runDerp = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/resource_composition.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'
})
if (runDerp.error) throw runDerp.error
assert.equal(runDerp.status,0,runDerp.stdout+runDerp.stderr)
for (const name of ['memo_factory','resource_tags','pool_blocked_expiry']) {
  assert.match(runDerp.stdout,new RegExp('^PASS '+name+'$','m'))
}
assert.deepEqual(runDerp.stdout.split('\n').filter(line => /^\d+$/.test(line)),expected)
console.log('PASS memoized nested builds, lexical resource services and pool expiry',...expected)
