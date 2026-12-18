import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Context: C, Layer: L, LayerMap, LayerRef, Unify, Scope, Exit, Fiber, Deferred: D } = await import(req.resolve('effect'))

// Check the actual declaration-level hook too. Unify.unify is an identity at runtime.
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../layer-inference.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Layer as L, Unify } from "effect"
  type Is<A,B> = [A,B] extends [B,A] ? true : false
  type Check<T extends true> = T
  declare const db: L.Layer<"database", 9, "seed">
  declare const app: L.Layer<"response", 8, "database" | "offset">
  declare const toggle: L.Layer<"flag", 7, "enabled">
  const plan = L.provide(app, db)
  const checked = L.satisfiesServicesType<"seed" | "offset">()(L.satisfiesErrorType<8 | 9>()(
    L.satisfiesSuccessType<"response">()(plan)))
  type Remaining = Check<Is<L.Services<typeof checked>, "seed" | "offset">>
  type Published = Check<Is<L.Success<typeof checked>, "response">>
  type Errors = Check<Is<L.Error<typeof checked>, 8 | 9>>
  type Choice = Unify.Unify<typeof db | typeof toggle>
  type Requirements = Check<Is<L.Services<Choice>, "seed" | "enabled">>
  type Outputs = Check<Is<L.Success<Choice>, "database" | "flag">>
  type Failures = Check<Is<L.Error<Choice>, 7 | 9>>
