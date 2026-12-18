import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Layer:L, Context:C, LayerMap, LayerRef, Scope, Exit, Fiber, Unify,
  RcMap:M, Duration, MutableHashMap:Table, Deferred, Channel, Stream } = await import(req.resolve('effect'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../layer-views.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Layer as L, Context as C, Effect as E, Channel, Stream, Unify } from "effect"
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  declare const full: C.Context<"seed" | "offset">
  const narrow: C.Context<"seed"> = full
  // @ts-expect-error a narrow view cannot prove offset
  const wrong: typeof full = narrow
  declare const a: L.Layer<"count" | "enabled", 7, "seed">
  declare const b: L.Layer<"count", 8, "count">
  const x = L.provideMerge(b,a), y = L.provide(b,a)
  type Choice = Unify.Unify<typeof x | typeof y>
  type In = Check<Same<L.Services<Choice>,"seed">>
  type Out = Check<Same<L.Success<Choice>,"count" | "enabled">>
  type Err = Check<Same<L.Error<Choice>,8 | 7>>
  const accept = <A extends L.Any>(layer: A): A => layer
  declare const source: Choice
  const projected: L.Layer<"count",8 | 7,"seed" | "offset"> = accept(source)
  const variance: L.Variance<"count",8 | 7,"seed" | "offset"> = source
  // @ts-expect-error seed is required
  const absent: L.Layer<"count",8 | 7> = source
  // @ts-expect-error 8 is also possible
  const incomplete: L.Layer<"count",7,"seed"> = source
  type Api = { id: number, read: (n:number) => E.Effect<number>, erase: (b:boolean) => E.Effect<boolean>,
    feed: Stream.Stream<number>, frames: Channel.Channel<number> }
  const supplied: L.PartialEffectful<Api> = { id: 8, read:n=>E.succeed(n*2), feed:Stream.empty }
  // @ts-expect-error id is required
  const missing: L.PartialEffectful<Api> = {}
  // @ts-expect-error incompatible method
  const mistyped: L.PartialEffectful<Api> = { id:5, read:false }
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const key = k => C.Service(k)
const seed = key('seed'), offset = key('offset'), count = key('count'), enabled = key('enabled')
const settings = (s,o) => C.add(C.make(seed,s),offset,o)
const full = settings(3,8)
assert.throws(() => C.getUnsafe(C.make(seed,3),offset),C.isServiceNotFoundError)
const a = L.effectContext(E.flatMap(seed,n => n > 0 ? E.succeed(C.add(C.make(count,n),enabled,true)) : E.fail(7)))
const add = (tag,n) => L.effect(tag,E.map(count,k => k+n))
const records = await E.runPromise(E.scoped(E.gen(function* () {
  const narrow = full
  assert(C.hasSameCache(full,narrow))
  let trace = '' + C.get(narrow,seed) + C.getUnsafe(narrow,offset)
  for (const layer of [L.provideMerge(add(count,1),a),L.provide(add(count,2),a)]) {
    const chosen = Unify.unify(layer)
    trace += C.get(yield* E.provideContext(E.scoped(L.build(chosen)),full),count)
    const failed = yield* E.exit(E.provideContext(E.scoped(L.build(chosen)),settings(0,1)))
    assert.equal(failed.cause.reasons[0].error,7)
  }
  const second = key('second'), third = key('third')
  const providers = L.merge(L.succeed(count,1),L.merge(L.succeed(count,2),L.succeed(count,6)))
  const consumers = L.merge(add(count,1),L.merge(add(second,2),add(third,3)))
  const built = yield* L.build(L.provide(consumers,providers))
  return trace + C.get(built,count) + C.get(built,second) + C.get(built,third)
})))

let starts = 0, ends = 0
const client = () => L.effect(count,E.gen(function* () {
  const id = ++starts
  yield* E.addFinalizer(() => E.sync(() => { ends += id }))
  return 10*(yield* seed)+((yield* E.serviceOption(offset)).value ?? 0)
}))
const base = client(), local = client()
const Clients = LayerMap.Service()('clients',{layers:{ one:local,two:base },idleTimeToLive:Infinity})
const Current = LayerRef.Service()('current',{layer:local,idleTimeToLive:Infinity})
const shared = await E.runPromise(E.scoped(E.gen(function* () {
  const memo = yield* L.makeMemoMap
  const parent = yield* Scope.make()
  yield* E.provideService(L.buildWithMemoMap(base,memo,parent),seed,7)
  const child = E.gen(function* () {
    const n = C.get(yield* E.scoped(L.build(base)),count)
    const x = yield* E.provide(count,Clients.get('one'))
    yield* Current.refresh
    const y = yield* E.provide(count,Current.get)
    return '' + n + x + y
  })
  const use = E.gen(function* () {
    let trace = yield* Fiber.join(yield* E.forkChild(child))
    trace += C.get((yield* E.scoped(Clients.contextEffectOption('one'))).value,count)
    trace += C.get(yield* E.scoped(Current.contextEffect),count)
    trace += C.get(yield* E.scoped(Clients.contextEffect('two')),count)
    yield* Scope.close(parent,Exit.void)
    trace += ends
    yield* Clients.invalidate('two')
    trace += ends
    yield* Clients.invalidate('one')
    yield* Current.invalidate
    return trace
  })
  const services = E.provide(E.provideContext(use,settings(4,3)),L.merge(Clients.layer,Current.layer))
  return yield* E.provideService(E.provideService(services,seed,7),L.CurrentMemoMap,memo)
}))) + starts + ends

let saved, serial = 0
const mark = scope => Number(scope.state._tag !== 'Closed')
const generations = await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({ idleTimeToLive:Infinity, lookup:() => E.gen(function* () {
    const id = ++serial
    if (id === 1) saved = yield* E.scope
    return id
  }) })
  const entry = () => Table.get(map.state.map,1).value
  let trace = ''
  yield* E.scoped(E.gen(function* () {
    assert.equal(yield* M.get(map,1),1)
    assert.equal(entry().scope,saved)
    assert.notEqual(saved,map.scope)
    assert(Deferred.isDoneUnsafe(entry().deferred) && !Duration.isFinite(entry().idleTimeToLive))
    trace += entry().refCount
    yield* M.invalidate(map,1)
    trace += mark(saved)
    assert.equal(yield* E.scoped(M.get(map,1)),2)
    const fresh = entry().scope
    assert.notEqual(fresh,saved)
    trace += mark(fresh)
    trace += entry().refCount
    yield* M.invalidate(map,1)
    trace += mark(fresh)
    trace += mark(saved)
  }))
  return trace + mark(saved) + mark(map.scope)
}))) + mark(saved)

