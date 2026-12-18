import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Context, Effect: E, Layer, Schema: S, Stream } = await import(req.resolve('effect'))
const { HttpClientRequest: R, HttpServerRequest, HttpServer } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiBuilder, HttpApiTest, HttpApiSchema,
  HttpApiMiddleware: M } = await import(req.resolve('effect/http-api'))

const auth = M.Service()('Auth',{requiredForClient:true})
const quota = M.Service()('Quota',{requiredForClient:true})
const window = M.Service()('Window',{requiredForClient:true})
const mode = Context.Service('Mode')
const tenant = Context.Service('Tenant')
const secret = Context.Service('Secret')
const options = {params:{id:S.Int},success:S.Struct({value:S.Int}),error:HttpApiSchema.Empty(404)}
const api = HttpApi.make('Catalog').add(HttpApiGroup.make('items').add(
  HttpApiEndpoint.get('read','/read/:id',options),
  HttpApiEndpoint.post('batch','/batch/:id',{...options,payload:HttpApiSchema.StreamNdjson({schema:S.Int})})
).middleware(auth).middleware(quota).middleware(window))

let outer = 0, inner = 0, sent = 0, pulls = 0, released = 0
const server = Layer.mergeAll(
  Layer.succeed(window,next => next),
  Layer.succeed(auth,next => E.gen(function* () {
    assert.equal((yield* HttpServerRequest.HttpServerRequest).headers.authorization,'Bearer abc')
    sent++
    return yield* next
  })),
  Layer.succeed(quota,next => E.gen(function* () {
    assert.equal((yield* HttpServerRequest.HttpServerRequest).headers['x-budget'],'ok')
    return yield* next
  })))
const routes = HttpApiBuilder.group(api,'items',handlers => handlers
  .handle('read',({params}) => E.succeed({value:10+params.id}))
  .handle('batch',({params,payload}) => Stream.runFold(payload,() => 10+params.id,(a,b) => a+b).pipe(
    E.map(value => ({value})))))
const acquire = make => E.acquireRelease(E.gen(make),() => E.sync(() => { released++ }))
const key = M.layerClient(auth,acquire(function* () {
  const token = yield* secret
  return ({request,next,group}) => E.gen(function* () {
    inner++
    assert.equal(group.identifier,'items')
    assert.equal(request.headers['x-budget'],'ok')
    if ((yield* mode) === 1) return yield* E.fail({denied:yield* tenant})
    return yield* next(R.bearerToken(request,token))
  })
})).pipe(Layer.provide([Layer.succeed(secret,'abc'),Layer.succeed(mode,1),Layer.succeed(tenant,17)]))
const budget = M.layerClient(quota,acquire(function* () {
  const retries = yield* secret
  return ({request,next}) => E.gen(function* () {
    outer++
    if ((yield* mode) === 2) return yield* E.fail({limited:retries})
    return yield* next(R.setHeader(request,'x-budget','ok'))
  })
})).pipe(Layer.provide(Layer.succeed(secret,41)))
const hours = M.layerClient(window,acquire(function* () {
  const start = yield* secret
  return ({request,next}) => E.gen(function* () {
    if ((yield* mode) === 3) return yield* E.fail({closed:start})
    return yield* next(request)
  })
})).pipe(Layer.provide(Layer.succeed(secret,9)))
const trace = []
await E.runPromise(E.scoped(E.gen(function* () {
  const {items} = yield* HttpApiTest.groups(api,['items'])
  for (const upload of [false,true]) {
    for (const value of [1,2,3,0]) {
      const params = {id:3}
      const payload = Stream.make(4,5).pipe(Stream.tap(() => E.sync(() => { pulls++ })))
      const call = upload ? items.batch({params,payload}) : items.read({params})
      const reply = yield* E.provideService(value ? E.flip(call) : call,mode,value)
      if (value === 1) trace.push('denied',reply.denied)
      else if (value === 2) trace.push('limited',reply.limited)
      else if (value === 3) trace.push('closed',reply.closed)
      else trace.push('ok',reply.value)
    }
  }
  assert.equal(released,0)
  const open = M.layerClient(window,E.acquireRelease(E.succeed(({request,next}) => next(request)),
    () => E.sync(() => { released++ })))
  const result = yield* E.gen(function* () {
    const child = yield* HttpApiTest.groups(api,['items'])
    return yield* E.provideService(child.items.read({params:{id:3}}),mode,3)
  }).pipe(E.provide(open))
  trace.push('ok',result.value)
  assert.equal(released,1)
}).pipe(E.provide([routes.pipe(Layer.provide(server)),server,key,budget,hours,HttpServer.layerServices]))))
assert.deepEqual([outer,inner,sent,pulls,released],[7,5,3,2,4])
trace.push(outer,inner,sent,pulls,released)
const expected = '/' + trace.join('/')
const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const log = execFileSync(process.env.DERP || 'bin/derp',[
  'miri','--test',...libs,'libs/http_api/tests/client_layers.derp','--filter','http_client_layers'
],{cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',stdio:['ignore','pipe','inherit']})
assert.match(log,/^PASS http_client_layers$/m)
assert.equal(log.split('\n').find(line => line.startsWith('/')),expected)
console.log('PASS http_client_layers',expected)
