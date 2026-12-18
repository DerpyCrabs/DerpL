import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Context,Effect,Schema:S,Redacted,Layer } = await import(req.resolve('effect'))
const { Cookies,HttpServer,HttpServerRequest,HttpClientRequest } = await import(req.resolve('effect/http'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint:D,HttpApiSecurity:Security,HttpApiMiddleware:M,HttpApiTest,
  HttpApiSchema:H,HttpApiError,HttpApiBuilder,HttpApiClient,OpenApi } = await import(req.resolve('effect/http-api'))

const scope = Context.Service('test/scope')
const base = Security.annotate(Security.annotate(Security.bearer,OpenApi.Description,'old'),scope,'read')
const session = Security.annotateMerge(base,OpenApi.annotations({description:'Session',format:'JWT'}))
assert.equal(Context.get(session.annotations,scope),'read')
assert.equal(Context.get(base.annotations,OpenApi.Description),'old')
assert.equal(session.schemeLength,6)
const malformed = []
const target = new URL('http://localhost/?k=%FF%qq')
const request = HttpServerRequest.fromWeb(new Request(target,{headers:{authorization:'Basic dTr/'}}))
for (const scheme of [Security.basic,Security.apiKey({key:'k',in:'query'})]) {
  const credential = await Effect.runPromise(HttpApiBuilder.securityDecode(scheme).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest,request),
    Effect.provideService(HttpServerRequest.ParsedSearchParams,HttpServerRequest.searchParamsFromURL(target))))
  malformed.push(Redacted.value(scheme === Security.basic ? credential.password : credential))
}
assert.equal(HttpApiClient.securityEncode(HttpClientRequest.get('https://example.test/'),Security.basic,
  {username:'u:s',password:Redacted.make('p')}).headers.authorization,'Basic dTpzOnA=')
const tenant = Security.apiKey({key:'X-Tenant'})
const Guard = M.Service()('Guard',{security:{session,tenant},requiredForClient:true,
  error:S.Struct({code:S.Int}).annotate({identifier:'Refused'}).pipe(H.status(403))})
let builds = 0
const api = HttpApi.make('math').add(HttpApiGroup.make('math').add(D.post('sum','/sum',{
  payload:S.Struct({x:S.Int}),success:S.Struct({n:S.Int}).annotate({identifier:'Sum'}),
  error:HttpApiError.NotFoundNoContent
}).middleware(Guard))).annotate(OpenApi.Transform,spec => { builds++; return spec })
const options = {}
const first = OpenApi.fromApi(api,options)
delete first.paths
options.referencePolicy = () => { throw Error('recomputed shared options') }
const second = OpenApi.fromApi(api,options)
assert.deepEqual(second,OpenApi.fromApi(api,{}))
assert.equal(builds,2)
const filters = S.fromJsonString(S.Struct({enabled:S.Boolean}))
const events = S.Struct({id:S.optional(S.String),event:S.String,data:S.String})
const find = D.get('find','/find',{query:{filters:S.Tuple([filters,filters])},success:H.NoContent,error:H.Empty(404)})
const meter = D.get('meter','/meter/:id',{params:{id:S.Int},success:H.StreamSse({events,
  error:S.Struct({reason:S.String}).annotate({identifier:'BookError'}),contentType:['text/event-stream','text/x-meter']}),error:H.Empty(404)})
const catalog = HttpApi.make('catalog').add(HttpApiGroup.make('g').add(find,meter))
const shapes = OpenApi.fromApi(catalog)
const link = HttpApiClient.urlBuilder(catalog).g.find({query:{filters:[{enabled:true},{enabled:false}]}})
let reads = 0
const attempts = []
const server = Layer.succeed(Guard,{
  session: () => { attempts.push(1); return Effect.fail({code:1}) },
  tenant: (next,{credential}) => {
    attempts.push(2)
    if (Redacted.value(credential) !== 'allowed') return Effect.fail({code:2})
    return Effect.andThen(HttpApiBuilder.securitySetCookie(Security.apiKey({key:'sid',in:'cookie'}),'ok +',
      {domain:'example_dev.test',partitioned:true}),next)
  }
})
const provider = M.layerClientSecurity(Guard,'tenant',Effect.suspend(() => {
  const i = reads++
  return i === 3 ? Effect.fail(17) : Effect.succeed(Redacted.make(i === 1 ? 'denied' : 'allowed'))
}))
const handlers = HttpApiBuilder.group(api,'math',g => g.handle('sum',({payload}) => payload.x === 0
  ? Effect.fail(new HttpApiError.NotFound()) : Effect.succeed({n:payload.x+3})))
const expected = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* HttpApiTest.groups(api,['math'])
  const send = x => client.math.sum({payload:{x}})
  const [sum,response] = yield* client.math.sum({payload:{x:4},responseMode:'decoded-and-response'})
  const denied = yield* Effect.flip(send(4))
  const lost = yield* Effect.flip(send(0))
  const rejected = yield* Effect.flip(send(4))
  assert.equal(lost._tag,'NotFound')
  return [Cookies.toSetCookieHeaders(response.cookies)[0],'sum='+sum.n,'denial='+denied.code,'handler=404','rejected='+rejected]
}).pipe(Effect.provide([handlers.pipe(Layer.provide(server)),server,provider,HttpServer.layerServices]))))
assert.equal(reads,4)
assert.deepEqual(attempts,[1,2,1,2,1,2])
const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...libs,'libs/http_api/tests/openapi_security.derp','--filter','openapi_security_layers'],
  {encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))}).split('\n')
assert(lines.includes('PASS openapi_security_layers'))
const [projected,document] = lines.filter(x=>x.startsWith('{"openapi"')).map(x=>JSON.parse(x))
assert.deepEqual(projected.paths['/find'].get.parameters,shapes.paths['/find'].get.parameters)
assert.equal(lines.find(x=>x.startsWith('/find?')),link)
const content = d => d.paths['/meter/{id}'].get.responses['200'].content
assert.deepEqual(content(projected),content(shapes))
assert.deepEqual(projected.components.schemas,shapes.components.schemas)
assert.deepEqual(projected.components.securitySchemes.session,second.components.securitySchemes.session)
assert.deepEqual(document.components.securitySchemes,second.components.securitySchemes)
assert.deepEqual(document.paths['/sum'].post.security,second.paths['/sum'].post.security)
assert.deepEqual(document.info,second.info)
assert.deepEqual(lines.filter(x=>x.startsWith('�')),malformed)
assert.deepEqual(lines.filter(x=>/^(sid|sum|denial|handler|rejected)=/.test(x)),expected)
console.log('PASS OpenAPI copies, string query records, event schemas and registered security',expected)
