import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Logger, References, Cause } = await import(req.resolve('effect'))
const base = 1700000000000
const event = (id, ms, level, messages, annotations, spans, cause = Cause.empty) => ({
  fiber: { id, getRef: key => {
    if (key === References.CurrentLogAnnotations) return annotations
    if (key === References.CurrentLogSpans) return spans.map(([name, time]) => [name, base + time])
    assert.fail('unknown reference')
  } },
  cause, date: new Date(base + ms), logLevel: level, message: messages
})
const inherited = {'http code': 100, cache: true}
const current = event(7, 75, 'Trace', ['text','with spaces','x="q"','a\\b','',42],
  {...inherited,'http code':201,'my=key':'some data',names:['a','b']},
  [['outer',33],['child work',21],['outer',7]])
const parent = event(7,75,'Fatal',['one'],inherited,[['outer',7]],Cause.fail('boom'))
const empty = event(19,3,'Warn',[],{},[])
const entries = [current,parent,empty]
process.env.TZ = 'UTC'
const observed = [], pretty = []
const terminal = {
  log: (...args) => pretty.push(' '.repeat(depth) + args.join(' ')),
  group: () => { depth += 2 }, groupEnd: () => { depth -= 2 }
}
let depth = 0
const tracer = event(24,54,'Fatal',['failed',3],{route:12},[['work',11]],Cause.fail('boom'))
const span = { status: {_tag:'Started'}, _tag:'Span', event: (...args) => observed.push(args) }
const inheritedRefs = tracer.fiber.getRef
tracer.fiber.cache = { span }
tracer.fiber.getRef = key => {
  if (key === Logger.LogToStderr) return false
  if (key === References.CurrentLogAnnotations || key === References.CurrentLogSpans) return inheritedRefs(key)
  return { ...terminal, currentTimeNanosUnsafe: () => 123n }
}
Logger.tracerLogger.log(tracer)
span.status._tag = 'Ended'
Logger.tracerLogger.log(tracer)
assert.deepEqual(observed, [['[\n  "failed",\n  3\n]',123n,{
  route:12, 'effect.fiberId':24, 'effect.logLevel':'FATAL','effect.cause':'Error: boom'
}]])
for (const colors of [false,true]) Logger.consolePrettyTty({colors}).log(tracer)
const key = 'a\u00a0b\u2029c'
pretty.push(Logger.formatLogFmt.log(event(2,91,'Info',[key],{[key]:false},[])))
const expected = [Logger.formatSimple.log(current), Logger.formatLogFmt.log(current),
  ...entries.map(e => Logger.formatJson.log(e)), ...pretty].join('\n')
for (const e of entries) {
  assert.deepEqual(JSON.parse(Logger.formatJson.log(e)), JSON.parse(JSON.stringify(Logger.formatStructured.log(e))))
}
const stdout = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/log_records.derp'] : ['test','tests/pass/log_records.derp','--sanitize'],
  {cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding:'utf8'})
assert.match(stdout, /^PASS logger_routing$/m)
assert.match(stdout, /^PASS logger_trace$/m)
assert.equal(stdout.split('\n').filter(line => !line.startsWith('PASS ') && !/^\d+ passed/.test(line)).join('\n').trim(), expected)
console.log('PASS simple, logfmt, structured and JSON, file and console')
