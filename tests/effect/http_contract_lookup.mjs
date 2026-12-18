import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../http-contract-lookup.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Schema as S } from "effect"
  import { HttpApiEndpoint as E, HttpApiGroup as G, HttpApiMiddleware as M, HttpApiSchema as H } from "effect/http-api"
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Check<T extends true> = T
  class Gate extends M.Service<Gate,{clientError:"gate"}>()("Gate",{requiredForClient:true}) {}
  class Quota extends M.Service<Quota,{clientError:"quota"}>()("Quota",{requiredForClient:true}) {}
  class Optional extends M.Service<Optional,{clientError:"unused"}>()("Optional") {}
  const values = G.make("values").add(E.get("read","/")).middleware(Gate).add(E.get("later","/later")).middleware(Quota)
  type Routes = G.Endpoints<typeof values>
  type Item = E.WithIdentifier<Routes,"read">
  type Later = E.WithIdentifier<Routes,"later">
  type Client = Check<Same<E.MiddlewareClient<Item>,M.ForClient<Gate> | M.ForClient<Quota>>>
  type Local = Check<Same<M.ClientError<E.Middleware<Item>>,"gate" | "quota">>
  type Other = Check<Same<M.ClientError<E.Middleware<Later>>,"quota">>
  type NoLocal = Check<Same<M.ClientError<Optional>,never>>
  type NoRemote = Check<Same<E.MiddlewareError<Item>,never>>
  type Event = H.SseEventFromData<typeof S.Int>
  type Value = Check<Same<Event["Type"]["data"],number>>
  type Wire = Check<Same<Event["Encoded"]["data"],string>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Effect, Schema: S } = await import(req.resolve('effect'))
const { HttpClient, HttpClientResponse, HttpMethod } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiEndpoint: E, HttpApiGroup: G, HttpApiSchema: H, HttpApiMiddleware: M,
  HttpApiClient: C } = await import(req.resolve('effect/http-api'))

const value = S.Struct({n:S.Int})
const expected = { methods:[],events:[],endpoints:[] }
for (const method of ['GET','POST','PUT','DELETE','PATCH','HEAD','OPTIONS','TRACE','QUERY']) {
  const hasBody = HttpMethod.hasBody(method)
  const base = E.make(method)('values','/values',hasBody ? {payload:value} : {query:value})
  const endpoint = base.prefix('/v1/')
  assert.equal(base.path,'/values')
  const api = HttpApi.make('Catalog').add(G.make('items').add(endpoint))
  const url = C.urlBuilder(api).items.values(hasBody ? {} : {query:{n:7}})
  const [payload] = E.getPayloadSchemas(endpoint)
  expected.methods.push([endpoint.method,url,payload ? JSON.stringify(S.encodeSync(payload)({n:7})) : '',!!payload])
}
assert.throws(()=>E.head('invalid','/',{success:H.StreamNdjson({schema:value})}))
assert.equal(E.options('root','/').prefix('/items/').path,'/items')

const event = H.StreamSse({data:value}).events
for (const input of [
  {event:'tick',data:'{"n":9}'}, {id:'',event:'',data:'{ "n": 4 }'},
  {id:'A',event:'tick',data:'{"n":0}'}, {id:null,event:'tick',data:'{"n":0}'},
  {event:'tick',data:'{"n":false}'}, {event:'tick',data:'{'}, {event:'tick',data:{}}, {data:'{"n":4}'}
]) {
  const result = S.decodeUnknownOption(event)(input)
  expected.events.push(result._tag === 'None' ? false : [result.value.data.n,S.encodeSync(event)(result.value)])
}

const gate = M.Service()('Gate',{requiredForClient:true})
const quota = M.Service()('Quota',{requiredForClient:true})
expected.brand = gate['~effect/http-api/HttpApiMiddleware']
const mapped = S.Struct({total:S.Int}).pipe(H.encodeToWithHeaders({body:value,headers:{'x-feed':S.Int}},{
  encode: ({total}) => ({body:{n:total-2},headers:{'x-feed':2}}),
  decode: ({body,headers}) => ({total:body.n+headers['x-feed']})
}),H.asJson({contentType:'application/vnd.total+json'}))
const params = {id:S.Int}
const group = G.make('values').add(E.get('read','/:id',{params,success:mapped,error:H.Empty(404)}))
  .middleware(gate).add(E.get('later','/later/:id',{params,success:value,error:H.Empty(404)}))
const api = HttpApi.make('Catalog').add(group).middleware(quota)
HttpApi.reflect(api,{
  onGroup(){},
  onEndpoint({endpoint,middleware}) {
    const [schema] = E.getSuccessSchemas(endpoint)
    const row = [endpoint.identifier,...Array.from(middleware,m=>[m.key,m.requiredForClient]).flat(),
      H.getResponseEncodingSchema(schema).contentType]
    const annotation = H.getWithHeadersAnnotation(schema.ast)
    if (annotation) {
      const {body,headers,bodyCodec,headersCodec,transformation} = annotation
      row.push(H.getResponseEncodingSchema(body).contentType,...Object.keys(body.fields),...Object.keys(headers.fields))
      for (const raw of [{'x-feed':'3'},{'x-feed':'bad'},{}]) row.push(S.decodeUnknownOption(headersCodec)(raw)._tag === 'Some')
      const decoded = transformation.decode({body:S.decodeSync(bodyCodec)({n:7}),headers:S.decodeSync(headersCodec)({'x-feed':'3'})})
      const encoded = transformation.encode(decoded)
      row.push(decoded.total,encoded.body.n,encoded.headers['x-feed'])
    }
    expected.endpoints.push(row)
  }
})
const httpClient = HttpClient.make(request => Effect.succeed(HttpClientResponse.fromWeb(request,
  Response.json({n:13},{headers:{'x-feed':'2'}}))))
expected.calls = []
for (const mode of [1,2,0]) {
  const guard = M.layerClient(gate,({request,next})=>mode===1 ? Effect.fail({code:11}) : next(request))
  const budget = M.layerClient(quota,({request,next})=>mode===2 ? Effect.fail({code:22}) : next(request))
  expected.calls.push(await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const client = yield* C.makeWith(api,{baseUrl:'http://localhost',httpClient})
    const call = client.values.read({params:{id:8}})
    return mode ? (yield* Effect.flip(call)).code : (yield* call).total
  }).pipe(Effect.provide([guard,budget])))))
}

const args = process.argv.includes('--miri') ? ['miri','--test'] : ['test']
const {stdout:log,stderr,status} = spawnSync(process.env.DERP || 'bin/derp',[...args,'libs/http_api','--filter','http_contract_lookup'],{encoding:'utf8'})
if (status !== 0) throw Error(log+stderr)
assert.match(log,/PASS http_contract_lookup/)
assert.deepEqual(JSON.parse(log.split('\n').find(line=>line.startsWith('{'))),expected)
console.log('PASS HTTP method constructors, SSE events, mapped response codecs and middleware client requirements')
