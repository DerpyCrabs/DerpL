import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Clock, Duration, Effect: E, Fiber, Layer, Logger, Metric } = await import(req.resolve('effect'))
const { HttpBody, HttpClient, HttpClientResponse } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpLogger, OtlpSerialization } = await import(req.resolve('effect/observability'))

async function reference() {
  const url = 'http://localhost:4318/v1/logs'
  const make = options => OtlpExporter.make({
    url, label: 'OtlpExporterTest', exportInterval: Duration.infinity,
    shutdownTimeout: '3 seconds', body: () => [HttpBody.empty, E.void], ...options
  })
  const provide = (client, program) => E.scoped(program).pipe(
    E.provideService(HttpClient.HttpClient, client), E.provide(OtlpExporter.layerFlusher))
  const success = HttpClient.make(request => E.succeed(HttpClientResponse.fromWeb(request, new Response())))
  const batches = []
  const capture = items => { batches.push(items); return [HttpBody.empty, E.void] }
  let active = 0
  const runtime = { recordFiberStart() { active++ }, recordFiberEnd() { active-- } }
  await E.runPromise(provide(success, E.gen(function* () {
    const exporter = yield* make({ maxBatchSize: 2, body: capture })
    const { flush } = yield* OtlpExporter.Flusher
    assert.equal(active, 0)
    exporter.push(1)
    yield* flush
    assert.deepEqual(batches, [[1]])
    exporter.push(2)
    exporter.push(3)
    for (let i = 0; i < 3; i++) yield* E.yieldNow
    assert.equal(active, 0)
    assert.deepEqual(batches, [[1],[2,3]])
    exporter.push(4)
  })).pipe(E.provideService(Metric.FiberRuntimeMetrics,runtime)))
  assert.deepEqual(batches, [[1],[2,3],[4]])

  batches.length = 0
  let dropped = 0
  await E.runPromise(provide(success, E.gen(function* () {
    const single = yield* make({ maxBatchSize: 1.5, concurrency: NaN, body: capture })
    single.push(1)
    single.push(2)
    const bounded = yield* make({ maxBatchSize: 'disabled', maxQueueSize: NaN, onDrop: n => { dropped += n } })
    for (let i = 0; i < 2049; i++) bounded.push(i)
  })))
  assert.deepEqual(batches, [[1],[2]])
  assert.equal(dropped, 1)

  for (const filtered of [false,true]) {
    const responses = []
    const raw = HttpClient.make(request => {
      const response = new Response('body', { status: responses.length ? 200 : 429, headers: { 'retry-after': '1' } })
      responses.push(response)
      return E.succeed(HttpClientResponse.fromWeb(request,response))
    })
    await E.runPromise(provide(filtered ? HttpClient.filterStatusOk(raw) : raw, E.gen(function* () {
      const exporter = yield* make({ maxBatchSize: 10 })
      exporter.push(1)
      const waiter = yield* E.forkChild((yield* OtlpExporter.Flusher).flush)
      for (let i = 0; i < 3; i++) yield* E.yieldNow
      assert.deepEqual(responses.map(r => r.bodyUsed), [true])
      yield* Fiber.join(waiter)
      assert.deepEqual(responses.map(r => r.bodyUsed), [true,true])
    })))
  }

  let now = 0
  const clock = Object.assign(Object.create(E.runSync(Clock.Clock)), { currentTimeMillisUnsafe: () => now })
  let rejected = 0
  const client = HttpClient.make(request => {
    rejected++
    return E.succeed(HttpClientResponse.fromWeb(request,new Response(null,{status:400})))
  })
  const observed = []
  const observer = Logger.make(({ logLevel }) => observed.push(logLevel))
  const logs = OtlpLogger.layer({ url, resource: { serviceName: 'test' }, mergeWithExisting: true,
    exportInterval: '1 hour' }).pipe(Layer.provide(OtlpSerialization.layerJson),
      Layer.provide(Layer.succeed(HttpClient.HttpClient,client)))
  await E.runPromise(E.gen(function* () {
    const { flush } = yield* OtlpExporter.Flusher
    yield* E.logInfo('first batch')
    yield* flush
    assert.deepEqual(observed, ['Info','Warn'])
    now = 60000
    yield* flush
  }).pipe(E.provide(logs), E.provide(Logger.layer([observer],{mergeWithExisting:false})),
    E.provideService(Clock.Clock,clock)))
  assert.equal(rejected, 1)
  assert.deepEqual(observed, ['Info','Warn'])
  console.log('PASS Effect 4.2.1 idle workers, numeric limits, response drains and merged warning')
}

