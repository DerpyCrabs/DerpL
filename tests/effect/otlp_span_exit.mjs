import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Cause, Clock, Context, Effect, Exit, Layer, Logger, References, Tracer } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { Otlp, OtlpSerialization: S } = await import(req.resolve('effect/observability'))
const parent = Tracer.externalSpan({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' })
const key = Context.Service('private')
const cause = Cause.fromReasons([Cause.makeInterruptReason(5), Cause.makeFailReason({ name: 'QueueError', message: 'closed' }),
  Cause.makeDieReason(0), Cause.makeDieReason(17)])
const body = 'x'.repeat(4095) + '!'
const observed = []
const audit = Logger.make(options => {
  observed.push(Logger.formatStructured.log(options))
  if (options.logLevel === 'Warn') assert.deepEqual(options.cause.reasons.map(reason), ['I5','QueueError/closed','D17','D17'])
})
const exercise = emit => Effect.gen(function* () {
  const link = { span: parent, attributes: { attempt: 1 } }
  const span = yield* Effect.makeSpan('receive', { parent, kind: 'consumer', attributes: { attempt: 1 },
    annotations: Context.make(key, 81), links: [link, link] })
  assert.equal(Context.get(span.annotations, key), 81)
  span.attribute('attempt', 2)
  span.addLinks([link, link])
  span.event('exception', 101n, { 'exception.message': 'manual' })
  for (let n = 102n; n < 105n; n++) span.event('step', n, link.attributes)
  if (emit) yield* Effect.gen(function* () {
    assert.equal((yield* Logger.CurrentLoggers).size, 2)
    yield* Effect.logError(body, cause).pipe(
      Effect.annotateLogs({ attempt: 2, 'exception.message': false, 'exception.stacktrace': 1 }))
    const more = Cause.fromReasons([Cause.makeDieReason(17), Cause.makeDieReason(17)])
    yield* Effect.logWarning(Cause.interrupt(5), 'retry', Cause.fail({ name: 'QueueError', message: 'closed' }), -7, more, false).pipe(
      Effect.withLogSpan('work'),
      Effect.provideService(References.CurrentLogSpans, [['query',123009], ['work',122989]]),
      Effect.annotateLogs({ 'effect.log_span.work': false, 'effect.fiberId': -1, cached: true }))
    yield* Effect.logInfo(Cause.interrupt(5))
  }).pipe(Effect.withParentSpan(span), Effect.withLogger(audit))
  span.end(span.status.startTime, Exit.failCause(cause))
  span.event('late', 105n)
  span.addLinks([link])
  span.attribute('late', true)
  span.end(99n, Exit.void)
  const ack = yield* Effect.makeSpan('ack', { parent: span })
  ack.end(ack.status.startTime, Exit.succeed(42))
  const cancel = yield* Effect.makeSpan('cancel', { parent: span })
  cancel.end(cancel.status.startTime, Exit.interrupt(7))
  return [span, ack, cancel]
})
const [native, ack, cancel] = await Effect.runPromise(exercise(false))
assert.ok(native instanceof Tracer.NativeSpan)
assert.deepEqual([...native.attributes], [['attempt', 2]])
const reason = r => r._tag === 'Interrupt' ? 'I' + r.fiberId :
  r._tag === 'Fail' ? r.error.name + '/' + r.error.message : 'D' + r.defect
const retained = ['retained', ...native.links.map(l => l.span === parent ? 'L' : '?'), ...native.events.map(e => e[0]),
  ...native.status.exit.cause.reasons.map(reason), 'S' + ack.status.exit.value, reason(cancel.status.exit.cause.reasons[0])].join(' ')

const data = { derp: {}, effect: {} }
const binary = {}
const server = createServer(async (req, res) => {
  const [, sdk, , signal] = req.url.split('/')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  const proto = req.headers['content-type'] === 'application/x-protobuf'
  if (!proto && signal === 'logs' && data[sdk].logs) {
    data[sdk].excluded = JSON.parse(bytes).resourceLogs[0].scopeLogs[0].logRecords[0]
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    return
  }
  if (proto) binary[signal] = bytes
  else data[sdk][signal] = JSON.parse(bytes)
  // Keep the first snapshot pending until it has also gone through the other codec.
  const reject = sdk === 'derp' && (!proto || !data.derp[signal])
  res.writeHead(reject ? 503 : 200, { 'content-type': req.headers['content-type'] }).end(proto ? '' : '{}')
})

function normalize({ traces, logs, excluded }) {
  const spans = traces.resourceSpans[0].scopeSpans[0].spans
  const records = logs.resourceLogs[0].scopeLogs[0].logRecords
  assert.deepEqual(spans.map(s => s.name), ['receive', 'ack', 'cancel'])
  assert.deepEqual(spans.map(s => s.parentSpanId), [parent.spanId, spans[0].spanId, spans[0].spanId])
  assert.equal(records.length, 3)
  assert.equal(records[0].spanId, spans[0].spanId)
  assert.equal(records[0].traceId, parent.traceId)
  assert.equal(records[0].body.stringValue, body)
  const fields = item => Object.fromEntries(item.attributes.map(({ key, value }) =>
    [key, value.intValue === undefined ? value : Number(value.intValue)]))
  const entries = [...records, excluded].map((record, index) => {
    const { traceId, spanId, attributes, ...rest } = record
    assert.equal(spanId, index === 3 ? undefined : spans[0].spanId)
    assert.equal(traceId, index === 3 ? undefined : parent.traceId)
    assert.equal(new Set(attributes.map(a => a.key)).size, attributes.length)
    assert.ok(fields(record)['effect.fiberId'] >= 0)
    return [rest, attributes.map(a => a.key === 'effect.fiberId' ? a.key : a)]
  })
  assert.equal(fields(records[1])['effect.log_span.work'], 11)
  assert.equal(fields(records[1])['effect.log_span.query'], -9)
  assert.deepEqual(fields(excluded)['effect.log_span.work'], { boolValue: false })
  return [spans.map(s => {
    assert.equal(s.startTimeUnixNano, s.endTimeUnixNano)
    assert.equal(s.traceId, parent.traceId)
    assert.deepEqual([s.droppedAttributesCount, s.droppedEventsCount, s.droppedLinksCount], [0, 0, 0])
    return [s.kind, s.status, fields(s), s.links.map(l => [l.spanId, l.traceId, fields(l), l.droppedAttributesCount]),
      s.events.map(e => [e.name, e.timeUnixNano === s.endTimeUnixNano ? 'end' : e.timeUnixNano, fields(e), e.droppedAttributesCount])]
  }), entries]
}

server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const live = Effect.runSync(Clock.Clock)
  const clock = {
    currentTimeMillis: Effect.succeed(123000), currentTimeMillisUnsafe: () => 123000,
    currentTimeNanos: Effect.succeed(123000000007n), currentTimeNanosUnsafe: () => 123000000007n,
    monotonicTimeNanos: live.monotonicTimeNanos, monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    sleep: duration => live.sleep(duration)
  }
  const layer = loggerExcludeLogSpans => Otlp.layerJson({ baseUrl: origin + '/effect', resource: { serviceName: 'worker' },
    tracerExportInterval: '1 hour', loggerExportInterval: '1 hour', metricsExportInterval: '1 hour',
    loggerExcludeLogSpans }).pipe(Layer.provide(FetchHttpClient.layer))
  await Effect.runPromise(exercise(true).pipe(Effect.provide(layer(false)), Effect.provide(Logger.layer([audit])),
    Effect.provideService(Clock.Clock, clock)))
  await Effect.runPromise(Effect.logInfo('excluded').pipe(Effect.withLogSpan('work'),
    Effect.annotateLogs('effect.log_span.work', false), Effect.provide(layer(true)), Effect.provide(Logger.layer([])),
    Effect.provideService(Clock.Clock, clock)))
  const expected = normalize(data.effect)
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test','libs/opentelemetry','--filter','otlp_span_exit'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DERP_SPAN_EXIT: origin + '/derp' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS otlp_span_exit$/m)
  assert.equal(output.split('\n').find(line => line.startsWith('retained ')), retained)
  const structured = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.deepEqual(structured, observed.map(event => ({ ...event, fiberId: '#47' })))
  assert.deepEqual(normalize(data.derp), expected)
  const codec = Effect.runSync(S.OtlpSerialization.pipe(Effect.provide(S.layerProtobuf)))
  for (const signal of ['traces', 'logs']) {
    const encoded = Buffer.from(codec[signal](data.derp[signal]).body)
    assert.ok(encoded.equals(binary[signal]), signal + ' differs at ' + encoded.findIndex((byte, i) => byte !== binary[signal][i]))
  }
  console.log('PASS native span exits, OTLP exceptions, links, merged loggers, timers, cause arguments and protobuf replay')
} finally {
  server.closeAllConnections()
  server.close()
}
