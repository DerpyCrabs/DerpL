import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { gunzipSync } from 'node:zlib'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, ConfigProvider, Layer, Metric } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { Otlp, OtlpSerialization } = await import(req.resolve('effect/observability'))
const calls = []
const server = createServer(async (req,res)=>{
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks)
  const gzip = req.headers['content-encoding']==='gzip'
  const body = JSON.parse((gzip ? gunzipSync(data) : data).toString())
  const group = Object.values(body)[0][0]
  const name = group.resource.attributes.find(a=>a.key==='service.name').value.stringValue
  const label = group.scopeSpans?.[0].spans[0].name ?? group.scopeLogs?.[0].logRecords[0].body.stringValue
  calls.push([req.url,req.headers['x-scope'],gzip,name,label])
  res.writeHead(200,{'content-type':'application/json'}).end('{}')
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin = 'http://127.0.0.1:'+server.address().port
try {
  for (const [disabled,large] of [[false,false],[false,true],[true,false]]) {
    const env = { OTEL_EXPORTER_OTLP_ENDPOINT:origin+'/collector/',OTEL_SERVICE_NAME:'worker',
      OTEL_RESOURCE_ATTRIBUTES:'padding='+('a'.repeat(large ? 1200 : 1)),
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT:origin+'/custom',OTEL_EXPORTER_OTLP_HEADERS:'x-scope=west%20zone',
      OTEL_EXPORTER_OTLP_TRACES_HEADERS:'x-scope=trace', OTEL_SDK_DISABLED:String(disabled),
      OTEL_TRACES_EXPORTER:'console, OTLP',OTEL_LOGS_EXPORTER:'otlp',OTEL_METRICS_EXPORTER:'none',
      OTEL_EXPORTER_OTLP_COMPRESSION:'gzip',OTEL_EXPORTER_OTLP_LOGS_COMPRESSION:'none',
      OTEL_EXPORTER_OTLP_TIMEOUT:'2000',OTEL_EXPORTER_OTLP_LOGS_TIMEOUT:'3000' }
    const layer = Otlp.layerFromConfig({loggerMergeWithExisting:false}).pipe(Layer.provide([
      FetchHttpClient.layer,OtlpSerialization.layerJson,Layer.succeed(ConfigProvider.ConfigProvider,ConfigProvider.fromEnv({env}))]))
    await Effect.runPromise(Effect.gen(function* () {
      yield* Effect.logInfo('from-config')
      yield* Metric.update(Metric.counter('disabled'),1)
    }).pipe(Effect.withSpan('from-config'),Effect.provide(layer)))
    const expected = calls.splice(0).sort()
    assert.equal(expected.length,disabled?0:2)
    if (!disabled) assert.equal(expected.find(c=>c[0]==='/custom')[2],large)
    const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
    const child = spawn(process.env.DERP || 'bin/derp',[...cmd,'libs/opentelemetry','--filter','otlp_config'],{
      cwd:fileURLToPath(new URL('../..',import.meta.url)),
      env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('OTEL_'))),...env,
        DERP_EFFECT_EXPORT:disabled?'disabled':'active'}
    })
    let output=''
    for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{output+=chunk})
    const [code] = await once(child,'close')
    assert.equal(code,0,output)
    assert.match(output,/^PASS otlp_config$/m)
    assert.deepEqual(calls.splice(0).sort(),expected)
  }
  console.log('PASS OTEL per-signal endpoints, headers, gzip, disabled exporters and SDK shutdown')
} finally { server.close() }
