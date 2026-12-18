import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause: C, Effect: E, Exit, Result, Context, Option, Pull, References } = await import(req.resolve('effect'))
const failed = effect => {
  const exit = E.runSyncExit(effect)
  assert(Exit.isFailure(exit))
  return exit.cause
}
const typed = effect => {
  const reason = failed(effect).reasons[0]
  assert(C.isFailReason(reason))
  return reason.error
}
let count = 0
const step = E.failSync(() => ++count)
let tags = ''
for (let i = 0; i < 2; i++) {
  const previous = failed(step)
  tags += typed(E.failCauseSync(() => previous))
}
const missing = new C.NoSuchElementError()
const timeout = new C.TimeoutError('too late')
const illegal = new C.IllegalArgumentError()
const full = new C.ExceededCapacityError()
assert(Option.isNone(E.runSync(E.catchNoSuchElement(E.fail(missing)))))
assert.equal(typed(E.catchNoSuchElement(E.fail(timeout))), timeout)
assert(Option.isSome(E.runSync(E.catchNoSuchElement(E.succeed(0)))))
const mixed = C.fromReasons([C.makeFailReason(missing), C.makeDieReason(6)])
assert.deepEqual(failed(E.catchNoSuchElement(E.failCause(mixed))).reasons.map(r => r._tag), ['Die', 'Die'])
assert.equal(failed(E.die(9)).reasons[0].defect, 9)
const unknown = typed(E.try(() => { throw 7 }))
assert.equal(unknown.cause, 7)
assert.equal(typed(E.try({ try: () => { throw 8 }, catch: n => n + 1 })), 9)
const asyncError = failed(E.never).reasons[0].defect
assert(C.isAsyncFiberError(asyncError))
assert.equal(typeof asyncError.fiber.id, 'number')
asyncError.fiber.interruptUnsafe()
for (const error of [missing, timeout, illegal, full, unknown, asyncError]) {
  assert(C['is' + error._tag](error))
  tags += '|' + error._tag + (error.message === undefined ? '' : '=' + error.message)
}

assert(C.isDone(typed(C.done(12))))
const first = C.makeFailReason(C.Done(7))
const second = C.makeFailReason(C.Done(8))
const failure = C.makeFailReason(9)
const defect = C.makeDieReason(1)
const stop = C.makeInterruptReason()
let completions = ''
for (const reasons of [[stop, first, second, first], [stop, first, defect, failure],
  [stop, stop, stop, stop], [failure, first, failure, second]]) {
  const result = Pull.filterDone(C.fromReasons(reasons))
  completions += (Result.isSuccess(result) ? result.success.value : result.failure.reasons.map(r => r._tag[0]).join('')) + '|'
}

const outer = { name: 'outer', stack: () => '' }
const inner = { name: 'inner', stack: () => 'r (mod.derp:21)\nat x (mod.derp:39)', parent: outer }
const sender = { name: 'sender', stack: () => 'at send.derp:8' }
const send = C.annotate(C.interrupt(41), Context.make(C.InterruptorStackTrace, sender))
const nested = effect => E.provideService(effect, References.CurrentStackFrame, inner)
const traced = failed(nested(E.failCause(C.combine(C.fail(7), send))))
const kept = failed(E.provideService(E.failCause(traced), References.CurrentStackFrame, sender))
assert.equal(Context.get(C.reasonAnnotations(kept.reasons[0]), C.StackTrace), inner)
const stack = C.pretty(kept) + '|' + C.pretty(C.fromReasons([kept.reasons[1]]))
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/error_trace.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_ERROR_STACK: stack, DERP_ERROR_PULL: completions, DERP_ERROR_TAGS: tags },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['typed_runtime_failures', 'pull_completion', 'stack_projection', 'interruptor_stack']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
