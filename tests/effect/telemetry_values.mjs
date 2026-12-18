import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause, Clock, Console, Context, Duration, Effect: E, Formatter, Logger, Metric: M, References } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpLogger, OtlpResource, OtlpSerialization } = await import(req.resolve('effect/observability'))

const expected = []
let now = 1000
const clock = Object.assign(Object.create(E.runSync(Clock.Clock)), {
  currentTimeMillisUnsafe: () => now,
  currentTimeNanosUnsafe: () => BigInt(now) * 1000000n
})
const context = () => Context.make(M.MetricRegistry,new Map()).pipe(
  Context.add(M.CurrentMetricAttributes,{ scope:'active' }), Context.add(Clock.Clock,clock))
const capture = ctx => expected.push(E.runSync(M.dump.pipe(E.provide(ctx))))
const options = { description:'window' }
const long = 'w'.repeat(100)
const words = M.frequency('work',{ ...options, preregisteredWords:['','ok','ok',long,'✓'] })
const wc = context()
const frozen = words.valueUnsafe(wc)
for (let i=0;i<40;i++) words.updateUnsafe(String(i),wc)
words.modifyUnsafe(long,wc)
words.updateUnsafe('39',wc)
assert.equal(frozen.occurrences.get(long),0)
assert.equal(words.valueUnsafe(wc).occurrences.size,44)
capture(wc)
const quantiles = Array.from({length:41},(_,i) => (40-i)/40)
const wc2 = context()
const window = M.summaryWithTimestamp('work',{ ...options,maxAge:'500 micros',maxSize:2050,quantiles })
for (let i=0;i<2052;i++) window.modifyUnsafe([i < 2 ? -100 : i%23, i===2 ? 1001 : i===3 ? 999.4 : 999.5],wc2)
const previous = window.valueUnsafe(wc2)
assert.equal(previous.min,-100)
assert.deepEqual(previous.quantiles[0],[0,0])
capture(wc2)
const auto = M.summary('work',{ ...options,maxSize:3,maxAge:-1,quantiles:[1,0,.5,.5] })
const ac = context()
for (const n of [5,3,17,7]) auto.updateUnsafe(n,ac)
capture(ac)
now = 2000
assert.equal(window.valueUnsafe(wc2).quantiles[0][1],undefined)
assert.equal(previous.quantiles[0][1],0)
capture(wc2)
const boundaries = Array.from({length:50},(_,i) => Math.floor((49-i)/2))
const h = M.histogram('work',{ ...options,boundaries })
const t = M.timer('work',{ ...options,boundaries })
const standard = M.timer('work',options)
const hc = context(), tc = context(), sc = context()
for (const n of [0,1000000,1500000,24000000,31000000]) {
  h.modifyUnsafe(n/1000000,hc)
  t.updateUnsafe(Duration.nanos(BigInt(n)),tc)
  standard.modifyUnsafe(Duration.nanos(BigInt(n)),sc)
}
for (const ctx of [hc,tc,sc]) capture(ctx)

const signed = M.counter('work',{...options,bigint:true})
const total = M.counter('work',{...options,bigint:true,incremental:true})
const gauge = M.gauge('work',{...options,bigint:true})
const a = context(), b = context(), c = context()
const large = 10n**60n-1n
const negative = -large-2n
gauge.updateUnsafe(negative,c)
const old = gauge.valueUnsafe(c)
for (const x of [large,1n,negative,1n,-8n,-123456789012345678901234567890n]) {
  signed.modifyUnsafe(x,a)
  total.updateUnsafe(x,b)
  gauge.modifyUnsafe(x,c)
  for (const ctx of [a,b,c]) capture(ctx)
}
gauge.updateUnsafe(large,c)
capture(c)
assert.equal(old.value,negative)
const reports = expected.length

process.env.TZ = 'UTC'
now = 1700000000054
const text = 'x= y"✓'
const shared = {detail:text}
const big = 922337203685477580812345n
const list = [shared,text,big]
const obj = {shared,10:text,2:big,[Symbol('hidden')]:big,list,get copy(){ return shared }}
obj.self = obj
obj.missing = undefined
obj[10] = new TypeError('bad field')
list.push(list,undefined,Symbol('tag'),obj[10],null,Infinity,1e21,false,{toString(){return text},toJSON(){return big}})
const custom = {toString(){return 'Custom display'},toJSON(){return 7.5}}
const broken = {toString(){throw Error()},toJSON(){throw Error()}}
const throwing = {get bad(){throw Error()}}
const messages = [obj,custom,broken,Symbol('event'),throwing]
const sink = {log(heading,arg) { expected.push(heading + ' ' + Formatter.format(arg)) }}
const fiber = {id:12,cache:{},getRef(key) {
  if (key === Logger.LogToStderr) return false
  if (key === References.CurrentLogAnnotations) return {}
  if (key === References.CurrentLogSpans) return []
  if (key === Clock.Clock) return clock
  assert.equal(key,Console.Console)
  return sink
}}
const record = value => ({fiber,date:new Date(now),logLevel:'Info',message:[value],cause:Cause.empty})
for (const value of messages) {
  expected.push(JSON.stringify(OtlpResource.unknownToAttributeValue(value)))
  if (value === throwing) {
    assert.throws(() => Logger.formatJson.log(record(value)))
    Logger.defaultLogger.log(record(value))
    continue
  }
  for (const format of [Logger.formatSimple,Logger.formatLogFmt,Logger.formatJson]) expected.push(format.log(record(value)))
  Logger.defaultLogger.log(record(value))
  expected.push(expected.at(-1))
}
assert.match(expected[reports],/Circular/)
assert.match(expected.at(-1),/property access threw/)

const logs = { effect:[], derp:[] }
const server = createServer(async (request,response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const data = JSON.parse(Buffer.concat(chunks))
  logs[request.url.split('/')[1]].push(...data.resourceLogs[0].scopeLogs[0].logRecords)
  response.writeHead(200,{'content-type':'application/json'}).end('{}')
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  await E.runPromise(E.scoped(E.gen(function* () {
    const logger = yield* OtlpLogger.make({resource:{serviceName:'console'},url:origin + '/effect/v1/logs',exportInterval:'1 hour'})
    for (const value of messages) logger.log(record(value))
  })).pipe(E.provide([FetchHttpClient.layer,OtlpSerialization.layerJson,OtlpExporter.layerFlusher]),E.provideService(Clock.Clock,clock)))
  assert.equal(logs.effect.length,5)
  const child = spawn(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','telemetry_values_'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),env:{...process.env,DERP_TELEMETRY_VALUES:origin + '/derp'},timeout:60000
  })
  let output = '', errors = ''
  child.stdout.on('data',data => {output += data})
  child.stderr.on('data',data => {errors += data})
  const [status] = await once(child,'close')
  assert.equal(status,0,errors + output.slice(-1500))
  assert.match(output,/^PASS telemetry_values_metrics$/m)
  assert.match(output,/^PASS telemetry_values_logs$/m)
  const lines = output.trimEnd().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
  const reportsFirst = lines[0].startsWith('name=')
  const ordered = reportsFirst ? expected : [...expected.slice(reports), ...expected.slice(0,reports)]
  for (const [i,line] of ordered.entries()) assert.equal(lines[i],line,'comparison line ' + (i+1))
  assert.equal(lines.length,expected.length)
  assert.deepEqual(logs.derp,logs.effect)
  console.log('PASS',reports,'metric reports,',expected.length-reports,'diagnostic outputs,',logs.derp.length,'OTLP logs')
} finally {
  server.closeAllConnections()
  server.close()
}
