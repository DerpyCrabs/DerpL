import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { ConfigProvider, Layer, Effect, ByteSize } = await import(req.resolve('effect'))
const { FetchHttpClient, HttpRouter, HttpIncomingMessage } = await import(req.resolve('effect/http'))
const Proxy = await import(req.resolve('effect/observability/OtlpProxy'))
const calls = []
const server = createServer(async (req,res)=>{
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks)
  calls.push([req.url,req.headers['x-scope'],req.headers['x-private'],req.headers['content-type'].toLowerCase(),
    req.headers['content-encoding'],req.headers.traceparent,data.toString('hex')])
  if (data.toString()==='slow') return setTimeout(()=>res.end(),750)
  if (data.toString()==='drop') return req.socket.destroy()
  if (data.toString()==='empty') return res.writeHead(204).end()
  if (req.url==='/override') return res.writeHead(429,{'retry-after':'5','content-type':'text/plain','x-private':'hidden'}).end('retry')
  res.writeHead(200,{'content-type':'application/x-protobuf'}).end(data)
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin = 'http://127.0.0.1:'+server.address().port
const env = { OTEL_EXPORTER_OTLP_ENDPOINT:origin+'/collector/?team=blue',
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:origin+'/override',OTEL_EXPORTER_OTLP_HEADERS:'x-scope=west%20zone',
  OTEL_EXPORTER_OTLP_TRACES_HEADERS:'x-scope=trace', OTEL_SDK_DISABLED:'true' }
const direct = {baseUrl:origin,headers:{'x-scope':'custom'}}
const custom = Layer.effectDiscard(Effect.gen(function* () {
  const handlers = yield* Proxy.make(direct)
  const router = yield* HttpRouter.HttpRouter
  yield* router.add('POST','/custom',handlers.logs)
}))
const layer = Layer.mergeAll(custom,
  Proxy.layerFromConfig({prefix:'/edge',maxBodySize:8,timeout:'250 millis'}),
  Proxy.layer({...direct,prefix:'/only',signals:['logs'],maxBodySize:3}),
  Proxy.layerFromConfig({prefix:'/env',signals:['logs'],headers:direct.headers})).pipe(
  Layer.provide([FetchHttpClient.layer,Layer.succeed(ConfigProvider.ConfigProvider,ConfigProvider.fromEnv({env}))]))
const app = HttpRouter.toWebHandler(layer,{disableLogger:true,
  middleware: effect => Effect.provideService(effect,HttpIncomingMessage.MaxBodySize,ByteSize.bytes(2))})
const expected = []
try {
  for (const [path,media,body] of [
    ['/v1/logs','application/json','{}'], ['/edge/v1/logs','text/plain','{}'],
    ['/edge/v1/traces','application/json','123456789'], ['/edge/v1/traces','Application/JSON; charset=utf-8','{}'],
    ['/edge/v1/logs','application/x-protobuf',new Uint8Array([0,255,1])],
    ['/edge/v1/logs','application/json','empty'], ['/edge/v1/metrics','application/json','slow'],
    ['/edge/v1/metrics','application/json','drop'],
    ['/custom?ignored=1','application/json','abc'], ['/custom?ignored=2','application/json','ab'],
    ['/only/v1/traces','application/json','ab'], ['/only/v1/logs','application/json','abc'],
    ['/only/v1/logs','application/json','abcd'], ['/env/v1/logs','application/json','abc'],
    ['/env/v1/logs','application/json','ab'], ['/env/v1/metrics','application/json','x']
  ]) {
    const reply = await app.handler(new Request(origin+path,{method:'POST',body,headers:{
      'content-type':media,'content-encoding':'identity','x-private':'private','content-length':String(body.length)}}))
    expected.push(reply.status)
    assert.equal(reply.headers.has('x-private'),false)
    if(reply.status===429) assert.equal(reply.headers.get('retry-after'),'5')
    await reply.arrayBuffer()
  }
  assert.deepEqual(expected,[404,415,413,429,200,204,504,502,413,200,404,200,413,413,200,404])
  const reference = calls.splice(0)
  assert.equal(reference.length,8)
  const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp',[...cmd,'libs/otlp_proxy','--filter','otlp_proxy_routes'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),
    env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('OTEL_'))),...env,DERP_EFFECT_PROXY:'1',DERP_PROXY_ORIGIN:origin}
  })
  let output=''
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{output+=chunk})
  const [code] = await once(child,'close')
  assert.equal(code,0,output)
  assert.match(output,/^PASS otlp_proxy_routes$/m)
  assert.deepEqual([...output.matchAll(/^status (\d+)/gm)].map(m=>Number(m[1])),expected)
  assert.deepEqual(calls,reference)
  console.log('PASS OTLP proxy status, signal routes, limits, timeout and header filtering',expected.join('/'))
} finally {
  await app.dispose()
  server.close()
}
