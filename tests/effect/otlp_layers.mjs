import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv[2] ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { ConfigProvider, Effect: E, Layer, Metric, Option } = await import(req.resolve('effect'))
const { FetchHttpClient, HttpBody } = await import(req.resolve('effect/http'))
const { Otlp, OtlpExporter, OtlpMetrics, OtlpSerialization: S } = await import(req.resolve('effect/observability'))
const media = 'application/vnd.example.signal'
const custom = Layer.succeed(S.OtlpSerialization, {
  traces: data => HttpBody.text(data.resourceSpans[0].scopeSpans[0].spans[0].name, media),
  logs: data => HttpBody.text(data.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue, media),
  metrics: data => HttpBody.text(data.resourceMetrics[0].scopeMetrics[0].metrics[0].name, media)
})

// Read the actual binary requests, including repeated records and the
// trace/span IDs carried by both signal types. Other fields can vary by SDK.
function fields(bytes, number) {
  let i = 0
  const values = []
  function uint() {
    let n = 0
    for (let shift = 0; shift < 70; shift += 7) {
      assert.ok(i < bytes.length)
      const b = bytes[i++]
      n += (b & 127) * 2 ** shift
      if (!(b & 128)) return n
    }
    assert.fail('invalid varint')
  }
  while (i < bytes.length) {
    const tag = uint()
    const wire = tag & 7
    if (wire === 0) { uint(); continue }
    const size = wire === 2 ? uint() : wire === 1 ? 8 : wire === 5 ? 4 : assert.fail('wire')
    assert.ok(i + size <= bytes.length)
    if (tag >>> 3 === number) values.push(bytes.subarray(i, i + size))
    i += size
  }
  return values
}
const one = (b, n) => {
  const values = fields(b, n)
  assert.equal(values.length, 1)
  return values[0]
}
function decode(format, signal, bytes) {
  if (format === 'custom') return [{ name: bytes.toString() }]
  if (format === 'proto') {
    return fields(one(one(bytes, 1), 2), 2).map(item => {
      if (signal === 'metrics') return { name: one(item, 1).toString(), value: one(one(one(item, 7), 1), 4).readDoubleLE() }
      const log = signal === 'logs'
      return { name: (log ? one(one(item, 5), 1) : one(item, 5)).toString(),
        trace: one(item, log ? 9 : 1).toString('hex'), span: one(item, log ? 10 : 2).toString('hex') }
    })
  }
  const doc = JSON.parse(bytes)
  if (signal === 'metrics') return doc.resourceMetrics[0].scopeMetrics[0].metrics.map(m => {
    assert.equal(m.sum.aggregationTemporality, 1)
    return { name: m.name, value: m.sum.dataPoints[0].asDouble }
  })
  const log = signal === 'logs'
  const group = log ? doc.resourceLogs[0] : doc.resourceSpans[0]
  assert.equal(group.resource.attributes.find(a => a.key === 'service.name').value.stringValue, 'combined')
  const items = log ? group.scopeLogs[0].logRecords : group.scopeSpans[0].spans
  return items.map(item => {
    if (log) assert.equal(item.severityNumber, 9)
    else assert.equal(item.attributes.find(a => a.key === 'ok').value.boolValue, true)
    return { name: log ? item.body.stringValue : item.name, trace: item.traceId, span: item.spanId }
  })
}

