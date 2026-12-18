// Both SDKs export the same workload to the same loopback collector. The
// collector throttles the first trace request and checks the repeated bytes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Effect, Exit, Layer, Metric, Tracer, Duration, References } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { Otlp } = await import(req.resolve('effect/observability'))
const parent = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' }
const paths = new Map()
let beforeLog, afterLog
const server = createServer(async (request, response) => {
  const buffers = []
  for await (const chunk of request) buffers.push(chunk)
  const data = Buffer.concat(buffers).toString()
  const records = paths.get(request.url) ?? []
  paths.set(request.url, records)
  records.push({ method: request.method, media: request.headers['content-type'], key: request.headers['x-test'], data })
  const retry = request.url.endsWith('/v1/traces') && records.length === 1
  response.writeHead(retry ? 429 : 200, { 'content-type': 'application/json', 'retry-after': '0' })
  response.end('{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const layer = Otlp.layerJson({
    baseUrl: origin + '/effect', headers: { 'x-test': 'example' },
    tracerExportInterval: '1 hour', metricsExportInterval: '1 hour', loggerExportInterval: '1 hour',
    loggerMergeWithExisting: false, shutdownTimeout: '3 seconds',
    resource: { serviceName: 'chat', serviceVersion: '1.0', attributes: { region: 'west', samples: [1, false, 2.5] } }
  }).pipe(Layer.provide(FetchHttpClient.layer))
  const work = Effect.gen(function* () {
    const current = yield* Effect.currentSpan
    current.attribute('attempt', 3)
    current.event('stage', current.status.startTime + 1n, { step: 'open' })
    const errors = Cause.combine(Cause.fail(new Error('unavailable')), Cause.die(new Error('fallback')))
    const failed = yield* Effect.exit(Effect.failCause(errors).pipe(Effect.withSpan('lookup', {
      kind: 'client', links: [{ span: Tracer.externalSpan(parent), attributes: {} }]
    })))
    assert.ok(Exit.isFailure(failed) && failed.cause.reasons.length === 2)
    yield* Effect.exit(Effect.gen(function* () {
      const cancel = yield* Effect.currentSpan
      const link = { span: Tracer.externalSpan(parent), attributes: { step: 'open' } }
      cancel.addLinks([link, link])
      yield* Effect.interrupt
    }).pipe(Effect.withSpan('cancel')))
    beforeLog = Date.now()
    yield* Effect.logWarning('retry').pipe(Effect.annotateLogs({ target: 'chat', cached: false }))
    afterLog = Date.now()
    yield* Effect.logTrace('first').pipe(Effect.provideService(References.MinimumLogLevel, 'Trace'))
    yield* Effect.logFatal('last')
    const counter = Metric.counter('jobs', { incremental: true, attributes: { route: '/chat', method: 'POST' } })
    yield* Metric.update(counter, 2)
    yield* Metric.update(counter, 3)
    yield* Metric.update(Metric.counter('jobs', { incremental: true, attributes: { route: '/batch', method: 'POST' } }), 8)
    yield* Metric.update(Metric.gauge('waiting'), -8)
    yield* Metric.modify(Metric.gauge('waiting'), 1)
    const latency = Metric.histogram('duration', { description: 'Duration', attributes: { time_unit: 'seconds' }, boundaries: Metric.linearBoundaries({ start: 10, width: 10, count: 3 }) })
    for (const n of [10, 12, 20, 24]) yield* Metric.update(latency, n)
    const distance = Metric.counter('distance')
    for (const n of [2, -5]) yield* Metric.update(distance, n)
    const outcomes = Metric.frequency('outcomes')
    for (const word of ['ok', 'busy', 'ok']) yield* Metric.update(outcomes, word)
    const queue = Metric.summary('queue', { maxSize: 3, maxAge: '1 hour', quantiles: [1, 0, 0.5] })
    for (const n of [5, 40, 15, 7]) yield* Metric.update(queue, n)
    const timer = Metric.timer('elapsed', { boundaries: Metric.exponentialBoundaries({ start: 0.5, factor: 2, count: 4 }) })
    yield* Metric.update(timer, Duration.nanos(1500000n))
    const size = Metric.gauge('size')
    const context = yield* Effect.context()
    const hook = value => ({ get: () => ({ value }), update: () => assert.fail(), modify: () => assert.fail() })
    const stale = Metric.registerUnsafe(size, context, hook(-9))
    Metric.registerUnsafe(size, context, hook(49))
    stale.remove()
    yield* Metric.update(size, 99)
  }).pipe(
    Effect.withSpan('request', { kind: 'server', attributes: { route: '/chat', cached: false, attempt: 2, price: 2.5 } }),
    Effect.withParentSpan(Tracer.externalSpan(parent)), Effect.provide(layer))
  await Effect.runPromise(work)
  const cmd = process.argv.includes('--miri') ? ['miri', '--test'] : ['test', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...cmd, 'libs/opentelemetry', '--filter', 'effect_otlp'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_OTLP: origin + '/derpl' }
  })
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.on('data', data => { output += data; process.stdout.write(data) })
  }
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
  assert.match(output, /^PASS effect_otlp$/m)
  assert.equal(paths.size, 6)
  assert.deepEqual(normalize('derpl'), normalize('effect'))
  console.log('PASS Effect ↔ DerpL OTLP/HTTP JSON across spans, logs, metrics, retry and scope close')
} finally {
  server.closeAllConnections()
  server.close()
}

