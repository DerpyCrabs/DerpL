import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const args = process.argv.slice(2)
const req = createRequire(resolve(args.find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules', '../package.json'))
const miri = args.includes('--miri')
const ai = name => [...(miri ? ['miri','--test','libs/ai/derp.toml'] : ['test','libs/ai','--sanitize']), '--filter', name]
const { Effect, Exit, Stream, Schedule, Context, ExecutionPlan, Layer, Scope, Schema } = await import(req.resolve('effect'))

const provider = Context.Service('provider')
const step = (index, attempts) => ({
  provide: Context.make(provider, index), attempts, schedule: Schedule.spaced(0),
  while: error => error === 'overloaded' || error === 'incomplete'
})
const plan = ExecutionPlan.make(step(0, 2), step(1, 1))
const traces = []
for (const mode of ['empty', 'continue', 'same', 'take', 'silent', 'single', 'sink', 'policy', 'recover']) {
  const events = []
  const source = Stream.unwrap(Effect.gen(function* () {
    const { attempt, stepIndex } = yield* ExecutionPlan.CurrentMetadata
    assert.equal(yield* provider, stepIndex)
    if (stepIndex === 1) return Stream.make('B')
    const fail = Stream.fail(attempt === 1 ? 'incomplete' : 'overloaded')
    return mode === 'empty' || (mode === 'silent' && attempt === 2) ? fail : Stream.concat(Stream.make(attempt === 1 ? 'x' : 'y'), fail)
  }))
  const current = mode === 'single' ? ExecutionPlan.make(step(0, 1)) :
    mode === 'policy' || mode === 'recover' ? ExecutionPlan.make(
      { ...step(0, 2), while: () => Effect.fail(9) },
      { ...step(1, 1), while: error => error === 9 }
    ) : plan
  const planned = Stream.withExecutionPlan(source, current, {
    preventFallbackOnPartialStream: mode !== 'continue' && mode !== 'recover',
    onEvent: e => Effect.sync(() => {
      if (mode === 'sink' && e._tag === 'AttemptFailure') assert.equal(e.cause.reasons[0].error, 'incomplete')
      events.push(({ AttemptStart: '>', AttemptFailure: '-', AttemptSuccess: '+' })[e._tag] +
        e.attempt + e.stepIndex + e.stepAttempt)
    })
  })
  const result = await Effect.runPromiseExit(Stream.runForEach(
    mode === 'take' ? Stream.take(planned, 1) : planned,
    item => {
      events.push(item)
      return mode === 'sink' ? Effect.fail('incomplete') : Effect.void
    }
  ))
  assert.equal(Exit.isFailure(result), ['same', 'silent', 'single', 'sink', 'policy'].includes(mode))
  if (mode === 'policy') assert.equal(result.cause.reasons[0].error, 9)
  traces.push(events.join(''))
}
console.log('Stream.withExecutionPlan', traces)
assert.deepEqual(traces, [
  '>101-101>202-202>311B+311', '>101x-101>202y-202>311B+311',
  '>101x-101>202y-202', '>101x+101', '>101x-101>202-202', '>101x-101', '>101x-101',
  '>101x-101', '>101x-101>211B+211'
])
const lifetimes = []
const service = Context.Service('provider')
for (const mode of ['success', 'sink', 'take', 'acquire']) {
  const events = []
  let current = 0
  const step = (index, attempts) => ({
    attempts, schedule: Schedule.spaced(0),
    provide: Layer.fromBuildMemo((memo, scope) => Effect.gen(function* () {
      const id = ++current
      events.push('[' + id)
      yield* Scope.addFinalizerExit(scope, exit => Effect.sync(() => {
        events.push((Exit.isFailure(exit) ? '-' : '+') + id + ']')
      }))
      if (mode === 'acquire' && id === 1) return yield* Effect.fail('open')
      return Context.make(service, { index, id })
    }))
  })
  const plan = ExecutionPlan.make(step(0, 2), step(1, 1))
  const source = Stream.unwrap(Effect.gen(function* () {
    const { attempt, stepIndex } = yield* ExecutionPlan.CurrentMetadata
    const { index, id } = yield* service
    events.push('p' + id)
    if (index !== stepIndex || id !== attempt) throw new Error('metadata')
    return index === 1 ? Stream.make('B') : Stream.concat(Stream.make('X'), Stream.fail('source'))
  }))
  const planned = Stream.withExecutionPlan(source, plan, {
    onEvent: e => Effect.sync(() => events.push(({ AttemptStart: '>', AttemptFailure: '!', AttemptSuccess: '=' })[e._tag] + e.attempt))
  })
  const exit = await Effect.runPromiseExit(Stream.runForEach(mode === 'take' ? Stream.take(planned, 1) : planned, n => {
    events.push(n)
    return mode === 'sink' ? Effect.fail('downstream') : Effect.void
  }))
  assert.equal(Exit.isFailure(exit), mode === 'sink')
  lifetimes.push(events.join(''))
}
console.log('Stream provider scopes', lifetimes)
const resets = []
for (const reset of [true, false]) {
  const events = []
  let current = 0
  const source = Stream.unwrap(Effect.gen(function* () {
    const n = ++current
    const meta = yield* Schedule.CurrentMetadata
    events.push('>' + n + '/' + meta.attempt)
    if (n === 5) return Stream.make('z')
    const fail = Stream.fail(n)
    return n === 2 || n === 3 ? Stream.concat(Stream.make('x'), fail) : fail
  }))
  const schedule = Schedule.recurs(1)
  const planned = reset ? Stream.retry(source, schedule)
    : Stream.withExecutionPlan(source, ExecutionPlan.make({ provide: Context.empty(), schedule }))
  const exit = await Effect.runPromiseExit(Stream.runForEach(planned, n => Effect.sync(() => { events.push(n) })))
  assert.ok(Exit.isFailure(exit))
  resets.push(events.join(''))
}
console.log('Stream.retry and Stream.withExecutionPlan', resets)
const portable = execFileSync(process.env.DERP || 'bin/derp', miri ? ['miri','--test','tests/pass/stream_plan.derp'] : ['test','tests/pass/stream_plan.derp','--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_CORE_PLAN: traces.join('|'), DERP_EFFECT_PLAN_LAYER: lifetimes.join('|'),
    DERP_EFFECT_PLAN_RESET: resets.join('|') }
})
assert.match(portable, /^PASS effect_stream_plan$/m)
assert.match(portable, /^PASS planned_layers$/m)
assert.match(portable, /^PASS retry_resets_after_output$/m)
const output = execFileSync(process.env.DERP || 'bin/derp', ai('planned_stream'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_PLANNED: [...traces.slice(0, 3), traces[6]].join('|') }
})
assert.match(output, /^PASS planned_stream$/m)

