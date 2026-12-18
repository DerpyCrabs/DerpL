import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..',import.meta.url))
const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context:C,Layer:L,LayerMap:LM,Effect:E,Scope:S,Exit,RcRef:R,RcMap:M,Request:Q,
  RequestResolver:RR,MutableHashMap:Table,Deferred,Duration,Fiber,Option } = await import(req.resolve('effect'))

const ts = req('typescript')
const options = { strict:true,noEmit:true,skipLibCheck:true,target:ts.ScriptTarget.ESNext,module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules,'../resource-names.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Context as C, Layer as L, LayerMap as LM, RcRef as R, Request as Q, RequestResolver as RR } from "effect"
  type Check<T extends true> = T
  type Same<X,Y> = [X,Y] extends [Y,X] ? true : false
  class Client extends C.Service<Client, number>()("2") {}
  const seed = C.Service<"seed", number>("1")
  const ref = C.Reference("ref",{defaultValue: () => 0})
  const keys: C.Service.Any[] = [Client,seed,ref]
  // @ts-expect-error a key name alone cannot identify a service
  keys.push({key:"2"})
  type Id = Check<Same<C.Service.Identifier<typeof Client>,Client>>
  type Plain = Check<Same<C.Service.Identifier<typeof seed>,"seed">>
  type Default = Check<Same<C.Service.Identifier<typeof ref>,never>>
  type Payload = Check<Same<C.Service.Shape<typeof Client>,number>>
  declare const shape: C.ServiceClass.Shape<"2",number>
  const marker: typeof C.ServiceTypeId = shape[C.ServiceTypeId]
  const key: "2" = shape.key
  const value: number = shape.Service

  type Recipe = L.Layer<Client,7,"seed">
  type RecordMap = {layers:{4:Recipe}}
  type LookupMap = {lookup:(key:4)=>Recipe}
  type Options = RecordMap | LookupMap
  type K = Check<Same<LM.Service.Key<Options>,4>>
  type Layers = Check<Same<LM.Service.Layers<Options>,Recipe>>
  type Success = Check<Same<LM.Service.Success<Options>,Client>>
  type Error = Check<Same<LM.Service.Error<Options>,7>>
  type Services = Check<Same<LM.Service.Services<Options>,"seed">>
  type A = L.Layer<{client:number},7,"seed">
  type B = L.Layer<{other:boolean},8,"offset">
  type Mixed = {layers:{ a:A, b:B }}
  type MixedKey = Check<Same<LM.Service.Key<Mixed>,"a"|"b">>
  type MixedLayers = Check<Same<LM.Service.Layers<Mixed>,A|B>>
  type MixedOutput = Check<Same<LM.Service.Success<Mixed>,{client:number} & {other:boolean}>>
  type Alternatives = Check<Same<LM.Service.Error<Mixed>,7|8>>
  type MixedInput = Check<Same<LM.Service.Services<Mixed>,"seed"|"offset">>

  declare const refVariance: R.RcRef.Variance<5,7>
  const wider: R.RcRef.Variance<number,number> = refVariance
  const ok: (_:never) => 5 = refVariance._A
  const fail: (_:never) => 7 = refVariance._E
  // @ts-expect-error success may be any number
  const wrongValue: R.RcRef.Variance<5,number> = wider
  // @ts-expect-error error may be any number
  const wrongError: R.RcRef.Variance<number,7> = wider
  type Read = Q.Request<number> & { _tag:"Read" }
  type Write = Q.Request<number> & { _tag:"Write" }
  declare const both: RR.RequestResolver<Read | Write>
  const acceptsRead: RR.RequestResolver.Variance<Read> = both
  const input: (a:Read) => void = acceptsRead["~effect/RequestResolver"]._A
  // @ts-expect-error a read-only resolver cannot accept writes
  const reversed: RR.RequestResolver.Variance<Read | Write> = acceptsRead
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d =>
  [d.file?.getLineAndCharacterOfPosition(d.start),ts.flattenDiagnosticMessageText(d.messageText,'\n')]),[])

const expected = []
const seed = C.Service('1')
class Client extends C.Service()('2',{make:n => E.succeed(n+1)}) {}
assert.equal(Client[C.ServiceTypeId],C.ServiceTypeId)
assert.ok([Client,seed,C.Reference('ref',{defaultValue:()=>0})].every(C.isKey))
assert(!C.isKey({key:'2'}))
const recipe = L.effect(Client,E.flatMap(E.serviceOption(seed),opt =>
  Option.isSome(opt) ? Client.make(opt.value) : E.fail(7)))
let services = 'services ' + Client.key + await E.runPromise(Client.make(5))
for (const options of [{layers:{4:recipe}},{lookup:key => { assert.equal(key,4); return recipe }}]) {
  const descriptor = LM.Service()('clients',options)
  for (const context of [C.make(seed,5),C.empty()]) {
    const read = E.provide(descriptor.contextEffect(4),descriptor.layer)
    services += await E.runPromise(E.scoped(E.provideContext(E.match(read,{
      onSuccess:ctx => C.get(ctx,Client),onFailure:e => e
    }),context)))
  }
}
expected.push(services)

