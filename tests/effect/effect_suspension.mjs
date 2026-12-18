import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Cause: C, Fiber, Deferred, Exit, Context, References } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.timeout(effect, '5 seconds'))
const root = { name: 'root', stack: () => '' }
const atRoot = effect => E.provideService(effect, References.CurrentStackFrame, root)
const key = Context.Service('tests/source')
const other = Context.Service('tests/secondary')
const read = reason => Context.get(C.reasonAnnotations(reason), key)
const expected = []

let calls = 0
let releases = 0
let owned = 'owned '
for (let mode = 0; mode < 4; mode++) {
  let resume
  const exit = E.runSyncExit(E.ensuring(E.suspend(() => {
    calls++
    if (mode === 0) return E.succeed(4)
    if (mode === 1) return E.fail(7)
    return E.callback(reply => { resume = reply })
  }), E.sync(() => { releases++ })))
  assert.equal(calls, mode + 1)
  if (mode === 0) owned += exit.value
  else if (mode === 1) owned += exit.cause.reasons[0].error
  else {
    const error = exit.cause.reasons[0].defect
    assert(C.isAsyncFiberError(error) && !C.isAsyncFiberError(7))
    owned += error._tag + error.message
    assert.equal(error.fiber.pollUnsafe(), undefined)
    if (mode === 2) resume(E.succeed(12))
    else await run(atRoot(Fiber.interruptAs(error.fiber, 9, Context.make(key, 42))))
    const done = await run(Fiber.await(error.fiber))
    assert.equal(error.fiber.pollUnsafe(), done)
    if (Exit.isSuccess(done)) owned += done.value
    else {
      assert(C.hasInterruptsOnly(done.cause))
      assert.equal(done.cause.reasons.length, 1)
      const reason = done.cause.reasons[0]
      assert.equal(Context.get(C.reasonAnnotations(reason), C.InterruptorStackTrace), root)
      owned += String(reason.fiberId) + read(reason)
    }
  }
  assert.equal(releases, calls)
  owned += '/'
}
expected.push(owned)

expected.push(await run(E.gen(function* () {
  const gate = yield* Deferred.make()
  const child = yield* E.forkChild(E.uninterruptible(Deferred.await(gate)), { startImmediately: true })
  for (const n of [3, 3, 4]) {
    const fields = Context.add(Context.make(other, 7), key, n)
    child.interruptUnsafe(5, fields)
  }
  assert.equal(child.pollUnsafe(), undefined)
  yield* Deferred.succeed(gate, 0)
  const done = yield* Fiber.await(child)
  child.interruptUnsafe(1, Context.make(key, 8))
  assert.equal(child.pollUnsafe(), done)
  assert.equal(done.cause.reasons.length, 3)
  assert.equal(C.combine(done.cause, done.cause).reasons.length, 3)
  return 'fields ' + done.cause.reasons.map(reason => {
    assert.equal(reason.fiberId, 5)
    return String(read(reason)) + Context.get(C.reasonAnnotations(reason), other)
  }).join('')
})))

const error = {
  name: 'Domain', message: 'retry\nlater',
  stack: 'Domain: retry\nlater\n    at load\n    at Generator.next\n    at hidden',
  cause: { message: 'lookup', stack: 'stale header\n    at read\n    at ~effect/Utils\n    at hidden', cause: 0 }
}
const failure = C.annotate(C.fail(error), Context.make(C.StackTrace, root))
const stacks = [false, true].map(includeCauseInStack => C.prettyErrors(failure, { includeCauseInStack })[0].stack)
expected.push('errors ' + [...stacks, C.pretty(failure), C.pretty(C.die(6))].join('|').replaceAll('\n', '~'))

let opens = 0
let replay = 'replay '
for (const captureStackTrace of [true, false]) {
  const fetch = E.fn('fetch', { captureStackTrace })(function* (id) {
    if (opens++ > 0) return yield* E.fail(id)
    return (yield* E.succeed(id)) + 1
  }, body => E.map(body, n => n * 2))
  const task = atRoot(fetch(4))
  if (captureStackTrace) {
    assert.equal(opens, 0)
    replay += E.runSync(task)
  }
  const cause = E.runSyncExit(task).cause
  replay += C.squash(cause)
  for (let frame = Context.get(C.annotations(cause), C.StackTrace); frame; frame = frame.parent) {
    replay += '/' + frame.name
  }
}
assert.equal(opens, 3)
expected.push(replay)

const proc = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_suspension.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000,
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
for (const name of ['owned_suspension', 'request_fields', 'host_diagnostics', 'traced_replay']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(proc.stdout.split('\n').filter(line => /^(owned|fields|errors|replay) /.test(line)), expected)
console.log('PASS owned suspension, request annotations, host errors and traced replay')
