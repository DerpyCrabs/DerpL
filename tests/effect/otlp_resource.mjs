import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules,'../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Exit, Cause, ConfigProvider, Layer, Metric } = await import(req.resolve('effect'))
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
const missing = Effect.runSyncExit(read({},{}))
assert.ok(Exit.isFailure(missing) && Cause.hasDies(missing.cause))
assert.match(Cause.pretty(missing.cause), /OTEL_SERVICE_NAME/)
for (const bad of ['x=%ZZ','bad=%ff','%zz=1']) {
  const invalid = Effect.runSyncExit(read(direct,{OTEL_RESOURCE_ATTRIBUTES:bad}))
  assert.ok(Exit.isFailure(invalid) && Cause.hasDies(invalid.cause))
}
const { FetchHttpClient, HttpBody } = await import(req.resolve('effect/http'))
const { Otlp, OtlpLogger, OtlpExporter } = await import(req.resolve('effect/observability'))
const json = Effect.runSync(serializer.OtlpSerialization.pipe(Effect.provide(serializer.layerJson)))
const protobuf = Effect.runSync(serializer.OtlpSerialization.pipe(Effect.provide(serializer.layerProtobuf)))
const options = {serviceName:'', serviceVersion:'direct', attributes:{
  'service.name':'attr', z:1, 'service.version':'attr', '10':false, '2':true, '01':null, a:2
}}
const made = OtlpResource.make(options)
const configured = Effect.runSync(read(options,{OTEL_SERVICE_NAME:'ignored',
  OTEL_RESOURCE_ATTRIBUTES:' x = %zz, =%zz,empty=,x=last%3Dvalue,service.name=embedded,service.version=1,no-value'}))
assert.ok(Exit.isFailure(Effect.runSyncExit(read(options,{OTEL_RESOURCE_ATTRIBUTES:'x=ok,x=%zz'}))))
assert.throws(() => OtlpResource.serviceNameUnsafe(Effect.runSync(read({},{OTEL_RESOURCE_ATTRIBUTES:'service.name='}))))
const unknown = OtlpResource.unknownToAttributeValue([null,{a:[true,2]},[-1,1.5,Number('9007199254740993'),2**63,-(2**63)]])
const inspected = OtlpResource.unknownToAttributeValue([
  JSON.parse('{"z":1,"10":-0.0,"2":9007199254740993,"01":[{"q":true,"1":1e21}],"z":2}'),
  { toString() { return 'Job(42)' } }, { toString() { throw new Error('render') } }
])
function* pairs() {
  yield ['repeat',false]
  yield ['repeat',42n]
  yield ['min',-(2n**63n)]
  yield ['large',2n**63n]
  yield ['nan',NaN]
  yield ['inf',Infinity]
}
const entries = OtlpResource.entriesToAttributes(pairs())
entries.push({key:'bytes',value:{bytesValue:Buffer.from([0,255,43])}})
const attrs = [...entries, {key:'list',value:{kvlistValue:{values:[
  {key:'inner',value:{arrayValue:{values:[{stringValue:null,boolValue:false},{doubleValue:-Infinity},{}]}}}
]}}}]
const scope = {name:'external',version:'2.0',attributes:attrs,droppedAttributesCount:7}
const resource = {attributes:[{key:'exported',value:{stringValue:'outside'}}],droppedAttributesCount:5}
const traceId = 'ffeeddccbbaa99887766554433221100', spanId = '0001020304050607'
const words = {low:0xfedcba98,high:0x87654321}
const span = {traceId,spanId,traceState:'key=state',parentSpanId:'',name:'external span',kind:3,
  startTimeUnixNano:'9007199254740993',endTimeUnixNano:'18446744073709551615',attributes:attrs,
  droppedAttributesCount:2,events:[{name:'event',timeUnixNano:42,attributes:[],droppedAttributesCount:3}],
  links:[{traceId,spanId,traceState:'src=link',attributes:[],droppedAttributesCount:1,flags:0}],
  droppedEventsCount:4,droppedLinksCount:6,status:{message:'failure',code:2},flags:0xffffffff}
