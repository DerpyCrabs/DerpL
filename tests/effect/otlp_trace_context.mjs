import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Cause, Clock, Context, Effect, Exit, Layer, Option, Tracer } = await import(req.resolve('effect'))
const { FetchHttpClient, Headers, HttpTraceContext } = await import(req.resolve('effect/http'))
const { OtlpTracer, OtlpSerialization: S } = await import(req.resolve('effect/observability'))
const parentState = 'acme=one,9@sys=hello world'
const jobState = 'local=job,' + parentState
const decode = (traceparent, tracestate) =>
  Option.getOrThrow(HttpTraceContext.w3c(Headers.fromInput({ traceparent, tracestate })))
const parent = decode('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-83', parentState)
const other = decode('00-0000000000000000123456789abcdef0-0102030405060708-fe', 'linked=other')
assert.equal(parent.sampled, true)
assert.equal(other.sampled, false)
const key = Context.Service("private")
const calls = []
const phases = []
const custom = Tracer.make({
  span(options) {
    assert.equal(options.kind, 'internal')
    assert.equal(options.startTime, 0n)
    assert.equal(options.attributes, undefined)
    if (options.root) {
      assert.equal(options.parent.value, parent)
      assert.equal(Context.get(options.annotations, key), 9)
      assert.deepEqual(options.links.map(link => link.span), [parent, other, parent, other])
    }
    calls.push(options.name + (options.sampled ? '+' : '-'))
    const span = new Tracer.NativeSpan(options)
    const attribute = span.attribute.bind(span)
    span.attribute = (name, value) => {
      if (span.status._tag === 'Started') calls.push(name + value)
      attribute(name, value)
    }
    return span
  },
  context(primitive, fiber) {
    const active = fiber.cache.span?.name
    phases.push(['enter', active])
    try { return primitive['~effect/Effect/evaluate'](fiber) }
    finally { phases.push(['leave', active]) }
  }
})
const snapshot = await Effect.runPromise(Effect.context().pipe(
  Effect.withTracer(custom), Effect.withTracerTiming(false),
  Effect.provideService(Tracer.CurrentTraceLevel, 'Debug'),
  Effect.provideService(Tracer.MinimumTraceLevel, 'Warn')))
assert.equal(Effect.runSync(Tracer.CurrentTraceLevel), 'Info')
await Effect.runPromise(Effect.gen(function* () {
  assert.equal(yield* Effect.tracer, custom)
  yield* Effect.useSpan('low', () => Effect.void)
  yield* Effect.useSpan('equal', { level: 'Warn' }, () => Effect.void)
  let ended
  const exit = yield* Effect.exit(Effect.gen(function* () {
    yield* Effect.useSpan('none', () => Effect.void)
    yield* Effect.gen(function* () {
      ended = yield* Effect.currentSpan
      ended.event('a', 3n, { x: 2, z: 2 })
      ended.event('a', 5n)
      yield* Effect.fail(17)
    }).pipe(Effect.withSpan('forced', { parent, root: true, sampled: true, level: 'Trace',
      attributes: { x: 2, z: 2 }, annotations: Context.make(key, 9),
      links: [parent, other].map(span => ({ span, attributes: { x: 2, z: 2 } })) }))
  }).pipe(Effect.provideService(Tracer.CurrentTraceLevel, 'None'),
    Effect.provideService(Tracer.MinimumTraceLevel, 'None'), Effect.annotateSpans('x', 1),
    Effect.linkSpans([parent, other])))
  assert.ok(Exit.isFailure(exit) && Exit.isFailure(ended.status.exit))
  assert.equal(yield* Tracer.CurrentTraceLevel, 'Debug')
  ended.event('ignored', 6n)
  ended.attribute('x', 1)
  assert.deepEqual([...ended.attributes], [['x', 2], ['z', 2]])
  assert.deepEqual(ended.events, [['a', 3n, { x: 2, z: 2 }], ['a', 5n, {}]])
  const child = yield* Effect.makeSpan('child').pipe(Effect.withParentSpan(ended), Effect.withTracer(Tracer.nativeTracer))
  assert.equal(child.parent.value, ended)
  child.end(0n, Exit.void)
  yield* Effect.useSpan('restored', () => Effect.void)
}).pipe(Effect.provideContext(snapshot)))
const forcedPhases = phases.filter(([, name]) => name === 'forced')
assert.ok(forcedPhases.length > 0)
assert.equal(forcedPhases.filter(([phase]) => phase === 'enter').length, forcedPhases.length / 2)

