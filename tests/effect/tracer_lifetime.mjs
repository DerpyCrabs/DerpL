import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause, Effect: E, Exit, Fiber, Layer, Tracer } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpTracer, OtlpSerialization } = await import(req.resolve('effect/observability'))
const expected = []
const evaluate = '~effect/Effect/evaluate'
let current
const custom = Tracer.make({
  span: Tracer.nativeTracer.span,
  context(primitive,fiber) {
    const saved = current
    current = {fiber}
    try { return primitive[evaluate](fiber) }
    finally { current = saved }
  }
})
const payload = {text:'owned'}
const cause = Cause.fromReasons([Cause.makeFailReason({code:17}),Cause.makeDieReason(3),Cause.makeInterruptReason(5),
  Cause.makeDieReason(3),Cause.makeFailReason({code:23})])
const retained = await E.runPromise(E.gen(function* () {
  const first = yield* E.makeSpan('application')
  const writer = first
  const calls = new Set()
  const child = yield* E.forkChild(E.gen(function* () {
    for(let i=0;i<3;i++) yield* E.sync(()=>{
      assert.equal(current.fiber,Fiber.getCurrent())
      calls.add(current)
      if(i===2) writer.end(10n,Exit.succeed(payload))
    })
  }))
  yield* Fiber.join(child)
  assert.equal(calls.size,3)
  first.end(12n,Exit.succeed({text:'loser'}))
  const failure = yield* E.makeSpan('failure')
  failure.end(13n,Exit.failCause(cause))
  for(let i=0;i<17;i++) yield* E.useSpan('scratch',()=>E.void)
  return [first,failure]
}).pipe(E.withTracer({...custom,span(options) {return custom.span({...options,startTime:11n})}})))
assert.equal(current,undefined)
const [first,fail] = retained.map(span=>span.status)
assert.equal(first.exit.value,payload)
assert.equal(fail.exit.cause,cause)
expected.push(['retained',first.startTime,first.endTime,first.exit.value.text,fail.endTime,fail.exit.cause.reasons.length,
  fail.exit.cause.reasons[4].error.code].join('|'))

const parent = Tracer.externalSpan({traceId:'trace',spanId:'parent'})
const layer = OtlpTracer.layer({url:'http://localhost/unused',resource:{serviceName:'example'},
  context(primitive,span) {
    assert.equal(span,parent)
    const saved = current
    current = {span}
    try { return primitive[evaluate](Fiber.getCurrent()) }
    finally { current = saved }
  }
}).pipe(Layer.provide([FetchHttpClient.layer,OtlpSerialization.layerJson]))
const calls = new Set()
let order = ''
const steps = E.gen(function* () {
  for(let i=0;i<3;i++) yield* E.sync(()=>{
    assert.equal(current.span,parent)
    calls.add(current)
    order += calls.size
  })
})
await E.runPromise(E.gen(function* () {
  yield* E.sync(()=>assert.equal(current,undefined))
  yield* steps.pipe(E.withParentSpan(parent))
  yield* E.sync(()=>{ assert.equal(current,undefined); order += Number(current!==undefined) })
}).pipe(E.provide(layer)))
expected.push(['context',order,Number(current!==undefined)].join('|'))
const run = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','tracer_lifetime_'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',timeout:90000})
const output = run.stdout + run.stderr
assert.equal(run.status,0,output + (run.error ?? ''))
for(const name of ['exit','otlp']) assert.ok(output.split('\n').includes('PASS tracer_lifetime_'+name),output)
assert.deepEqual(output.split('\n').filter(line=>/^(retained|context)\|/.test(line)),expected)
console.log('Effect 4.2.1 and Miri agree on ' + expected.join(', '))
