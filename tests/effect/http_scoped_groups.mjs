import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Schema:S, Stream, Context, Layer, ErrorReporter } = await import(req.resolve('effect'))
const { HttpServer, HttpClient, HttpClientRequest:R, HttpClientResponse:P, HttpServerRequest, HttpRouter } =
  await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint:Endpoint, HttpApiSchema:H, HttpApiClient, HttpApiClientError,
  HttpApiTest, HttpApiBuilder, HttpApiMiddleware:M } = await import(req.resolve('effect/http-api'))

const seed = Context.Reference('Seed', {defaultValue: () => 2})
const auth = M.Service()('Auth', {requiredForClient:true})
const lines = H.StreamNdjson({schema:S.Int})
const params = {id:S.Int}
const success = S.Struct({n:S.Int})
const batch = Endpoint.post('batch','/batch/:id',{params,payload:lines,success}).middleware(auth)
const feed = Endpoint.get('feed','/feed/:id',{params,success:H.WithHeaders(lines,{'x-feed':S.Int})})
const ack = name => Endpoint.get(name,'/'+name+'/:id',{params,success:H.Empty(204)})
const api = HttpApi.make('Example').add(
  HttpApiGroup.make('math').add(batch),
  HttpApiGroup.make('public',{topLevel:true}).add(feed,ack('ack')),
  HttpApiGroup.make('other').add(ack('missing')))
const releases = [0,0]
const serverAuth = Layer.succeed(auth,next => E.gen(function* () {
  assert.equal((yield* HttpServerRequest.HttpServerRequest).headers['x-token'],'key')
  return yield* next
}))
const clientAuth = M.layerClient(auth,E.acquireRelease(
  E.succeed(({request,next}) => next(R.setHeader(request,'x-token','key'))),
  () => E.sync(() => { releases[0]++ })))
const math = HttpApiBuilder.group(api,'math',handlers => E.gen(function* () {
  const offset = yield* E.acquireRelease(seed,() => E.sync(() => { releases[1]++ }))
  return handlers.handle('batch',({payload}) =>
    Stream.runFold(payload,() => offset,(n,item) => n + item).pipe(E.map(n => ({n}))))
})).pipe(Layer.provide([Layer.succeed(seed,4),serverAuth]))
const root = HttpApiBuilder.group(api,'public',handlers => handlers
  .handle('feed',({params}) => E.map(seed,n => H.withHeaders({headers:{'x-feed':params.id},body:Stream.make(n)})))
  .handle('ack',() => E.void))
const input = {params:{id:6}}
const actual = await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* HttpApiTest.groups(api,['math','public'])
  assert.deepEqual(Object.keys(client).sort(),['ack','feed','math','other'])
  const sum = yield* client.math.batch({...input,payload:Stream.make(3,4)})
  assert.equal(sum.n,11)
  const stream = yield* client.feed(input)
  const items = yield* Stream.runCollect(stream.body)
  assert.deepEqual(Array.from(items),[2])
  const exit = yield* E.exit(client.other.missing(input))
  assert.equal(exit.cause.reasons[0].defect.message,'Unhandled endpoint: missing')
  yield* client.ack(input)
  const httpClient = HttpClient.make(request => E.succeed(P.fromWeb(request,
    request.url.includes('/ack/') ? new Response(null,{status:204}) : Response.json(sum))))
  let maps = 0
  const mapped = yield* HttpApiClient.makeWith(api,{httpClient,baseUrl:'http://localhost',
    transformResponse:effect => E.map(effect,value => { maps++; return {n:value.n+3} })})
  const transformed = yield* mapped.math.batch({...input,payload:Stream.empty})
  const raw = yield* mapped.ack({...input,responseMode:'response-only'})
  const error = yield* E.flip(HttpApiClientError.wrap(Stream.runDrain(raw.stream)))
  assert.equal(maps,1)
  return `batch=${transformed.n} feed=${stream.headers['x-feed']}/${items[0]} ${error.kind}=${error.status}`
}).pipe(E.provide([math,root,serverAuth,clientAuth,HttpServer.layerServices]))))
assert.deepEqual(releases,[1,1])

const inner = M.Service()('Inner')
const outer = M.Service()('Outer')
const shift = M.Service()('Shift')
const check = Endpoint.post('check','/check',{payload:S.Struct({x:S.Int}),success,
  error:S.Struct({id:S.Int}).pipe(H.status(409))}).middleware(inner).middleware(shift).middleware(outer)
const checks = HttpApi.make('Checks').add(HttpApiGroup.make('math').add(check)).middleware(M.ProblemDetails)
const scopes = [], reports = []
const trace = tag => M.layerSchemaErrorTransform(tag,(error,{endpoint}) => E.gen(function* () {
  assert.equal(endpoint.identifier,'check')
  scopes.push(yield* seed)
  return yield* E.fail(error)
}))
const layers = [trace(inner),trace(outer),Layer.succeed(shift,next => E.provideService(next,seed,5)),
  Layer.succeed(seed,4),M.layerProblemDetails()]