const records = [{timeUnixNano:words,observedTimeUnixNano:'18446744073709551615',severityNumber:0,
  severityText:'INFO',body:{bytesValue:new Uint8Array([0,255,1])},attributes:attrs,
  flags:0,traceId,spanId,droppedAttributesCount:2},
  {timeUnixNano:12300,observedTimeUnixNano:0,attributes:[],droppedAttributesCount:0,
    traceId:Uint8Array.from(Buffer.from(traceId,'hex')),spanId:Buffer.from(spanId,'hex')}]
// Probe the actual serializer with partial hex pairs, signs, whitespace,
// UTF-16 boundaries, an odd suffix and IDs wider than a trace.
const unusual = ['AqgB+F-1 80xF', 'a😀Bé3\u00a0C\ufeffe\u20289f', 'AB'.repeat(130), '', 'B']
const spans = [span, ...unusual.map((id,i) => ({
  ...span, traceId:id, spanId:'7z', parentSpanId:unusual[(i+1)%unusual.length],
  attributes:[], events:[], links:[{traceId:id,spanId:id,attributes:[],droppedAttributesCount:0}]
}))]
for (const id of unusual) records.push({timeUnixNano:1,attributes:[],traceId:id,spanId:id})
records.push({timeUnixNano:2,attributes:[],traceId:new Uint8Array(0),spanId:Buffer.alloc(24,245)})
const point = {attributes:[],timeUnixNano:'1234567890123456789',flags:0}
const metrics = [
  {name:'load',description:'current',unit:'1',gauge:{dataPoints:[
    {...point,asDouble:-Infinity},{...point,asDouble:NaN},{...point,asDouble:Infinity}]}},
  {name:'count',sum:{dataPoints:[{...point,startTimeUnixNano:0,asInt:'-9223372036854775808',attributes:attrs}],
    aggregationTemporality:2,isMonotonic:false}},
  {name:'duration',histogram:{dataPoints:[{...point,count:4,sum:1.75,bucketCounts:[1,'2',1],
    explicitBounds:[0,1.25],min:0,max:1.5,flags:3}],aggregationTemporality:1}},
  {name:'range',summary:{dataPoints:[{...point,count:'2',sum:5,quantileValues:[{quantile:0.5,value:2.5}]}]}}
]
function document(group, scopes, list, items) {
  return {[group]:[
    {resource, schemaUrl:'https://example.test/resource', [scopes]:[
      {scope, schemaUrl:'https://example.test/scope',[list]:items},
      {scope:{name:'other'},[list]:[]}]},
    {resource:{attributes:[],droppedAttributesCount:0},[scopes]:[]}
  ]}
}
const docs = {
  traces:document('resourceSpans','scopeSpans','spans',spans),
  logs:document('resourceLogs','scopeLogs','logRecords',records),
  metrics:document('resourceMetrics','scopeMetrics','metrics',metrics)
}
// Build the input independently of Effect's JSON layer. The external
// document contains wire-form bytes and special floating-point strings.
const encoded = Object.fromEntries(Object.entries(docs).map(([signal,doc]) => [signal,
  JSON.stringify(doc,function(key,value) {
    if (key === 'bytesValue') return Buffer.from(this[key]).toString('base64')
    return typeof value === 'number' && !Number.isFinite(value) ? String(value) : value
  },2).replace('"timeUnixNano": 12300','"timeUnixNano": 1.23e4')]))
