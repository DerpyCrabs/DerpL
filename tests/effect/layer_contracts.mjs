import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect:E, Layer:L, Context:C, Exit, Unify, LayerMap, LayerRef, Fiber, Option, Channel, Stream } = await import(req.resolve('effect'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../layer-contracts.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Layer as L, Unify, Stream, Channel, Context as C } from "effect"
  type MockShape = { id: string, values: Stream.Stream<number>, frames: Channel.Channel<number> }
  const supplied: L.PartialEffectful<MockShape> = { id: "8" }
  // @ts-expect-error data properties remain required
  const incompleteMock: L.PartialEffectful<MockShape> = {}
  declare const full: C.Context<"seed" | "offset">
  const view: C.Context<"seed"> = full
  // @ts-expect-error a narrower context cannot supply offset
  const reverse: C.Context<"seed" | "offset"> = view
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  declare const a: L.Layer<"count" | "offset", 1, "seed">
  declare const b: L.Layer<"count", 2, "seed">
  declare const use: L.Layer<"total", 2, "count" | "offset">
  const anyLayer = <T extends L.Any>(layer: T): T => layer
  const both = anyLayer(L.merge(a,b))
  const ok: L.Layer<"count", 2 | 3 | 1, "seed" | "more"> = both
  const variance: L.Variance<"count", 1 | 2, "seed"> = both
  // @ts-expect-error a required output cannot be dropped
  const missing: L.Layer<"count" | "offset", 2, "seed"> = b
  // @ts-expect-error unhandled failure
  const narrow: L.Layer<"count", 1, "seed"> = both
  // @ts-expect-error missing seed
  const independent: L.Layer<"count", 1 | 2> = both
  const checked = L.satisfiesServicesType<"seed" | "extra">()(L.satisfiesErrorType<2 | 3 | 1>()(
    L.satisfiesSuccessType<"total" | "count" | "offset">()(L.provideMerge(use,both))))
  L.satisfiesSuccessType<"count" | "offset">()(a)
  const nested = L.provide(L.provide(use,b),a)
  const minimal = L.satisfiesServicesType<"seed">()(nested)
  type Residual = Check<Same<L.Services<typeof minimal>, "seed">>
  // @ts-expect-error offset still required before the outer provision
  const incomplete: L.Layer<"total", 2, "seed"> = L.provide(use,b)
  type Errors = Check<Same<L.Error<typeof checked>, 1 | 2>>
  type Inputs = Check<Same<L.Services<typeof checked>, "seed">>
  type Published = Check<Same<L.Success<typeof checked>, "count" | "offset" | "total">>
  type Choice = Unify.Unify<typeof a | typeof b>
  type Tags = Check<Same<L.Success<Choice>, "count" | "offset">>
  type Alternatives = Check<Same<L.Error<Choice>, 2 | 1>>
  // @ts-expect-error exported identifier exceeds the upper bound
  L.satisfiesSuccessType<"count">()<"count" | "offset",1,"seed">(a)
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => [d.file?.getLineAndCharacterOfPosition(d.start),ts.flattenDiagnosticMessageText(d.messageText,'\n')]),[])

const key = k => C.Service(String(k))
const seed = key(1), watched = C.Service('3',{fiberCached:true})
class Constructed extends C.Service()('2',{make:delta => E.flatMap(seed,n =>
  delta < 0 ? E.fail(17) : E.succeed(n*2+delta))}) {}
const empty = C.empty()
const initial = C.add(empty,seed,3), other = C.make(Constructed,5)
const base = C.merge(initial,other)
const adopted = C.merge(empty,other)
const copy = C.mergeAll(initial,other)
const changed = C.add(other,watched,0)
const flags = [C.hasSameCache(adopted,other),C.hasSameCache(base,initial),C.hasSameCache(copy,base),
  C.hasSameCache(C.merge(base,changed),base)].map(Number).join('')
const constructors = await E.runPromise(E.provideContext(E.gen(function* () {
  assert.equal(Constructed.key,'2')
  assert.equal(yield* Constructed.make(1),7)
  let result = flags
  const body = E.gen(function* () {
    result += yield* Constructed
    return yield* E.fail(9)
  })
  for (const [arg,error] of [[2,9],[-1,17]]) {
    const exit = yield* E.exit(E.provideServiceEffect(body,Constructed,Constructed.make(arg)))
    assert.equal(exit.cause.reasons[0].error,error)
  }
  result += yield* Constructed
  const table = C.makeUnsafe(new Map([['1',2],['2',undefined],['1',4]]))
  assert.equal(C.getUnsafe(table,Constructed),undefined)
  assert.throws(() => C.getUnsafe(table,watched),e => C.isServiceNotFoundError(e) && e.key === '3')
  const again = C.add(C.omit(seed)(C.add(table,watched,6)),seed,7)
  for (const [k,v] of again.mapUnsafe) result += k + (v ?? 0)
  assert.deepEqual([...table.mapUnsafe],[['1',4],['2',undefined]])
  return result
}),base))

