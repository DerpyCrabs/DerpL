import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Schema, Layer, Exit } = await import(req.resolve('effect'))
const { HttpApi, HttpApiGroup, HttpApiBuilder, HttpApiSchema, HttpApiClient, HttpApiEndpoint } =
  await import(req.resolve('effect/http-api'))
const { HttpRouter, FetchHttpClient, HttpServer, HttpServerResponse } = await import(req.resolve('effect/http'))
const success = HttpApiSchema.WithHeaders(Schema.Struct({accepted:Schema.Boolean}),{'x-version':Schema.String})
  .pipe(HttpApiSchema.status(201))
const route = HttpApiEndpoint.post('store','/store/:id',{
  params:{id:Schema.Int}, query:{rev:Schema.Int}, headers:{'x-mode':Schema.Int},
  payload:Schema.Struct({count:Schema.Int}),success,error:HttpApiSchema.Empty(404)
})
const api = HttpApi.make('Api').add(HttpApiGroup.make('records').add(route))
const seen = []
const handlers = HttpApiBuilder.group(api,'records',group=>group.handleRaw('store', args => Effect.gen(function* () {
  assert(!('payload' in args))
  assert.equal(args.query.rev,9)
  assert.equal(args.headers['x-mode'],7)
  const data = yield* args.request.text
  seen.push([args.params.id,data])
  if (args.params.id === 1) return HttpApiSchema.withHeaders({ body:{accepted:data==='{"count":8}'},headers:{'x-version':'v2'} })
  if (args.params.id === 2) return HttpServerResponse.text(data,{status:418})
  return yield* Effect.fail(undefined)
})))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
const baseUrl = 'http://localhost'
try {
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* HttpApiClient.make(api,{baseUrl})
    const call = (id,responseMode) => client.records.store({
      params:{id},query:{rev:9},headers:{'x-mode':7},payload:{count:8},responseMode
    })
    const [value,response] = yield* call(1,'decoded-and-response')
    assert.equal(response.status,201)
    assert.equal(value.headers['x-version'],'v2')
    assert.equal(value.body.accepted,true)
    assert.equal(yield* response.text,'{"accepted":true}')
    const raw = yield* call(2,'response-only')
    assert.equal(raw.status,418)
    assert.equal(yield* raw.text,'{"count":8}')
    for (const id of [2,3]) assert(Exit.isFailure(yield* Effect.exit(call(id,'decoded-and-response'))))
  }).pipe(Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch,(url,init)=>app.handler(new Request(url,init)))))
  for (const [part,status] of [['2?rev=9',418],['2?rev=bad',400],['bad?rev=9',400]]) {
    const res = await app.handler(new Request(baseUrl+'/store/'+part,{method:'POST',
      headers:{'content-type':'application/binary','x-mode':'7'},body:'!raw'}))
    assert.equal(res.status,status)
    if (status===418) assert.equal(await res.text(),'!raw')
  }
  assert.deepEqual(seen,[[1,'{"count":8}'],[2,'{"count":8}'],[2,'{"count":8}'],[3,'{"count":8}'],[2,'!raw']])
} finally { await app.dispose() }
const stdout = execFileSync(process.env.DERP || 'bin/derp', [
  ...(process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']),
  '--filter', 'http_raw_contract'
], {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(stdout,/^PASS http_raw_contract$/m)
const fields = [route.params, route.query, route.headers, ...route.payload.get('application/json').schemas]
  .flatMap(schema => schema.ast.propertySignatures.map(field => field.name))
assert.deepEqual(stdout.trim().split('\n').slice(0, 4).map(key => key.toLowerCase()), fields)
console.log('PASS raw handlers, schema projection, live response and decoded response with headers and body')
