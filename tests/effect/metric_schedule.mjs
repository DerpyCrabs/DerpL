import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { ConfigProvider, Context, Effect: E, Layer, Metric: M } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpMetrics, OtlpSerialization: S } = await import(req.resolve('effect/observability'))
const observations = { effect: [], derp: [] }
const previous = new Map()
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { scopeMetrics: [{metrics}] } = JSON.parse(Buffer.concat(chunks)).resourceMetrics[0]
  const point = metrics.find(m => m.name === 'jobs').sum.dataPoints[0]
  const read = metrics.find(m => m.name === 'watch').gauge.dataPoints[0]
  const direct = metrics.find(m => m.name === 'direct')?.sum.dataPoints[0]
  if (direct) {
    assert.equal(point.timeUnixNano, direct.timeUnixNano)
    if (previous.has(req.url)) {
      assert.equal(point.startTimeUnixNano, previous.get(req.url))
      assert.equal(direct.startTimeUnixNano, previous.get(req.url))
    }
    previous.set(req.url, point.timeUnixNano)
  }
  observations[req.url.slice(1)].push([Number(point.asDouble ?? point.asInt), Number(read.asDouble ?? read.asInt),
    req.headers['x-source'], Number(direct?.asInt ?? 0)])
  res.writeHead(200, {'content-type':'application/json'}).end('{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const env = sdk => ({
  OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-source=timed', OTEL_EXPORTER_OTLP_HEADERS: 'x-source=all',
  OTEL_METRICS_EXPORTER: 'console, OTLP', OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta',
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://127.0.0.1:' + server.address().port + '/' + sdk,
  OTEL_METRIC_EXPORT_INTERVAL: '80', OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: '1700',
  OTEL_EXPORTER_OTLP_TIMEOUT: '200', OTEL_METRIC_EXPORT_TIMEOUT: '400',
  OTEL_TRACES_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'invalid'
})
const registry = new Map()
const attrs = {scope:'origin'}
const ctx = Context.make(M.MetricRegistry,registry).pipe(Context.add(M.CurrentMetricAttributes,attrs))
const jobs = M.counter('jobs')
const layer = extra => OtlpMetrics.layerFromConfig({resource:{serviceName:'meter'},
  headers: extra.OTEL_METRIC_EXPORT_INTERVAL ? {'x-source':'manual'} : undefined}).pipe(Layer.provide([
  FetchHttpClient.layer, S.layerJson,
  Layer.succeed(ConfigProvider.ConfigProvider,ConfigProvider.fromEnv({env:{...env('effect'), ...extra}}))
]))
const run = (effect, extra) => E.runPromise(effect.pipe(E.provide(layer(extra)),
  E.provideService(M.MetricRegistry,registry), E.provideService(M.CurrentMetricAttributes,attrs), E.timeout('8 seconds')))
const disabled = {OTEL_SDK_DISABLED:'true', OTEL_METRIC_EXPORT_INTERVAL:'unused'}
try {
  jobs.updateUnsafe(5,ctx)
  M.registerUnsafe(M.gauge('watch'),ctx,{
    get: context => ({value:Context.get(context,M.CurrentMetricAttributes).scope === 'origin' ? 9 : -1}),
    update:assert.fail, modify:assert.fail
  })
  await run(E.void,disabled)
  assert.equal(observations.effect.length,0)
  assert.equal(await run(E.gen(function* () {
    const flusher = yield* OtlpExporter.Flusher
    yield* flusher.flush.pipe(E.provideService(M.MetricRegistry,new Map()))
    yield* M.update(jobs,3)
    return yield* E.fail(8)
  }).pipe(E.flip),{OTEL_METRIC_EXPORT_INTERVAL:'3600000'}),8)
  await run(E.gen(function* () {
    while (observations.effect.length < 3) yield* E.sleep('10 millis')
    yield* M.update(jobs,7)
  }),{})
  const explicit = OtlpMetrics.layer({url: env('effect').OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    resource: {serviceName: 'meter'}, exportInterval: '1 hour', temporality: 'delta', headers: {'x-source':'manual'}
  }).pipe(Layer.provide([FetchHttpClient.layer, S.layerJson]))
  await E.runPromise(E.gen(function* () {
    const flusher = yield* OtlpExporter.Flusher
    yield* M.update(M.counter('direct', {bigint:true, incremental:true}), 5n)
      .pipe(E.provideService(M.CurrentMetricAttributes, {}))
    yield* flusher.flush.pipe(E.provideService(M.MetricRegistry, new Map()), E.provideService(M.CurrentMetricAttributes, {}))
    yield* M.update(jobs, 2)
  }).pipe(E.provide(explicit), E.provide(ctx), E.timeout('8 seconds')))
  const normalized = values => values.filter(([delta]) => delta !== 0)
  assert.deepEqual(normalized(observations.effect),[[5,9,'manual',0],[3,9,'manual',0],[8,9,'timed',0],
    [7,9,'timed',0],[15,9,'manual',5],[2,9,'manual',0]])
  for (const mode of ['disabled','enabled']) {
    const child = spawn(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','metric_schedule'],{
      cwd:fileURLToPath(new URL('../..',import.meta.url)),
      env:{...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OTEL_'))),
        ...env('derp'), ...(mode === 'disabled' ? disabled : {}), DERP_METRIC_SCHEDULE:mode}
    })
    let stdout = ''
    child.stdout.on('data',data => {stdout += data; process.stdout.write(data)})
    child.stderr.pipe(process.stderr)
    const [status] = await once(child,'close')
    assert.equal(status,0)
    assert.match(stdout,/PASS metric_schedule/)
    if (mode === 'disabled') assert.equal(observations.derp.length,0)
  }
  assert.deepEqual(normalized(observations.derp),normalized(observations.effect))
  console.log('PASS disabled export, inherited registry, manual flush, periodic collection and scope exits')
} finally {
  server.closeAllConnections()
  server.close()
}
