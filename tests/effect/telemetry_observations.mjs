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
const { Cause, Clock, Context, Effect: E, Exit, Layer, Logger, Metric: M, References, Tracer } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpMetrics, OtlpTracer, OtlpSerialization: S } = await import(req.resolve('effect/observability'))

let lazy = 'lazy|'
function inspect(span) {
  lazy += [span._traceId, span._spanId, span._attributes, span._events].map(x => Number(x !== undefined)).join('') + '|'
}
const root = E.runSync(E.makeSpan('direct'))
assert.ok(root instanceof Tracer.NativeSpan)
inspect(root)
const id = root.spanId
assert.ok(id && id === root.spanId)
inspect(root)
root.event('',20n)
inspect(root)
root.attribute('before',true)
inspect(root)
root.end(12n,Exit.succeed(17))
root.end(99n,Exit.void)
root.event('late',25n)
assert.equal(root.status.endTime,12n)
assert.equal(root.status.exit.value,17)
inspect(root)
assert.deepEqual(root.events,[['',20n,{}]])
assert.deepEqual([...root.attributes],[['before',true]])
const trace = root.traceId
inspect(root)
const child = E.runSync(E.makeSpan('child',{ parent: root }))
inspect(child)
assert.equal(child.traceId,trace)
inspect(child)
child.end(27n,Exit.succeed(17))
child.event('late',32n)
child.attribute('late',true)
inspect(child)
assert.equal(child.attributes.size + child.events.length,0)
inspect(child)
assert.notEqual(child.spanId,id)
inspect(child)

const calls = []
await E.runPromise(E.scoped(E.gen(function* () {
  const registry = yield* OtlpExporter.Flusher
  let total = 0
  const run = () => { total++ }
  const action = E.sync(run)
  const flush = E.gen(function* () { yield* registry.flush; calls.push(total) })
  yield* E.scoped(E.gen(function* () {
    yield* registry.register(action)
    yield* flush
    const code = yield* E.flip(E.scoped(E.gen(function* () {
      yield* registry.register(action)
      yield* registry.register(E.sync(run))
      yield* flush
      return yield* E.fail(19)
    })))
    assert.equal(code,19)
    yield* flush
    yield* E.scoped(E.andThen(registry.register(action),flush))
  }))
  yield* flush
})).pipe(E.provide(OtlpExporter.layerFlusher)))
assert.deepEqual(calls,[1,3,3,4,4])

const reports = []
const registry = new Map()
let sec = 1
const clock = Object.assign(Object.create(E.runSync(Clock.Clock)), {
  currentTimeMillisUnsafe: () => sec * 1000, currentTimeMillis: E.sync(() => sec * 1000),
  currentTimeNanosUnsafe: () => BigInt(sec) * 1000000000n, currentTimeNanos: E.sync(() => BigInt(sec) * 1000000000n)
})
const ctx = Context.make(M.MetricRegistry,registry).pipe(Context.add(Clock.Clock,clock))
const report = () => reports.push(E.runSync(M.dump.pipe(E.provide(ctx))))
const invalid = M.summary('q',{maxSize:3,maxAge:1,quantiles:[-0.1]})
const timed = M.summaryWithTimestamp('q',{maxSize:2,maxAge:3,quantiles:[2]})
assert.throws(() => invalid.updateUnsafe(1,ctx),/Quantile must be/)
assert.throws(() => timed.valueUnsafe(ctx),/Quantile must be/)
assert.throws(() => timed.modifyUnsafe([2,1000],ctx),/Quantile must be/)
assert.equal(registry.size,0)
const token = M.registerUnsafe(timed,ctx,{get: () => ({quantiles:[[0.5,11]],sum:11,count:1,min:11,max:11})})
invalid.modifyUnsafe(8,ctx)
assert.equal(timed.valueUnsafe(ctx).sum,11)
report()
token.remove()
assert.throws(() => invalid.valueUnsafe(ctx),/Quantile must be/)
const good = M.summary('q',{maxSize:4,maxAge:10,quantiles:[1,0.5,0]})
good.updateUnsafe(5,ctx)
invalid.modifyUnsafe(3,ctx)
timed.updateUnsafe([9,999.5],ctx)
const real = M.counter('hits',{incremental:true})
const exact = M.counter('hits',{incremental:true,bigint:true})
real.updateUnsafe(3,ctx)
exact.modifyUnsafe(-1n,ctx)
assert.throws(() => exact.updateUnsafe(1n,ctx),TypeError)
report()
M.removeUnsafe(invalid,ctx)
assert.throws(() => timed.updateUnsafe([2,1000],ctx),/Quantile must be/)
M.removeUnsafe(exact,ctx)
exact.updateUnsafe(42n,ctx)
real.updateUnsafe(-1,ctx)
real.modifyUnsafe(NaN,ctx)
assert.throws(() => real.updateUnsafe(1,ctx),TypeError)
const words = M.frequency('words',{preregisteredWords:[...'abacdefghi']})
for (const name of 'ijklmnopp') words.updateUnsafe(name,ctx)
report()

