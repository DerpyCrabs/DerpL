import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause, Effect: E, Fiber, Logger, Tracer, Layer, References } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpTracer, OtlpSerialization } = await import(req.resolve('effect/observability'))
const parent = Tracer.externalSpan({ traceId:'external-trace',spanId:'outside' })
const payload = {code:17}
const failures = Cause.fromReasons([Cause.makeFailReason(payload),Cause.makeDieReason(3),Cause.makeInterruptReason(5),
  Cause.makeDieReason(3),Cause.makeFailReason({code:23})])
let depth = 0, expected
const sink = Logger.make(({fiber,logLevel,cause})=>{
  assert.equal(fiber,Fiber.getCurrent())
  assert.equal(fiber.cache.span,parent)
  assert.ok(depth > 0)
  assert.equal(cause.reasons[0].error,payload)
  expected = ['binding',logLevel,fiber.cache.span.spanId,cause.reasons[0].error.code,cause.reasons.length,'restored'].join('|')
})
const layer = OtlpTracer.layer({url:'http://localhost/unused',resource:{serviceName:'example'},
  sampler:{ratio:0,parentBased:false},exportInterval:'1 hour',
  context(primitive,span) {
    assert.equal(span,parent)
    depth++
    try { return primitive['~effect/Effect/evaluate'](Fiber.getCurrent()) }
    finally { depth-- }
  }
}).pipe(Layer.provide([FetchHttpClient.layer,OtlpSerialization.layerJson]))
await E.runPromise(E.gen(function* () {
  yield* E.useSpan('detached',()=>E.sync(()=>assert.equal(depth,0)))
  yield* E.log(failures).pipe(E.withParentSpan(parent))
  yield* E.sync(()=>assert.equal(depth,0))
}).pipe(E.provide(layer),E.provide(Logger.layer([sink])),E.provideService(References.CurrentLogLevel,'Warn')))
assert.ok(expected)
assert.equal(depth,0)
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','telemetry_bindings_'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:90000})
const output = run.stdout + run.stderr
assert.equal(run.status,0,output + (run.error ?? ''))
assert.ok(output.split('\n').includes('PASS telemetry_bindings_context'),output)
assert.deepEqual(output.split('\n').filter(line=>line.startsWith('binding|')),[expected])
console.log('Effect 4.2.1 and Miri agree on ' + expected)