`
const program = ts.createProgram([source], options, host)
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const seed = C.Service('seed'), offset = C.Service('offset'), enabled = C.Service('enabled')
const database = C.Service('database'), response = C.Service('response'), flag = C.Service('flag')
const settings = (s,o) => C.add(C.make(seed,s),offset,o)
let opens = 0
const makeDb = () => L.effect(database,E.gen(function* () {
  const n = opens++, s = yield* seed
  if (s <= 0) return yield* E.fail(9)
  return { count:s+n, observed:yield* L.CurrentMemoMap }
}))
const makeApp = () => L.effect(response,E.gen(function* () {
  const o = yield* offset
  if (o <= 0) return yield* E.fail(8)
  return (yield* database).count + o
}))
const toggle = L.effect(flag,E.flatMap(enabled,n => n === 0 ? E.fail(7) : E.succeed(n === 1)))
const db = makeDb(), app = makeApp()
const choose = left => Unify.unify(left ? db : toggle)
const failure = exit => {
  assert(Exit.isFailure(exit))
  return exit.cause.reasons[0].error
}
const trace = await E.runPromise(E.scoped(E.gen(function* () {
  const memo = yield* L.makeMemoMap
  const one = yield* Scope.make(), two = yield* Scope.make()
  const build = (layer,scope,s=3,o=4) => E.provideContext(L.buildWithMemoMap(layer,memo,scope),settings(s,o))
  const reply = yield* build(L.provide(app,db),one)
  assert.equal(C.get(reply,L.CurrentMemoMap),memo)
  assert.equal(C.getOrUndefined(reply,database),undefined)
  assert.equal(C.getOrUndefined(reply,offset),undefined)
  const view = yield* build(L.provideMerge(app,db),two)
  assert.equal(C.get(view,database).observed,C.get(view,L.CurrentMemoMap))
  assert.equal(C.get(view,response),7)
  const nested = (layer,parent,n) => E.provideContext(L.build(layer),C.add(C.merge(settings(11,1),parent),enabled,n))
  const both = yield* nested(L.merge(db,toggle),reply,1)
  assert.notEqual(C.get(both,L.CurrentMemoMap),memo)
  assert.equal(C.get(both,flag),true)
  yield* Scope.close(one,Exit.void)
  yield* Scope.close(two,Exit.void)
  assert.equal(C.get(yield* nested(choose(false),both,0),flag),true)
  assert.equal(C.get(yield* nested(choose(true),reply,0),database).count,3)
  assert.equal(failure(yield* E.exit(nested(choose(false),reply,0))),7)
  const retry = L.provide(makeApp(),makeDb())
  const scope = yield* E.scope
  assert.equal(failure(yield* E.exit(build(retry,scope,1,0))),8)
  assert.equal(failure(yield* E.exit(build(retry,scope,0,1))),9)
  const result = yield* build(retry,scope)
  return '' + C.get(reply,response) + C.get(both,database).count + C.get(result,response) + opens
})))

let acquired = 0, closed = 0
const provider = L.effect(database,E.acquireRelease(E.sync(() => ++acquired),n => E.sync(() => { closed += n })))
const identity = (value,name) => {
  const key = '~effect/' + name
  assert(key in value)
  if (name !== 'RcRef') assert.equal(value[key],key)
  return key
}
const identities = await E.runPromise(E.scoped(E.gen(function* () {
  const context = yield* L.build(provider)
  return yield* E.provideContext(E.gen(function* () {
    const map = yield* LayerMap.fromRecord({ one:provider },{ preload:true,idleTimeToLive:Infinity })
    yield* map.invalidate('one')
    assert.equal(C.get(yield* E.scoped(map.contextEffect('one')),database),1)
    const ref = yield* LayerRef.make(provider,{ preload:true,idleTimeToLive:Infinity })
    yield* ref.refresh
    assert.equal(C.get(yield* E.scoped(ref.contextEffect),database),1)
    assert.equal(closed,0)
    return [identity(map,'LayerMap'),identity(ref,'LayerRef'),identity(map.rcMap,'RcMap'),identity(ref.rcRef,'RcRef')]
  }),context)
})))

const count = C.Service('count'), total = C.Service('total')
const concurrent = await E.runPromise(E.scoped(E.gen(function* () {
  const memo = yield* L.makeMemoMap
  const build = (layer,scope,ctx = settings(3,4)) => E.provideContext(L.buildWithMemoMap(layer,memo,scope),ctx)
  const gates = [yield* D.make(),yield* D.make()]
  const peer = i => L.effectContext(E.gen(function* () {
    yield* D.succeed(gates[i],undefined)
    yield* D.await(gates[1-i])
    const n = yield* seed
    return i ? C.make(offset,2*n) : C.add(C.make(count,n),offset,1)
  }))
  let calls = 0, stopped = 0, attempts = 0
  const use = L.effect(response,E.gen(function* () {
    calls++
    yield* E.yieldNow
    return (yield* count) + (yield* offset)
  }))
  const plan = L.provideMerge(L.merge(use,use),L.merge(peer(0),peer(1)))
  const sum = L.effect(total,E.gen(function* () {
    return (yield* response) + (yield* count) + (yield* offset)
  }))
  const first = yield* Scope.make(), both = yield* Scope.make()
  const finished = yield* build(L.provide(sum,plan),first)
  const retained = yield* build(plan,both)
  assert.equal(C.get(retained,response),9)
  assert.equal(C.getOrUndefined(finished,count),undefined)
  yield* Scope.close(first,Exit.void)
  const gate = yield* D.make()
  const slow = L.effect(total,E.gen(function* () {
    yield* D.succeed(gate,undefined)
    return yield* E.onInterrupt(E.never,() => E.sync(() => { stopped++ }))
  }))
  const bad = L.effect(total,E.gen(function* () {
    yield* D.await(gate)
    attempts++
    yield* E.yieldNow
    const n = yield* seed
    return n === 3 ? yield* E.fail(42) : n
  }))
  const scope = yield* E.scope
  const failed = failure(yield* E.exit(build(L.merge(slow,bad),scope)))
  assert.equal(failure(yield* E.exit(build(L.merge(bad,bad),scope))),42)
  const rejected = attempts
  assert.equal(rejected,2)
  const retry = yield* build(bad,scope,settings(7,4))
  const extra = yield* Scope.make()
  assert.equal(C.get(yield* build(use,extra,C.empty()),response),9)
  yield* Scope.close(extra,Exit.void)
  yield* Scope.close(both,Exit.void)
  const before = calls
  const fresh = yield* build(use,scope,C.add(C.make(count,2),offset,3))
  assert.deepEqual([failed,stopped,before,calls],[42,1,1,2])
  return '' + C.get(finished,total) + failed + stopped + rejected + C.get(retry,total) + before + C.get(fresh,response) + calls
})))

const compounds = await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* D.make()
  const later = L.effectDiscard(E.uninterruptible(E.gen(function* () {
    yield* D.succeed(started,undefined)
    yield* E.sleep('5 millis')
    return yield* E.fail(8)
  })))
  const first = L.effectDiscard(E.andThen(D.await(started),E.fail(7)))
  const merged = yield* E.exit(L.build(L.merge(later,first)))
  assert.deepEqual(merged.cause.reasons.map(r => r.error),[7,8])
  let attempts = 0, releases = 0
  const resource = L.effect(seed,E.gen(function* () {
    const n = ++attempts
    for (const id of n === 1 ? [1,2] : [3]) {
      yield* E.addFinalizer(status => E.gen(function* () {
        releases++
        if (id === 3) assert(Exit.isSuccess(status))
        else assert.equal(failure(status),7)
        return yield* E.die(id)
      }))
    }
    return n
  }))
  const memo = yield* L.makeMemoMap
  const build = (layer,scope) => L.buildWithMemoMap(layer,memo,scope)
  const one = yield* Scope.make(), two = yield* Scope.make()
  const rollback = yield* E.exit(build(L.provide(first,resource),one))
  assert.deepEqual(rollback.cause.reasons.map(r => r.defect),[7,2,1])
  yield* build(L.merge(resource,resource),one)
  assert.equal(C.get(yield* build(resource,two),seed),2)
  yield* Scope.close(one,Exit.void)
  assert.equal(releases,2)
  const last = yield* E.exit(Scope.close(two,Exit.void))
  assert.deepEqual(last.cause.reasons.map(r => r.defect),[3])
  return merged.cause.reasons.map(r => r.error).join('') + rollback.cause.reasons.map(r => r.defect).join('') +
    last.cause.reasons[0].defect + attempts + releases
})))
const cancelled = await E.runPromise(E.scoped(E.gen(function* () {
  let stopped = 0
  const ready = [yield* D.make(),yield* D.make()]
  const park = i => L.effectDiscard(E.onInterrupt(E.andThen(D.succeed(ready[i],undefined),E.never),
    () => E.sync(() => { stopped++ })))
  const child = yield* E.forkChild(L.build(L.merge(park(0),park(1))))
  for (const gate of ready) yield* D.await(gate)
  yield* Fiber.interrupt(child)
  const exit = yield* Fiber.await(child)
  assert(exit.cause.reasons.every(r => r._tag === 'Interrupt'))
  assert.equal(stopped,2)
  return String(stopped)
})))

const liveMemo = await E.runPromise(E.scoped(E.gen(function* () {
  const memo = yield* L.makeMemoMap
  let starts = 0, ends = 0, result = ''
  const service = L.fromBuildMemo((_,scope) => Scope.provide(E.gen(function* () {
    const n = ++starts
    yield* E.addFinalizer(() => E.sync(() => { ends += n }))
    return C.make(database,n)
  }),scope))
  yield* E.scoped(E.provideService(E.gen(function* () {
    const keyed = yield* LayerMap.fromRecord({ one:service },{ idleTimeToLive:Infinity })
    const parent = yield* Scope.make()
    yield* L.buildWithMemoMap(service,memo,parent)
    assert.equal(C.get(yield* E.scoped(keyed.contextEffect('one')),database),1)
    yield* E.scoped(E.gen(function* () {
      const ref = yield* LayerRef.make(service,{ preload:true,idleTimeToLive:Infinity })
      yield* ref.refresh
      assert.equal(C.get(yield* ref.contextEffect,database),1)
    }))
    yield* Scope.close(parent,Exit.void)
    result += '' + starts + ends
    yield* keyed.invalidate('one')
    result += ends
  }),L.CurrentMemoMap,memo))
  result += ends
  const base = yield* Scope.make(), isolated = yield* Scope.make(), both = yield* Scope.make()
  yield* L.buildWithMemoMap(service,memo,base)
  const pair = L.merge(service,service)
  const child = yield* L.forkMemoMap(memo,{ fresh:[service] })
  assert.equal(C.get(yield* L.buildWithMemoMap(pair,child,isolated),database),3)
  yield* Scope.close(isolated,Exit.void)
  const local = L.fresh(pair)
  yield* L.buildWithMemoMap(L.merge(local,local),memo,both)
  result += starts
  yield* Scope.close(both,Exit.void)
  result += ends
  yield* Scope.close(base,Exit.void)
  return result + ends
})))
assert.equal(liveMemo,'101151315')

const expected = [trace,...identities,'' + acquired + closed,concurrent,compounds,cancelled,liveMemo]
assert.equal(trace,'73104')
assert.equal(acquired,1)
assert.equal(closed,1)
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/layer_inference.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
for (const name of ['layer_inference','layer_shared_context','layer_concurrent_plan','layer_typed_causes','layer_parent_cancel','layer_live_memo']) assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
assert.deepEqual(run.stdout.split('\n').filter(line => /^(?:\d+$|~effect\/)/.test(line)),expected)
console.log('PASS typed layer composition, memo scopes and shared resources',...expected)
