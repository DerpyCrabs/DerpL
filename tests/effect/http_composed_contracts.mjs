import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../http-composed-contracts.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Schema as S, Stream } from "effect"
  import { HttpApiEndpoint as E, HttpApiGroup as G, HttpApiMiddleware as M, HttpApiSchema as H, HttpApiClient as C } from "effect/http-api"
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Check<T extends true> = T
  class Guard extends M.Service<Guard>()("Guard", { error: S.Literal("blocked") }) {}
  const read = E.get("read", "/", { success: S.Int, error: S.Literal("closed") })
  const items = G.make("items").add(read).middleware(Guard).prefix("/items").add(E.get("later", "/later"))
  const health = G.make("health").add(E.get("probe", "/probe"))
  type Service = G.ToService<"Catalog",typeof items | typeof health>
  type Both = Check<Same<Service,G.Service<"Catalog","items"> | G.Service<"Catalog","health">>>
  type Other = Check<Same<Extract<Service,G.Service<"Other","items"> | G.Service<"Catalog","missing">>,never>>
  type Routes = G.Endpoints<G.AddPrefix<typeof items,"/v1">>
  type Early = E.WithIdentifier<Routes,"read">
  type Path = Check<Same<E.AddPrefix<typeof read,"/items">["path"],"/items/">>
  type Group = Check<Same<G.MiddlewareError<typeof items>,"blocked">>
  type Guarded = Check<Same<E.MiddlewareError<Early>,"blocked">>
  type Errors = Check<Same<E.ErrorsWithIdentifier<Routes,"read">,"blocked" | "closed">>
  type Later = Check<Same<E.MiddlewareError<E.WithIdentifier<Routes,"later">>,never>>
  type Plain = Check<Same<C.SuccessType<typeof S.Int>,number>>
  const ndjson = H.StreamNdjson({schema:S.Int})
  const events = H.StreamSse({data:S.String})
  const wrapped = H.WithHeaders(ndjson, {feed:S.Int})
  type Lines = Check<Same<Stream.Success<C.SuccessType<typeof ndjson>>,number>>
  type Events = Check<Same<Stream.Success<C.SuccessType<typeof events>>,string>>
  type Header = Check<Same<C.SuccessType<typeof wrapped>["headers"],{readonly feed:number}>>
  type Mixed = Check<Same<C.SuccessType<typeof ndjson | typeof S.String>,C.SuccessType<typeof ndjson> | string>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Context, Effect, Layer, Schema: S } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer, HttpClientRequest, HttpClientResponse } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiBuilder, HttpApiEndpoint: E, HttpApiGroup: G, HttpApiMiddleware: M,
  HttpApiSchema: H, HttpApiError, HttpApiClient, OpenApi } = await import(req.resolve('effect/http-api'))

