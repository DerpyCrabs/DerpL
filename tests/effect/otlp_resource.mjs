import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Exit, ConfigProvider } = await import(req.resolve('effect'))
const OtlpResource = await import(req.resolve('effect/observability/OtlpResource'))
const env = { OTEL_SERVICE_NAME: 'svc', OTEL_SERVICE_VERSION: '1.0',
  OTEL_RESOURCE_ATTRIBUTES: 'service.name=fallback,service.version=0,region=south, tag = first,tag=second,other=,a%2Cb=1+2%3D%20ok,ignored' }
const direct = { serviceName: 'explicit', attributes: {
  'service.name':'ignored', 'service.version':'2.0', region:'north',
  nested:[null,{a:2},[true,2.5,42,9007199254740992]], 'telemetry.sdk.name':'custom'
}}
const read = (options,env) => OtlpResource.fromConfig(options).pipe(
  Effect.provideService(ConfigProvider.ConfigProvider,ConfigProvider.fromEnv({env})))
const embedded = { OTEL_RESOURCE_ATTRIBUTES: 'service.name=embedded,service.version=3' }
const processEnv = { OTEL_RESOURCE_ATTRIBUTES:'x=env%2Btest', OTEL_SERVICE_NAME:'worker', OTEL_SERVICE_VERSION:'4' }
const expected = [read(direct,env),read({},env),read({},embedded),read({},processEnv)].map(e=>Effect.runSync(e))
const serializer = await import(req.resolve('effect/observability/OtlpSerialization'))
const typed = OtlpResource.make({serviceName:'typed'})
typed.attributes.splice(3,0,{key:'meta',value:{kvlistValue:{values:[
  { key:'payload',value:{arrayValue:{values:[
    ...[false,-8,9223372036854775807n,-9223372036854775809n,1.25].map(OtlpResource.unknownToAttributeValue),
    {bytesValue:new Uint8Array([0,255,16])}
  ]}}}
]}}})
const httpBody = Effect.runSync(Effect.map(serializer.OtlpSerialization,s=>s.traces({resourceSpans:[{resource:typed}]}))
  .pipe(Effect.provide(serializer.layerJson)))
expected.splice(3,0,JSON.parse(new TextDecoder().decode(httpBody.body)).resourceSpans[0].resource)
assert.throws(()=>OtlpResource.serviceNameUnsafe(OtlpResource.make({})))
assert.ok(Exit.isFailure(Effect.runSyncExit(read({},{}))))
for (const bad of ['x=%ZZ','bad=%ff','%zz=1']) {
  assert.ok(Exit.isFailure(Effect.runSyncExit(read(direct,{OTEL_RESOURCE_ATTRIBUTES:bad}))))
}
const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
const stdout = execFileSync(process.env.DERP || 'bin/derp', [...cmd,'libs/opentelemetry','--filter','otlp_resource'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
   env:{...process.env,...processEnv,DERP_EFFECT_RESOURCE:'1'}})
assert.match(stdout,/^PASS otlp_resource$/m)
const actual = stdout.split('\n').filter(line=>line.startsWith('{"attributes":')).map(line=>JSON.parse(line))
assert.equal(actual.length,expected.length)
for (const [i,resource] of expected.entries()) {
  for (const attr of resource.attributes) {
    if (attr.key === 'telemetry.sdk.name' && i !== 0 || attr.key === 'telemetry.sdk.language') attr.value.stringValue = 'derpl'
    if (attr.key === 'telemetry.sdk.version') attr.value.stringValue = '0.1.0'
  }
  assert.deepEqual(actual[i],resource)
}
console.log('PASS OTLP resources, ordered attributes, precedence, typed values, process env and invalid encodings')
