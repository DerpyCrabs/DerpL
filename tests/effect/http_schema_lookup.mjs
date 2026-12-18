import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req(resolve(modules,'effect/package.json')).version, '4.2.1')
const { Effect, Layer, Context, Schema: S } = await import(req.resolve('effect'))
const { HttpServer, HttpClientRequest, HttpServerRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup: G, HttpApiEndpoint: E, HttpApiSchema: H, HttpApiMiddleware: M,
  HttpApiTest, HttpApiBuilder, HttpApiError, OpenApi } = await import(req.resolve('effect/http-api'))

const count = S.Struct({ count: S.Int })
const change = S.Struct({ change: S.Int })
const receipt = S.Struct({ created: S.Int }).pipe(H.status(201))
const conflict = S.Struct({ conflict: S.Int }).pipe(H.status(409))
const limit = S.Struct({ limit: S.Int }).pipe(H.status(409))
const access = M.Service()('Access', { requiredForClient: true,
  error: [conflict,limit,limit,HttpApiError.ForbiddenNoContent] })
const seed = Context.Service('Seed')
const version = Context.Service('Version')
const read = name => E.get(name,'/',{ query: { count: S.Int }, success: count, error: conflict })
const upload = H.StreamNdjson({ schema: S.Int, contentType: ['application/x-ndjson','application/lines'] })
const output = H.StreamNdjson({ schema: S.Int })
const write = E.post('write','/write',{
  payload: [count,upload,S.String.pipe(H.asText()),change],
  success: [receipt,receipt,H.WithHeaders(output,{'x-page': S.Int}),count],
  error: conflict
})
const stock = G.make('stock').add(read('read')).prefix('/stock/')
const api = HttpApi.make('Warehouse').add(stock).middleware(access).prefix('/v2/')
  .add(G.make('public',{topLevel:true}).add(read('ping'))).annotate(version,4)
  .add(stock.middleware(access).prefix('/v2/').add(write.prefix('/v2/stock/')))
assert.deepEqual(E.getSuccessSchemas(E.get('empty','/empty')).map(s => H.getStatusSuccessSchema(s)),[204])
assert.equal(access.error.size,3)
const schemas = []
const selected = api.groups.stock.endpoints.write
for (const { encoding, schemas: choices } of selected.payload.values()) schemas.push(encoding.contentType,choices.length)
for (const item of E.getSuccessSchemas(selected)) {
  const body = H.isWithHeaders(item) ? item.schema : H.getWithHeadersAnnotation(item.ast)?.body ?? item
  schemas.push(H.getStatusSuccessSchema(item),body.contentType ?? H.getResponseEncodingSchema(item).contentType)
}
for (const item of E.getErrorSchemas(selected)) schemas.push(H.getStatusErrorSchema(item),H.getResponseEncodingSchema(item).contentType)
const groups = []
HttpApi.reflect(api,{
  onGroup() {},
  onEndpoint({group,endpoint,middleware,mergedAnnotations,successes}) {
    assert.equal(Context.get(mergedAnnotations,version),4)
    if (endpoint === selected) assert.deepEqual([...successes.keys()],[201,200])
    groups.push(group.identifier,endpoint.identifier,endpoint.path,group.topLevel,middleware.size,
      ...E.getErrorSchemas(endpoint).map(s => H.getStatusErrorSchema(s)))
  }
})
const server = Layer.succeed(access, next => Effect.flatMap(HttpServerRequest.HttpServerRequest,request => request.headers['x-limit']
  ? Effect.fail({ limit: 17 }) : Effect.provideService(next,seed,6)))
const handlers = HttpApiBuilder.group(api,'stock',h => h
  .handle('read',({query}) => query.count === 0 ? Effect.fail({ conflict: 13 })
    : Effect.map(seed, user => ({ count: user + query.count })))
  .handle('write',() => Effect.succeed({ count: 6 })))
const calls = []
for (const deny of [false,true]) {
  const clientLayer = M.layerClient(access,({request,next}) => next(deny ? HttpClientRequest.setHeader(request,'x-limit','yes') : request))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const client = yield* HttpApiTest.groups(api,['stock'])
    for (const n of [1,0]) {
      const call = client.stock.read({ query: { count: n } })
      const value = yield* (deny || !n ? Effect.flip(call) : call)
      calls.push(value.count ?? value.conflict ?? value.limit)
    }
  }).pipe(Effect.provide([handlers.pipe(Layer.provide(server)),server,clientLayer,HttpServer.layerServices]))))
}
assert.deepEqual(calls,[7,13,17,17])
const reference = OpenApi.fromApi(api)
const includes = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const {status,stdout,stderr} = spawnSync(process.env.DERP || 'bin/derp',
  ['miri','--test',...includes,'libs/http_api/tests/schema_lookup.derp','--filter','http_schema_lookup'],{encoding:'utf8'})
if (status !== 0) {
  console.error(stderr,stdout)
  process.exit(1)
}
assert.match(stdout,/PASS http_schema_lookup/)
const [document,actual] = stdout.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))
assert.deepEqual(actual,{schemas:[schemas,schemas,schemas],groups,calls})
assert.deepEqual(Object.keys(document.paths),Object.keys(reference.paths))
const operation = spec => spec.paths[selected.path].post
const media = spec => [operation(spec).requestBody,...Object.values(operation(spec).responses)].map(x => Object.keys(x.content ?? {}))
assert.deepEqual(media(document),media(reference))
console.log('PASS HTTP schema lookup, reflection, operation ordering, client layers and typed errors',actual.groups,actual.calls)
