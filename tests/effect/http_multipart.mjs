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
const { Schema: S, Effect: E, Layer, Stream, FileSystem, Sink } = await import(req.resolve('effect'))
const uint = S.Number.check(S.isInt(), S.isBetween({ minimum: 0, maximum: 4294967295 }))
const limits = { maxParts: 9, maxFieldSize: 40, maxFileSize: 512, maxTotalSize: 4096 }
const upload = S.Struct({
  title: S.String, count: S.toCodecStringTree(uint), tags: S.Array(S.String),
  attachment: Multipart.SingleFileSchema, extras: S.optionalKey(Multipart.FilesSchema), note: S.optionalKey(S.String)
}).pipe(H.asMultipart(limits))
const save = Endpoint.post('save','/save/:id',{
  params: { id: S.Int }, query: { rev: S.Int }, headers: { "x-owner": S.Int },
  payload: [S.Struct({left:uint}), upload, S.Struct({right:uint}), H.StreamNdjson({schema:uint,contentType:["application/x-ndjson","application/lines"]})],
  success: S.Struct({total:uint}).annotate({identifier:'Receipt'}), error: H.Empty(404)
})
const api = HttpApi.make('Test').add(HttpApiGroup.make('api').add(save))
const reference = OpenApi.fromApi(api)
const schemas = Endpoint.getPayloadSchemas(save)
assert.equal(schemas.length,5)
assert.equal(schemas[3],schemas[4])
assert.deepEqual([...save.payload.keys()],["application/json","multipart/form-data","application/x-ndjson","application/lines"])
assert.equal(schemas[0].ast.propertySignatures[0].name,'left')
assert.equal(schemas[1].ast.propertySignatures[0].name,'right')
assert.equal(schemas[2],upload)
assert.deepEqual(H.getPayloadEncoding(upload.ast,'POST'),save.payload.get('multipart/form-data').encoding)
assert.deepEqual(save.payload.get('multipart/form-data').encoding, {
  _tag:'Multipart', mode:'buffered', contentType:'multipart/form-data', limits
})
assert.throws(() => Endpoint.post('bad','/bad',{payload:[upload,upload]}), /Multiple multipart/)
assert.throws(() => Endpoint.post('bad','/bad',{payload:[upload,S.String.pipe(H.asMultipartStream())]}), /Multiple multipart/)
assert.throws(() => Endpoint.post('bad','/bad',{payload:[upload,
  H.StreamNdjson({schema:uint,contentType:'Multipart/Form-Data; charset=utf-8'})]}), /Cannot combine/)
assert.throws(() => Endpoint.post('bad','/bad',{success:upload}), /Multipart is not supported/)

// The web handler's default filesystem is a stub. Keep each scoped file in memory.
const files = new Map()
const fs = FileSystem.layerNoop({
  makeTempDirectoryScoped: () => E.succeed('/forms'),
  sink: path => {
    const data = []
    files.set(path,data)
    return Sink.forEach(chunk => E.sync(() => { data.push(...chunk) }))
  }
})
const handlers = HttpApiBuilder.group(api,'api',group => group.handle('save',({params:{id},query,headers,payload}) =>
  E.gen(function*() {
    assert.equal(query.rev,5)
    assert.equal(headers["x-owner"],7)
    if (Stream.isStream(payload)) return {total:yield* Stream.runFold(payload,() => id,(a,b) => a+b)}
    if ('left' in payload || 'right' in payload) return {total:id+(payload.left ?? payload.right)}
    assert.equal(payload.title,'----DerpLForm0')
    assert.equal(payload.count,6)
    assert.deepEqual(payload.tags,['red','blue'])
    assert.equal(payload.attachment.name,'pic.bin')
    assert.equal(payload.attachment.contentType,'application/octet-stream')
    assert.deepEqual(files.get(payload.attachment.path),[0,255,1])
    if (payload.extras) {
      assert.deepEqual(payload.extras.map(f => [f.name,files.get(f.path)]),[['a.txt',[65]],['b.txt',[66]]])
      assert.equal(payload.note,'hello')
    } else assert.equal(payload.note,undefined)
    return {total:id+payload.count+(payload.extras?.length ?? 0)}
  })))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(
  Layer.provideMerge([handlers,HttpServer.layerServices,fs])),{disableLogger:true})