const start = 1700000000123456789n
const max = (1n << 64n) - 1n
const live = Effect.runSync(Clock.Clock)
let now
const clock = {
  currentTimeMillis: live.currentTimeMillis, currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
  currentTimeNanos: Effect.sync(() => now), currentTimeNanosUnsafe: () => now,
  monotonicTimeNanos: live.monotonicTimeNanos, monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
  sleep: duration => live.sleep(duration)
}
const run = Effect.gen(function* () {
  now = start
  const input = yield* Effect.makeSpan('input', { kind: 'server' }).pipe(Effect.withParentSpan(parent))
  const snapshot = yield* Effect.context().pipe(Effect.withParentSpan(input, { captureStackTrace: () => 'server.derp:1' }))
  assert.equal(input.status._tag, 'Started')
  assert.equal(input.status.startTime, start)
  input.end(start + 11n, Exit.succeed(42))
  input.end(1n, Exit.fail(0))
  input.addLinks([{ span: other, attributes: {} }])
  assert.equal(input.status.exit.value, 42)
  assert.equal(input.links.length, 0)
  return yield* Effect.gen(function* () {
    const dispatch = yield* Effect.gen(function* () {
      const current = yield* Effect.currentSpan
      current.addLinks([{ span: parent, attributes: {} }, { span: other, attributes: { origin: 'scope' } }])
      current.event('sent', start + 15n)
      now = start + 19n
      return current
    }).pipe(Effect.withSpan('dispatch', { kind: 'producer', links: [
      { span: input, attributes: { a: false, b: true, c: false, d: false } }
    ] }), Effect.linkSpans(other, { origin: 'scope' }))
    assert.equal(yield* Effect.currentSpan, input)
    assert.deepEqual(dispatch.links.map(l => l.span), [other, input, parent, other])
    const worker = yield* Effect.makeSpan('worker', { kind: 'consumer', root: true, parent: dispatch })
    worker.end(start + 14n, Exit.fail(17))
    now = max - 1n
    const client = yield* Effect.makeSpan('request', { kind: 'client' })
    client.end(max, Exit.void)
    const fresh = yield* Effect.currentSpan.pipe(Effect.withSpan('fresh', { root: true }), Effect.withTracerTiming(false))
    let outer, inner
    const failure = yield* Effect.exit(Effect.gen(function* () {
      outer = yield* Effect.currentSpan
      yield* Effect.gen(function* () {
        inner = yield* Effect.currentSpan
        yield* Effect.fail(17)
      }).pipe(Effect.withSpan('inner', {}, { captureStackTrace: () => 'work.derp:3' }))
    }).pipe(Effect.withSpan('outer', { root: true }, { captureStackTrace: () => 'app.derp:9' }),
      Effect.withTracerTiming(false)))
    assert.ok(Exit.isFailure(failure))
    for (const exit of [failure, inner.status.exit, outer.status.exit]) {
      assert.equal(Cause.prettyErrors(exit.cause)[0].stack,
        'Error: 17\n    at inner (work.derp:3)\n    at outer (app.derp:9)\n    at input (server.derp:1)')
    }
    return [input, dispatch, worker, client, fresh, inner, outer]
  }).pipe(Effect.provideContext(snapshot))
}).pipe(Effect.provideService(Clock.Clock, clock))

