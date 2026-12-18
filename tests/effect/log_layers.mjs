import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect, Logger, Cause, References, Clock, Console, Fiber } = await import(req.resolve('effect'))
const steps = []
const a = Logger.make(() => steps.push(1))
const b = Logger.make(() => steps.push(2))
let factories = 0
const acquire = logger => Effect.sync(() => { factories++; return logger })
const log = Effect.log('event')
const merged = Effect.gen(function* () {
  const active = yield* Logger.CurrentLoggers
  assert.deepEqual([...active], [a, b])
  yield* log
  yield* log.pipe(Effect.provide(Logger.layer([b])))
  yield* log
}).pipe(Effect.provide(Logger.layer([acquire(a), acquire(b)], { mergeWithExisting: true })))
await Effect.runPromise(Effect.gen(function* () {
  assert.deepEqual([...(yield* Logger.CurrentLoggers)], [a])
  yield* log
  yield* merged
  yield* log.pipe(Effect.provide(Logger.layer([])))
  const failed = Logger.layer([acquire(b), Effect.fail(8)], { mergeWithExisting: true })
  assert.equal(yield* Effect.flip(log.pipe(Effect.provide(failed))), 8)
  yield* log
}).pipe(Effect.provide(Logger.layer([a,a]))))
assert.equal(factories, 3)
assert.equal(steps.join(''), '1122121')

process.env.TZ = 'Asia/Kathmandu'
const observed = []
const sink = { log: (...args) => observed.push(args) }
const event = {
  message: ['hello',42], cause: Cause.fail('boom'), date: new Date(1700000000075), logLevel: 'Warn',
  fiber: { id: 7, getRef(key) {
    if (key === Logger.LogToStderr) return false
    if (key === References.CurrentLogAnnotations) return { count: 2, done: true }
    if (key === References.CurrentLogSpans) return [['build task',1700000000007]]
    return sink
  } }
}
Logger.defaultLogger.log(event)
Logger.consoleStructured.log(event)
const expected = observed[0].map(x => typeof x === 'object' ? JSON.stringify(x) : x).join(' ')