const bodies = {effect:{metrics:[],traces:[]},derp:{metrics:[],traces:[]},binary:[]}
const server = createServer(async (req,res) => {
  const [,sdk,,signal] = req.url.split('/')
  const binary = req.headers['content-type'] === 'application/x-protobuf'
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  if (binary) bodies.binary.push(bytes)
  else bodies[sdk][signal].push(JSON.parse(bytes))
  const status = sdk === 'derp' && signal === 'traces' && !binary ? 503 : 200
  res.writeHead(status,{'content-type':req.headers['content-type']}).end(binary ? '' : '{}')
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const host = 'http://127.0.0.1:' + server.address().port
const options = signal => ({url:host + '/effect/v1/' + signal,resource:{serviceName:'example'},exportInterval:'1 hour'})
const provide = layer => E.provide(layer.pipe(Layer.provide([FetchHttpClient.layer,S.layerJson])))
try {
  await E.runPromise(E.gen(function* () {
    const flusher = yield* OtlpExporter.Flusher
    yield* flusher.flush
    words.modifyUnsafe('p',ctx)
    words.updateUnsafe('a',ctx)
    sec = 2
  }).pipe(provide(OtlpMetrics.layer({...options('metrics'),temporality:'delta'})),E.provide(ctx)))
  await E.runPromise(E.gen(function* () {
    const span = yield* E.makeSpan('events')
    const annotations = Object.fromEntries('one two three four five six seven eight'.split(' ').map(k => [k,4]))
    for (const [message,reason,logLevel,time] of [[[''],'boom','Warn',21n],[['ok',3],'retry','Info',22n]]) {
      const fiber = {id:73,cache:{span},getRef(key) {
        if (key === References.CurrentLogAnnotations) return annotations
        assert.equal(key,Clock.Clock)
        return {currentTimeNanosUnsafe:() => time}
      }}
      Logger.tracerLogger.log({fiber,message,logLevel,cause:Cause.fail(reason),date:new Date(1000)})
      Object.assign(annotations,{'effect.cause':false,'effect.fiberId':false,'effect.logLevel':false})
    }
    span.end(25n,Exit.void)
  }).pipe(provide(OtlpTracer.layer(options('traces')))))
  const processDerp = spawn(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','observations_'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),env:{...process.env,DERP_OBSERVATIONS:host + '/derp'},timeout:90000
  })
  let output = ''
  for (const stream of [processDerp.stdout,processDerp.stderr]) stream.on('data',data => { output += data })
  const [status] = await once(processDerp,'close')
  assert.equal(status,0,output)
  for (const name of ['native','flusher','metrics','events']) assert.ok(output.includes('PASS observations_' + name),output)
  const lines = output.split('\n')
  assert.ok(lines.includes(lazy),output)
  assert.ok(lines.includes('calls|' + calls.join('')),output)
  assert.deepEqual([...output.matchAll(/report begin\n([\s\S]*?)\nreport end/g)].map(m => m[1]),reports)
  const metrics = body => body.resourceMetrics[0].scopeMetrics[0].metrics.map(({name,sum}) => ({
    name, ...sum, dataPoints:sum.dataPoints.map(p => ({...p,asInt:BigInt(p.asInt)}))
  }))
  assert.equal(bodies.effect.metrics.length,2)
  assert.equal(metrics(bodies.effect.metrics[0])[1].dataPoints.length,16)
  assert.deepEqual(bodies.derp.metrics.map(metrics),bodies.effect.metrics.map(metrics))
  // OTLP/JSON int64 is a decimal string in the recorder. Effect emits
  // numbers for these small integer attributes. Keep the ordering intact.
  const events = body => body.resourceSpans[0].scopeSpans[0].spans[0].events.map(event => ({
    ...event, attributes:event.attributes.map(({key,value}) => ({
      key, value:'intValue' in value ? {...value,intValue:BigInt(value.intValue)} : value
    }))
  }))
  assert.equal(bodies.effect.traces.length,1)
  assert.equal(bodies.derp.traces.length,1)
  assert.deepEqual(events(bodies.effect.traces[0]).map(e => e.attributes.length),[11,11])
  assert.deepEqual(events(bodies.derp.traces[0]),events(bodies.effect.traces[0]))
  const codec = E.runSync(S.OtlpSerialization.pipe(E.provide(S.layerProtobuf)))
  assert.deepEqual(bodies.binary,[Buffer.from(codec.traces(bodies.derp.traces[0]).body)])
  console.log('PASS lazy span fields, scoped drains, three reports, two delta exports and 11-field OTLP events with binary replay')
} finally {
  server.closeAllConnections()
  server.close()
}