const native = await Effect.runPromise(run)
assert.ok(native.every(s => s instanceof Tracer.NativeSpan && s.status._tag === 'Ended'))
assert.deepEqual(native.map(s => [s.kind, s.startTime, s.status.startTime, s.status.endTime]), [
  ['server', start, start, start + 11n], ['producer', start, start, start + 19n],
  ['consumer', start + 19n, start + 19n, start + 14n], ['client', max - 1n, max - 1n, max], ...Array(3).fill(['internal', 0n, 0n, 0n])
])
const bodies = {}
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const payload = Buffer.concat(chunks)
  const sdk = req.url.split('/')[1]
  const proto = req.headers['content-type'] === 'application/x-protobuf'
  if (proto) bodies.binary = payload
  else bodies[sdk] = JSON.parse(payload)
  res.writeHead(sdk === 'derp' && !proto ? 503 : 200, { 'content-type': req.headers['content-type'] }).end(proto ? '' : '{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const layer = OtlpTracer.layer({ url: origin + '/effect/v1/traces', resource: { serviceName: 'job' },
    exportInterval: '1 hour' }).pipe(Layer.provide([FetchHttpClient.layer, S.layerJson]))
  await Effect.runPromise(run.pipe(Effect.provide(layer)))
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test','libs/opentelemetry','--filter','otlp_trace_context'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, DERP_TRACE_CONTEXT: origin + '/derp' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS otlp_trace_context$/m)

  assert.equal(output.split('\n').find(line => line.startsWith('low')), calls.join(''))

  function scope(data) {
    assert.equal(data.resourceSpans.length, 1)
    const group = data.resourceSpans[0]
    assert.equal(group.resource.attributes.find(a => a.key === 'service.name').value.stringValue, 'job')
    assert.equal(group.scopeSpans.length, 1)
    return group.scopeSpans[0]
  }
  assert.deepEqual(scope(bodies.derp).scope, scope(bodies.effect).scope)
  const actual = scope(bodies.derp).spans
  const expected = structuredClone(scope(bodies.effect).spans)
  assert.deepEqual(actual.map(s => s.name), native.map(s => s.name))
  assert.equal(new Set(actual.map(s => s.spanId)).size, 7)
  assert.notEqual(actual[4].traceId, parent.traceId)
  for (const [i, span] of actual.entries()) {
    assert.match(span.spanId, /^[0-9a-f]{16}$/)
    assert.match(span.traceId, /^[0-9a-f]{32}$/)
    assert.equal(span.startTimeUnixNano, String(native[i].startTime))
    assert.equal(span.endTimeUnixNano, String(native[i].status.endTime))
  }
  // Match generated identifiers by relationship. Effect's tracer leaves the
  // optional OTLP state and flags unset, but its serializer accepts both.
  const ids = new Map(expected.map((span, i) => [span.spanId, actual[i].spanId]))
  for (const [i, span] of expected.entries()) {
    span.spanId = ids.get(span.spanId)
    if (ids.has(span.parentSpanId)) span.parentSpanId = ids.get(span.parentSpanId)
    for (const link of span.links) if (ids.has(link.spanId)) link.spanId = ids.get(link.spanId)
    span.flags = [0x383, 0x183, 0x183, 0x183, 1, 0x101, 1][i]
    if (i < 3) span.traceState = i === 0 ? parentState : jobState
  }
  expected[4].traceId = actual[4].traceId
  assert.notEqual(actual[6].traceId, actual[4].traceId)
  expected[5].traceId = expected[6].traceId = actual[6].traceId
  for (const [i, link] of expected[1].links.entries()) {
    link.traceState = ['linked=other', parentState, parentState, 'linked=other'][i]
    link.flags = [0x3fe, 0x183, 0x383, 0x3fe][i]
    if (i === 1) link.droppedAttributesCount = 2
  }
  assert.deepEqual(actual, expected)
  const codec = Effect.runSync(S.OtlpSerialization.pipe(Effect.provide(S.layerProtobuf)))
  assert.deepEqual(bodies.binary, Buffer.from(codec.traces(bodies.derp).body))
  console.log('PASS custom tracer, context restoration, nested failures, scope metadata, W3C spans and OTLP binary replay')
} finally {
  server.closeAllConnections()
  server.close()
}
