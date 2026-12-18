import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Logger, References, Clock, Cause, Context, Exit, Scope, Fiber } = await import(req.resolve('effect'))
const expected = []
let parent, reads = 0
const tick = () => 100000 + (reads++) * 5
const live = E.runSync(Clock.Clock)
const clock = { ...live, currentTimeMillis: E.sync(tick), currentTimeMillisUnsafe: tick }
const sink = n => Logger.make(({ fiber, logLevel, message, cause, date }) => {
  const local = fiber.id === parent
  let row = 'event ' + n + (local ? 'P ' : 'C ') + logLevel.toUpperCase() + ' ' + message.join(' ')
  if (cause.reasons.length) row += ' reasons=' + cause.reasons.length
  for (const [k,v] of Object.entries(fiber.getRef(References.CurrentLogAnnotations))) row += ' ' + k + '=' + v
  for (const [k,v] of fiber.getRef(References.CurrentLogSpans)) row += ' @' + k + (local ? +date-v : '')
  expected.push(row)
})
const a = sink(1), b = sink(2)
const child = E.gen(function* () {
  yield* E.log('child')
  yield* E.annotateLogs(E.logDebug('local'),'id',9)
  return 17
}).pipe(E.provideService(Clock.Clock,live))
const inner = E.gen(function* () {
  yield* E.logError(Cause.fail(4),'mixed',Cause.die(5),7)
  const task = yield* E.forkChild(child)
  assert.equal(yield* Fiber.join(task),17)
})
const nested = E.gen(function* () {
  yield* E.logTrace('trace')
  yield* E.withLogSpan(E.gen(function* () {
    yield* E.logInfo('info')
    yield* E.withLogSpan(inner,'inner')
    yield* E.logFatal('outer')
  }),'outer')
  yield* E.logWarning('after')
  return 42
}).pipe(E.annotateLogs({ id: 2, a: 3 }), E.withLogger(a), E.withLogger(b))
await E.runPromise(E.gen(function* () {
  parent = yield* E.fiberId
  yield* E.log('before')
  yield* E.logWithLevel('Warn')('explicit')
  assert.equal(yield* nested,42)
  const scope = yield* Scope.make()
  yield* E.gen(function* () {
    yield* E.annotateLogsScoped({ id: 4, temp: 5, x: 6 })
    yield* E.log('scoped')
    yield* E.withFiber(fiber => E.sync(() => {
      const key = References.CurrentLogAnnotations
      fiber.setContext(Context.add(fiber.context,key,{ ...fiber.getRef(key), x: 7, tail: 8 }))
    }))
    yield* Scope.close(scope,Exit.fail(19))
    yield* E.log('restored')
  }).pipe(E.provideService(Scope.Scope,scope))
}).pipe(E.annotateLogs('id',1), E.provide(Logger.layer([a])), E.provideService(Clock.Clock,clock),
  E.provideService(References.CurrentLogLevel,'Warn'), E.provideService(References.MinimumLogLevel,'Trace')))
assert.equal(reads,11)
assert.equal(expected.at(-1),'event 1P WARN restored id=1 x=7 tail=8')

const key = Context.Service('settings')
const base = Context.make(key,3)
const aborted = AbortSignal.abort()
let starts = 0
const describe = done => {
  if (Exit.isSuccess(done)) return 'S' + done.value + '/'
  if (Cause.hasInterruptsOnly(done.cause)) return 'I/'
  return (Cause.hasFails(done.cause) ? 'F' : 'D') + Cause.squash(done.cause) + '/'
}
let trace = 'promise '
for (const mode of ['ready','mixed','pending','aborted','defect']) {
  const task = E.flatMap(key,n => {
    assert.equal(n,3)
    if (mode === 'ready') return E.succeed(n)
    if (mode === 'mixed') return E.failCause(Cause.fromReasons([Cause.makeDieReason(9),Cause.makeFailReason(5)]))
    if (mode === 'aborted') return E.never
    return E.gen(function* () {
      yield* E.yieldNow
      const value = yield* key
      if (mode === 'defect') return yield* E.die(value)
      return value+n
    }).pipe(E.provideService(key,n+4))
  })
  const signal = ['ready','mixed','aborted'].includes(mode) ? aborted : undefined
  const p = E.runPromiseExitWith(base)(task,{ signal,onFiberStart: () => { starts++ } })
  const done = await p
  assert.equal(await p,done)
  if (mode === 'mixed') assert.equal(done.cause.reasons.length,2)
  const value = E.runPromiseWith(base)(task,{ signal })
  if (Exit.isSuccess(done)) assert.equal(await value,done.value)
  else if (mode === 'aborted') await assert.rejects(value)
  else await assert.rejects(value,e => e === Cause.squash(done.cause))
  trace += describe(done)
}
expected.push(trace + starts)
let empty = 'empty '
for (const immediate of [false,true]) {
  const task = E.flatMap(E.succeed(2),n => immediate ? E.succeed(n*5) : E.as(E.yieldNow,n*5+1))
  const done = await E.runPromiseExit(task)
  assert.equal(await E.runPromise(task),done.value)
  empty += describe(done)
}
expected.push(empty)

const test = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','tests/pass/effect_boundaries.derp'],
  { cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8' })
if (test.error) throw test.error
assert.equal(test.status,0,test.stdout + test.stderr)
assert.match(test.stdout,/3 passed, 0 failed/)
const rows = test.stdout.split('\n').filter(line => /^(event|promise|empty) /.test(line))
assert.deepEqual(rows.filter(line => line.startsWith('event ')),expected.slice(0,-2))
assert.deepEqual(rows.filter(line => !line.startsWith('event ')).sort(),expected.slice(-2).sort())
console.log('PASS contextual log scopes, logger identity, worker inheritance and promise boundaries',expected.length)