const reporter = ErrorReporter.layer([ErrorReporter.make(({error}) => reports.push(error.id))])
const handlers = HttpApiBuilder.group(checks,'math',group => group.handle('check',() => E.fail({id:8})))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(checks).pipe(
  Layer.provide([handlers.pipe(Layer.provide(layers)),...layers,HttpServer.layerServices]),
  Layer.provideMerge(reporter)),{disableLogger:true})
try {
  for (const [body,status] of [['{}',400],['{"x":0}',409]]) {
    const reply = await app.handler(new Request('http://localhost/check',{
      method:'POST',headers:{'content-type':'application/json'},body}))
    assert.equal(reply.status,status)
    await reply.json()
  }
} finally { await app.dispose() }
assert.deepEqual(scopes,[5,4])
assert.deepEqual(reports,[8])
const expected = [`${actual} scopes=${scopes.join('')} report=${reports.join('')} missing ack`,`released=${releases.join('/')}`]
const guard = M.Service()('Guard',{requiredForClient:true})
const stream = H.WithHeaders(H.StreamSse({data:S.Int,error:S.Int}),{'x-feed':S.Int})
const items = HttpApi.make('Items').add(
  HttpApiGroup.make('inventory').add(Endpoint.get('read','/read/:id',{params,success}).middleware(guard)),
  HttpApiGroup.make('public',{topLevel:true}).add(Endpoint.get('changes','/changes/:id',{params,success:[success,stream]}).middleware(guard)))
const inventory = HttpApiBuilder.group(items,'inventory',group => group.handle('read',({params}) => E.succeed({n:params.id+9})))
const watch = HttpApiBuilder.group(items,'public',group => group.handle('changes',({params}) =>
  E.succeed(H.withHeaders({headers:{'x-feed':params.id},body:Stream.make(9)}))))
const serverGate = Layer.succeed(guard,next => E.gen(function* () {
  assert.equal((yield* HttpServerRequest.HttpServerRequest).headers.authorization,'Bearer selected')
  return yield* next
}))
const routes = HttpRouter.toWebHandler(HttpApiBuilder.layer(items).pipe(
  Layer.provide([inventory.pipe(Layer.provide(serverGate)),watch.pipe(Layer.provide(serverGate)),serverGate,HttpServer.layerServices])),{disableLogger:true})
let closed = 0, mappedReaders = 0
const gate = key => ({request,next}) => key === 7 ? next(R.bearerToken(request,'selected')) : E.fail(42)
const child = M.layerClient(guard,E.acquireRelease(E.succeed(gate(7)),() => E.sync(() => {closed++})))
const parent = M.layerClient(guard,gate(0))
const httpClient = HttpClient.make(request => E.promise(async () =>
  P.fromWeb(request,request.url.endsWith('/changes/3') ? new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('data: 9\n'))
      controller.enqueue(Buffer.from('\n'))
      controller.close()
    }
  }),{headers:{'content-type':'text/event-stream','x-feed':'3'}}) :
    await routes.handler(new Request(request.url,{headers:request.headers})))))
const baseUrl = 'http://localhost'
const query = {params:{id:2}}
try {
  const values = await E.runPromise(E.scoped(E.gen(function* () {
    const client = yield* HttpApiClient.makeWith(items,{httpClient,baseUrl,transformResponse:effect =>
      E.map(effect,value => { mappedReaders++; return value.n === undefined ? value : {n:value.n+3} })})
    assert.deepEqual(Object.keys(client).sort(),['changes','inventory'])
    const total = yield* client.inventory.read(query)
    const raw = yield* client.changes({...query,responseMode:'response-only'})
    assert.equal(raw.status,200)
    const [decoded,head] = yield* client.changes({...query,responseMode:'decoded-and-response'})
    assert.equal(decoded.headers['x-feed'],Number(head.headers['x-feed']))
    const limited = yield* client.changes({params:{id:3},sseOptions:{maxEventSize:1,dispatchEmptyNamedEvents:true}})
    const failure = yield* E.flip(Stream.runDrain(limited.body))
    assert.equal(failure.reason._tag,'EventTooLarge')
    assert.equal(failure.reason.maxEventSize,1)
    const feed = yield* client.changes(query)
    assert.equal(feed.headers['x-feed'],2)
    return [total.n,head.status,'limit',...Array.from(yield* Stream.runCollect(feed.body))]
  }).pipe(E.provide(child))))
  const denied = await E.runPromise(E.gen(function* () {
    const client = yield* HttpApiClient.make(items,{baseUrl})
    return yield* E.flip(client.inventory.read(query))
  }).pipe(E.provide(parent),E.provideService(HttpClient.HttpClient,httpClient)))
  expected.push(`planned=${values.join('/')} maps=${mappedReaders} rejected=${denied} released=${closed}`)
} finally { await routes.dispose() }

const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const output = execFileSync(process.env.DERP || 'bin/derp',[
  'miri','--test',...libs,'libs/http_api/tests/scoped_groups.derp','--filter','http_scoped_groups'
],{cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',maxBuffer:16777216,stdio:['ignore','pipe','inherit']})
assert.match(output,/^PASS http_scoped_groups$/m)
assert.deepEqual(output.trim().split('\n').slice(0,expected.length),expected)
console.log('PASS http_scoped_groups',expected)
