import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv[2] ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect: E, Exit, Fiber, Logger, Metric, Option, Tracer } = await import(req.resolve('effect'))
const { HttpClient, HttpClientResponse, HttpBody } = await import(req.resolve('effect/http'))
const { OtlpExporter } = await import(req.resolve('effect/observability'))
const expected = []
const first = {code:17}, last = {code:23}
const mixed = Cause.fromReasons([Cause.makeFailReason(first),Cause.makeDieReason(3),Cause.makeInterruptReason(5),
  Cause.makeDieReason(3),Cause.makeFailReason(last)])
const logger = Logger.make(({cause,message}) => {
  assert.deepEqual(message,['batch'])
  assert.equal(cause.reasons[1].error,first)
  assert.equal(cause.reasons[5].error,last)
  expected.push(['log',message[0],cause.reasons.length,first.code,Cause.pretty(cause).replaceAll('\n','|')].join('|'))
})
E.runSync(E.log(Cause.fail('x'.repeat(2200)), 'batch', mixed).pipe(E.provide(Logger.layer([logger]))))
const key = Context.Service('telemetry/owned')
const values = ['worker']
const seen = new Set()
const tracer = Tracer.make({span:Tracer.nativeTracer.span, context(primitive,fiber) {
  seen.add(fiber.id)
  return primitive['~effect/Effect/evaluate'](fiber)
}})
const owned = {text:'owned'}
const hooks = {
  recordFiberStart(ctx) { assert.equal(Context.get(ctx,key),42) },
  recordFiberEnd(ctx,exit) {
    values.push(Context.get(ctx,key))
    if (Exit.isSuccess(exit)) {
      assert.equal(exit.value,owned)
      values.push(exit.value.text)
    } else {
      assert.equal(exit.cause.reasons[0].error,last)
      values.push(last.code)
    }
  }
}
await E.runPromise(E.gen(function* () {
  for (const effect of [E.succeed(owned).pipe(E.provideService(key,9)),E.fail(last)]) {
    const child = yield* E.forkChild(effect).pipe(E.provideService(Metric.FiberRuntimeMetrics,hooks))
    yield* Fiber.await(child)
    assert.ok(seen.has(child.id))
  }
}).pipe(E.provideService(key,42),E.withTracer(tracer)))
expected.push(values.join('|'))

const spans = Array.from({length:20},()=>Tracer.nativeTracer.span({name:'parent',parent:Option.none(),
  links:[],annotations:Context.empty(),kind:'internal',sampled:true,root:false,startTime:11n}))
assert.equal(new Set(spans.map(span=>span.spanId)).size,20)
const failure = E.runSyncExit(E.fail(1).pipe(E.withSpan('inner',{}, {captureStackTrace:false}),
  E.withSpan('outer',{}, {captureStackTrace:()=> 'module:7'}), E.withParentSpan(spans[19],{captureStackTrace:false})))
let frames = 'frames'
for (let frame=Context.get(Cause.annotations(failure.cause),Cause.StackTrace);frame;frame=frame.parent) {
  frames += '|' + frame.name + '@' + (frame.stack() ?? '')
}
expected.push(frames)
spans[19].end(10n,Exit.failCause(mixed))
spans[18].end(15n,Exit.void)
spans[18].end(16n,Exit.succeed(owned))
spans[17].end(17n,Exit.succeed(owned))
for (const span of spans.slice(0,17)) span.end(18n,Exit.void)
assert.equal(spans[19].status.exit.cause,mixed)
assert.equal(spans[17].status.exit.value,owned)
expected.push(['spans',spans.length,spans[19].status.endTime,spans[19].status.exit.cause.reasons.length,
  spans[18].status.endTime,spans[17].status.endTime,spans[17].status.exit.value.text].join('|'))

for (const concurrency of [65,'unbounded']) {
  let entered = 0, finished = 0, open, started, done
  const gate = new Promise(resolve=>{open=resolve})
  const both = new Promise(resolve=>{started=resolve})
  const complete = new Promise(resolve=>{done=resolve})
  const client = HttpClient.make(request => E.uninterruptible(E.promise(async () => {
    if (++entered === 2) started()
    await gate
    if (++finished === 2) done()
    return HttpClientResponse.fromWeb(request,Response.json({}))
  })))
  const guard = setTimeout(()=>{throw Error('exporter barrier timed out')},5000)
  await E.runPromise(E.scoped(E.gen(function* () {
    const out = yield* OtlpExporter.make({url:'http://localhost/test',label:'test',concurrency,
      maxBatchSize:1,exportInterval:'1 hour',shutdownTimeout:'20 millis',
      body:items=>[HttpBody.text(JSON.stringify(items),'application/json'),E.void]})
    out.push(1)
    out.push(2)
    yield* E.promise(()=>both)
  })).pipe(E.provide(OtlpExporter.layerFlusher),E.provideService(HttpClient.HttpClient,client)))
  assert.equal(finished,0)
  open()
  await complete
  clearTimeout(guard)
  expected.push(['export',entered,'closed',finished].join('|'))
}
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','telemetry_owned_'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:120000})
const output = run.stdout + run.stderr
assert.equal(run.status,0,output + (run.error ?? ''))
const lines = output.split('\n')
for (const name of ['log','worker','spans','export']) assert.ok(lines.includes('PASS telemetry_owned_' + name),output)
assert.deepEqual(lines.filter(line=>/^(log|worker|frames|spans|export)\|/.test(line)).sort(),expected.sort())
console.log('Effect 4.2.1 and Miri agree on ' + expected.length + ' telemetry observations')