const count = C.Service('count'), offset = C.Service('offset'), total = C.Service('total')
const settings = C.add(C.make(seed,3),offset,5)
const pair = (n,k) => C.add(C.make(count,n),offset,k)
const a = L.effectContext(E.map(seed,n => pair(n,7)))
const b = L.effect(count,E.map(seed,n => n+1))
const sum = L.effect(total,E.gen(function* () { return (yield* count) + (yield* offset) }))
const prior = L.succeedContext(pair(9,8))
const conditional = await E.runPromise(E.provideContext(E.gen(function* () {
  let result = ''
  for (const left of [true,false]) {
    const choice = Unify.unify(left ? a : b)
    const full = yield* E.scoped(L.build(L.provideMerge(sum,choice)))
    result += C.get(full,total)
    const only = yield* E.scoped(L.build(L.provide(sum,L.merge(prior,L.fresh(choice)))))
    assert.equal(C.getOrUndefined(only,count),undefined)
    result += C.get(only,total)
  }
  return result
}),settings))
const layers = await E.runPromise(E.provideContext(E.gen(function* () {
  const x = L.succeed(seed,4), y = L.succeed(seed,6)
  const add = L.effect(total,E.gen(function* () { return (yield* seed) + (yield* offset) }))
  const merged = yield* E.scoped(L.build(L.provide(add,L.merge(x,y))))
  assert.equal(C.getOrUndefined(merged,seed),undefined)
  assert.equal(C.getOrUndefined(merged,offset),undefined)
  const single = yield* E.scoped(L.build(L.provide(add,x)))
  return '' + C.get(merged,total) + C.get(single,total)
}),C.add(C.make(seed,3),offset,8)))

let starts = 0, ends = ''
const resource = L.effectContext(E.gen(function* () {
  const id = ++starts
  yield* E.addFinalizer(status => E.gen(function* () {
    ends += Exit.isSuccess(status) ? 1 : status.cause.reasons[0]._tag === 'Interrupt' ? 3 : status.cause.reasons[0].error
    if (id === 4 || id === 5) return yield* E.die(9)
  }))
  if ((yield* seed) <= 0) return yield* E.fail(6)
  return pair(id,7)
}))
let defects = ''
for (let step=1;step<=6;step++) {
  const exit = await E.runPromiseExit(E.provideService(E.scoped(E.gen(function* () {
    const built = yield* L.build(resource)
    assert.equal(C.get(built,count),step)
    const nested = yield* E.provideContext(E.scoped(L.build(resource)),C.add(built,seed,0))
    assert.notEqual(C.get(built,L.CurrentMemoMap),C.get(nested,L.CurrentMemoMap))
    assert.equal(C.get(nested,count),step)
    if (step === 2 || step === 4) return yield* E.fail(2)
    if (step === 3) return yield* E.interrupt
    return String(step)
  })),seed,step === 6 ? 0 : 3))
  if (step === 1) assert.equal(exit.value,'1')
  if (step === 2 || step === 6) assert.equal(exit.cause.reasons[0].error,step)
  if (step === 3) assert.equal(exit.cause.reasons[0]._tag,'Interrupt')
  if (step === 4 || step === 5) {
    for (const reason of exit.cause.reasons) {
      assert.equal(reason._tag,'Die')
      defects += reason.defect
    }
  }
}
const app = C.Service('app/layer-contract')
const ordinary = C.add(C.empty(),app,3), singleton = C.make(app,3)
const alias = C.Service('app/layer-contract',{fiberCached:true})
const replaced = C.add(ordinary,app,3), scheduler = C.add(C.empty(),C.Service('effect/Scheduler'),8)
assert.equal(C.get(replaced,alias),3)
const identity = [C.hasSameCache(C.empty(),C.empty()),C.hasSameCache(ordinary,C.empty()),
  C.hasSameCache(singleton,C.empty()),C.hasSameCache(replaced,ordinary),C.hasSameCache(scheduler,C.empty()),
  C.hasSameCache(C.merge(ordinary,singleton),ordinary),C.hasSameCache(C.merge(C.empty(),singleton),singleton),
  C.hasSameCache(C.pick(app)(C.empty()),C.empty())].map(Number).join('')
