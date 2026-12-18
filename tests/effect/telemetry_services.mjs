import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Duration, Effect: E, Exit, Fiber, Layer, Logger, Metric: M, Option, References, Tracer } =
  await import(req.resolve('effect'))
const { FetchHttpClient, HttpBody } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpLogger, OtlpTracer, OtlpSerialization: S } = await import(req.resolve('effect/observability'))

const remote = Tracer.externalSpan({ traceId: 'external-trace', spanId: 'outside' })
const links = [{ span: remote, attributes: {} }]
const options = { parent: Option.some(remote), links, name: 'direct', annotations: Context.empty(),
  kind: 'internal', sampled: true, root: false, startTime: 11n }
const mixed = Cause.fromReasons([Cause.makeFailReason(2), Cause.makeDieReason(3), Cause.makeInterruptReason(5),
  Cause.makeFailReason(2), Cause.makeDieReason(8)])
const first = Tracer.nativeTracer.span(options)
assert.equal(first.traceId, remote.traceId)
assert.equal(first.links[0].span, remote)
const payload = { text: 'owned' }
first.end(17n, Exit.succeed(payload))
first.end(10n, Exit.failCause(mixed))
assert.equal(first.status.exit.value, payload)
assert.equal(first.status.startTime, 11n)
assert.equal(first.status.endTime, 17n)
const second = new Tracer.NativeSpan(options)
second.end(10n, Exit.failCause(mixed))
assert.equal(second.status.exit.cause, mixed)
assert.equal(second.status.endTime, 10n)

const registry = new Map()
const context = Context.make(M.MetricRegistry, registry)
const timer = M.timer('time', { boundaries: [-1, 0, 1, Infinity] })
for (const d of [Duration.negativeInfinity, Duration.nanos(-1250000n), Duration.nanos(-500000n),
  Duration.nanos(125000n), Duration.infinity, Duration.nanos(1000000n)]) timer.updateUnsafe(d, context)
const state = timer.valueUnsafe(context)
assert.equal(state.count, 6)
assert.ok(Number.isNaN(state.sum) && state.min === -Infinity && state.max === Infinity)
assert.equal(timer.attributes.time_unit, 'milliseconds')
const metric = M.counter('calls', { incremental: true })
const step = ctx => {
  assert.equal(Context.get(ctx, M.MetricRegistry), registry)
  assert.equal(Context.get(ctx, M.CurrentMetricAttributes).worker, 'q')
  metric.updateUnsafe(1, ctx)
}
const hooks = {
  recordFiberStart: step,
  recordFiberEnd(ctx, exit) { assert.equal(exit.value, 7); step(ctx) }
}
let row, primitiveFiber, mixedLine, interrupts
const tracer = Tracer.make({span: Tracer.nativeTracer.span, context(primitive, fiber) {
  if (fiber.cache.span === remote) primitiveFiber = fiber.id
  return primitive['~effect/Effect/evaluate'](fiber)
}})
const sink = Logger.make(({fiber, cause, logLevel, message}) => {
  assert.equal(fiber.id, primitiveFiber)
  assert.equal(fiber.getRef(References.CurrentLogLevel), 'Warn')
  assert.deepEqual(message, ['batch'])
  if (cause.reasons.length === 6) {
    interrupts = 'interrupts|' + Cause.pretty(cause).replaceAll('\n','|')
    return
  }
  if (cause.reasons.length === 7) {
    mixedLine = 'mixed|' + cause.reasons.map(r => r._tag[0] + (r.error ?? r.defect ?? r.fiberId)).join('')
    return
  }
  assert.deepEqual(cause.reasons, mixed.reasons)
  row = [logLevel, fiber.cache.span.spanId, cause.reasons.length]
})
const work = E.gen(function* () {
  yield* E.log('batch', mixed)
  yield* E.log(mixed, 'batch', Cause.fromReasons([Cause.makeDieReason(9), Cause.makeDieReason(9)]))
  yield* E.log(Cause.fromReasons(Array(4).fill(Cause.makeInterruptReason(5))), 'batch',
    Cause.fromReasons(Array(2).fill(Cause.makeInterruptReason(9))))
  yield* M.update(metric, 1)
  return 7
})
const total = await E.runPromise(E.gen(function* () {
  const child = yield* E.forkChild(work).pipe(E.provideService(M.FiberRuntimeMetrics, hooks))
  assert.equal(yield* Fiber.join(child), 7)
  return (yield* M.value(metric)).count
}).pipe(E.provide(Logger.layer([sink])), E.withTracer(tracer), E.withParentSpan(remote),
  E.provideService(References.CurrentLogLevel, 'Warn'), E.provideService(M.MetricRegistry, registry),
  E.provideService(M.CurrentMetricAttributes, {worker:'q'})))
