import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { ConfigProvider, Context, Effect: E, Layer, Metric: M, Tracer } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { Otlp, OtlpExporter, OtlpSerialization: S } = await import(req.resolve('effect/observability'))
const codec = E.runSync(S.OtlpSerialization.pipe(E.provide(S.layerProtobuf)))
const records = { effect: { traces: [], logs: [], metrics: [] }, derp: { traces: [], logs: [], metrics: [] } }
const binary = { logs: [], metrics: [] }
const server = createServer(async (req, res) => {
  const [, sdk, , signal] = req.url.split('/')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks)
  const proto = req.headers['content-type'] === 'application/x-protobuf'
  const list = proto ? binary[signal] : records[sdk][signal]
  list.push(proto ? data : JSON.parse(data))
  // Retain logs and the second interval for binary replay. Reject the
  // intervening first binary metric snapshot before accepting it as JSON.
  const fail = sdk === 'derp' && (proto ? signal === 'metrics' && list.length === 1 :
    signal === 'logs' || (signal === 'metrics' && list.length === 2))
  res.writeHead(fail ? 503 : 200, { 'content-type': req.headers['content-type'] }).end(proto ? '' : '{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const env = sdk => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:' + server.address().port + '/' + sdk,
  OTEL_SERVICE_NAME: 'intervals', OTEL_TRACES_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_TRACES_SAMPLER: 'traceidratio', OTEL_TRACES_SAMPLER_ARG: '0.5',
  OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta',
  OTEL_BSP_SCHEDULE_DELAY: '3600000', OTEL_BLRP_SCHEDULE_DELAY: '3600000', OTEL_METRIC_EXPORT_INTERVAL: '3600000'
})
const high = '11111111111111111180000000000000'
const low = '1111111111111111ff7fffffffffffff'
const spanId = '00f067aa0ba902b7'
const disabled = Context.make(Tracer.DisablePropagation, true)
const parent = (traceId, annotations) => Tracer.externalSpan({ traceId, spanId, annotations })
const layer = Otlp.layerFromConfig({ loggerMergeWithExisting: false }).pipe(Layer.provide([
  FetchHttpClient.layer, S.layerJson,
  Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: env('effect') }))
]))
const work = E.gen(function* () {
  const flusher = yield* OtlpExporter.Flusher
  const dropped = yield* E.makeSpan('low', { parent: parent(low) })
  assert.equal(dropped.sampled, false)
  yield* E.gen(function* () {
    yield* E.logWarning('retry', -7, false).pipe(E.annotateLogs('exception.stacktrace', 'failure at worker'),
      E.withSpan('quiet', { annotations: disabled }), E.withSpan('accepted', { parent: parent(high) }))
    yield* E.logInfo(2.5).pipe(E.withParentSpan(parent(high, disabled)))
    yield* E.logInfo().pipe(E.withParentSpan(dropped))
  }).pipe(E.annotateLogs({ cached: true, 'effect.fiberId': -1 }))
  dropped.end(dropped.status.startTime, { _tag: 'Success', value: undefined })
  const change = M.counter('change', { attributes: { worker: 'default' } })
  const adjust = n => M.update(change, n).pipe(E.provideService(M.CurrentMetricAttributes, { worker: 'active' }))
  const latency = M.histogram('latency', { boundaries: M.boundariesFromIterable([2,5]) })
  const outcome = M.frequency('outcome')
  const queue = M.summary('queue', { maxSize: 3, maxAge: '1 hour', quantiles: [0.5] })
  const fresh = M.counter('fresh', { incremental: true })
  yield* adjust(14)
  for (const n of [2,7]) yield* M.update(latency, n)
  yield* M.update(outcome, 'ok')
  yield* M.update(M.gauge('depth'), 8)
  yield* M.update(queue, 4)
  yield* M.update(fresh, 19)
  yield* flusher.flush
  yield* adjust(-6)
  yield* M.update(latency, 3)
  yield* M.update(outcome, 'busy')
  yield* M.update(queue, 8)
  yield* M.remove(fresh)
  yield* flusher.flush
  yield* M.update(fresh, 1)
})
const attrs = p => Object.fromEntries(p.attributes.map(({key,value}) => [key, Object.values(value)[0]]))
const metrics = data => data.resourceMetrics[0].scopeMetrics[0].metrics
const points = data => metrics(data).flatMap(m => (m.sum ?? m.histogram ?? m.gauge ?? m.summary).dataPoints)

