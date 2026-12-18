import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiSchema: H, OpenApi,
  HttpApiClient, HttpApiBuilder, HttpApiClientError, HttpApiError, HttpApiMiddleware } = await import(req.resolve('effect/http-api'))
const { FetchHttpClient, HttpServer, HttpRouter, HttpServerRequest, HttpClient, HttpClientRequest } = await import(req.resolve('effect/http'))
const { Schema: S, Effect: E, Layer, Stream, Context } = await import(req.resolve('effect'))
const uint = S.Number.check(S.isInt(), S.isBetween({ minimum: 0, maximum: 4294967295 }))
const contentType = ['application/x-ndjson','application/lines']
const lines = H.StreamNdjson({ schema: uint, contentType, maxBytes: 16 })
const total = S.Struct({ total: uint }).annotate({ identifier: 'Total' })
const duplicate = S.Struct({ key: uint }).annotate({ identifier: 'Duplicate' }).pipe(H.status(409))
const headers = { 'x-feed': S.Int }
const batch = Endpoint.post('batch','/batch/:id',{
  params: { id: S.Int }, payload: [S.Struct({ value: uint }),lines],
  success: [total,H.WithHeaders(lines,headers)],
  error: [duplicate,S.String.pipe(H.asText(),H.status(409)),HttpApiError.ConflictNoContent]
})
const seed = Context.Service('Seed')
const principal = Context.Service('Principal')
const authorize = HttpApiMiddleware.Service()('Authorize',{error: HttpApiError.ForbiddenNoContent})
const inspectPayload = HttpApiMiddleware.Service()('InspectPayload')
const increment = HttpApiMiddleware.Service()('Increment')
const api = HttpApi.make('Test').add(HttpApiGroup.make('api').add(batch.middleware(authorize))
  .middleware(inspectPayload).middleware(increment))
const validations = []
const layers = Layer.mergeAll(
  Layer.succeed(increment,next => E.provideService(next,seed,1)),
  HttpApiMiddleware.layerSchemaErrorTransform(inspectPayload,(error,{endpoint}) => E.gen(function*() {
    validations.push([endpoint.identifier,error.kind,yield* seed])
    return yield* E.fail(error)
  })),
  Layer.succeed(authorize,next => E.gen(function*() {
    if ((yield* HttpServerRequest.HttpServerRequest).headers['x-deny']) return yield* E.fail(new HttpApiError.Forbidden())
    return yield* E.provideService(next,principal,{step: yield* seed})
  }))
)
const collision = H.StreamNdjson({ schema: uint, contentType: ['application/lines','Application/JSON; charset=utf-8'] })
for (const options of [
  { payload: [total,collision] }, { success: [collision,total] }, { success: [H.Empty(200),lines] },
  { success: [H.WithHeaders(total,headers),H.WithHeaders(lines,headers)] },
  { error: [duplicate,H.WithHeaders(duplicate,headers)] },
  { payload: [total,S.String.pipe(H.asText({contentType:'Application/JSON; charset=utf-8'}))] }
]) assert.throws(() => Endpoint.post('bad','/bad',options),/Cannot combine|Multiple payload|multiple responses/)
assert.deepEqual(Endpoint.getSuccessSchemas(batch).map(H.getStatusSuccessSchema),[200,200])
assert.deepEqual(Endpoint.getErrorSchemas(batch).map(H.getStatusErrorSchema),[409,409,409])
assert.equal(Endpoint.getPayloadSchemas(batch).length,3)

const handlers = HttpApiBuilder.group(api,'api',group => group.handle('batch',({params:{id},payload}) =>
  E.gen(function*() {
    const user = yield* principal
    const n = Stream.isStream(payload) ? yield* Stream.runFold(payload,() => 0,(a,b) => a+b) : payload.value
    if (id === 5) return yield* E.fail({key:n})
    if (id === 6) return yield* E.fail('duplicate')
    if (id === 7) return yield* E.fail(new HttpApiError.Conflict())
    return id % 2 ? {total:n} : H.withHeaders({headers:{'x-feed':id},body:Stream.make(n,n+user.step)})
  })))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provide([handlers.pipe(Layer.provide(layers)),layers,HttpServer.layerServices])),{disableLogger:true})