assert.equal(total, 3)
E.runSync(M.update(metric, 4))
const shared = E.runSync(M.value(metric)).count
assert.equal(shared, 4)
assert.equal(mixedLine,'mixed|F2D3I5F2D8D9D9')
const failed = E.runSyncExit(E.fail(7).pipe(E.withSpan('inner', {}, { captureStackTrace:false }),
  E.withSpan('outer', {}, { captureStackTrace: () => 'module:7' })))
let frames = 'frames'
for (let frame = Context.get(Cause.annotations(failed.cause), Cause.StackTrace); frame; frame = frame.parent) {
  frames += '|' + frame.name + '@' + (frame.stack() ?? '')
}
const bits = n => new BigUint64Array(new Float64Array([n]).buffer)[0].toString()
const fromBits = n => new Float64Array(new BigUint64Array([n]).buffer)[0]
const powers = (start,factor,count) => 'powers|' + M.exponentialBoundaries({start,factor,count}).map(bits).join('|')
const bounds = [ ...[1.1,1.3,1.5,1.7,2.1,2.75,0.875,0.1,-1.2].map(f => powers(1.5,f,35)),
  powers(2,Number.MIN_VALUE,10),powers(1,1+Number.EPSILON,35),powers(1,fromBits(0x3dffe00000000000n),35),
  powers(1,Number.MAX_VALUE,8),powers(-3,-1.1,65),powers(7,-1,100),powers(4,0,0)]