function compareBinary() {
  assert.equal(binary.logs.length, 1)
  assert.deepEqual(binary.logs[0], Buffer.from(codec.logs(records.derp.logs[0]).body))
  assert.equal(binary.metrics.length, 2)
  for (const [i, actual] of binary.metrics.entries()) {
    const data = records.derp.metrics[i]
    const stamp = Buffer.alloc(8)
    stamp.writeBigUInt64LE(BigInt(points(data)[0].timeUnixNano))
    const offset = Buffer.from(codec.metrics(data).body).indexOf(stamp)
    assert.ok(offset > 0)
    const updated = actual.readBigUInt64LE(offset)
    assert.ok(i === 0 ? updated <= stamp.readBigUInt64LE() : updated >= stamp.readBigUInt64LE())
    const copy = structuredClone(data)
    for (const point of points(copy)) point.timeUnixNano = String(updated)
    assert.deepEqual(actual, Buffer.from(codec.metrics(copy).body))
    if (i === 1) return String(updated)
  }
}

function normalize(sdk, committed) {
  const batches = records[sdk]
  assert.deepEqual(Object.values(batches).map(items => items.length), [1,1,3])
  const spans = batches.traces[0].resourceSpans[0].scopeSpans[0].spans
  assert.deepEqual(spans.map(s => [s.name, s.traceId, s.parentSpanId]), [['accepted', high, spanId]])
  const logs = batches.logs[0].resourceLogs[0].scopeLogs[0].logRecords
  assert.equal(logs.length, 3)
  assert.equal(logs[0].spanId, spans[0].spanId)
  assert.equal(logs[1].spanId, undefined)
  assert.match(logs[2].spanId, /^[0-9a-f]{16}$/)
  assert.deepEqual(logs.map(log => log.traceId), [high, undefined, low])
  const id = Number(attrs(logs[0])['effect.fiberId'])
  assert.ok(id >= 0)
  if (sdk === 'derp') assert.equal(id, 42)
  const events = logs.map(log => {
    assert.equal(BigInt(log.timeUnixNano) % 1000000n, 0n)
    assert.ok(BigInt(log.observedTimeUnixNano) > 0n)
    if (sdk === 'derp') assert.equal(log.timeUnixNano, '1700000000123000000')
    const fields = attrs(log)
    assert.equal(Number(fields['effect.fiberId']), id)
    delete fields['effect.fiberId']
    return [log.severityNumber, fields, JSON.parse(JSON.stringify(log.body, (k,v) => k === 'intValue' ? Number(v) : v))]
  })
  const started = points(batches.metrics[0])[0].startTimeUnixNano
  let previous = started
  const snapshots = batches.metrics.map((data, i) => {
    const time = points(data)[0].timeUnixNano
    const values = metrics(data).map(m => {
      const group = m.sum ?? m.histogram ?? m.gauge ?? m.summary
      if (m.sum || m.histogram) assert.equal(group.aggregationTemporality, 1)
      return [m.name, group.isMonotonic, group.dataPoints.map(p => {
        assert.equal(p.startTimeUnixNano, m.gauge || m.summary ? started : previous)
        assert.equal(p.timeUnixNano, time)
        return [attrs(p), Number(p.asInt ?? p.asDouble ?? p.count), p.sum, p.min, p.max,
          p.bucketCounts?.map(Number), p.explicitBounds, p.quantileValues]
      })]
    })
    previous = i === 1 && committed ? committed : time
    return values
  })
  return { events, snapshots }
}

try {
  await E.runPromise(work.pipe(E.provide(layer), E.provideService(M.MetricRegistry, new Map()), E.timeout('15 seconds')))
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/opentelemetry'] : ['test','libs/opentelemetry','--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args,'--filter','otlp_intervals'], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)),
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OTEL_'))),
      ...env('derp'), DERP_INTERVALS: '1' }
  })
  for (const pipe of [child.stderr, child.stdout]) pipe.on('data', data => process.stdout.write(data))
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
  assert.deepEqual(normalize('derp', compareBinary()), normalize('effect'))
  console.log('PASS OTLP trace sampling, structured logs, delta intervals, failed acknowledgements and binary replay')
} finally {
  server.closeAllConnections()
  server.close()
}
