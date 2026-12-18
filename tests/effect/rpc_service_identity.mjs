import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../rpc-service-identity.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Schema as S } from "effect"
  import { Rpc, RpcMiddleware as M } from "effect/rpc"
  class First extends M.Service<First,{requires:"tenant",clientError:boolean}>()("shared",{error:S.Int}) {}
  class Second extends M.Service<Second,{provides:"tenant",requires:"zone",clientError:number}>()("shared",{error:S.Boolean}) {}
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Info<T extends M.AnyId> = T[typeof M.TypeId]
  type Brand<T extends M.AnyService> = T[typeof M.TypeId]
  type Metadata<T extends M.AnyServiceWithProps> = [T[typeof M.TypeId],T["~ClientError"],T["error"]["Type"]]
  type Erased<R extends Rpc.AnyWithProps> = [R["_tag"],R["key"],R["~effect/rpc/Rpc"],R["payloadSchema"]["Type"]]
  const method = Rpc.make("Get",{payload:S.Int,success:S.Int,error:S.Int}).middleware(Second)
  // Strict function variance excludes a provider of never from this TS convenience type.
  type NoProvider = Check<Same<typeof First extends M.AnyServiceWithProps ? true : false,false>>
  type Shape = Check<Same<Erased<typeof method>,["Get",string,"~effect/rpc/Rpc",number]>>
  type Basic<R extends Rpc.Any> = R["~effect/rpc/Rpc"]
  type BrandCheck = Check<Same<Basic<typeof method>,"~effect/rpc/Rpc">>
  type Middleware = Check<Same<typeof Second extends M.AnyServiceWithProps ? true : false,true>>
  type Handler = Rpc.ToHandler<typeof method>
  type Success = Check<Same<M.SuccessValue["_"] extends symbol ? true : false,true>>
  type Marker = Check<Same<Handler["_"] extends symbol ? true : false,true>>
  type NoFake = Check<Same<Omit<Handler,"_"> extends Handler ? true : false,false>>
  type NoSuccess = Check<Same<{} extends M.SuccessValue ? true : false,false>>
  const around: M.Any = effect => effect
  type A = Check<Same<Brand<typeof First>,typeof M.TypeId>>
  type B = Check<Same<Metadata<typeof Second>,[typeof M.TypeId,number,boolean]>>
  type C = Check<Same<Info<First>["clientError"],boolean>>
  type D = Check<Same<Info<First>["error"]["Type"],number>>
  type E = Check<Same<M.Requires<First>,"tenant">>
  type F = Check<Same<M.Provides<Second>,"tenant">>
  type G = Check<Same<M.ApplyServices<Second,M.Requires<First>>,"zone">>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Effect:E, Schema:S, SchemaIssue, Layer, Context } = await import(req.resolve('effect'))
const { Rpc, RpcMiddleware:M, RpcGroup, RpcTest, RpcClient } = await import(req.resolve('effect/rpc'))
const first = M.Service()('shared',{error:S.Int})
const second = M.Service()('shared',{error:S.Boolean})
const base = Rpc.make('Read',{payload:S.Int,success:S.Int,error:S.Int}).middleware(first)
const group = RpcGroup.make(base).middleware(second).middleware(first).prefix('v.')
const output = []
for (const method of [base.middleware(second).middleware(first),group.requests.get('v.Read')]) {
  const members = Array.from(method.middlewares)
  assert.deepEqual(members,[first,second])
  assert.equal(first.key,second.key)
  assert.equal(first.error,S.Int)
  assert.equal(second.error,S.Boolean)
  for (const service of members) output.push(service[M.TypeId])
}
const Count = Context.Service('Count')
const result = await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* RpcTest.makeClient(group)
  return yield* client['v.Read'](5)
})).pipe(E.provide([
  group.toLayer({'v.Read':n => E.map(Count,k => k+n)}),
  Layer.succeed(Count,0),
  Layer.succeed(first,run => E.flatMap(Count,k => E.provideService(run,Count,k+1)))
]),E.timeout('5 seconds')))
output.push('value/'+result)
const gate = M.Service()("guard",{requiredForClient:true,error:S.Boolean})
const revision = Context.Service("revision")
const get = Rpc.make("Get",{payload:S.Int,success:S.Int,error:S.Int}).middleware(first).annotate(revision,7)
const prefixed = RpcGroup.make(get).middleware(gate).middleware(gate).prefix("v.")
const text = Rpc.make("Text",{payload:S.Boolean,success:S.String,error:S.Int})
const guarded = RpcGroup.make(text).middleware(gate)
assert.equal(prefixed.add(text).requests.get("Text").middlewares.size,0)
assert.equal(M.Service()("Missing").error,S.Never)
assert.equal(gate.requiredForClient,true)
assert.equal(gate.error,S.Boolean)
const brand = "~effect/rpc/Rpc"
output.push(get[brand])
for (const rpc of [get,prefixed.requests.get("v.Get")]) {
  assert(Rpc.isRpc(rpc))
  assert.equal(rpc[brand],brand)
  assert.equal(Context.getUnsafe(rpc.annotations,revision),7)
  assert.equal(rpc.payloadSchema,S.Int)
  assert.equal(rpc.successSchema,S.Int)
  assert.equal(rpc.errorSchema,S.Int)
  output.push(rpc.key,...Array.from(rpc.middlewares,m=>m.key))
}
const check = (run,{rpc,headers,payload}) => {
  if (rpc._tag==="v.Get") {
    assert.equal(payload,5)
    assert.equal(Context.getUnsafe(rpc.annotations,revision),7)
  }
  assert.equal([...rpc.middlewares].at(-1),gate)
  if (headers.policy==="before") return E.fail(false)
  if (headers.policy==="after") return E.flatMap(run,()=>E.fail(true))
  return run
}
const guard = Layer.succeed(gate,check)
await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* RpcTest.makeClient(prefixed)
  output.push("value/"+(yield* client["v.Get"](5)))
  const direct = yield* prefixed.accessHandler("v.Get")
  output.push("direct/"+(yield* direct(5,{})))
})).pipe(E.provide([prefixed.toLayer({"v.Get":n=>E.map(Count,k=>n+k)}),guard,
  Layer.succeed(Count,2),Layer.succeed(first,run=>E.flatMap(Count,k=>E.provideService(run,Count,k+1)))]),E.timeout("5 seconds")))
