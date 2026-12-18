import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Schema:S, Stream, Context, Layer } = await import(req.resolve('effect'))
const { HttpServer, HttpClient, HttpClientResponse, HttpRouter } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint:Endpoint, HttpApiSchema:H, HttpApiClient, HttpApiBuilder } =
  await import(req.resolve('effect/http-api'))

const seed = Context.Service('Seed')
const params = {id:S.Int}
const sum = S.Struct({n:S.Int})
const events = H.WithHeaders(H.StreamSse({data:S.Int,error:S.Int}),{'x-feed':S.Int})
const changes = Endpoint.get('changes','/changes/:id',{params,success:[sum,events]})
const raw = Endpoint.get('raw','/raw/:id',{params,success:sum})
const api = HttpApi.make('Solo').add(HttpApiGroup.make('items').add(changes,raw,Endpoint.get('pending','/pending/:id',{params})))
const handlers = await E.runPromise(E.gen(function* () {
  const changes = yield* HttpApiBuilder.endpoint(api,'items','changes',({params:{id}}) =>
    E.map(seed,n => id === 1 ? {n} : H.withHeaders({headers:{'x-feed':id},body:Stream.make(n)})))
  const raw = yield* HttpApiBuilder.endpoint(api,'items','raw',({params:{id}}) => E.map(seed,n => ({n:n+id})))
  return [changes,raw]
}).pipe(E.provideService(seed,9)))
const app = HttpRouter.toWebHandler(Layer.merge(HttpRouter.add('GET','/changes/:id',handlers[0]),
  HttpRouter.add('GET','/raw/:id',handlers[1])).pipe(Layer.provide(HttpServer.layerServices)),{disableLogger:true})
const expected = []
try {
  const httpClient = HttpClient.make(request => E.promise(async () =>
    HttpClientResponse.fromWeb(request,await app.handler(new Request(request.url)))))
  await E.runPromise(E.scoped(E.gen(function* () {
    const client = yield* HttpApiClient.makeWith(api,{baseUrl:'http://localhost',httpClient})
    for (const id of [1,2,3]) {
      const result = yield* client.items.changes({params:{id}})
      if (id === 1) expected.push('sum='+result.n)
      else {
        const items = Array.from(yield* Stream.runCollect(result.body))
        assert.deepEqual(items,[9])
        expected.push('feed='+result.headers['x-feed']+'/'+items[0])
      }
    }
    expected.push('raw='+(yield* client.items.raw({params:{id:2}})).n)
  })))
} finally { await app.dispose() }
const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const output = execFileSync(process.env.DERP || 'bin/derp',[
  'miri','--test',...libs,'libs/http_api/tests/scoped_groups.derp','--filter','http_standalone_handler'
],{cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',stdio:['ignore','pipe','inherit']})
assert.match(output,/^PASS http_standalone_handler$/m)
assert.deepEqual(output.trim().split('\n').slice(0,expected.length),expected)
console.log('PASS http_standalone_handler',expected)
