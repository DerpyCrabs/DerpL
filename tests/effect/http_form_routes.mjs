import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { Readable } from 'node:stream'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiSchema: H, OpenApi,
  HttpApiClient, HttpApiBuilder } = await import(req.resolve('effect/http-api'))
const { FetchHttpClient, HttpServer, HttpRouter, Multipart } = await import(req.resolve('effect/http'))
const { Schema: S, Effect: E, Layer, Stream } = await import(req.resolve('effect'))
const uint = S.Number.check(S.isInt(), S.isBetween({ minimum: 0, maximum: 4294967295 }))
const limits = { maxParts: 2, maxFieldSize: 12 }
const form = S.Struct({title:S.String,asset:Multipart.SingleFileSchema}).pipe(H.asMultipartStream(limits))
const options = { params:{id:S.Int},success:S.Struct({total:uint}).annotate({identifier:'Summary'}),error:H.Empty(404) }
const attach = Endpoint.post('attach','/attach/:id',{...options,payload:form})
const save = Endpoint.post('save','/save/:id',{...options,payload:[S.Struct({value:uint}),form]})
assert.equal(save.payload.get('multipart/form-data').encoding.mode,'stream')
assert.deepEqual(save.payload.get('multipart/form-data').encoding.limits,limits)
const api = HttpApi.make('Files').add(HttpApiGroup.make('files').add(attach,save).prefix('/v1'))
const handler = ({params,payload}) => E.gen(function*() {
  if (!Stream.isStream(payload)) return {total:params.id+payload.value}
  const parts = []
  yield* Stream.runForEach(payload,part => E.gen(function*() {
    if (Multipart.isField(part)) parts.push([part.key,part.value])
    else {
      const bytes = yield* Stream.runCollect(part.content)
      parts.push([part.key,part.name,part.contentType,Array.from(bytes).flatMap(chunk => [...chunk])])
    }
  }))
  if (parts[0]?.[1] !== 'Book') return yield* E.fail(undefined)
  assert.deepEqual(parts,[['title','Book'],['asset','cover.bin','application/octet-stream',[0,255,1]]])
  return {total:params.id+parts[1][3].reduce((a,b) => a+b)}
})
const handlers = HttpApiBuilder.group(api,'files',group => group.handle('attach',handler).handle('save',handler))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api,{openapiPath:'/spec.json'}).pipe(
  Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
const reference = OpenApi.fromApi(api)

const duplicate = HttpApi.make('Files').add(HttpApiGroup.make('files').add(attach,
  Endpoint.post('save','/attach/:id',{...options,payload:[S.Struct({value:uint}),form]})).prefix('/v1'))
const duplicateHandlers = HttpApiBuilder.group(duplicate,'files',group => group.handle('attach',handler).handle('save',handler))
await assert.rejects(E.runPromise(E.scoped(HttpRouter.toHttpEffect(HttpApiBuilder.layer(duplicate).pipe(
  Layer.provide([duplicateHandlers,HttpServer.layerServices]))))),/same method and path/)

function body(title = 'Book') {
  const data = new FormData()
  data.append('title',title)
  data.append('asset',new Blob([Uint8Array.of(0,255,1)],{type:'application/octet-stream'}),'cover.bin')
  return data
}

async function probe(base,submit) {
  for (let n=0;n<2;n++) {
    const reply = await submit(new Request(base+'/spec.json'))
    assert.equal(reply.status,200)
    assert.match(reply.headers.get('content-type'),/^application\/json/)
    assert.deepEqual(await reply.json(),reference)
  }
  for (const [path,content,status] of [['/v1/attach/3','{}',415],['/v1/save/3',body('other'),404],
    ['/v1/save/bad',body(),400]]) {
    const response = await submit(new Request(base+path,{method:'POST',body:content}))
    assert.equal(response.status,status,path)
    await response.arrayBuffer()
  }
}

async function peer(baseUrl) {
  await probe(baseUrl,request => fetch(request))
  await E.runPromise(E.scoped(E.gen(function*() {
    const client = yield* HttpApiClient.fromGroup(api.groups.files,{baseUrl})
    const params = {id:3}
    assert.deepEqual(yield* client.attach({params,payload:body()}),{total:259})
    assert.deepEqual(yield* client.save({params,payload:body()}),{total:259})
    assert.deepEqual(yield* client.save({params,payload:{value:9}}),{total:12})
  })).pipe(E.provide(FetchHttpClient.layer)))
  const over = await fetch(baseUrl+'/v1/attach/3',{method:'POST',body:body('a'.repeat(13))})
  assert.equal(over.status,413)
  await over.arrayBuffer()
}

const received = []
const server = createServer(async (request,response) => {
  try {
    if (request.url === '/peer') {
      let url = ''
      for await (const chunk of request) url += chunk
      assert.match(url,/^http:\/\/127\.0\.0\.1:[0-9]+$/)
      await peer(url)
      received.push('peer')
      response.end('ok')
      return
    }
    const result = await app.handler(new Request(base+request.url,{
      method:'POST',headers:request.headers,body:Readable.toWeb(request),duplex:'half'
    }))
    const text = await result.text()
    assert.equal(result.status,200,text)
    received.push([request.url,JSON.parse(text).total])
    response.writeHead(result.status,Object.fromEntries(result.headers)).end(text)
  } catch (error) {
    console.error(error)
    response.destroy()
  }
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const base = 'http://127.0.0.1:'+server.address().port
try {
  await probe(base,request => app.handler(request))
  const child = spawn(process.env.DERP || 'bin/derp',['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server',
    'libs/http_api/tests/form_routes.derp','--filter','http_form_routes'],{
    env:{...process.env,DERP_FORM_ROUTES:base}
  })
  let raw = ''
  child.stdout.on('data',data => { raw += data })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child,'close')
  if (code !== 0) console.error(raw)
  assert.equal(code,0,JSON.stringify(received))
  assert.match(raw,/^PASS http_form_routes$/m)
  assert.deepEqual(received,[['/v1/attach/3',259],['/v1/save/3',259],['/v1/save/3',12],'peer'])
  console.log('PASS registered multipart streams, mixed payloads and mounted OpenAPI')
} finally {
  server.close()
  await app.dispose()
}