const made = Constructed.context(Constructed.of(6))
assert(C.isKey(Constructed))
assert.equal(await E.runPromise(E.provideContext(Constructed.useSync(n=>n+1),made)),7)
const stream = Constructed[Symbol.iterator]()
const yielded = stream.next().value
assert.equal(yielded,Constructed)
const selected = C.get(made,yielded)
const resumed = stream.next(selected)
assert(resumed.done && resumed.value === selected)
assert.throws(()=>C.getUnsafe(C.empty(),Constructed),C.isServiceNotFoundError)

const inner = L.provide(sum,b)
const nested = L.provide(inner,a)
const flat = L.provide(sum,L.merge(a,b))
let residual = ''
for (const [layer,n] of [[nested,3],[flat,6]]) {
  const built = await E.runPromise(E.provideService(E.scoped(L.build(Unify.unify(layer))),seed,n))
  residual += C.get(built,total)
  assert.equal(C.getOrUndefined(built,count),undefined)
}

let builds = 0
const client = () => L.effect(total,E.gen(function* () {
  builds++
  return 10*(yield* seed)+(yield* offset)
}))
const first = client(), hidden = client(), inherited = client()
const record = Object.create({one:inherited,three:inherited})
record.one = first
record.two = first
Object.defineProperty(record,'two',{enumerable:false,value:hidden})
const Clients = LayerMap.Service()('contract/clients',{layers:record,preload:true,idleTimeToLive:Infinity})
const Current = LayerRef.Service()('contract/current',{layer:first,idleTimeToLive:Infinity})
const caller = C.add(C.make(seed,4),offset,3)
const fork = effect => E.flatMap(E.forkChild(effect),Fiber.join)
const usingMap = E.gen(function* () {
  let trace = String(builds)
  assert(Option.isSome(yield* E.scoped(Clients.contextEffectOption('one'))))
  for (const id of ['two','three']) assert(Option.isNone(yield* E.scoped(Clients.contextEffectOption(id))))
  trace += yield* fork(E.provideService(E.provide(total,Clients.get('two')),offset,5))
  assert.equal(yield* offset,3)
  assert(Option.isNone(yield* E.serviceOption(total)))
  trace += C.get(Option.getOrThrow(yield* E.scoped(Clients.contextEffectOption('two'))),total)
  trace += C.get(yield* E.scoped(Clients.contextEffect('three')),total)
  return trace
})
const usingRef = E.gen(function* () {
  yield* Current.refresh
  let trace = String(yield* fork(E.provideService(E.andThen(Current.refresh,E.provide(total,Current.get)),offset,6)))
  trace += yield* E.provide(total,Current.get)
  assert.equal(yield* offset,3)
  assert(Option.isNone(yield* E.serviceOption(total)))
  return trace
})
const mapTrace = await E.runPromise(E.provideContext(E.provide(E.provideContext(usingMap,caller),Clients.layer),
  C.add(C.make(seed,7),offset,2)))
const refTrace = await E.runPromise(E.provideService(E.provide(E.provideContext(usingRef,caller),Current.layer),seed,7))
await E.runPromise(E.provideContext(E.scoped(LayerMap.make(client,{preloadKeys:[1,1],idleTimeToLive:Infinity})),caller))
const inheritedTrace = mapTrace + refTrace + builds
const mockTrace = await E.runPromise(E.scoped(E.gen(function* () {
  const tag = C.Service('8')
  const service = C.get(yield* L.build(L.mock(tag,{id:'8',values:Stream.empty,frames:Channel.empty})),tag)
  let trace = ''
  for (const [member,drain] of [['values',Stream.runDrain],['2',Stream.runDrain],['frames',Channel.runDrain],['3',Channel.runDrain]]) {
    const exit = yield* E.exit(drain(service[member]))
    if (Exit.isSuccess(exit)) trace += '1'
    else {
      const error = exit.cause.reasons[0].defect
      assert.equal(error.name,'UnimplementedError')
      assert.equal(error.message,service.id+': Unimplemented method "'+member+'"')
      trace += service.id + member
    }
  }
  return trace
})))
const expected = [constructors,conditional,layers,defects+starts+ends,identity+selected,residual,inheritedTrace,mockTrace]
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/layer_contracts.derp'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'
})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['context_constructors','conditional_services','layered_contexts','scoped_layer_exit',
  'context_identity','residual_services','inherited_layers','mock_properties'])
  assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
assert.deepEqual(run.stdout.split('\n').filter(line => /^\d+$/.test(line)),expected)
console.log('PASS layer contracts, context overlays and scoped service exits',...expected)