const spans = { effect: [], derp: [] }
const logs = { effect: [], derp: [] }
const snapshots = {}, binary = {}, attempts = []
const server = createServer(async (req, res) => {
  const data = []
  for await (const chunk of req) data.push(chunk)
  const payload = Buffer.concat(data)
  if (req.url === '/reject' || req.url === '/derp/v1/logs' && payload.toString() === '[1]') {
    res.writeHead(400).end()
    return
  }
  const [, sdk, , signal] = req.url.split('/')
  const proto = req.headers['content-type'] === 'application/x-protobuf'
  const first = sdk === 'derp' && !attempts.some(([name]) => name === signal)
  if (sdk === 'derp') attempts.push([signal,proto])
  if (proto) binary[signal] = payload
  else {
    const body = JSON.parse(payload)
    if (sdk === 'derp' && !snapshots[signal]) snapshots[signal] = body
    if (signal === 'traces') {
      for (const {scopeSpans} of body.resourceSpans) for (const scope of scopeSpans) spans[sdk].push(...scope.spans)
    } else if (signal === 'logs') {
      for (const {scopeLogs} of body.resourceLogs) for (const scope of scopeLogs) logs[sdk].push(...scope.logRecords)
    }
  }
  res.writeHead(first ? 503 : 200, {'content-type':req.headers['content-type']}).end(proto ? '' : '{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const host = 'http://127.0.0.1:' + server.address().port
try {
  const warnings = []
  const decisions = []
  const observer = Logger.make(({fiber,logLevel,message,cause}) => {
    const fields = fiber.getRef(References.CurrentLogAnnotations)
    const [reason] = cause.reasons
    warnings.push([logLevel, message[0], fields.package, fields.module, reason._tag, reason.error._tag, reason.error.response.status].join('|'))
  })
  await E.runPromise(E.scoped(E.gen(function* () {
    const group = yield* OtlpExporter.Flusher
    const handle = yield* OtlpExporter.make({url:host + '/reject', label:'recover', concurrency:1,
      maxBatchSize:'disabled', exportInterval:'1 hour', shutdownTimeout:'3 seconds',
      body: items => [HttpBody.text(JSON.stringify(items), 'application/json'), E.void]})
    handle.push(1)
    yield* group.flush
    handle.push(2)
  })).pipe(E.provide(Layer.merge(OtlpExporter.layerFlusher, FetchHttpClient.layer)), E.provide(Logger.layer([observer]))))
  assert.equal(warnings.length, 1)
  await E.runPromise(E.gen(function* () {
    const service = yield* E.tracer
    service.span({...options,name:'local',startTime:10n}).end(25n,Exit.void)
    const parent = Tracer.externalSpan({traceId:'A😀Fzz',spanId:''})
    const ends = []
    const custom = Tracer.make({span(opts) {
      assert.equal(opts.parent.value,parent)
      const span = service.span(opts)
      const end = span.end.bind(span)
      span.end = (time,exit) => {
        ends.push(Exit.isSuccess(exit) ? exit.value : Cause.hasInterruptsOnly(exit.cause))
        end(time,exit)
      }
      return span
    }})
    const mixed = Tracer.externalSpan({traceId:'abc',spanId:'00f067aa0ba902b7'})
    const other = Tracer.externalSpan({traceId:'4bf92f3577b34da6a3ce929d0e0e4736',spanId:'-A7'})
    const config = {links:[remote,parent,mixed,other].map(span => ({span,attributes:{}}))}
    yield* E.gen(function* () {
      let ended
      const result = yield* E.exit(E.gen(function* () {
        ended = yield* E.currentSpan
        ended.attribute('effect.fiber.interrupted',false)
        ended.event('before',3n)
        return yield* E.interrupt
      }).pipe(E.withSpan('cancelled',config)))
      assert.ok(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause))
      assert.equal(yield* E.currentParentSpan,parent)
      ended.attribute('late',true)
      const recovered = yield* E.succeed('owned').pipe(E.withSpan('recovered',config))
      assert.equal(recovered,'owned')
      assert.equal(yield* E.currentParentSpan,parent)
      yield* E.logInfo('restored')
      yield* E.logInfo('linked').pipe(E.withParentSpan(remote))
    }).pipe(E.withTracer(custom), E.withParentSpan(parent), E.withTracerTiming(false))
    assert.deepEqual(ends,[true,'owned'])
    service.span({...options,name:'service',startTime:10n}).end(25n,Exit.void)
    for (const [traceId,sampled] of [['external-trace',true],['prefix00000000000000',false],['prefixFFFFFFFFFFFFFF',true],
      ['prefix0000000000000é',false],['prefix0000000000000😀',true],['prefix000000000000\u00a0Z',false]]) {
      const parent = Option.some(Tracer.externalSpan({traceId,spanId:''}))
      const keep = service.span({...options,parent}).sampled
      assert.equal(keep, sampled)
      decisions.push(Number(keep))
    }
  }).pipe(E.provide(Layer.merge(
    OtlpTracer.layer({url:host + '/effect/v1/traces',resource:{serviceName:'example'},
      sampler:{ratio:0.5,parentBased:false}, exportInterval:'1 hour'}),
    OtlpLogger.layer({url:host + '/effect/v1/logs',resource:{serviceName:'example'},
      mergeWithExisting:false,exportInterval:'1 hour'})
  ).pipe(Layer.provide([FetchHttpClient.layer,S.layerJson])))))
  assert.equal(spans.effect.length, 4)
  const child = spawn(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','telemetry_services_'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)), env:{...process.env,DERP_TELEMETRY_SERVICES:host + '/derp'},timeout:90000
  })
  let output = ''
  for (const stream of [child.stdout,child.stderr]) stream.on('data', data => { output += data })
  const [status] = await once(child,'close')
  assert.equal(status,0,output)
  const lines = output.split('\n')
  for (const test of ['native','fiber','timer','warning','export','powers','frames']) assert.ok(lines.includes('PASS telemetry_services_' + test),output)
  assert.deepEqual(lines.filter(line => line.startsWith('powers|')),bounds)
  assert.ok(lines.includes('sampling|' + decisions.join('')),output)
  for (const line of [mixedLine,interrupts,frames,first.status.exit.value.text,'timer|' + state.buckets.map(b => b[1]).join(''),
    ['fiber',...row,total,shared].join('|'), ...warnings]) assert.ok(lines.includes(line),line + '\n' + output)
  const normalize = ({name,traceId,spanId,parentSpanId,kind,links,startTimeUnixNano,endTimeUnixNano,attributes,events,status}) => {
    assert.match(spanId,/^[0-9a-f]{16}$/)
    return {name,traceId,parentSpanId,kind,startTimeUnixNano,endTimeUnixNano,attributes,events,status,links:links.map(({traceId,spanId}) => [traceId,spanId])}
  }
  assert.deepEqual(spans.derp.map(normalize),spans.effect.map(normalize))
  assert.deepEqual(attempts,[['traces',false],['traces',true],['logs',true],['logs',false],['traces',false]])
  assert.equal(logs.effect.length,2)
  const correlation = ({body,traceId,spanId}) => ({body,traceId,spanId})
  assert.deepEqual(logs.derp.map(correlation),logs.effect.map(correlation))
  const codec = E.runSync(S.OtlpSerialization.pipe(E.provide(S.layerProtobuf)))
  for (const signal of ['traces','logs']) {
    assert.deepEqual(binary[signal],Buffer.from(codec[signal](snapshots[signal]).body),signal)
  }
  console.log('PASS telemetry services, 7 Miri cases, 4 spans, 2 logs, interrupted custom tracer, binary replay and cooldown')
} finally {
  server.closeAllConnections()
  server.close()
}
