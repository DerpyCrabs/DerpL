import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Cause, Effect, Exit, Fiber, Option, Context, ExecutionPlan, Schedule } = await import(req.resolve('effect'))
const fail = Cause.makeFailReason(9)
const named = Cause.makeInterruptReason(7)
const first = Cause.fromReasons([named, Cause.makeDieReason(4), fail, fail])
const next = Cause.fromReasons([Cause.makeInterruptReason(), fail, named])
const both = Cause.combine(first, next)
assert.deepEqual([...Cause.interruptors(both)], [7])
assert.equal(Cause.squash(both), 9)
assert.equal(Option.getOrThrow(Cause.findErrorOption(both)), 9)
assert.equal(Cause.findDefect(both).success, 4)
assert.equal(Cause.hasInterrupts(both), true)
assert.equal(Cause.hasInterruptsOnly(Cause.empty), false)
assert.equal(Cause.hasInterruptsOnly(Cause.interrupt()), true)
const trace = cause => cause.reasons.map(reason => {
  switch (reason._tag) {
    case 'Fail': return 'F' + reason.error
    case 'Die': return 'D' + reason.defect
    case 'Interrupt': return 'I' + (reason.fiberId ?? '')
  }
}).join(' ') + (cause.reasons.length ? ' |' : '|')

const actual = await Effect.runPromise(Effect.gen(function* () {
  const fibers = []
  let finalized = 0
  const jobs = [Effect.fail(11), Effect.fail(11), Effect.fail(11), Effect.succeed(3),
    Effect.die(13), Effect.failCause(Cause.interrupt(100))]
  for (const [n, job] of jobs.entries()) {
    const run = Effect.onExit(job, () => {
      finalized++
      if (n === 3 || n === 5) return Effect.void
      return n === 1 ? Effect.die(12) : Effect.fail(12)
    })
    fibers.push(yield* Effect.forkChild(run))
  }
  const collected = Exit.asVoidAll(yield* Fiber.awaitAll(fibers))
  assert.equal(finalized, 6)
  assert(Exit.isFailure(collected))
  assert(Exit.isSuccess(Exit.asVoidAll([])))
  const a = yield* Effect.forkChild(Effect.never)
  const b = yield* Effect.forkChild(Effect.never)
  const c = yield* Effect.forkChild(Effect.never)
  assert.equal(new Set([a.id, b.id, c.id]).size, 3)
  yield* Fiber.interruptAs(a, 101)
  yield* Fiber.interruptAllAs([a, b, c], 102)
  const interrupted = Exit.asVoidAll(yield* Fiber.awaitAll([a, b, c]))
  assert(Cause.hasInterruptsOnly(interrupted.cause))
  const mapped = Exit.asVoid(Exit.mapError(Exit.fail(3), n => n + 5))
  const changed = Exit.map(Exit.succeed(6), n => n * 2)
  return [both, Cause.combine(first, Cause.empty), Cause.map(first, n => n + 10), collected.cause,
    interrupted.cause, Option.getOrThrow(Exit.getCause(mapped))].map(trace).join('') +
    Option.getOrThrow(Exit.getSuccess(changed))
}).pipe(Effect.timeout(5000)))
assert.equal(actual, 'I7 D4 F9 I |I7 D4 F9 F9 |I7 D4 F19 F19 |F11 F12 D11 D12 F11 F12 D13 D12 I100 |I101 I102 I102 |F8 |12')
const f = Cause.makeFailReason(1)
const g = Cause.makeFailReason(2)
const d = Cause.makeDieReason(3)
const i = Cause.makeInterruptReason(7)
const recovery = []
for (const reasons of [[i, f, g], [f, d, i], [d, i], [i], [], [f, g]]) {
  const operation = Effect.failCause(Cause.fromReasons(reasons))
  const caught = await Effect.runPromiseExit(Effect.catch(operation, e => Effect.succeed(e + 10)))
  const converted = await Effect.runPromiseExit(Effect.result(operation))
  if (Exit.isSuccess(caught)) {
    assert.equal(caught.value, 11)
    assert.equal(converted.value.failure, 1)
    recovery.push('T')
  } else {
    assert.equal(trace(caught.cause), trace(converted.cause))
    recovery.push('-')
  }
  const defect = await Effect.runPromiseExit(Effect.catchDefect(operation, Effect.succeed))
  if (Exit.isSuccess(defect)) assert.equal(defect.value, 3)
  recovery.push(Exit.isSuccess(defect) ? 'D' : '-')
  recovery.push(await Effect.runPromise(Effect.catchCause(operation, c => Effect.succeed(c.reasons.length))))
  const step = {
    provide: Context.empty(), attempts: 1, schedule: Schedule.spaced(0),
    while: e => { recovery.push('p' + e); return true }
  }
  const exit = await Effect.runPromiseExit(Effect.withExecutionPlan(operation, ExecutionPlan.make(step, step), {
    onEvent: e => Effect.sync(() => recovery.push(e.cause ? trace(e.cause) : '>' + e.attempt))
  }))
  recovery.push(trace(exit.cause))
}
console.log('Mixed causes', recovery.join(''))
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/cause.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_CAUSE: actual, DERP_MIXED_RECOVERY: recovery.join('') },
  encoding: 'utf8'
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS effect_cause$/m)
assert.match(result.stdout + result.stderr, /^PASS mixed_recovery$/m)
assert.match(result.stdout + result.stderr, /^PASS linear_recovery$/m)
