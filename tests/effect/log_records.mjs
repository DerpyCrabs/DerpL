import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules', '../package.json'))
const { Logger, References, Cause, Console, Effect, Context, Exit, Scope } = await import(req.resolve('effect'))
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
process.env.TZ = 'America/New_York'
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
  ...entries.map(e => Logger.formatJson.log(e)), ...pretty]
for (const e of entries) {
  assert.deepEqual(JSON.parse(Logger.formatJson.log(e)), JSON.parse(JSON.stringify(Logger.formatStructured.log(e))))
}
const errors = []
function hosted(record, host, stderr = false) {
  const refs = record.fiber.getRef
  record.fiber.getRef = key => key === Console.Console ? host : key === Logger.LogToStderr ? stderr : refs(key)
  return record
}
const spring = Date.parse('2024-03-10T07:00:00Z')
const clock = {
  log: (...args) => expected.push(args.join(' ')),
  error: (...args) => errors.push(args.join(' ')),
  group() {}, groupEnd() {}
}
for (const ms of [spring - 1, spring]) {
  const e = hosted(event(12, ms - base, 'Info', ['clock'], {}, [['work',spring - 1 - base]]), clock, ms === spring)
  Logger.defaultLogger.log(e)
  Logger.consolePrettyTty({colors:false}).log(e)
  expected.push(Logger.formatSimple.log(e), Logger.formatLogFmt.log(e), Logger.formatJson.log(e))
}
for (const date of ['-271821-04-20', '0000-01-01', '+010000-01-01', '+275760-09-13']) {
  const e = {...event(12,0,'Info',[],{},[]), date:new Date(date + 'T00:00:00Z')}
  expected.push(Logger.formatSimple.log(e), Logger.formatJson.log(e))
}
const invalid = {...empty,date:new Date(8640000000000001)}
for (const logger of [Logger.formatSimple,Logger.formatJson]) assert.throws(() => logger.log(invalid), RangeError)

const custom = toJSON => ({toString: () => 'display', toJSON})
for (const first of [Symbol('job'), custom(() => 'structured'), custom(() => { throw Error() }), custom(() => 7)]) {
  const e = event(42,7,'Info',[first,'tail'],{},[])
  const calls = (...args) => { for (const arg of args) expected.push(arg === first ? 'original' : arg) }
  const console = { log:calls, groupCollapsed:calls, group:() => expected.push('group'), groupEnd:() => expected.push('end') }
  const line = hosted({...e,fiber:{...e.fiber}}, terminal)
  const start = pretty.length
  Logger.consolePrettyTty({colors:false}).log(line)
  expected.push(...pretty.slice(start))
  hosted(e,console)
  Logger.consolePrettyTty({colors:true}).log(e)
  Logger.consolePrettyBrowser({colors:true}).log(e)
}

const restored = Effect.runSync(Effect.gen(function* () {
  const scope = yield* Scope.make()
  return yield* Effect.gen(function* () {
    yield* Effect.annotateLogsScoped({['__proto__']:2, 9:-0, keep:3})
    const ref = References.CurrentLogAnnotations
    yield* Effect.withFiber(fiber => Effect.sync(() => {
      fiber.setContext(Context.add(fiber.context,ref,{...fiber.getRef(ref), ['__proto__']:2.0, 9:0, keep:3.5, 2:true}))
    }))
    yield* Scope.close(scope,Exit.void)
    return yield* ref
  }).pipe(Effect.provideService(Scope.Scope,scope))
}).pipe(Effect.annotateLogs({['__proto__']:1})))
assert.deepEqual(restored,{2:true,['__proto__']:1,keep:3.5})
expected.push(Logger.formatJson.log(event(17,7,'Info',[],restored,[])))

const file = 'tests/pass/log_records.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',file] : ['test',file,'--sanitize']
const {stdout,stderr,status} = spawnSync(process.env.DERP || 'bin/derp', [...args,'--filter','logger_record_'],
  {cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding:'utf8'})
assert.equal(status,0,stdout + stderr)
for (const name of ['formats','routing','trace','dates','titles','annotations']) {
  assert.ok(stdout.includes('PASS logger_record_' + name),stdout)
}
assert.deepEqual(stderr.trimEnd().split('\n'),errors)
assert.deepEqual(stdout.trimEnd().split('\n').filter(line => !line.startsWith('PASS ') && !/^\d+ passed/.test(line)),expected)
console.log('PASS',expected.length + errors.length,'logger lines including DST, ISO years, typed titles, stderr and scoped annotations')