const headers = { 'x-feed': S.Int }
const json = contentType => H.asJson({contentType})
const body = S.Struct({value:S.Int}).pipe(H.status(201),json('application/vnd.inner+json'))
const fault = S.Struct({code:S.Int}).pipe(H.status(409))
const plain = H.WithHeaders(body,headers).pipe(H.status('Accepted'),json('application/vnd.plain+json'))
const mapped = S.Struct({n:S.Int}).pipe(H.encodeToWithHeaders({body,headers},{
  encode: ({n}) => ({body:{value:n-2},headers:{'x-feed':2}}),
  decode: ({body,headers}) => ({n:body.value+headers['x-feed']})
}),H.status(203),json('application/vnd.mapped+json'))
const rejected = H.WithHeaders(fault,headers).pipe(H.status(422),json('application/vnd.fault+json'))
const clear = s => s.annotate({httpApiStatus:undefined})
const mappedFault = S.Struct({code:S.Int}).pipe(H.encodeToWithHeaders({body:fault,headers},{
  encode: body => ({body,headers:{'x-feed':1}}),decode: ({body}) => body
}))
const schema = (s,error = false) => [
  error ? H.getStatusErrorSchema(s) : H.getStatusSuccessSchema(s),
  H.getResponseEncodingSchema(s).contentType,H.isWithHeaders(s),!!H.getWithHeadersAnnotation(s.ast)
]
const expected = {
  cleared:[schema(clear(plain)),schema(clear(mapped)),schema(clear(mappedFault),true)],
  guards:[{},{body:1,headers:{}},{[H.WithHeadersValueTypeId]:null},false].map(H.isWithHeadersValue),
  reflection:[],payloads:[],wire:[],groups:0
}
const route = (name,path) => E.get(name,path,{query:{id:S.Int},success:[plain,mapped],error:[rejected,HttpApiError.ConflictNoContent]})
const guard = M.Service()('Guard',{error:HttpApiError.ForbiddenNoContent})
const offset = Context.Service('Offset')
const items = G.make('items').add(route('read','/')).middleware(guard).prefix('/items/').add(route('later','/later'))
const health = G.make('health').add(route('probe','/probe'))
const retired = Context.Service('Retired')
const groupNotes = items.annotateMerge(Context.make(offset,5).pipe(Context.add(retired,false))).annotate(offset,7)
const routeNotes = items.endpoints.read.annotate(offset,12).annotateMerge(Context.make(retired,true))
expected.annotations = [groupNotes,routeNotes].flatMap(x=>[Context.get(x.annotations,offset),Context.get(x.annotations,retired)])
const api = HttpApi.make('Catalog').add(items).prefix('/v1/').add(health).annotate(offset,4)
HttpApi.reflect(api,{
  predicate: ({endpoint}) => endpoint.middlewares.has(guard),
  onGroup: ({group,mergedAnnotations}) => {
    assert.equal(group.identifier,['items','health'][expected.groups++])
    assert.equal(Context.get(mergedAnnotations,offset),4)
  },
  onEndpoint: ({endpoint,mergedAnnotations}) => expected.reflection.push(endpoint.identifier,endpoint.path,
    Context.get(mergedAnnotations,offset),...E.getSuccessSchemas(endpoint).map(s=>schema(s)),...E.getErrorSchemas(endpoint).map(s=>schema(s,true)))
})
const descriptor = api.groups.items.endpoints.read
const annotation = H.getWithHeadersAnnotation(E.getSuccessSchemas(descriptor)[1].ast)
assert.equal(annotation.body,body)
assert.deepEqual(S.encodeSync(annotation.headersCodec)({'x-feed':3}),{'x-feed':'3'})
assert.deepEqual(S.decodeSync(annotation.headersCodec)({'x-feed':'3'}),{'x-feed':3})
assert.throws(()=>S.decodeSync(annotation.headersCodec)({'x-feed':'bad'}))
assert.throws(()=>S.decodeSync(annotation.bodyCodec,{onExcessProperty:'error'})({value:8,bad:1}))
const bytes = JSON.stringify(S.encodeSync(annotation.bodyCodec)({value:8}))
const decode = HttpApiClient.decodeResponse(api,{group:'items',endpoint:'read'})
const response = status => HttpClientResponse.fromWeb(HttpClientRequest.get('http://localhost/v1/items'),
  new Response(bytes,{status,headers:{'x-feed':'3'}}))
expected.decoded = (await Effect.runPromise(decode(response(203)))).n
assert.equal(await Effect.runPromise(Effect.isSuccess(decode(response(201)))),false)

for (const payload of [
  [S.Struct({n:S.Int}),S.String.pipe(H.asText()),fault],
  [S.Struct({value:S.Int}),H.StreamNdjson({schema:S.Int,contentType:['application/x-ndjson','application/lines'],maxBytes:16})]
]) {
  const operation = E.post('payload','/payload',{payload})
  for (const {encoding,schemas} of operation.payload.values()) expected.payloads.push(encoding.contentType,schemas.length)
}
const seed = Context.Service('Seed')
const service = Layer.succeed(guard,next=>Effect.provideService(next,seed,11))
const handle = ({query:{id}}) => {
  if (id === 0) return Effect.fail(H.withHeaders({body:{code:9},headers:{'x-feed':3}}))
  return Effect.map(seed,base => {
    const n = base + Context.get(api.annotations,offset) + id
    return id === 1 ? H.withHeaders({body:{value:n},headers:{'x-feed':7}}) : {n}
  })
}
const layers = [
  HttpApiBuilder.group(api,'items',h=>h.handle('read',handle).handle('later',handle)),
  HttpApiBuilder.group(api,'health',h=>h.handle('probe',handle))
]
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provide([...layers.map(layer=>layer.pipe(Layer.provide([service,Layer.succeed(seed,10)]))),service,HttpServer.layerServices])),
  {disableLogger:true})
try {
  for (const path of ['/v1/items','/v1/later','/probe']) {
    for (const id of [1,2,0]) {
      const result = await app.handler(new Request('http://localhost'+path+'?id='+id))
      expected.wire.push([result.status,result.headers.get('content-type'),result.headers.get('x-feed'),await result.text()])
    }
  }
} finally { await app.dispose() }

const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib=>['-I','libs/'+lib])
const args = ['miri','--test',...libs,'libs/http_api/tests/composed_contracts.derp']
let log
try { log = execFileSync(process.env.DERP || 'bin/derp',[...args,'--filter','http_composed_contracts'],{encoding:'utf8'}) }
catch (error) { console.error(error.stdout); throw error }
assert.match(log,/PASS http_composed_contracts/)
const [document,actual] = log.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line))
assert.deepEqual(actual,expected)
const operations = spec => Object.entries(spec.paths).map(([path,{get}])=>[path,
  Object.entries(get.responses).map(([status,r])=>[status,Object.keys(r.content??{}),Object.keys(r.headers??{})])])
assert.deepEqual(operations(document),operations(OpenApi.fromApi(api)))
console.log('PASS HTTP composed contracts, typed services, payload maps, reflection, response headers and wire overrides')