await reference()

const clean = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !key.startsWith('OTEL_') && !key.startsWith('DERP_WIRE_')))
const attempts = new Map()
const requests = []
const slots = []
const gates = new Map()
let flushed
let peak = 0
const finish = (res, code = 200) => res.writeHead(code).end('body')
function advance() {
  for (const [path, res] of gates) {
    if (path === '/scheduled' && requests.length >= 3 ||
        path === '/first' && slots.length >= 1 ||
        path === '/second' && slots.length >= 2 ||
        path === '/retry' && slots.length >= 4) {
      gates.delete(path)
      finish(res)
    }
  }
}

const server = createServer(async (req, res) => {
  const path = req.url
  if (req.method === 'GET') {
    if (path === '/flushed') {
      flushed = requests.slice()
      return finish(res)
    }
    gates.set(path, res)
    if (path === '/retry') {
      finish(slots[0].res, 500)
      // No request can claim the retrying slot during the backoff.
      setTimeout(() => {
        assert.equal(slots.length, 2)
        finish(slots[1].res)
      }, 100)
    }
    advance()
    return
  }
  assert.equal(req.method, 'POST')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const headers = req.headers
  const body = headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw
  const record = { path, headers, raw, body, time: Date.now(), socket: req.socket }
  const key = path.split('/')[1]
  if (key === 'slots') {
    slots.push({ ...record, res })
    peak = Math.max(peak, slots.filter(x => !x.res.writableEnded).length)
    if (slots.length === 4) {
      finish(slots[3].res)
      finish(slots[2].res)
    } else if (slots.length > 4) finish(res)
    advance()
    return
  }
  if (path.startsWith('/v1/') || path === '/custom') {
    requests.push(record)
    advance()
    return finish(res)
  }
  if (!attempts.has(key)) attempts.set(key, [])
  const calls = attempts.get(key)
  calls.push(record)
  if (key === 'broken' || key === 'strict') {
    res.writeHead(200, { 'content-length': 20, connection: 'close' }).end('cut')
    return
  }
  if (key === 'fail') return finish(res, 500)
  if (key === 'refused') return finish(res, 400)
  if (calls.length > 1) return finish(res)
  if (key === 'hint') {
    res.writeHead(429, { 'retry-after': '1', 'content-length': 20, connection: 'close' }).end('cut')
    return
  }
  const hint = { numeric: '2', raw: '1', filtered: '1', date: new Date(record.time + 4000).toUTCString(),
    text: 'soon', negative: '-5', gzip: '1' }[key]
  if (hint !== undefined) res.setHeader('retry-after', hint)
  if (key === 'date') record.due = Date.parse(hint)
  res.writeHead(429)
  res.write('read')
  setTimeout(() => res.end(' me'), 30)
})
server.keepAliveTimeout = 15000
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
async function run(filter, env) {
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test','libs/opentelemetry','--filter',filter], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)), env: { ...clean, ...env }
  })
  let output = ''
  for (const stream of [child.stdout,child.stderr]) stream.on('data', chunk => { output += chunk })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.ok(output.includes('PASS ' + filter), output)
}

