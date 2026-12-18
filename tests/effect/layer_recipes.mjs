import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context: C, Layer: L, Scope, Exit, Option } = await import(req.resolve('effect'))
const k = C.Service('Count')
const other = C.Service('Enabled', { fiberCached: true })
const outer = C.Service('Ambient')
const base = C.empty()
const initial = C.add(base,k,3)
const changed = C.add(initial,other,true)
const absent = C.addOrOmit(initial,k,Option.none())
const again = C.addOrOmit(absent,k,Option.none())
const service = await E.runPromise(E.provideContext(E.gen(function* () {
  const err = yield* E.exit(E.provideServiceEffect(E.flatMap(k,n=>E.fail(n)),k,E.map(k,n=>n+2)))
  assert.equal(err.cause.reasons[0].error,5)
  assert.equal(yield* k,3)
  const restored = yield* E.context()
  return [[base,initial],[initial,changed],[initial,absent],[absent,again],
    [initial,C.pick(k)(initial)],[initial,restored]].map(([a,b])=>Number(C.hasSameCache(a,b))).join('')
}),initial))
const observers = await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* L.makeMemoMap
  const producer = yield* Scope.make()
  const scope = yield* E.scope
  const a = L.sync(k,()=>4)
  const b = L.sync(other,()=>6)
  yield* L.buildWithMemoMap(a,map,producer)
  yield* map.get(a,scope)
  yield* L.buildWithMemoMap(b,map,scope)
  yield* Scope.close(producer,Exit.void)
  const parent = C.make(L.CurrentMemoMap,map)
  const nested = L.CurrentMemoMap.forkOrCreate(parent)
  const selective = L.CurrentMemoMap.forkOrCreate(parent,{fresh:[a]})
  const isolated = L.CurrentMemoMap.forkOrCreate(C.empty())
  const local = L.sync(outer,()=>9)
  yield* L.buildWithMemoMap(local,nested,scope)
  assert.equal(map.get(local,scope),undefined)
  let trace = ''
  for (const child of [nested,selective,isolated]) {
    for (const [layer,key] of [[a,k],[b,other]]) {
      const found = child.get(layer,scope)
      trace += found ? C.get(yield* found,key) : '-'
    }
  }
  return trace
})))
const composition = await E.runPromise(E.scoped(E.gen(function* () {
  const scope = yield* E.scope
  const map = yield* L.makeMemoMap
  let starts = 0
  const settings = () => L.effectContext(E.map(k,n=>C.add(C.make(k,n+(++starts)),other,5)))
  const a = settings(), b = settings()
  const app = L.effect(k,E.gen(function* () { return (yield* k)+(yield* other)+(yield* outer) }))
  const build = layer=>E.provideContext(L.buildWithMemoMap(layer,map,scope),C.add(C.make(k,1),outer,1))
  yield* build(a)
  yield* L.buildWithMemoMap(a,map,scope)
  const providers = L.mergeAll(a,b,a)
  let trace = ''
  for (const recipe of [L.provide(app,providers),L.provideMerge(app,providers)]) {
    const view = yield* build(recipe)
    assert.equal(C.getOrUndefined(view,outer),undefined)
    trace += String(C.get(view,k))+(C.getOrUndefined(view,other) ?? 0)
  }
  return trace+C.get(yield* build(L.merge(a,b)),k)+starts
})))
const expected = [service,observers,composition]
assert.deepEqual(expected,['100001','46-6--','808532'])
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/layer_recipes.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
process.stdout.write(run.stdout)
process.stderr.write(run.stderr)
assert.equal(run.status,0)
for (const name of ['service','observers','composition']) assert.match(run.stdout,new RegExp('^PASS recipe_'+name+'$','m'))
assert.deepEqual(run.stdout.split('\n').filter(line=>/^[0-9-]+$/.test(line)),expected)