await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* RpcTest.makeClient(guarded)
  output.push(yield* client.Text(true))
  for (const [payload,policy] of [[false,""],[false,"before"],[true,"after"],[false,"after"]]) {
    const call = client.Text(payload).pipe(RpcClient.withHeaders({policy}))
    output.push("failure/"+(yield* E.flip(call)))
  }
})).pipe(E.provide([guarded.toLayer({Text:ok=>ok?E.succeed("ready"):E.fail(42)}),guard]),E.timeout("5 seconds")))
for (const item of [{[brand]:null},{[brand]:false},{},null,1,[]]) output.push(Rpc.isRpc(item)?"brand/yes":"brand/no")
const plain = Rpc.make("Ping")
const numeric = Rpc.make("Ping",{defect:S.NumberFromString})
const bytes = new TextEncoder().encode("owned")
assert.equal(plain.defectSchema.make(bytes),bytes)
output.push("defect/"+new TextDecoder().decode(bytes))
for (const value of [18446744073709551615n,undefined,null,{},12]) {
  assert.equal(plain.defectSchema.make(value),value)
  output.push("defect/"+(typeof value==="bigint"?"bigint":value===undefined?"undefined":"present"))
}
for (const value of [null,{},12]) {
  const result = numeric.defectSchema.makeOption(value)
  output.push("defect/"+(result._tag==="Some"?typeof result.value:"rejected"))
}
const rows = Rpc.make("Rows",{payload:S.Array(S.Struct({x:S.Int}))})
const data = [{x:1,extra:2},{x:2,extra:3}]
assert.deepEqual(S.decodeUnknownSync(rows.payloadSchema)(data),[{x:1},{x:2}])
output.push("parse/project")
function issues(schema,input,errors) {
  const descriptor = Rpc.make("Parse",{payload:schema}).annotate(Rpc.ParseOptions,{errors,onExcessProperty:"error"})
  const decode = S.decodeUnknownSync(descriptor.payloadSchema,Context.get(descriptor.annotations,Rpc.ParseOptions))
  assert.throws(()=>decode(input),error=>{
    const list = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue).issues
    for (const {path} of list) {
      output.push("$"+path.map(k=>typeof k==="number"?"["+k+"]":"."+k).join(""))
    }
    return true
  })
}
for (const mode of ["first","all"]) issues(rows.payloadSchema,data,mode)
issues(S.Tuple([S.Int,S.Int]),[false,null],"all")
issues(S.Boolean,[false,null],"all")
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const derp = process.env.DERP || 'bin/derp'
const optionsRun = {cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:60000}
const invalid = spawnSync(derp,['check',...paths,'libs/http_api/tests/invalid/rpc_opaque.derp'],optionsRun)
assert.equal(invalid.status,1)
const diagnostics = invalid.stderr + invalid.stdout
assert.match(diagnostics,/field is private .reply/)
assert.equal((diagnostics.match(/field is private .identity/g) ?? []).length,2,diagnostics)
const lines = execFileSync(derp,['miri','--test',...paths,'libs/http_api/tests/rpc_service_identity.derp',
  '--filter','rpc_service_identity'],optionsRun).split('\n')
for (const suffix of ["","_guard","_defects","_parse"]) assert.ok(lines.includes("PASS rpc_service_identity"+suffix),lines.join("\n"))
assert.deepEqual(lines.filter(s => /^(~?effect\/|value\/|direct\/|failure\/|brand\/|defect\/|parse\/|\$|shared$|guard$|ready$)/.test(s)),output)
console.log('PASS RPC definitions, middleware services, opaque results, direct handlers, guards and defect constructors')
