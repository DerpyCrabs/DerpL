import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer, Context } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer, HttpClientRequest, FetchHttpClient } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiClient, HttpApiGroup, HttpApiEndpoint, HttpApiMiddleware, HttpApiBuilder, OpenApi } =
  await import(req.resolve('effect/http-api'))

const u32 = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 4294967295 }))
const payload = Schema.Struct({ x: u32 }).annotate({ identifier: 'Add' })
const success = Schema.Struct({ n: u32 }).annotate({ identifier: 'CatalogSum' })
const error = Schema.Union([Schema.Literal('Zero'), Schema.Struct({ Limit: u32 })],
  { mode: 'oneOf' }).annotate({ identifier: 'Refusal' })
const post = (name, path) => HttpApiEndpoint.post(name, path, { payload, success, error })
const twice = HttpApiMiddleware.Service()('Double',{requiredForClient:true})
const plus = HttpApiMiddleware.Service()('Plus')
const offset = Context.Service('offset')
const amount = Context.Reference('amount', { defaultValue: () => 2 })
const items = HttpApiGroup.make('math').add(post('add', '/old'))
  .add(post('add', '/').prefix('/sum/').middleware(twice))
  .middleware(twice).annotateEndpoints(OpenApi.Deprecated, true)
  .annotateEndpoints(OpenApi.Override, { operationId: 'legacySum', 'x-legacy': true })
  .add(post('next', '/next').annotate(offset, 5)).prefix('/ops/')
const status = Schema.Struct({ok:Schema.Boolean}).annotate({identifier:'Status'})
const extra = HttpApi.make('Extra').add(items).annotate(offset, 7)
  .annotate(HttpApi.AdditionalSchemas,[Schema.String.annotate({identifier:'SourceOnly'})])
const api = HttpApi.make('All').annotate(offset, 3).add(HttpApiGroup.make('math'))
  .addHttpApi(extra).middleware(plus)
  .add(HttpApiGroup.make('public', { topLevel: true }).add(post('open', '/')))
  .prefix('/v1/').annotateMerge(OpenApi.annotations({ title: 'Arithmetic', version: '1', override: { 'x-domain': 'numbers' } }))
  .annotate(HttpApi.AdditionalSchemas,[status,Schema.Boolean.annotate({identifier:'Raw'}),Schema.String])
assert.equal(api.groups.math.key, 'effect/http-api/HttpApiGroup/math')
assert.deepEqual(Object.keys(api.groups.math.endpoints),['add','next'])
assert.throws(()=>OpenApi.fromApi(api.annotate(HttpApi.AdditionalSchemas,[status,status])),/Duplicate component/)
assert.throws(()=>OpenApi.fromApi(api.annotate(HttpApi.AdditionalSchemas,[Schema.Boolean.annotate({identifier:"Bad Name"})])),/Invalid component/)
const routes = []
const defaults = new Map()
HttpApi.reflect(api, {
  onGroup: ({ group }) => routes.push(group.identifier),
  onEndpoint: ({endpoint, middleware, mergedAnnotations}) => {
    routes.push([endpoint.identifier, endpoint.path, middleware.size])
    defaults.set(endpoint.identifier, Context.get(mergedAnnotations, offset))
  }
})
assert.deepEqual(routes, ['math', ['add','/v1/ops/sum',2], ['next','/v1/ops/next',1], 'public', ['open','/v1',0]])
assert.equal(api.prefix('/:unbound').groups.math.endpoints.add.path, '/:unbound/v1/ops/sum')
const expected = OpenApi.fromApi(api)
assert.equal(expected.paths['/v1/ops/sum'].post.operationId, 'legacySum')
assert.equal(expected.paths['/v1/ops/next'].post.operationId, 'math.next')
const provide = f => next => Effect.flatMap(amount, n => Effect.provideService(next, amount, f(n)))
const auth = Layer.merge(Layer.succeed(twice, provide(n => 2 * n)), Layer.succeed(plus, provide(n => n + 1)))
const run = name => ({payload}) => payload.x === 0 ? Effect.fail('Zero') :
  Effect.map(amount, n => ({n: payload.x + n + defaults.get(name)}))
const math = HttpApiBuilder.group(api, 'math', handlers => handlers.handle('add', run('add')).handle('next', run('next')))
const root = HttpApiBuilder.group(api, 'public', handlers => handlers.handle('open', run('open')))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provide([math.pipe(Layer.provide(auth)), root, auth, HttpServer.layerServices])), {disableLogger: true})
const values = []
const trace = []
const name = Context.Service('layer-name')
const plusClient = HttpApiMiddleware.layerClient(plus,({request,next})=>Effect.gen(function*(){
  trace.push('plus:enter')
  const label=yield* name
  return yield* next(HttpClientRequest.setHeader(request,'x-layer',label))
}).pipe(Effect.ensuring(Effect.sync(()=>trace.push('plus:leave')))))
const doubleClient = HttpApiMiddleware.layerClient(twice,({request,next,endpoint,group})=>Effect.gen(function*(){
  assert.deepEqual([endpoint.identifier,group.identifier,request.headers['x-layer']],['add','math','included'])
  if (JSON.parse(new TextDecoder().decode(request.body.body)).x===13) return yield* Effect.fail(13)
  trace.push('double:enter')
  const reply=yield* next(request)
  if (reply.status===200) trace.push('double:success')
  return reply
}))
try {
  for (const path of ['/v1/ops/sum','/v1/ops/next','/v1','/v1']) {
    const reply = await app.handler(new Request('http://127.0.0.1' + path, { method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify({x: values.length === 3 ? 0 : 7}) }))
    values.push(await reply.json())
  }
  await Effect.runPromise(Effect.gen(function*(){
    const client=yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
    const call=x=>client.math.add({payload:{x}})
    assert.deepEqual(yield* call(7),{n:20})
    assert.equal(yield* Effect.flip(call(13)),13)
    assert.equal(yield* Effect.flip(call(0)),'Zero')
  }).pipe(Effect.provide([plusClient,doubleClient,FetchHttpClient.layer]),
    Effect.provideService(name,'included'),
    Effect.provideService(FetchHttpClient.Fetch,(url,init)=>app.handler(new Request(url,init)))))
} finally { await app.dispose() }
assert.deepEqual(values, [{n:20},{n:15},{n:12},'Zero'])
console.log('Effect HTTP', values)
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'http_api_registry'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
assert.match(stdout, /^PASS http_api_registry$/m)
assert.deepEqual(stdout.split('\n').filter(row=>/^(plus|double):/.test(row)),trace)
const spec = stdout.split('\n').find(line => line.startsWith('{"openapi"'))
assert.deepEqual(JSON.parse(spec), expected)
console.log('HTTP group composition, middleware order and complete OpenAPI document matched')