async function retries() {
  await run('otlp_wire_retries', { DERP_WIRE_RETRIES: origin })
  const pair = key => {
    const calls = attempts.get(key)
    assert.equal(calls.length, 2, key)
    return calls[1].time - calls[0].time
  }
  const numeric = attempts.get('numeric')
  assert.equal(numeric[0].headers['user-agent'], 'my-app/1.0 OTel-OTLP-Exporter-DerpL-OtlpExporterTest/0.1.0')
  assert.ok(pair('numeric') >= 2000 && pair('numeric') < 3000)
  assert.ok(pair('date') > 2500 && Math.abs(attempts.get('date')[1].time - attempts.get('date')[0].due) < 800)
  assert.ok(pair('text') >= 5000 && pair('text') < 6000)
  assert.ok(pair('negative') >= 5000 && pair('negative') < 6000)
  assert.ok(pair('missing') >= 5000 && pair('missing') < 6000)
  // Reuse across both attempts and the next request requires both drains.
  assert.equal(numeric[0].socket, numeric[1].socket)
  assert.equal(numeric[1].socket, attempts.get('raw')[0].socket)
  for (const [mode, next] of [['raw','filtered'], ['filtered','date']]) {
    const calls = attempts.get(mode)
    assert.ok(pair(mode) >= 1000 && pair(mode) < 2000, mode)
    assert.equal(calls[0].socket, calls[1].socket)
    assert.equal(calls[1].socket, attempts.get(next)[0].socket)
    assert.deepEqual(calls.map(x => x.body.toString()), ['1','1'])
  }
  assert.equal(numeric[0].headers['content-encoding'], undefined)
  const gzip = attempts.get('gzip')
  assert.ok(pair('gzip') >= 1000)
  assert.equal(gzip[0].headers['content-encoding'], 'gzip')
  assert.equal(gzip[1].headers['content-encoding'], 'gzip')
  assert.equal(gzip[0].body.toString(), '1' + 'compression-service-'.repeat(150))
  assert.deepEqual(gzip[0].raw, gzip[1].raw)
  assert.deepEqual(attempts.get('broken').map(x => x.body.toString()), ['1','2'])
  assert.ok(pair('hint') >= 1000 && pair('hint') < 2000)
  assert.equal(attempts.get('refused').length, 1)
  assert.equal(attempts.get('fail').length, 4)
  assert.ok(attempts.get('strict').length >= 1)
  console.log('PASS collector retry delays, response drains, truncation, cooldown and gzip replay')
}

async function concurrency() {
  await run('otlp_wire_slots', { DERP_WIRE_RETRIES: origin })
  assert.deepEqual(slots.map(x => x.body.toString()), ['12','34','56','12','7'])
  assert.equal(peak, 2)
  console.log('PASS pending bound and retry slot occupancy')
}

