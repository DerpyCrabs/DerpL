import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { ConfigProvider, Duration, Effect: E, Layer, Result } = await import(req.resolve('effect'))
const { FetchHttpClient, Headers } = await import(req.resolve('effect/http'))
const { Otlp, OtlpExporter, OtlpSerialization } = await import(req.resolve('effect/observability'))

const past = 'Sunday, 06-Nov-94 08:49:37 GMT'
const delay = value => {
  const hint = Headers.parseRetryAfter(value)
  if (Result.isFailure(hint)) return undefined
  return Duration.toMillis(Headers.retryAfterDelay(hint.success, 784111776750))
}
assert.deepEqual([
  'Sun, 06 Nov 1994 08:49:37 GMT', past, 'mon nOv  6 08:49:37 1994',
  'Sun, 06 Nov 1994 08:49:60 GMT', 'Sun, 31 Feb 1994 08:49:37 GMT',
  'Sunday, 06-Nov-70 08:49:37 GMT', ' 7 ', '1.5'
].map(delay), [250, 250, 250, 23250, undefined, 0, 7000, undefined])

const capture = () => ({ logs: [], traces: [], waits: [], gates: new Map() })
const records = { effect: capture(), derp: capture() }
const reply = (res, code = 200) =>
  res.writeHead(code, { 'content-type': 'application/json', 'retry-after': past }).end('{}')
function advance(state) {
  for (const [name, res] of state.gates) {
    if (name === 'held') {
      if (!state.log || !state.trace) continue
      reply(res)
    } else {
      if (name !== 'start' && !state.logs.some(batch => batch[0] === name)) continue
      // Push halfway through a hypothetical idle timer. A newly armed
      // interval must still wait the full 500 ms after this gate opens.
      setTimeout(() => {
        state.start = Date.now()
        reply(res)
      }, name === 'again' ? 0 : 260)
    }
    state.gates.delete(name)
  }
}
const server = createServer(async (req, res) => {
  const [, sdk, path, signal] = req.url.split('/')
  const state = records[sdk]
  if (path === 'release') {
    reply(state.log, 400)
    reply(state.trace)
    return reply(res)
  }
  if (path !== 'v1') {
    state.gates.set(path, res)
    return advance(state)
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString()
  const data = JSON.parse(raw)
  if (signal === 'logs') {
    const names = data.resourceLogs[0].scopeLogs[0].logRecords.map(record => record.body.stringValue)
    state.logs.push(names)
    if (names[0] === 'a') {
      if (!state.retry) {
        state.retry = raw
        return reply(res, 429)
      }
      assert.equal(raw, state.retry)
      state.log = res
    } else {
      state.waits.push(Date.now() - state.start)
      reply(res)
    }
  } else {
    assert.equal(signal, 'traces')
    state.traces.push(data.resourceSpans[0].scopeSpans[0].spans.map(span => span.name))
    if (state.traces.length === 1) state.trace = res
    else reply(res)
  }
  advance(state)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const env = sdk => ({
  OTEL_EXPORTER_OTLP_ENDPOINT: origin + '/' + sdk, OTEL_SERVICE_NAME: 'dispatch',
  OTEL_LOGS_EXPORTER: 'otlp', OTEL_TRACES_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none',
  OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '2', OTEL_BSP_MAX_QUEUE_SIZE: '3', OTEL_BSP_SCHEDULE_DELAY: '3600000',
  OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: '2', OTEL_BLRP_MAX_QUEUE_SIZE: '2', OTEL_BLRP_SCHEDULE_DELAY: '500'
})
try {
  const drops = []
  const layer = Otlp.layerFromConfig({
    concurrency: 1, loggerMergeWithExisting: false, onDrop: n => drops.push(n)
  }).pipe(Layer.provide([
    FetchHttpClient.layer, OtlpSerialization.layerJson,
    Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: env('effect') }))
  ]))
  const gate = name => E.promise(() => fetch(origin + '/effect/' + name).then(res => res.text()))
  const span = name => E.void.pipe(E.withSpan(name))
  await E.runPromise(E.gen(function* () {
    const registry = yield* OtlpExporter.Flusher
    yield* gate('start')
    yield* E.logInfo('idle')
    yield* gate('idle')
    yield* E.logInfo('again')
    yield* gate('again')
    yield* E.logInfo('a')
    yield* E.logInfo('b')
    yield* span('one')
    yield* span('two')
    yield* gate('held')
    for (const name of ['c', 'd', 'overflow']) yield* E.logInfo(name)
    for (const name of ['three', 'four', 'tail', 'overflow']) yield* span(name)
    assert.deepEqual(drops, [1, 1])
    yield* gate('release')
    yield* registry.flush
    yield* E.logInfo('disabled')
    assert.deepEqual(drops, [1, 1])
    yield* span('final')
  }).pipe(E.provide(layer), E.timeout('10 seconds')))
  const args = process.argv.includes('--miri') ? ['miri', '--test'] : ['test', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, 'libs/opentelemetry', '--filter', 'otlp_dispatch'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 90000,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('OTEL_'))),
      ...env('derp'), DERP_OTLP_DISPATCH: origin + '/derp' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  process.stdout.write(output)
  assert.equal(status, 0, JSON.stringify({ logs: records.derp.logs, traces: records.derp.traces, waits: records.derp.waits }))
  assert.match(output, /^PASS otlp_dispatch$/m)
  for (const state of Object.values(records)) {
    assert.deepEqual(state.logs, [['idle'], ['again'], ['a', 'b'], ['a', 'b']])
    assert.deepEqual(state.traces, [['one', 'two'], ['three', 'four'], ['tail'], ['final']])
    assert.ok(state.waits.every(ms => ms >= 460), JSON.stringify(state.waits))
  }
  console.log('PASS OTLP queue limits, thresholds, idle intervals, overflow, HTTP dates and signal cooldown')
} finally {
  server.closeAllConnections()
  server.close()
}