const state = () => ({ batches: {}, paired: new Map(), barriers: new Map(), held: [], gates: new Map(), retries: new Map() })
const records = { effect: state(), derp: state() }
const reply = (res, code = 204, delay = '0') => res.writeHead(code, { 'retry-after': delay }).end()
function advance(s) {
  for (const [name, res] of s.gates) {
    if (s.held.length < (name === 'a' ? 2 : 4)) continue
    s.gates.delete(name)
    reply(res, 200)
  }
}
const server = createServer(async (req, res) => {
  const [, sdk, format, , signal] = req.url.split('/')
  const s = records[sdk]
  if (format === 'release') {
    assert.equal(s.held.length, 4)
    for (const { response, name, key, bytes } of s.held.splice(0)) {
      if (name === 'a') { s.retries.set(key, bytes); reply(response, 429) }
      else reply(response, 202)
    }
    return reply(res, 200)
  }
  if (!signal) { s.gates.set(format, res); return advance(s) }
  assert.equal(req.method, 'POST')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const type = format === 'custom' ? media : format === 'proto' ? 'application/x-protobuf' : 'application/json'
  assert.equal(req.headers['content-type'].split(';')[0], type)
  const label = {logs: 'OtlpLogger', traces: 'OtlpTracer', metrics: 'OtlpMetrics'}[signal]
  assert.ok(req.headers['user-agent'].includes('-' + label + '/'), req.headers['user-agent'])
  const items = decode(format, signal, bytes)
  const key = format + '/' + signal
  const batches = s.batches[key] ??= []
  const name = items[0].name
  if (s.retries.has(key) && name === 'a') {
    assert.deepEqual(bytes, s.retries.get(key))
    s.retries.delete(key)
    batches.push(['retry'])
    return reply(res)
  }
  for (const item of items) {
    if (signal === 'metrics' || format === 'custom' || (format === 'failure' && item.name === 'last')) continue
    assert.match(item.trace, /^[a-f0-9]{32}$/)
    assert.match(item.span, /^[a-f0-9]{16}$/)
    const pair = format + '/' + item.name
    if (s.paired.has(pair)) {
      assert.deepEqual(item, s.paired.get(pair))
      s.paired.delete(pair)
    } else s.paired.set(pair, item)
  }
  batches.push(items.map(item => item.value ?? item.name))
  if (format === 'failure') return reply(res, {logs: 400, metrics: 422, traces: 204}[signal])
  if (format === 'env') {
    assert.equal(req.headers['x-signal'], signal)
    if (name === 'a' || name === 'b') {
      s.held.push({ response: res, key, name, bytes })
      return advance(s)
    }
    if (name === 'stop') {
      if (signal === 'logs') return reply(res, 503, '30')
      if (!s.stop) { s.stop = bytes; return reply(res, 503, '0') }
      assert.deepEqual(bytes, s.stop)
      s.paired.delete('env/stop')
    }
    return reply(res)
  }
  // Manual and shutdown drains both have to start all three requests.
  const barrier = s.barriers.get(format) ?? []
  barrier.push(res)
  if (barrier.length < 3) return void s.barriers.set(format, barrier)
  s.barriers.delete(format)
  for (const response of barrier) reply(response, 202)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const env = sdk => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: origin + '/' + sdk + '/env',
  OTEL_TRACES_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none',
  OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'x-signal=logs', OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'x-signal=traces',
  OTEL_BSP_MAX_QUEUE_SIZE: '1', OTEL_BLRP_MAX_QUEUE_SIZE: '1',
  OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '1', OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: '1',
  OTEL_BLRP_EXPORT_TIMEOUT: '1600', OTEL_BSP_EXPORT_TIMEOUT: '125', OTEL_EXPORTER_OTLP_TRACES_TIMEOUT: '2500'
})
const configured = Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: env('effect') }))
const resource = { serviceName: 'combined' }
const pair = name => E.logInfo(name).pipe(E.withSpan(name, { attributes: { ok: true } }))
const gate = name => E.promise(() => fetch(origin + '/effect/' + name).then(r => r.text()))
const registry = new Map()
const jobs = Metric.counter('jobs')
try {
  const disabled = OtlpMetrics.layerFromConfig({ resource }).pipe(Layer.provide([configured, S.layerJson, FetchHttpClient.layer]))
  await E.runPromise(E.gen(function* () { yield* (yield* OtlpExporter.Flusher).flush }).pipe(E.provide(disabled)))
  assert.deepEqual(records.effect.batches, {})
  for (const format of ['json', 'proto', 'custom', 'failure']) {
    const options = { baseUrl: origin + '/effect/' + format, resource, loggerMergeWithExisting: false,
      concurrency: 2, metricsTemporality: 'delta', tracerExportInterval: '1 hour', loggerExportInterval: '1 hour',
      metricsExportInterval: '1 hour' }
    const layer = format === 'json' || format === 'failure' ? Otlp.layerJson(options) : format === 'proto' ? Otlp.layerProtobuf(options) :
      Otlp.layer(options).pipe(Layer.provide(custom))
    const result = await E.runPromise(E.gen(function* () {
      yield* pair('first')
      yield* pair('second')
      yield* Metric.update(jobs, 3)
      yield* (yield* OtlpExporter.Flusher).flush
      yield* pair('last')
      yield* Metric.update(jobs, 2)
      return yield* E.fail(17)
    }).pipe(E.flip, E.provide(layer), E.provide(FetchHttpClient.layer),
      E.provideService(Metric.MetricRegistry, registry), E.timeout('10 seconds')))
    assert.equal(result, 17)
  }
  const drops = []
  const layer = Otlp.layerFromConfig({ resource, concurrency: 2, loggerMergeWithExisting: false, onDrop: n => drops.push(n) })
    .pipe(Layer.provide([configured, S.layerJson, FetchHttpClient.layer]))
  await E.runPromise(E.gen(function* () {
    const group = yield* OtlpExporter.Flusher
    yield* pair('a')
    yield* gate('a')
    yield* pair('b')
    yield* gate('b')
    yield* pair('queued')
    yield* pair('overflow')
    assert.deepEqual(drops, [1, 1])
    assert.ok(Option.isNone(yield* group.flush.pipe(E.timeoutOption('20 millis'))))
    yield* gate('release')
    yield* group.flush
    yield* pair('stop')
  }).pipe(E.provide(layer), E.timeout('10 seconds')))
  const child = spawn('bin/derp', ['miri', '--test', 'libs/opentelemetry', '--filter', 'otlp_layers'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 90000,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OTEL_'))),
      ...env('derp'), DERP_OTLP_LAYERS: origin + '/derp' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; process.stdout.write(chunk) })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, JSON.stringify(records.derp.batches))
  assert.match(output, /^PASS otlp_layers$/m)
  for (const s of Object.values(records)) {
    assert.equal(s.barriers.size + s.retries.size + s.held.length + s.paired.size, 0)
    for (const signal of ['logs', 'traces']) {
      const flow = s.batches['env/' + signal].flat()
      assert.deepEqual(flow.slice(0, 2), ['a', 'b'])
      assert.deepEqual(flow.slice(2, 4).sort(), ['queued', 'retry'])
      assert.deepEqual(flow.slice(4), signal === 'logs' ? ['stop'] : ['stop', 'stop'], JSON.stringify(s.batches))
      s.batches['env/' + signal] = flow.sort()
      for (const format of ['json', 'proto']) assert.deepEqual(s.batches[format + '/' + signal], [['first', 'second'], ['last']])
      assert.deepEqual(s.batches['custom/' + signal], [['first'], ['last']])
    }
    assert.deepEqual(s.batches['json/metrics'], [[3], [2]])
    assert.deepEqual(s.batches['proto/metrics'], [[8], [2]])
    assert.deepEqual(s.batches['custom/metrics'], [['jobs'], ['jobs']])
    assert.deepEqual(s.batches['failure/metrics'], [[18]])
    assert.deepEqual(s.batches['failure/logs'], [['first','second']])
    assert.deepEqual(s.batches['failure/traces'], [['first','second'],['last']])
  }
  assert.deepEqual(records.derp.batches, records.effect.batches)
  console.log('PASS OTLP signal layers, parallel manual and final drains, overflow, interrupted wait and HTTP retries')
} finally {
  server.closeAllConnections()
  server.close()
}