// Object decoding is inside the retried operation. Neither the rejected
// response nor its diagnostics contribute to a later successful result.
const { LanguageModel } = await import(req.resolve('effect/ai'))
for (const invalid of [false, true]) {
  let calls = 0
  const model = await Effect.runPromise(LanguageModel.make({
    generateText: () => Effect.sync(() => [{
      type: 'text', text: ++calls === 1 || invalid ? '{"x":false}' : '{"x":12}'
    }]),
    streamText: () => Stream.empty
  }))
  const plan = ExecutionPlan.make({
    provide: Context.make(LanguageModel.LanguageModel, model),
    attempts: 2, schedule: Schedule.spaced(0),
    while: e => e.reason._tag === 'StructuredOutputError'
  })
  const object = await Effect.runPromiseExit(LanguageModel.generateObject({
    prompt: 'input', schema: Schema.Struct({ x: Schema.Number }), objectName: 'result'
  }).pipe(Effect.withExecutionPlan(plan)))
  assert.equal(calls, 2)
  assert.equal(Exit.isFailure(object), invalid)
  if (!invalid) assert.deepEqual(object.value.value, { x: 12 })
}
const decoded = execFileSync(process.env.DERP || 'bin/derp', ai('discard_failed_generation'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
assert.match(decoded, /^PASS discard_failed_generation$/m)
