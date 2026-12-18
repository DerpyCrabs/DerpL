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
const { Cause, Clock, Console, Effect: E, Logger, References } = await import(req.resolve('effect'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const { OtlpExporter, OtlpLogger, OtlpSerialization } = await import(req.resolve('effect/observability'))

process.env.TZ = 'Asia/Kathmandu'
const ms = 1700000000054
const item = { names: ['a','b\n'], 10: -7, 2: 'x="q"', weight: 1.25 }
const annotations = { route: 1, 4294967295: 2, 4294967294: 3, '02': 4, 10: 5, 2: 6, 0: 7 }
annotations[2] = 8
const spans = [['02',43],['2',22],['task',21],['10',19],['2',5]].map(([key,time]) => [key,ms - 54 + time])
const expected = []
const methods = ['log','error','group','groupCollapsed','groupEnd']
const sink = Object.fromEntries(methods.map(method => [method,(...args) => {
  expected.push(method + args.map(v => '|' + (typeof v)[0] + (typeof v === 'object' ? JSON.stringify(v) : v)).join(''))
}]))
const nanos = BigInt(ms) * 1000000n
const clock = Object.assign(Object.create(E.runSync(Clock.Clock)), { currentTimeNanosUnsafe: () => nanos })
const fiber = {
  id: 12, cache: {},
  getRef(key) {
    if (key === Logger.LogToStderr) return true
    if (key === References.CurrentLogAnnotations) return annotations
    if (key === References.CurrentLogSpans) return spans
    if (key === Clock.Clock) return clock
    assert.equal(key, Console.Console)
    return sink
  }
}
const event = { fiber, date: new Date(ms), logLevel: 'Fatal', message: ['request',item], cause: Cause.fail('boom') }
Logger.defaultLogger.log(event)
assert.ok(expected[0].startsWith('error|s[03:58:20.054]'))

// Effect inspects the host while constructing the logger. Restore the Node
// globals before running it so that only that decision sees the simulated host.
function onHost(host, options) {
  const saved = Object.getOwnPropertyDescriptor(globalThis,'process')
  const deno = Object.getOwnPropertyDescriptor(globalThis,'Deno')
  try {
    Object.defineProperty(globalThis,'process',{ configurable: true, value: host.process })
    if (host.deno) globalThis.Deno = {}
    return Logger.consolePretty(options)
  } finally {
    Object.defineProperty(globalThis,'process',saved)
    if (deno) Object.defineProperty(globalThis,'Deno',deno)
    else delete globalThis.Deno
  }
}
const hosts = [{}, {process:{stdout:{}}}, {process:{stdout:{isTTY:true}}}, {deno:true},
  {process:{stdout:{isTTY:true},isBun:true}}]
for (const host of hosts) {
  for (const options of [{}, {mode:'browser',colors:false}, {mode:'tty',colors:true}]) {
    onHost(host,options).log(event)
  }
}
for (const message of [event.message,[item]]) {
  const record = { ...event, message, logLevel:'Info', cause:Cause.empty }
  Logger.consolePrettyBrowser().log(record)
  for (const format of [Logger.formatSimple,Logger.formatLogFmt,Logger.formatJson]) expected.push(format.log(record))
  fiber.cache.span = { _tag:'Span', status:{_tag:'Started'}, event: name => expected.push(name) }
  Logger.tracerLogger.log(record)
  delete fiber.cache.span
}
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
    const logger = yield* OtlpLogger.make({ resource:{serviceName:'console'},url:origin + '/effect/v1/logs',exportInterval:'1 hour' })
    for (const message of [[item],event.message,[{...item,2:'x'.repeat(128)}]]) {
      logger.log({ ...event, message, logLevel:'Info', cause:Cause.empty })
    }
  })).pipe(E.provide([FetchHttpClient.layer,OtlpSerialization.layerJson,OtlpExporter.layerFlusher]),
    E.provideService(Clock.Clock,clock)))
  assert.equal(logs.effect.length,3)
  assert.equal(logs.effect[0].body.stringValue,JSON.stringify(item))
  assert.equal(logs.effect[1].body.arrayValue.values[1].stringValue,JSON.stringify(item))
  const child = spawn(process.env.DERP || 'bin/derp',['miri','--test','libs/opentelemetry','--filter','logger_hosts_'],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),env:{...process.env,DERP_LOG_HOSTS:origin + '/derp'},timeout:60000
  })
  let output = '', errors = ''
  child.stdout.on('data',data => { output += data })
  child.stderr.on('data',data => { errors += data })
  const [status] = await once(child,'close')
  assert.equal(status,0,errors + output.slice(-500))
  assert.match(output,/^PASS logger_hosts_calls$/m)
  assert.match(output,/^PASS logger_hosts_otlp$/m)
  const lines = output.trimEnd().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
  const reference = expected.join('\n').split('\n')
  for (const [i,line] of reference.entries()) assert.equal(lines[i],line,'console output line ' + (i+1))
  assert.equal(lines.length,reference.length)
  assert.deepEqual(logs.derp,logs.effect)
  console.log('PASS',expected.length,'console calls, formatted records and trace names, 3 OTLP records')
} finally {
  server.closeAllConnections()
  server.close()
}