// The public Fixed64 union includes LongBits. Effect's current protobuf
// writer takes a decimal string, so combine the two words exactly for it.
const wireLogs = document('resourceLogs','scopeLogs','logRecords',[
  {...records[0],timeUnixNano:String(BigInt(words.high) << 32n | BigInt(words.low))},...records.slice(1)
])
const sent = {effect:[],derp:[]}
const server = createServer(async (req,res) => {
  const [,sdk,,signal] = req.url.split('/')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString()
  const retry = text === 'message' && !sent[sdk].some(x => x[2] === text)
  sent[sdk].push([signal,req.headers['content-type'],text])
  res.writeHead(retry ? 429 : 200,{'content-type':'application/json','retry-after':'0'}).end('{}')
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin = 'http://127.0.0.1:'+server.address().port
const media = 'application/vnd.example.signal'
const custom = Layer.succeed(serializer.OtlpSerialization,{
  traces:data => HttpBody.text(data.resourceSpans[0].scopeSpans[0].spans[0].name,media),
  logs:data => HttpBody.text(data.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue,media),
  metrics:data => HttpBody.text(data.resourceMetrics[0].scopeMetrics[0].metrics[0].name,media)
})
const providers = [FetchHttpClient.layer,custom]
const identity = {serviceName:'custom'}
let stdout = ''
try {
  const manual = OtlpLogger.layer({url:origin+'/effect/v1/logs',resource:identity,mergeWithExisting:false})
    .pipe(Layer.provide(providers))
  await Effect.runPromise(Effect.gen(function* () {
    yield* Effect.logInfo('replayed')
    yield* (yield* OtlpExporter.Flusher).flush
  }).pipe(Effect.provide(manual)))
  const runtime = Otlp.layer({baseUrl:origin+'/effect',resource:identity,loggerMergeWithExisting:false,
    loggerExportInterval:60000,metricsExportInterval:60000,tracerExportInterval:60000,shutdownTimeout:10000})
    .pipe(Layer.provide(providers))
  await Effect.runPromise(Effect.gen(function* () {
    yield* Effect.void.pipe(Effect.withSpan('operation'))
    yield* Effect.logInfo('message')
    yield* Metric.update(Metric.gauge('samples'),7.5)
  }).pipe(Effect.provide(runtime),Effect.provideService(Metric.MetricRegistry,new Map())))
  const cmd = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...cmd,'libs/opentelemetry','--filter','otlp_resource'],
    {cwd:fileURLToPath(new URL('../..',import.meta.url)),timeout:90000,
     env:{...process.env,...processEnv,DERP_EFFECT_RESOURCE:'1',DERP_OTLP_CUSTOM:origin+'/derp',
       DERP_OTLP_TRACES:encoded.traces,DERP_OTLP_LOGS:encoded.logs,DERP_OTLP_METRICS:encoded.metrics}})
  for (const stream of [child.stdout,child.stderr]) stream.on('data',chunk => {stdout+=chunk})
  const [code] = await once(child,'close')
  assert.equal(code,0,stdout+JSON.stringify(sent))
} finally {
  server.closeAllConnections()
  server.close()
}
assert.match(stdout,/^PASS otlp_resource_serialization$/m)
const output = key => {
  const lines = stdout.split('\n').filter(line => line.startsWith(key+' '))
  assert.equal(lines.length,1,key)
  return lines[0].slice(key.length+1)
}
for (const [signal,doc] of Object.entries(docs)) {
  const body = type => Buffer.from(output('/v1/'+signal+' '+type),'base64')
  assert.deepEqual(JSON.parse(body('application/json')),JSON.parse(Buffer.from(json[signal](doc).body)))
  const expectedWire = protobuf[signal](signal === 'logs' ? wireLogs : doc)
  assert.deepEqual(body('application/x-protobuf'),Buffer.from(expectedWire.body),signal)
}
assert.deepEqual(sent.effect.sort(),[
  ['logs',media,'replayed'],['logs',media,'message'],['logs',media,'message'],
  ['metrics',media,'samples'],['traces',media,'operation']].sort())
assert.deepEqual(sent.derp.sort(),sent.effect)
assert.deepEqual(JSON.parse(output('unknown')),unknown)
assert.deepEqual(JSON.parse(output('inspected')),inspected)
assert.deepEqual(JSON.parse(output('entries')),JSON.parse(encoded.logs).resourceLogs[0].scopeLogs[0].scope.attributes.slice(0,entries.length))
expected.push(made,configured)
assert.match(stdout,/^PASS otlp_resource$/m)
const actual = stdout.split('\n').filter(line=>line.startsWith('{"attributes":')).map(line=>JSON.parse(line))
actual.push(JSON.parse(output('made')),JSON.parse(output('configured')))
assert.equal(actual.length,expected.length)
for (const [i,resource] of expected.entries()) {
  for (const attr of resource.attributes) {
    if (attr.key === 'telemetry.sdk.name' && i !== 0 || attr.key === 'telemetry.sdk.language') attr.value.stringValue = 'derpl'
    if (attr.key === 'telemetry.sdk.version') attr.value.stringValue = '0.1.0'
  }
  assert.deepEqual(actual[i],resource)
}
console.log('PASS OTLP resources, ordered conversions, three external JSON and protobuf documents, injected manual and scoped export with retry')
