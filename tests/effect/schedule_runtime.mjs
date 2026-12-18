import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schedule: S, Context, Duration: D, Cause, Exit, Result, ExecutionPlan: P, Fiber, Layer, Clock, Option } =
  await import(req.resolve('effect'))
const Port = Context.Service('port'), Enabled = Context.Service('enabled'), Site = Context.Service('site')
const provide = (effect, port, enabled) => E.provideService(E.provideService(effect, Port, port), Enabled, enabled)
const primary = S.fromStepWithMetadata(E.flatMap(Port, initial => {
  if (initial === 0) return E.fail(71)
  let count = 0
  return E.succeed(() => E.flatMap(Port, port => {
    count++
    if (port === 0) return E.fail(72)
    const n = initial + port + count
    return count > 1 ? Cause.done(n) : E.succeed([n, D.zero])
  }))
}))
const backup = reject => S.fromStepWithMetadata(E.flatMap(Enabled, enabled =>
  enabled ? E.succeed(({ attempt }) => E.flatMap(Enabled, current =>
    reject || !current ? E.fail(82) : attempt > 2 ? Cause.done(false) : E.succeed([attempt === 1, D.zero])
  )) : E.fail(81)))
const right = backup(false)
const open = (s, port, enabled) => E.runSync(provide(S.toStep(s), port, enabled))
function pull(f, n, port, enabled) {
  const exit = E.runSyncExit(provide(f(n, n + 6), port, enabled))
  if (Exit.isSuccess(exit)) {
    assert.equal(D.toMillis(exit.value[1]), 0)
    return exit.value[0]
  }
  const e = exit.cause.reasons[0].error
  return Cause.isDone(e) ? ['done', e.value] : ['error', e]
}
const chain = open(S.concat(primary, right), 0, false)
assert.equal(pull(chain, 1, 5, true), 11)
assert.equal(pull(chain, 2, 5, true), true)
assert.deepEqual(pull(chain, 3, 0, false), ['error', 82])
assert.deepEqual(pull(chain, 4, 5, true), ['done', false])
const tagged = open(S.concatResult(primary, right), 5, true)
assert.deepEqual(pull(tagged, 1, 5, true), Result.fail(11))
assert.deepEqual(pull(tagged, 2, 5, false), ['error', 81])
assert.deepEqual(pull(tagged, 3, 5, true), ['error', 81])
const pair = open(S.min([primary, right]), 5, true)
assert.deepEqual(pull(pair, 1, 0, false), ['error', 72])
assert.deepEqual(pull(pair, 2, 5, true), D.zero)
assert.deepEqual(pull(pair, 3, 0, false), ['error', 82])
assert.deepEqual(pull(pair, 4, 5, true), ['done', D.zero])
assert.deepEqual(pull(open(S.max([primary, right]), 0, false), 1, 5, true), ['error', 71])
assert.equal(pull(open(primary, 5, true), 2, 8, true), 14)

function timeline() {
  let wall = 2010, monotonic = 100n
  return {
    currentTimeMillisUnsafe: () => wall,
    monotonicTimeNanosUnsafe: () => monotonic,
    sleep: () => E.void,
    advance() { wall += 7; monotonic += 13n },
    start() { monotonic += 3n }
  }
}
const timed = (program, clock) => E.provideService(program, Clock.Clock, clock)
const expected = []
for (const mode of [0, 1, 2]) {
  const first = P.make({ attempts: 2, schedule: primary, provide: Layer.effect(Site, Port) })
  const captured = await E.runPromise(E.provideService(first.captureRequirements, Port, mode === 1 ? 0 : 5))
  const second = P.make({ attempts: 2, schedule: backup(mode === 2),
    provide: Layer.effect(Site, E.map(Enabled, ok => ok ? 9 : 0)) })
  const plan = await E.runPromise(provide(P.merge(captured, second).captureRequirements, 99, true))
  const clock = timeline()
  let trace = 'P', durations = ''
  const operation = E.gen(function* () {
    const { attempt, stepIndex } = yield* P.CurrentMetadata
    const step = yield* S.CurrentMetadata
    const n = yield* Site
    assert.equal(step.input, step.output)
    trace += attempt + (step.attempt ? '(' + step.input + '@' + step.now * 1e6 + ')' : '')
    clock.advance()
    if (!stepIndex) {
      assert.equal(n, mode === 1 ? 0 : 5)
      return yield* E.fail(4)
    }
    return step.attempt === 1 ? yield* E.fail(6) : n
  })
  const onEvent = event => E.sync(() => {
    if (event._tag === 'AttemptStart') clock.start()
    else durations += D.toNanosUnsafe(event.duration)
  })
  const result = await E.runPromiseExit(timed(provide(E.withExecutionPlan(operation, plan, { onEvent }), 7, false), clock))
  expected.push(trace + '/' + durations + '=' + (Exit.isSuccess(result) ? result.value : result.cause.reasons[0].error))
}

