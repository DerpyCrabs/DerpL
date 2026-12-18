import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Clock, Context, Duration, Effect: E, Layer, Metric: M } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpMetrics, OtlpSerialization: S } = await import(req.resolve('effect/observability'))
const codec = E.runSync(S.OtlpSerialization.pipe(E.provide(S.layerProtobuf)))
const effect = [], derp = [], binary = [], reports = []
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks)
  const proto = req.headers['content-type'] === 'application/x-protobuf'
  const list = proto ? binary : req.url === '/effect' ? effect : derp
  list.push(proto ? data : JSON.parse(data))
  res.writeHead(list === derp && list.length === 2 ? 503 : 200,
    { 'content-type': req.headers['content-type'] }).end(proto ? '' : '{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const host = 'http://127.0.0.1:' + server.address().port
let sec = 10000
const clock = Object.assign(Object.create(E.runSync(Clock.Clock)), {
  currentTimeMillisUnsafe: () => sec * 1000, currentTimeMillis: E.sync(() => sec * 1000),
  currentTimeNanosUnsafe: () => BigInt(sec) * 1000000000n,
  currentTimeNanos: E.sync(() => BigInt(sec) * 1000000000n)
})
const registry = new Map()
const context = Context.make(M.MetricRegistry, registry).pipe(
  Context.add(M.CurrentMetricAttributes, {worker: 'active'}), Context.add(Clock.Clock, clock))
const run = (effect, temporality) => effect.pipe(
  E.provide(OtlpMetrics.layer({url: host + '/effect', resource: {serviceName: 'mapped'},
    temporality, exportInterval: '1 hour'}).pipe(Layer.provide([FetchHttpClient.layer, S.layerJson]))),
  E.provideService(M.MetricRegistry, registry), E.provideService(Clock.Clock, clock),
  E.provideService(M.CurrentMetricAttributes, {worker: 'collector'}))
const labels = ctx => Context.get(ctx, M.CurrentMetricAttributes)
const work = E.gen(function* () {
  const flusher = yield* OtlpExporter.Flusher
  let calls = 0
  const base = M.counter('requests', {attributes: {worker: 'base', unit: 'bytes'}})
  const inner = M.withAttributes(M.mapInput(base, (n, ctx) => {
    assert.deepEqual(labels(ctx), {worker: 'inner'})
    assert.equal(Context.get(ctx, M.MetricRegistry), registry)
    return n / 4
  }), {worker: 'inner'})
  const outer = M.withAttributes(M.mapInput(inner, (req, ctx) => {
    assert.deepEqual(labels(ctx), {worker: 'outer'})
    calls++
    return req.bytes
  }), {worker: 'outer'})
  const constant = M.withConstantInput(outer, {bytes: 3})
  assert(M.isMetric(constant) && constant['~effect/Metric'] === '~effect/Metric')
  assert.deepEqual(constant.attributes, base.attributes)
  outer.updateUnsafe({bytes: 6}, context)
  constant.modifyUnsafe(false, context)
  assert.equal(outer.valueUnsafe(context).count, 2.25)
  base.updateUnsafe(5.5, context)
  const mapped = M.withConstantInput(M.gauge('queue'), 4.5)
  const token = M.registerUnsafe(mapped, context, {
    get: ctx => ({value: labels(ctx).worker === 'collector' ? 12.75 : -.25}),
    update: assert.fail, modify: assert.fail
  })
  mapped.modifyUnsafe(false, context)
  assert.equal(mapped.valueUnsafe(context).value, -.25)
  const status = M.mapInput(M.frequency('status', {preregisteredWords: ['pending']}), ok => ok ? 'ok' : 'failed')
  status.updateUnsafe(true, context)
  M.withConstantInput(M.frequency('status'), 'ok').modifyUnsafe(false, context)
  const elapsed = M.mapInput(M.timer('latency', {boundaries: [2, -1, 2]}), n => Duration.nanos(BigInt(n)))
  elapsed.updateUnsafe(1250000, context)
  elapsed.modifyUnsafe(3000000, context)
  const summary = M.summaryWithTimestamp('size', {maxSize: 4, maxAge: '1 hour', quantiles: [1, .5]})
  const samples = M.mapInput(summary, (n, ctx) => [n, Context.get(ctx, Clock.Clock).currentTimeMillisUnsafe()])
  samples.updateUnsafe(7, context)
  summary.modifyUnsafe([21, 0], context)
  M.histogram('cold', {boundaries: M.boundariesFromIterable([8, 2])}).valueUnsafe(context)
  const bytesSent = M.counter('sent', {bigint: true, incremental: true})
  const balance = M.gauge('balance', {bigint: true})
  bytesSent.updateUnsafe(9007199254740993n, context)
  balance.updateUnsafe(-9007199254740995n, context)
  reports.push(yield* M.dump.pipe(E.provide(context)))
  sec = 10001
  yield* flusher.flush.pipe(E.provideService(M.MetricRegistry, new Map()))
  outer.modifyUnsafe({bytes: -2}, context)
  M.removeUnsafe(base, context)
  bytesSent.modifyUnsafe(7n, context)
  balance.modifyUnsafe(3n, context)
  status.modifyUnsafe(false, context)
  elapsed.updateUnsafe(500000, context)
  samples.modifyUnsafe(3, context)
  sec = 10002
  yield* flusher.flush
  sec = 10000
  yield* run(E.sync(() => { sec = 10002 }), 'cumulative')
  M.removeUnsafe(mapped, context)
  token.remove()
  mapped.updateUnsafe(true, context)
  base.updateUnsafe(1.75, context)
  sec = 14000
  reports.push(yield* M.dump.pipe(E.provide(context)))
  assert.equal(calls, 3)
})
const reportCases = E.gen(function* () {
  assert.equal(yield* M.dump, '')
  yield* M.update(M.counter('a', {incremental: true, description: 'jobs', attributes: {worker: 'west', active: true}}), 1e21)
  yield* M.update(M.gauge('a'), 1e-7)
  yield* M.value(M.summary('q', {maxSize: 0, maxAge: 1, quantiles: [.5]}))
  reports.push(yield* M.dump)
  yield* E.gen(function* () {
    yield* M.update(M.counter('count', {bigint: true}), 9007199254740993n)
    yield* M.update(M.summary('aged', {maxSize: 3, maxAge: '1 hour', quantiles: [.5]}), 2.5)
    reports.push(yield* M.dump)
  }).pipe(E.provideService(M.MetricRegistry, new Map()))
}).pipe(E.provideService(M.MetricRegistry, new Map()))

function normalized(data) {
  const copy = structuredClone(data)
  const {resource, scopeMetrics: [group]} = copy.resourceMetrics[0]
  for (const attr of resource.attributes) {
    if (attr.key.startsWith('telemetry.sdk.')) {
      assert(attr.value.stringValue)
      attr.value.stringValue = 'platform'
    }
  }
  for (const m of group.metrics) {
    assert.equal(typeof m.unit, 'string')
    for (const point of (m.gauge ?? m.histogram ?? m.sum ?? m.summary).dataPoints) {
      if ('asInt' in point) {
        assert.equal(typeof point.asInt, Number.isSafeInteger(Number(point.asInt)) ? 'number' : 'string')
        point.asInt = BigInt(point.asInt)
      }
    }
  }
  return copy
}

try {
  await E.runPromise(run(work, 'delta').pipe(E.timeout('15 seconds')))
  assert.equal(effect.length, 4)
  await E.runPromise(reportCases)
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test','libs/opentelemetry','--filter','metric_collection'], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)), env: { ...process.env, DERP_METRIC_COLLECTION: host }
  })
  let output = ''
  child.stdout.on('data', data => { output += data; process.stdout.write(data) })
  child.stderr.pipe(process.stderr)
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
  assert.match(output, /PASS metric_collection/)
  assert.match(output, /PASS metric_collection_reports/)
  const printed = Array.from(output.matchAll(/report begin\n([\s\S]*?)\nreport end/g), match => match[1])
  assert.deepEqual(printed.sort(), reports.sort())
  assert.deepEqual(derp.map(normalized), effect.map(normalized))
  assert.equal(binary.length, 1)
  assert.deepEqual(binary[0], Buffer.from(codec.metrics(derp[1]).body))
  console.log('PASS runtime and recorder dumps, contextual metric transforms, cumulative and delta collection, rejected interval and protobuf replay')
} finally {
  server.closeAllConnections()
  server.close()
}