const ms = 1700000000075
const line = args => args.map(x => typeof x === 'object' ? JSON.stringify(x) : x).join(' ')
const streams = { log: [], error: [] }
const host = Object.fromEntries(Object.keys(streams).map(method => [method, (...args) => streams[method].push(line(args))]))
const loggers = Effect.runSync(Logger.CurrentLoggers)
assert.deepEqual([...loggers], [Logger.defaultLogger, Logger.tracerLogger])
const live = Effect.runSync(Clock.Clock)
let reads = 0
const clock = {
  ...live, currentTimeMillisUnsafe: () => { reads++; return ms },
  currentTimeNanosUnsafe: () => BigInt(ms) * 1000000n + BigInt(reads++)
}
const span = await Effect.runPromise(Effect.makeSpan('request'))
const [parent, child] = await Effect.runPromise(Effect.gen(function* () {
  const parent = yield* Effect.fiberId
  assert.equal(yield* Logger.LogToStderr, false)
  yield* Effect.logDebug('hidden')
  yield* Effect.log('start')
  const worker = yield* Effect.forkChild(Effect.gen(function* () {
    yield* Effect.log('retry', -3)
    yield* Effect.logFatal().pipe(Effect.provide(Logger.layer([])))
    return yield* Effect.fiberId
  }).pipe(
    Effect.provideService(References.CurrentLogLevel, 'Warn'),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.provideService(References.CurrentLogSpans, [['request id', ms - 70]]),
    Effect.annotateLogs('attempt', 2)
  ))
  const child = yield* Fiber.join(worker)
  yield* Effect.logError('done')
  return [parent, child]
}).pipe(Effect.provideService(Clock.Clock, clock), Effect.provideService(Console.Console, host), Effect.withParentSpan(span)))
assert.equal(reads, 6)
assert.deepEqual(span.events.map(([name,time,attrs]) => [name,time,attrs['effect.fiberId'],attrs.attempt]), [
  ['start',1700000000075000001n,parent,undefined],
  ['[\n  "retry",\n  -3\n]',1700000000075000003n,child,2],
  ['done',1700000000075000005n,parent,undefined]
])
const normalize = text => text.replace(/\(#(\d+)\)/, (_,id) => {
  assert.ok(+id === parent || +id === child)
  return +id === parent ? '(#41)' : '(#42)'
})
const records = [], tty = []
const methods = ['trace','debug','info','warn','error','log','group','groupEnd']
const channel = array => Object.fromEntries(methods.map(method => [method,(...args) => array.push([method,...args])]))
const options = (logLevel,message,console,stderr=true,pretty=false) => ({
  logLevel,message,date: new Date(ms),cause: Cause.empty,
  fiber: { id: 9, getRef(key) {
    if (key === Logger.LogToStderr) return stderr
    if (key === References.CurrentLogAnnotations) return pretty ? {cached:true} : {'a=b':true}
    if (key === References.CurrentLogSpans) return pretty ? [] : [['task',ms-68],['task',ms-71]]
    assert.equal(key, Console.Console)
    return console
  } }
})
let calls = 0
const source = Logger.make(({message}) => {
  calls++
  if (!message.length) throw Error('empty')
  return message.length + 10
})
const mapped = Logger.map(Logger.map(source,n => n*2),String)
const leveled = Logger.withLeveledConsole(mapped)
const outputConsole = channel(records)
for (const level of ['Trace','Debug','Info','Warn','Error','Fatal']) {
  leveled.log(options(level,['mix',1],outputConsole))
}
assert.throws(() => leveled.log(options('Info',[],outputConsole)), /empty/)
assert.equal(calls, 7)
for (const formatter of [Logger.formatSimple,Logger.formatLogFmt,Logger.formatJson]) {
  const entry = options('Info',['x="q" \\ ok',-2],outputConsole)
  const stdout = formatter === Logger.formatJson ? Logger.consoleJson :
    formatter === Logger.formatLogFmt ? Logger.consoleLogFmt : Logger.withConsoleLog(formatter)
  stdout.log(entry)
  Logger.withConsoleError(formatter).log(entry)
}
for (const message of [[],[true],[true,'tail']]) {
  const entry = {...options('Warn',message,outputConsole),cause:Cause.fail('boom')}
  Logger.consoleStructured.log(entry)
  const [method,object] = records.pop()
  assert.deepEqual(object, Logger.formatStructured.log(entry))
  records.push([method, JSON.stringify(object)])
}
for (const colors of [false,true]) {
  const logger = colors ? Logger.consolePrettyTty({colors,formatDate: d => String(d.getTime())}) :
    Logger.consolePretty({mode:'tty',colors})
  logger.log({...options('Fatal',['failed',42],channel(tty),colors,true),cause:Cause.fail('boom')})
  logger.log(options('Trace',[false],channel(tty),colors,true))
}

const arrays = []
const local = { _tag:'Span',status:{_tag:'Started'},event: name => arrays.push('trace-array|' + name.replaceAll('\n','\\n')) }
for (const message of [[['a','b']],[['a','b'],-0]]) {
  const entry = options('Info',message,outputConsole)
  entry.fiber.getRef = key => key === References.CurrentLogAnnotations ? {} : {currentTimeNanosUnsafe: () => 2n}
  entry.fiber.cache = { span:{...local,_tag:'ExternalSpan'} }
  Logger.tracerLogger.log(entry)
  entry.fiber.cache.span = local
  Logger.tracerLogger.log(entry)
}
assert.equal(arrays.length,2)

const args = process.argv.includes('--miri') ? ['miri','--test','tests/pass/log_layers.derp'] :
  ['test','tests/pass/log_layers.derp','--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8'
})
const output = result.stdout
assert.equal(result.status,0,output + result.stderr)
for (const name of ['layer_dispatch','layer_console','layer_bridge','layer_defaults','context_defaults','outputs','tty_arguments','trace_arrays']) {
  assert.ok(output.includes('PASS logger_' + name), output)
}
const lines = output.trim().split('\n')
assert.deepEqual(lines.filter(s => s.startsWith('[')), [
  expected, ...Array(2).fill(streams.log[0].replace(/\(#\d+\): start$/, '(#7): event')),
  ...streams.log.map(normalize)
])
assert.deepEqual(result.stderr.trim().split('\n').filter(s => s.startsWith('[')),streams.error.map(normalize))
assert.deepEqual(JSON.parse(lines.find(s => s.startsWith('{'))), observed[1][0])
assert.deepEqual(lines.filter(s => s.startsWith('trace-array|')),arrays)
assert.deepEqual(lines.filter(s => /^[a-z]+\|/.test(s)), [
  ...records.map(args => args.join('|')), ...tty.map(args => 'tty|' + args.join('|'))
])
console.log('PASS logger layers, inherited thresholds and stderr, trace time, mapped outputs, structured and terminal calls')