function form(extra = false) {
  const data = new FormData()
  data.append('title','----DerpLForm0')
  data.append('tags','red')
  data.append('attachment',new Blob([Uint8Array.of(0,255,1)],{type:'application/octet-stream'}),'pic.bin')
  data.append('count','6')
  data.append('tags','blue')
  if (extra) {
    data.append('extras',new Blob(['A'],{type:'text/plain'}),'a.txt')
    data.append('note','hello')
    data.append('extras',new Blob(['B'],{type:'text/plain'}),'b.txt')
  }
  return data
}

async function invalid(base,submit) {
  for (const change of [
    f => f.delete('attachment'), f => f.append('title','duplicate'), f => f.set('tags','red'),
    f => f.set('attachment','text'), f => f.set('count','bad'), f => f.append('attachment',new Blob(['x']),'x')
  ]) {
    const body = form()
    change(body)
    const result = await submit(new Request(base+'/save/3?rev=5',{method:'POST',headers:{'x-owner':'7'},body}))
    assert.equal(result.status,400,String(change))
    await result.arrayBuffer()
  }
}

async function peer(baseUrl) {
  await E.runPromise(E.scoped(E.gen(function*() {
    const client = yield* HttpApiClient.fromGroup(api.groups.api,{baseUrl})
    for (const [payload,total] of [[form(),9],[form(true),11],[{left:4},7],[{right:5},8],[Stream.make(2,3),8]]) {
      assert.deepEqual(yield* client.save({params:{id:3},query:{rev:5},headers:{'x-owner':7},payload}),{total})
    }
  })).pipe(E.provide(FetchHttpClient.layer)))
  await invalid(baseUrl,request => fetch(request))
  const extra = form()
  extra.append('unknown','ignored')
  const result = await fetch(baseUrl+'/save/3?rev=5',{method:'POST',headers:{'x-owner':'7'},body:extra})
  assert.deepEqual(await result.json(),{total:9})
  const over = form()
  over.set('title','a'.repeat(41))
  const limited = await fetch(baseUrl+'/save/3?rev=5',{method:'POST',headers:{'x-owner':'7'},body:over})
  assert.equal(limited.status,413)
  await limited.arrayBuffer()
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
    const body = await result.text()
    assert.equal(result.status,200,body)
    received.push([request.headers['content-type'].split(';')[0],JSON.parse(body).total])
    response.writeHead(result.status,Object.fromEntries(result.headers)).end(body)
  } catch (error) {
    console.error(error)
    response.destroy()
  }
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const base = 'http://127.0.0.1:'+server.address().port
try {
  await invalid(base,request => app.handler(request))
  const extra = form()
  extra.append('unknown','ignored')
  const result = await app.handler(new Request(base+'/save/3?rev=5',{method:'POST',headers:{'x-owner':'7'},body:extra}))
  assert.deepEqual(await result.json(),{total:9})
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp',[...args,'--filter','http_multipart_choices'],{
    env:{...process.env,DERP_MULTIPART:base}
  })
  let raw = ''
  child.stdout.on('data',data => { raw += data })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child,'close')
  if (code !== 0) console.error(raw)
  assert.equal(code,0,JSON.stringify(received))
  assert.match(raw,/^PASS http_multipart_choices$/m)
  assert.deepEqual(received,[['multipart/form-data',9],['multipart/form-data',11],
    ['application/json',7],['application/json',8],['application/x-ndjson',8],'peer'])
  const doc = JSON.parse(raw.split('\n').find(line => line.startsWith('{"openapi"')))
  assert.deepEqual(doc.paths['/save/{id}'].post,reference.paths['/save/{id}'].post)
  assert.deepEqual(doc.components.schemas,reference.components.schemas)
  console.log('PASS typed multipart, JSON and NDJSON alternatives, reflection and OpenAPI')
} finally {
  server.close()
  await app.dispose()
}