const peer = async baseUrl => {
  const calls = []
  const registry = HttpApiMiddleware.layerClient(authorize, ({group,endpoint,request,next}) => {
    assert.equal(group.identifier,'api')
    assert.equal(endpoint.identifier,'batch')
    calls.push(request.body._tag)
    if (calls.length === 1) return E.fail(41)
    const header = calls.length === 9 ? 'x-deny' : 'x-registry'
    return next(HttpClientRequest.setHeader(request,header,endpoint.identifier))
  })
  await E.runPromise(E.scoped(E.gen(function*() {
    const httpClient = yield* HttpClient.HttpClient
    const client = yield* HttpApiClient.group(api,{group:'api',baseUrl,httpClient})
    const standalone = yield* HttpApiClient.fromGroup(api.groups.api,{baseUrl})
    let pulls = 0
    const rejected = yield* E.flip(client.batch({params:{id:1},
      payload:Stream.make(1).pipe(Stream.tap(() => E.sync(() => { pulls++ })))}))
    assert.equal(rejected,41)
    assert.equal(pulls,0)
    for (let id=1; id<=7; id++) {
      const payload = [3,4,6].includes(id) ? Stream.make(3,4) : {value:7}
      const call = (id % 2 ? client : standalone).batch({params:{id},payload})
      if (id >= 5) {
        const error = yield* E.flip(call)
        if (id === 7) assert.ok(error instanceof HttpApiError.Conflict)
        else assert.deepEqual(error,id === 5 ? {key:7} : 'duplicate')
      } else {
        const result = yield* call
        if (id % 2) assert.deepEqual(result,{total:7})
        else {
          assert.deepEqual(result.headers,{'x-feed':id})
          assert.deepEqual(Array.from(yield* Stream.runCollect(result.body)),[7,8])
        }
      }
    }
    const forbidden = yield* E.flip(client.batch({params:{id:1},payload:Stream.empty}))
    assert.ok(forbidden instanceof HttpApiError.Forbidden)
  })).pipe(E.provide([FetchHttpClient.layer,registry])))
  assert.deepEqual(calls,['Stream','Uint8Array','Uint8Array','Stream','Stream','Uint8Array','Stream','Uint8Array','Stream'])
  const denied = await fetch(baseUrl+'/batch/1',{method:'POST',
    headers:{'content-type':'application/lines','x-deny':'yes'},body:'bad\n'})
  assert.equal(denied.status,403)
  assert.equal(denied.headers.get('x-validation'),null)
  assert.equal(await denied.text(),'')
  for (const [type,body,code] of [
    ['Application/Lines; charset=UTF-8','3\n4\n',200],['application/xml','test',415],
    ['application/json','{}',400],['application/json','{',400],
    ['application/lines','3\n-1\n',400],['application/lines','3\n{\n',400],['application/lines','1\n'.repeat(9),413]
  ]) {
    const options = {method:'POST',headers:{'content-type':type},body}
    const reference = await app.handler(new Request(base+'/batch/1',options))
    assert.equal(reference.status,code)
    await reference.arrayBuffer()
    assert.deepEqual(validations.splice(0),code === 400 ? [['batch','Payload',1]] : [])
    const result = await fetch(baseUrl+'/batch/1',options)
    assert.equal(result.status,code)
    if (code === 400) assert.equal(result.headers.get("x-validation"),"batch")
    else assert.equal(result.headers.get('x-validation'),null)
    if (code===200) assert.deepEqual(await result.json(),{total:7})
    else await result.arrayBuffer()
  }
}

const invalid = [[409,'application/json','{}'],[409,'text/html','bad'],[200,'text/html','{}']]
const seen = []
const server = createServer(async (request,response) => {
  try {
    if (request.url === '/peer') {
      let url = ''
      for await (const chunk of request) url += chunk
      assert.match(url,/^http:\/\/127\.0\.0\.1:[0-9]+$/)
      await peer(url)
      seen.push('peer')
      response.end('ok')
      return
    }
    if (request.headers['x-deny']) assert.equal(request.headers['x-deny'],'batch')
    else assert.equal(request.headers['x-registry'],'batch')
    const id = Number(request.url.split('/').pop())
    if (id >= 8) {
      for await (const chunk of request) {}
      const [status,type,body] = invalid[id-8]
      response.writeHead(status,{'content-type':type}).end(body)
      return
    }
    const headers = {...request.headers}
    if (id === 4) headers['content-type'] = 'Application/Lines; charset=utf-8'
    const result = await app.handler(new Request(base+request.url,{
      method:'POST',headers,body:Readable.toWeb(request),duplex:'half'
    }))
    seen.push([id,result.status])
    const out = Object.fromEntries(result.headers)
    if (id === 4) out['content-type'] = 'Application/Lines; charset=utf-8'
    if (id === 6) out['content-type'] = 'Text/Plain; charset=utf-8'
    response.writeHead(result.status,out)
    if (result.body) for await (const chunk of result.body) response.write(chunk)
    response.end()
  } catch (error) {
    console.error(error)
    response.destroy()
  }
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const base = 'http://127.0.0.1:'+server.address().port
try {
  const denial = await app.handler(new Request(base+'/batch/1',{method:'POST',
    headers:{'content-type':'application/lines','x-deny':'yes'},body:'bad\n'}))
  assert.equal(denial.status,403)
  assert.equal(await denial.text(),'')
  for (const [status,type,body] of invalid) {
    const failure = await E.runPromise(E.gen(function*() {
      const client = yield* HttpApiClient.make(api,{baseUrl:base})
      return yield* E.flip(HttpApiClientError.wrap(client.api.batch({params:{id:1},payload:{value:7}})))
    }).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,async () =>
      new Response(body,{status,headers:{'content-type':type}}))))
    assert.equal(failure.kind,status===409?'StatusCodeError':'DecodeError')
    assert.equal(failure.status,status)
  }
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp',[...args,'--filter','http_mixed_wire'],{
    env:{...process.env,DERP_MIXED:base}
  })
  let raw = ''
  child.stdout.on('data',data => { raw += data })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child,'close')
  if (code !== 0) console.error(raw)
  assert.equal(code,0,JSON.stringify(seen))
  assert.match(raw,/^PASS http_mixed_wire$/m)
  assert.deepEqual(seen,[[1,200],[2,200],[3,200],[4,200],[5,409],[6,409],[7,409],[1,403],'peer'])
  const doc = JSON.parse(raw.split('\n').find(line => line.startsWith('{"openapi"')))
  const operation = doc => doc.paths['/batch/{id}'].post
  const reference = OpenApi.fromApi(api)
  assert.deepEqual(operation(doc),operation(reference))
  assert.deepEqual(doc.components.schemas,reference.components.schemas)
  console.log('PASS mixed HTTP payloads and successes, aliases, headers, negotiated errors and OpenAPI')
} finally {
  server.close()
  await app.dispose()
}
