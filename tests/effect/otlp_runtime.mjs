import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { ConfigProvider, Context, Effect: E, Layer, Metric } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { Otlp, OtlpSerialization } = await import(req.resolve('effect/observability'))

const capture = () => ({ logs: [], metrics: [], traces: [], order: [], bytes: new Map() })
const records = { effect: capture(), derp: capture() }
const reply = (res, code = 200, delay = 0) => {
  res.writeHead(code, { 'content-type': 'application/json', 'retry-after': String(delay) }).end('{}')
}
function release(state) {
  // A serial sender cannot reach this barrier. Keep the log in flight
  // until the metric timer fires, then require a byte-identical retry.
  if (state.first && state.metrics.length) {
    reply(state.first, 429)
    state.first = undefined
  }
  if (state.gate && state.logs.length >= 2 && state.metric) {
    reply(state.gate)
    reply(state.metric)
    state.gate = state.metric = undefined
  }
}
const server = createServer(async (request, res) => {
  const [, sdk, path, signal] = request.url.split('/')
  const state = records[sdk]
  if (path === 'ready') {
    state.gate = res
    return release(state)
  }
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString()
  const data = JSON.parse(raw)
  state.order.push(signal)
  if (signal === 'logs') {
    const messages = data.resourceLogs[0].scopeLogs[0].logRecords
    assert.equal(messages.length, 1)
    const name = messages[0].body.stringValue
    state.logs.push(name)
    if (state.bytes.has(name)) assert.equal(raw, state.bytes.get(name))
    else state.bytes.set(name, raw)
    if (name === 'exhaust') return reply(res, 429)
    if (name === 'timeout' && state.logs.filter(x => x === name).length === 1) return reply(res, 429, 30)
    if (state.logs.length === 1) state.first = res
    else reply(res)
  } else if (signal === 'metrics') {
    const {scope, metrics} = data.resourceMetrics[0].scopeMetrics[0]
    assert.equal(scope.name, 'runtime')
    assert.equal(metrics.length, 3)
    const requests = metrics.find(m => m.name === 'requests').sum
    const bytes = metrics.find(m => m.name === 'bytes').sum
    const point = requests.dataPoints[0]
    const exact = bytes.dataPoints[0]
    const pulled = metrics.find(m => m.name === 'watch').gauge.dataPoints[0]
    assert.equal(requests.aggregationTemporality, 1)
    assert.equal(bytes.aggregationTemporality, 1)
    assert.deepEqual(exact.attributes, [{key: 'worker', value: {stringValue: 'body'}}])
    assert.deepEqual(pulled.attributes, [{key: 'worker', value: {stringValue: 'collection'}}])
    state.metrics.push([Number(point.asInt ?? point.asDouble), BigInt(exact.asInt), pulled.asDouble])
    if (state.metrics.length === 1) state.metric = res
    else reply(res)
  } else {
    assert.equal(signal, 'traces')
    state.traces.push(...data.resourceSpans[0].scopeSpans[0].spans.map(s => s.name))
    reply(res)
  }
  release(state)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const env = sdk => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: origin + '/' + sdk, OTEL_SERVICE_NAME: 'runtime',
  OTEL_TRACES_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta',
  OTEL_BSP_SCHEDULE_DELAY: '3600000', OTEL_BLRP_SCHEDULE_DELAY: '40', OTEL_METRIC_EXPORT_INTERVAL: '400'
})
const layer = extra => Otlp.layerFromConfig({ loggerMergeWithExisting: false }).pipe(Layer.provide([
  FetchHttpClient.layer, OtlpSerialization.layerJson,
  Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: { ...env('effect'), ...extra } }))
]))
try {
  const ctx = Context.make(Metric.MetricRegistry, new Map()).pipe(
    Context.add(Metric.CurrentMetricAttributes, {worker: 'collection'}))
  const bytes = Metric.counter('bytes', {bigint: true})
  const local = effect => effect.pipe(E.provideService(Metric.CurrentMetricAttributes, {worker: 'body'}))
  const ticket = Metric.registerUnsafe(Metric.gauge('watch'), ctx, {
    get: context => ({value: Context.get(context, Metric.CurrentMetricAttributes).worker === 'collection' ? 12.5 : -1}),
    update: assert.fail, modify: assert.fail
  })
  const task = E.gen(function* () {
    yield* E.void.pipe(E.withSpan('drain'))
    yield* Metric.update(Metric.counter('requests'), 3)
    yield* local(Metric.update(bytes, 9007199254740993n))
    yield* E.logInfo('first')
    yield* E.promise(() => fetch(origin + '/effect/ready').then(res => res.text()))
    yield* local(Metric.modify(bytes, -7n))
    yield* E.logInfo('last')
    return yield* E.fail(9)
  })
  const result = await E.runPromise(task.pipe(E.provide(layer({})), E.provide(ctx), E.flip, E.timeout('8 seconds')))
  ticket.remove()
  assert.equal(result, 9)
  for (const name of ['exhaust', 'timeout']) {
    const start = Date.now()
    await E.runPromise(E.logWarning(name).pipe(E.provide(layer({
      OTEL_METRICS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'none', OTEL_BLRP_SCHEDULE_DELAY: '3600000',
      OTEL_BLRP_EXPORT_TIMEOUT: name === 'timeout' ? '300' : '3000'
    }))))
    if (name === 'timeout') assert.ok(Date.now() - start < 2500)
  }
  const args = process.argv.includes('--miri') ? ['miri', '--test'] : ['test', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, 'libs/opentelemetry', '--filter', 'otlp_runtime'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 90000,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OTEL_'))),
      ...env('derp'), DERP_OTLP_GATE: origin + '/derp/ready' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  process.stdout.write(output)
  assert.equal(status, 0)
  assert.match(output, /^PASS otlp_runtime$/m)
  for (const state of Object.values(records)) {
    assert.deepEqual(state.order.slice(0, 3), ['logs', 'metrics', 'logs'])
    assert.deepEqual(state.traces, ['drain'])
    assert.deepEqual(state.metrics, [[3, 9007199254740993n, 12.5], [0, -7n, 12.5]])
    // DerpL retains timed-out records for an explicit later flush.
    assert.deepEqual(state.logs, ['first', 'first', 'last', ...Array(4).fill('exhaust'), 'timeout',
      ...(state === records.derp ? ['timeout'] : [])])
  }
  console.log('PASS OTLP independent intervals, retry limit, cancellation and final snapshots')
} finally {
  server.closeAllConnections()
  server.close()
}