const signals = ['logs','metrics','traces']
const large = 'compression-service-'.repeat(150)
async function layer(mode, extra = {}) {
  requests.length = 0
  flushed = undefined
  await run('otlp_wire_layer', {
    DERP_WIRE_LAYER: mode, OTEL_SERVICE_NAME: large, OTEL_EXPORTER_OTLP_ENDPOINT: origin,
    OTEL_BLRP_SCHEDULE_DELAY: '3600000', OTEL_BSP_SCHEDULE_DELAY: '3600000', OTEL_METRIC_EXPORT_INTERVAL: '3600000',
    ...(mode === 'endpoint' ? {} : { OTEL_LOGS_EXPORTER: 'console, OTLP', OTEL_METRICS_EXPORTER: ' otlp ', OTEL_TRACES_EXPORTER: 'otlp' }),
    ...extra
  })
  if (mode.startsWith('invalid')) assert.deepEqual(requests, [])
  else assert.ok(flushed, mode)
  return flushed
}
const paths = () => flushed.map(x => x.path).sort()
const read = path => flushed.find(x => x.path === path)
const json = path => JSON.parse(read(path).body)
function checkEncoding(format, compressed) {
  assert.equal(flushed.length, 3)
  for (const signal of signals) {
    const { headers, body } = read('/v1/' + signal)
    assert.equal(headers['content-type'], format === 'protobuf' ? 'application/x-protobuf' : 'application/json')
    assert.equal(headers['content-encoding'], compressed.includes(signal) ? 'gzip' : undefined)
    assert.ok(body.includes(large), signal)
  }
}
async function layers() {
  for (const mode of ['json','json-gzip','protobuf']) {
    await layer(mode)
    assert.deepEqual(paths(), ['/v1/logs','/v1/metrics','/v1/traces'])
    checkEncoding(mode, mode === 'json' ? [] : signals)
  }
  await layer('override', { OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip', OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: 'none',
    OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'gzip', OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'authorization=Bearer%20token,x-comma=comma%2Cvalue' })
  checkEncoding('json', ['metrics','traces'])
  assert.equal(read('/v1/traces').headers.authorization, 'Bearer token')
  assert.equal(read('/v1/traces').headers['x-comma'], 'comma,value')
  await layer('invalid', { OTEL_EXPORTER_OTLP_COMPRESSION: 'brotli' })
  await layer('invalid', { OTEL_EXPORTER_OTLP_COMPRESSION: 'brotli', OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: 'none',
    OTEL_EXPORTER_OTLP_TRACES_COMPRESSION: 'none', OTEL_EXPORTER_OTLP_METRICS_COMPRESSION: 'none' })
  await layer('invalid-logs', { OTEL_EXPORTER_OTLP_COMPRESSION: 'gzip', OTEL_EXPORTER_OTLP_LOGS_COMPRESSION: 'brotli' })
  await layer('config', {
    OTEL_SERVICE_NAME: 'otel-config-test', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: origin + '/custom',
    OTEL_EXPORTER_OTLP_HEADERS: 'x-shared=shared,authorization=Basic%20dXNlcjpwYXNzd29yZA==',
    OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'x-signal=logs', OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: '1',
    OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '1', OTEL_METRIC_EXPORT_INTERVAL: '1000',
    OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'delta'
  })
  assert.deepEqual(paths(), ['/custom','/v1/metrics','/v1/traces'])
  assert.equal(read('/custom').headers['x-signal'], 'logs')
  assert.equal(read('/custom').headers['x-shared'], undefined)
  assert.equal(read('/custom').headers.authorization, undefined)
  for (const signal of ['metrics','traces']) {
    assert.equal(read('/v1/' + signal).headers['x-shared'], 'shared')
    assert.equal(read('/v1/' + signal).headers.authorization, 'Basic dXNlcjpwYXNzd29yZA==')
  }
  const metrics = json('/v1/metrics').resourceMetrics[0].scopeMetrics[0].metrics
  assert.equal(metrics.find(m => m.name === 'otel_config_counter').sum.aggregationTemporality, 1)
  await layer('queue', { OTEL_METRICS_EXPORTER: 'none', OTEL_BLRP_MAX_QUEUE_SIZE: '2', OTEL_BSP_MAX_QUEUE_SIZE: '2',
    OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: '10', OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '10' })
  assert.deepEqual(json('/v1/logs').resourceLogs[0].scopeLogs[0].logRecords.map(x => x.body.stringValue), ['first','second'])
  assert.deepEqual(json('/v1/traces').resourceSpans[0].scopeSpans[0].spans.map(x => x.name), ['first','second'])
  await layer('subset', { OTEL_TRACES_EXPORTER: 'none' })
  assert.deepEqual(paths(), ['/v1/logs','/v1/metrics'])
  assert.deepEqual(await layer('disabled', { OTEL_SDK_DISABLED: 'true' }), [])
  assert.equal(requests.length, 0)
  assert.deepEqual(await layer('tracer', { OTEL_SDK_DISABLED: 'true' }), [])
  assert.deepEqual(await layer('endpoint'), [])
  assert.deepEqual(requests, [])
  console.log('PASS configured and explicit OTLP layers, shared flush, headers, queue limits and compression')
}
try {
  await layers()
  await concurrency()
  await retries()
} finally {
  server.close()
  server.closeAllConnections()
}