let log = 'scope '
await E.runPromise(E.gen(function* () {
  const root = S.makeUnsafe(), first = Exit.succeed(3), last = Exit.succeed(8)
  const mark = n => exit => E.sync(() => { log += String(n) + exit.value })
  assert.equal(root.state._tag,'Empty')
  const child = S.forkUnsafe(root)
  assert.equal(root.state._tag,'Open')
  assert.equal(root.state.finalizerKey,child)
  const closeChild = root.state.finalizer
  assert.equal(root.state.finalizers,undefined)
  yield* S.addFinalizerExit(child,mark(1))
  const other = S.forkUnsafe(root)
  assert.equal(root.state.finalizerKey,undefined)
  assert.equal(root.state.finalizer,undefined)
  assert.deepEqual([...root.state.finalizers.keys()],[child,other])
  assert.equal(root.state.finalizers.get(child),closeChild)
  yield* closeChild(first)
  assert.deepEqual([...root.state.finalizers.keys()],[other])
  yield* S.close(other,last)
  assert.equal(root.state._tag,'Empty')
  yield* S.addFinalizerExit(root,exit => E.andThen(mark(2)(exit),E.die(9)))
  const action = root.state.finalizer
  // Detach before invocation, as required for a linear release.
  root.state = { _tag:'Empty' }
  assert.equal((yield* E.exit(action(first))).cause.reasons[0].defect,9)
  yield* S.addFinalizerExit(root,mark(4))
  yield* S.close(root,last)
  yield* S.close(root,first)
  assert.equal(root.state._tag,'Closed')
  assert.equal(root.state.exit,last)
  log += root.state.exit.value
}))
expected.push(log)

expected.push(await E.runPromise(E.scoped(E.gen(function* () {
  const ref = yield* R.make({acquire:E.succeed(5)})
  const v = ref['~effect/RcRef']
  let line = 'variance ' + v._A(yield* R.get(ref)) + v._E(7)
  const resolver = RR.fromFunction(entry => entry.request.id)
  assert(RR.isRequestResolver(resolver))
  for (const request of [Q.tagged('Read')({id:3}),Q.tagged('Write')({id:4})]) {
    const same = resolver['~effect/RequestResolver']._A(request)
    assert.equal(same,request)
    line += yield* E.request(same,resolver)
  }
  return line
}))))

let line = 'map '
const map = await E.runPromise(E.scoped(E.gen(function* () {
  const map = yield* M.make({lookup:k => E.succeed(k+1),idleTimeToLive:'60 seconds'})
  assert.equal(map.state._tag,'Open')
  const table = map.state.map
  assert.equal(Table.size(table),0)
  const entry = yield* E.scoped(E.gen(function* () {
    yield* M.get(map,1)
    const row = Table.get(table,1).value
    assert.equal(row.expiresAt,0)
    assert.equal(row.fiber,undefined)
    line += row.refCount
    return row
  }))
  line += entry.refCount
  assert.equal(Duration.toMillis(entry.idleTimeToLive),60000)
  assert(entry.expiresAt > 0 && entry.fiber)
  assert.equal(yield* Deferred.await(entry.deferred),2)
  Table.set(table,2,entry)
  const alias = Table.get(table,2).value
  entry.refCount++
  line += alias.refCount
  yield* alias.finalizer
  line += entry.refCount
  const deadline = entry.expiresAt + 5
  entry.expiresAt = deadline
  assert.equal(alias.expiresAt,deadline)
  yield* Fiber.interrupt(entry.fiber)
  assert.equal(alias.fiber,undefined)
  let cancelled = false
  entry.fiber = yield* E.forkChild(E.ensuring(E.never,E.sync(() => { cancelled = true })),{startImmediately:true})
  yield* Fiber.interrupt(alias.fiber)
  assert(cancelled)
  Table.remove(table,1)
  Table.remove(table,2)
  // Effect also accepts new registrations on a published entry scope.
  let seen
  yield* S.addFinalizerExit(entry.scope,exit => E.sync(() => { seen = exit }))
  yield* S.close(entry.scope,Exit.void)
  assert.equal(seen,Exit.void)
  assert.equal(alias.scope.state._tag,'Closed')
  assert.equal(Table.size(table),0)
  return map
})))
assert.equal(map.state._tag,'Closed')
expected.push(line + map.state._tag[0])

const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/resource_names.derp'],{cwd:root,encoding:'utf8'})
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout+run.stderr)
for (const name of ['service_signatures','scope_registrations','resource_variance','map_generation']) {
  assert.match(run.stdout,new RegExp('^PASS '+name+'$','m'))
}
assert.deepEqual(run.stdout.split('\n').filter(line => /^(services|scope|variance|map) /.test(line)),expected)
console.log('PASS resource declarations and state',...expected)