const pulse = (delay, mode = 0, enter = () => {}) => S.fromStepWithMetadata(mode === 1 ? E.fail(71) :
  E.succeed(({ input, attempt }) => {
    if (mode === 2) return E.fail(72)
    if (mode === 6 && attempt > 1) return E.fail(76)
    if (mode === 8) return Cause.done(input + 30)
    if (attempt > 1) return Cause.done(input + 20)
    enter()
    return E.succeed([input + 10, D.millis(delay)])
  }))
for (const cancel of [false, true]) {
  let calls = 0
  const { promise: entered, resolve: signal } = Promise.withResolvers()
  const worker = E.gen(function* () {
    const outer = yield* S.CurrentMetadata
    assert.equal(outer.input, 7)
    assert.equal(outer.output, 7)
    assert.equal(outer.attempt, 1)
    assert.equal((yield* P.CurrentMetadata).attempt, 2)
    assert.equal(yield* Port, 13)
    assert.equal(yield* Site, 23)
    const operation = E.gen(function* () {
      const current = yield* S.CurrentMetadata
      assert.equal((yield* P.CurrentMetadata).attempt, 2)
      assert.equal(yield* Port, 91)
      assert.equal(current.attempt, calls++)
      if (!current.attempt) return yield* E.fail(3)
      assert.equal(current.input, 3)
      return current.output
    })
    const answer = yield* E.provideService(E.retry(operation, pulse(cancel ? 30000 : 30, 0, signal)), Port, 91)
    assert.equal(answer, 13)
    assert.equal(yield* S.CurrentMetadata, outer)
    const result = yield* E.repeat(E.gen(function* () {
      calls++
      const step = yield* S.CurrentMetadata
      return step.attempt ? step.output : 4
    }), pulse(30))
    assert.equal(yield* S.CurrentMetadata, outer)
    return result
  })
  const parent = E.gen(function* () {
    const plan = P.make({ attempts: 2, provide: Context.make(Site, 23) })
    const fiber = yield* E.withExecutionPlan(E.gen(function* () {
      if ((yield* P.CurrentMetadata).attempt === 1) return yield* E.fail(7)
      return yield* E.forkDetach(worker)
    }), plan)
    assert.equal((yield* P.CurrentMetadata).attempt, 0)
    assert.equal((yield* S.CurrentMetadata).attempt, 0)
    assert.equal(yield* Port, 13)
    return fiber
  })
  const fiber = await E.runPromise(E.provideService(parent, Port, 13))
  if (cancel) {
    await Promise.race([entered, E.runPromise(Fiber.await(fiber)).then(exit => assert.fail(JSON.stringify(exit)))])
    fiber.interruptUnsafe(88)
  }
  const exit = await E.runPromise(E.timeout(Fiber.await(fiber), '5 seconds'))
  if (cancel) {
    assert.ok(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
    expected.push('W' + calls + '=I' + [...Cause.interruptors(exit.cause)].join(','))
  } else {
    assert.ok(Exit.isSuccess(exit))
    expected.push('W' + calls + '=' + exit.value)
  }
}

for (const mode of [0, 1, 2, 3]) {
  let calls = 0
  const result = await E.runPromiseExit(E.retry(E.suspend(() => {
    calls++
    return mode === 3 ? E.die(9) : E.fail(calls + 3)
  }), pulse(0, mode)))
  const reason = result.cause.reasons[0]
  expected.push('F' + calls + '=' + (reason._tag === 'Die' ? 'D' + reason.defect :
    (mode === 0 ? 'L' : 'R') + reason.error))
}
const failed = await E.runPromiseExit(E.repeat(E.flatMap(S.CurrentMetadata, step =>
  step.attempt ? E.fail(step.output) : E.succeed(4)), pulse(0)))
assert.equal(failed.cause.reasons[0].error, 14)

function outcome(exit) {
  if (Exit.isSuccess(exit)) return String(exit.value)
  const reason = exit.cause.reasons[0]
  if (reason._tag === 'Interrupt') return 'I'
  return reason._tag === 'Die' ? 'D' + reason.defect : 'E' + reason.error
}

for (const retry of [false, true]) {
  for (let mode = 0; mode < 7; mode++) {
    const clock = timeline()
    let order = '', yields = 0
    clock.sleep = duration => E.sync(() => {
      assert.equal(D.toMillis(duration), 0)
      yields++
    })
    const operation = E.gen(function* () {
      order += '1'
      const meta = yield* S.CurrentMetadata
      if (meta.attempt) {
        assert.deepEqual([meta.input, meta.output, meta.attempt, meta.start, meta.now], [4, 4, 1, 2010, 2010])
      }
      const n = meta.attempt ? 5 : 4
      return retry ? yield* E.fail(n) : n
    })
    const options = {
      schedule: pulse(0, mode === 4 ? 8 : 0),
      times: mode === 0 || mode === 3 ? 0 : 1,
      while: () => E.gen(function* () {
        assert.equal((yield* S.CurrentMetadata).attempt, 0)
        order += '2'
        if (mode === 5) return yield* E.die(74)
        return mode !== 1
      }),
      until: () => E.gen(function* () {
        assert.equal((yield* S.CurrentMetadata).attempt, 0)
        order += '3'
        if (mode === 3) return yield* E.fail(73)
        return mode === 2
      })
    }
    const result = await E.runPromiseExit(timed((retry ? E.retry : E.repeat)(operation, options), clock))
    expected.push((retry ? 'T' : 'O') + mode + order + '/' + yields + '=' + outcome(result))
  }
}

for (let mode = 0; mode < 8; mode++) {
  const prior = { attempt: 1, input: 7, output: 9, start: 3, now: 3, duration: D.zero, elapsed: 0, elapsedSincePrevious: 0 }
  let actions = ''
  const run = program => E.runPromiseExit(E.provideService(program, S.CurrentMetadata, prior))
  const retried = await run(E.retryOrElse(E.gen(function* () {
    actions += '1'
    if (mode === 4) return 47
    if (mode === 5) return yield* E.die(19)
    if (mode === 7) return yield* E.interrupt
    const meta = yield* S.CurrentMetadata
    if (meta.attempt) assert.deepEqual([meta.input, meta.output], [4, 14])
    return yield* E.fail(meta.attempt ? 5 : 4)
  }), pulse(0, mode === 4 ? 1 : mode), (e, out) => E.gen(function* () {
    assert.equal(yield* S.CurrentMetadata, prior)
    actions += '2'
    if (mode === 3) return yield* E.fail(500)
    return e + out
  })))
  expected.push('R' + mode + actions + '=' + outcome(retried))
  actions = ''
  const repeated = await run(E.repeatOrElse(E.gen(function* () {
    actions += '1'
    if (mode === 4) return yield* E.fail(45)
    if (mode === 5) return yield* E.die(19)
    if (mode === 7) return yield* E.interrupt
    const meta = yield* S.CurrentMetadata
    if (meta.attempt && mode === 3) return yield* E.fail(46)
    return meta.attempt ? meta.output : 4
  }), pulse(0, mode), (error, last) => E.gen(function* () {
    assert.equal(yield* S.CurrentMetadata, prior)
    actions += '2'
    if (Option.isSome(last)) {
      assert.deepEqual([last.value.input, last.value.output, last.value.attempt], [4, 14, 1])
      return error + last.value.output
    }
    if (mode === 4) return yield* E.fail(501)
    return error
  })))
  expected.push('B' + mode + actions + '=' + outcome(repeated))
}

{
  const clock = timeline()
  const manual = S.fromStepWithMetadata(E.succeed(({ input, attempt }) =>
    input < 0 ? E.fail(81) : input === 0 ? Cause.done(attempt) : E.succeed([attempt, D.zero])))
  let trace = 'M1='
  await E.runPromise(timed(E.gen(function* () {
    const step = yield* S.toStepWithMetadata(manual)
    for (const x of [-1, 2, -1, 4, 0]) {
      const result = yield* E.exit(step(x))
      if (Exit.isSuccess(result)) {
        const m = result.value
        assert.equal(m.input, x)
        assert.equal(D.toMillis(m.duration), 0)
        trace += 'L' + [m.output, m.attempt, m.start * 1e6, m.now * 1e6, m.elapsed * 1e6,
          m.elapsedSincePrevious * 1e6].join(',') + ','
      } else {
        const error = result.cause.reasons[0].error
        trace += Cause.isDone(error) ? 'T' + error.value : 'E' + error
      }
      clock.advance()
    }
  }), clock))
  expected.push(trace)
}
{
  const clock = timeline()
  let trace = 'A1='
  const plan = P.make({ attempts: 3, provide: Context.empty() })
  const result = await E.runPromise(timed(E.withExecutionPlan(E.gen(function* () {
    clock.advance()
    const item = yield* S.CurrentMetadata
    if (item.attempt) trace += item.now * 1e6 + '/' + item.elapsed * 1e6 + ','
    if ((yield* P.CurrentMetadata).attempt < 3) return yield* E.fail(7)
    return 42
  }), plan), clock))
  assert.equal(result, 42)
  expected.push(trace)
}

for (const mode of [0, 1, 8]) {
  let calls = 0
  const result = await E.runPromiseExit(E.scheduleFrom(E.map(S.CurrentMetadata, meta => {
    assert.deepEqual([meta.input, meta.output, meta.attempt], [5, 15, 1])
    calls++
    return meta.output + 1
  }), 5, pulse(0, mode)))
  expected.push('S' + mode + calls + '=' + outcome(result))
}

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/schedule_runtime.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
for (const name of ['schedule_mixed_requirements', 'plan_distinct_schedules', 'inherited_timer', 'schedule_runtime_failures',
  'runtime_schedule_options', 'runtime_schedule_recovery', 'runtime_schedule_cancellation',
  'runtime_manual_timeline', 'runtime_inline_timeline', 'runtime_seeded_schedule']) {
  assert.match(output, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(output.split('\n').filter(line => /^[PWFOTRBMAS]\d.*=/.test(line)), expected)
console.log('PASS schedule policies, options, recovery, cancellation and plan clocks,', expected.length, 'traces')
