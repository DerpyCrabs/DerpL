import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Cause, Exit, Duration, Option, Schedule: S, Context, ExecutionPlan, Stream, Layer } = await import(req.resolve('effect'))
const timestamps = [101, 114, 141, 146, 151, 156]
const trace = []
const short = S.duration(4)
const longer = S.upTo(S.fibonacci(7), { times: 3 })
const policies = [
  S.fixed(10), S.windowed(10), S.fixed(0), S.windowed(0),
  S.spaced(9), S.during(40), S.exponential(2, 3), S.fibonacci(7),
  S.concat(short, longer), S.min([short, longer]), S.max([short, longer]),
  S.addDelay(S.upTo(S.spaced(1), { duration: 40 }), () => Effect.succeed(2)),
  S.recurs(2), S.concat(S.max([longer, S.spaced(10)]), S.fixed(5))
]
await Effect.runPromise(Effect.gen(function* () {
  for (const policy of policies) {
    const step = yield* S.toStep(policy)
    const parts = []
    for (const now of timestamps) {
      const result = yield* Effect.exit(step(now, null))
      if (Exit.isFailure(result)) break
      const [out, delay] = result.value
      parts.push((typeof out === 'number' ? out : Duration.toMillis(out)) + '/' + Duration.toMillis(delay))
    }
    trace.push(parts.join(','))
  }
}))
const Provider = Context.Service('provider')
const step = (index, attempts, accept) => ({
  provide: Context.make(Provider, index), attempts, schedule: S.spaced(0), while: accept
})
assert.throws(() => ExecutionPlan.make(step(0, 0)))
const plan = ExecutionPlan.merge(
  ExecutionPlan.make(step(0, 2, e => e === 429)),
  ExecutionPlan.make(step(1, 1, e => e === 503), step(2, 2, e => e === 429))
)
const events = []
const task = Effect.gen(function* () {
  const { stepIndex, attempt } = yield* ExecutionPlan.CurrentMetadata
  assert.equal(yield* Provider, stepIndex)
  if (attempt < 4) return yield* Effect.fail(429)
  return attempt
})
assert.equal(await Effect.runPromise(Effect.withExecutionPlan(task, plan, {
  onEvent: e => Effect.sync(() => {
    events.push(({ AttemptStart: '>', AttemptFailure: '-', AttemptSuccess: '+' })[e._tag] +
      e.attempt + e.stepIndex + e.stepAttempt)
  })
})), 4)
trace.push(events.join(''))
console.log('Schedule and ExecutionPlan', trace.join('|'))
const history = []
const custom = f => S.fromStepWithMetadata(Effect.succeed(meta => {
  const output = f(meta)
  return output.done ? Cause.done(output.value) : Effect.succeed([output.value, Duration.zero])
}))
await Effect.runPromise(Effect.gen(function* () {
  const failed = Effect.gen(function* () {
    const prev = yield* S.CurrentMetadata
    const n = prev.attempt === 0 ? 1 : prev.input + 1
    history.push(n)
    return yield* Effect.fail(n)
  })
  history.push(yield* Effect.retryOrElse(failed,
    custom(({input}) => input === 3 ? { done: true, value: 91 } : { value: input }),
    (error, out) => Effect.succeed(error + out)))
  const repeated = Effect.gen(function* () {
    const prev = yield* S.CurrentMetadata
    return prev.attempt === 0 ? 8 : yield* Effect.fail(4)
  })
  history.push(yield* Effect.repeatOrElse(repeated,
    custom(({input}) => ({value: input * 2})),
    (error, prev) => Effect.succeed(error + Option.getOrThrow(prev).output)))
  history.push(yield* Effect.repeat(Effect.succeed(7),
    custom(({attempt}) => attempt === 3 ? {done: true, value: 44} : {value: 0})))
}))
assert.deepEqual(history, [1, 2, 3, 94, 20, 44])
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/schedule.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_SCHEDULE: trace.join('|'), DERP_EFFECT_DRIVERS: history.join('') }, encoding: 'utf8'
})
assert.match(output, /^PASS effect_schedule$/m)
assert.match(output, /^PASS custom_drivers$/m)

// captureRequirements supplies the predicate, both phases of the schedule
// and the layer. The user's operation must still see the execution site.
const Site = Context.Service('site')
const captured = []
for (const streaming of [false, true]) {
  for (let mode = 0; mode < 6; mode++) {
    const calls = []
    const make = i => ({
      attempts: i === 0 ? 2 : 1,
      provide: Layer.effect(Provider, Effect.map(Site, label => {
        calls.push('l' + i + label)
        return i
      })),
      schedule: S.fromStep(Effect.map(Site, label => {
        calls.push('s' + i + label)
        return (_, error) => Effect.flatMap(Site, name => {
          calls.push('n' + i + name + error)
          return i === 1 && mode === 3 ? Effect.fail(7) : Effect.succeed([0, Duration.zero])
        })
      })),
      while: error => Effect.flatMap(Site, label => {
        calls.push('p' + i + label + error)
        return (i === 1 && mode === 1) || (i === 0 && error === 2 && mode === 2) ||
          (i === 2 && mode === 5) ? Effect.fail(8) : Effect.succeed(true)
      })
    })
    const plan = await Effect.runPromise(Effect.provideService(
      ExecutionPlan.make(make(0), make(1), make(2)).captureRequirements, Site, 'A'))
    const op = Effect.gen(function* () {
      const i = yield* Provider
      const { attempt } = yield* ExecutionPlan.CurrentMetadata
      calls.push('o' + i + (yield* Site) + attempt)
      return i === 2 && mode !== 4 ? attempt : yield* Effect.fail(attempt)
    })
    const run = streaming
      ? Stream.runCollect(Stream.withExecutionPlan(Stream.fromEffect(op), plan))
      : Effect.withExecutionPlan(op, plan)
    const result = await Effect.runPromise(Effect.provideService(Effect.result(run), Site, 'B'))
    if (mode >= 4) assert.equal(result.failure, mode === 4 ? 4 : 8)
    else {
      const expected = mode === 1 || mode === 3 ? 3 : 4
      assert.deepEqual(result.success, streaming ? [expected] : expected)
    }
    captured.push(calls.join('') + '|')
  }
}
assert.deepEqual(captured.slice(0, 6), captured.slice(6))
const contextTest = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/plan_context.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_CAPTURED_PLANS: captured.join('') }, encoding: 'utf8'
})
assert.match(contextTest, /^PASS captured_plans$/m)
console.log('ExecutionPlan.captureRequirements', captured.length, 'matching traces')