// IDs and timestamps vary by execution. Check their shape and relationships
// before projecting SDK-independent fields.
function normalize(sdk) {
  // ProtoJSON int64 may arrive as a JSON string or as a safe JSON number.
  const attrs = item => Object.fromEntries(item.attributes.map(({ key, value }) =>
    [key, 'intValue' in value ? { intValue: BigInt(value.intValue) } : value]))
  function group(path, kind, key) {
    const records = paths.get('/' + sdk + '/v1/' + path)
    assert.equal(records.length, path === 'traces' ? 2 : 1)
    if (path === 'traces') assert.equal(records[0].data, records[1].data)
    for (const record of records) {
      assert.equal(record.method, 'POST')
      assert.equal(record.key, 'example')
      assert.match(record.media, /^application\/json/)
    }
    const [resource] = JSON.parse(records[0].data)['resource' + kind]
    assert.equal(attrs(resource.resource)['service.name'].stringValue, 'chat')
    assert.equal(attrs(resource.resource)['service.version'].stringValue, '1.0')
    assert.equal(attrs(resource.resource).region.stringValue, 'west')
    assert.deepEqual(attrs(resource.resource).samples.arrayValue.values, [{ intValue: 1 }, { boolValue: false }, { doubleValue: 2.5 }])
    assert.equal(resource.resource.droppedAttributesCount, 0)
    return resource['scope' + kind][0][key]
  }
  const spans = group('traces', 'Spans', 'spans')
  assert.equal(spans.length, 3)
  const [lookup, cancel, request] = spans
  for (const span of spans) {
    assert.equal(span.traceId, parent.traceId)
    assert.match(span.spanId, /^[0-9a-f]{16}$/)
    assert.notEqual(span.spanId, '0000000000000000')
    assert.ok(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano))
    assert.ok(BigInt(span.startTimeUnixNano) > 1000000000000000000n)
  }
  assert.notEqual(request.spanId, lookup.spanId)
  assert.equal(request.parentSpanId, parent.spanId)
  assert.equal(lookup.parentSpanId, request.spanId)
  assert.equal(request.status.code, 0)
  assert.equal(cancel.name, 'cancel')
  assert.equal(cancel.parentSpanId, request.spanId)
  assert.deepEqual(cancel.status, { code: 0 })
  assert.deepEqual(attrs(cancel), { 'effect.fiber.interrupted': { boolValue: true } })
  assert.deepEqual(cancel.events, [])
  assert.deepEqual(cancel.links.map(l => [l.traceId, l.spanId, attrs(l)]),
    Array(2).fill([parent.traceId, parent.spanId, { step: { stringValue: 'open' } }]))
  assert.deepEqual(lookup.status, { code: 2, message: 'unavailable' })
  assert.deepEqual(lookup.events.map(event => attrs(event)['exception.message'].stringValue),
    ['unavailable', 'fallback'])
  const logs = group('logs', 'Logs', 'logRecords')
  assert.equal(logs.length, 3)
  const [log] = logs
  assert.equal(log.traceId, request.traceId)
  assert.equal(log.spanId, request.spanId)
  const observed = BigInt(log.observedTimeUnixNano)
  const event = BigInt(log.timeUnixNano)
  // OtlpLogger uses Date for the event but projects the monotonic clock
  // from a millisecond wall-time anchor for observation. The latter can
  // precede the former by a fraction of a millisecond.
  if (sdk === 'effect') {
    assert.equal(event % 1_000_000n, 0n)
    assert.ok(event >= BigInt(beforeLog) * 1_000_000n)
    assert.ok(event <= BigInt(afterLog) * 1_000_000n)
  } else {
    assert.equal(observed, event)
  }
  assert.ok(observed >= BigInt(request.startTimeUnixNano))
  assert.ok(observed <= BigInt(request.endTimeUnixNano))
  const metrics = group('metrics', 'Metrics', 'metrics')
  assert.equal(metrics.length, 8)
  const { sum: distance } = metrics.find(m => m.name === 'distance')
  const { sum: outcomes } = metrics.find(m => m.name === 'outcomes')
  const { summary } = metrics.find(m => m.name === 'queue')
  const elapsed = metrics.find(m => m.name === 'elapsed')
  const [timer] = elapsed.histogram.dataPoints
  const [queue] = summary.dataPoints
  assert.equal(BigInt(request.events[0].timeUnixNano), BigInt(request.startTimeUnixNano) + 1n)
  const { sum } = metrics.find(m => m.name === 'jobs')
  const { gauge } = metrics.find(m => m.name === 'waiting')
  const { histogram, unit, description } = metrics.find(m => m.name === 'duration')
  const { gauge: size } = metrics.find(m => m.name === 'size')
  assert.equal(sum.isMonotonic, true)
  assert.equal(sum.aggregationTemporality, 2)
  assert.equal(histogram.aggregationTemporality, 2)
  assert.equal(sum.dataPoints.length, 2)
  const [duration] = histogram.dataPoints
  const value = point => Number(point.asInt ?? point.asDouble)
  return {
    spans: spans.map(({ name, kind, attributes }) => ({ name, kind, attrs: attrs({ attributes }) })),
    link: lookup.links.map(({ traceId, spanId }) => ({ traceId, spanId })),
    stage: [request.events[0].name, attrs(request.events[0])],
    error: [lookup.status.message, lookup.events[0].name, attrs(lookup.events[0])['exception.message']],
    levels: logs.map(item => [item.severityNumber, item.severityText.toUpperCase(), item.body.stringValue]),
    log: [log.severityNumber, log.severityText.toUpperCase(), log.body, attrs(log).target, attrs(log).cached],
    counts: sum.dataPoints.map(p => [attrs(p), value(p)]),
    waiting: value(gauge.dataPoints[0]),
    size: value(size.dataPoints[0]),
    duration: [unit, description, attrs(duration), Number(duration.count), duration.sum, duration.min, duration.max, duration.bucketCounts.map(Number), duration.explicitBounds],
    elapsed: [elapsed.unit, attrs(timer), timer.sum, timer.explicitBounds, timer.bucketCounts.map(Number)],
    distance: [distance.isMonotonic, value(distance.dataPoints[0])],
    outcomes: [outcomes.isMonotonic, outcomes.dataPoints.map(p => [attrs(p).key, value(p)])],
    queue: [Number(queue.count), queue.sum, queue.quantileValues]
  }
}