const mocks = await E.runPromise(E.scoped(E.gen(function* () {
  const tag = C.Service('api')
  let trace = ''
  for (const partial of [{id:8,read:n=>E.succeed(n*2),feed:Stream.empty},{id:5,frames:Channel.empty}]) {
    const api = C.get(yield* L.build(L.mock(tag,partial)),tag)
    for (const [member,operation] of [['read',api.read(api.id)],['erase',api.erase(true)],
      ['feed',Stream.runDrain(api.feed)],['frames',Channel.runDrain(api.frames)]]) {
      const result = yield* E.exit(operation)
      if (Exit.isSuccess(result)) trace += result.value ?? 1
      else {
        const error = result.cause.reasons[0].defect
        assert.equal(error.name,'UnimplementedError')
        assert.equal(error.message,'api: Unimplemented method "'+member+'"')
        if (member !== 'erase') trace += '0'
      }
    }
  }
  return trace
})))
const expected = [records,shared,generations,mocks]
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/layer_views.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['layer_record_views','layer_shared_handlers','rc_generation_views','layer_partial_record']) {
  assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
}
assert.deepEqual(run.stdout.split('\n').filter(line => /^\d+$/.test(line)),expected)
console.log('PASS typed layer views, shared handlers, generation scopes and service mocks',...expected)
