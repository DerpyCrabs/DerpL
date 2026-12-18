import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Schedule: S, Context, Duration: D, Cause, Exit, ExecutionPlan: P, Fiber, Layer, Option } =
  await import(req.resolve('effect'))
const Port = Context.Service('port'), Enabled = Context.Service('enabled'), Site = Context.Service('site')
const raw = S.setInputType()(S.fromStep(E.flatMap(Port, port => {
  if (port === 0) return E.fail(71)
  let total = port
  return E.succeed((now, input) => E.flatMap(Enabled, enabled => {
    total += input
    if (!enabled) return E.fail(72)
    return input === 0 ? Cause.done(total) : E.succeed([total, D.nanos(BigInt(now))])
  }))
})))
const open = port => E.runSync(E.provideService(S.toStep(raw), Port, port))
function pull(driver, t, input, enabled) {
  const exit = E.runSyncExit(E.provideService(driver(t, input), Enabled, enabled))
  if (Exit.isSuccess(exit)) return [exit.value[0], Number(D.toNanosUnsafe(exit.value[1]))]
  const e = exit.cause.reasons[0].error
  return Cause.isDone(e) ? ['done', e.value] : ['error', e]
}
const first = open(7), second = open(0)
for (const n of [2,3]) assert.deepEqual(pull(second,11,n,true), ['error',71])
assert.deepEqual(pull(first,10,2,true), [9,10])
assert.deepEqual(pull(first,11,3,false), ['error',72])
assert.deepEqual(pull(first,22,1,true), [13,22])
assert.deepEqual(pull(first,23,0,true), ['done',13])
assert.deepEqual(pull(first,24,7,true), [20,24])

const expected = []
let calls = ''
function failure(mode) {
  const a = Cause.makeFailReason(71), b = Cause.makeFailReason(72)
  const c = Cause.makeDieReason(73), d = Cause.makeInterruptReason(74)
  return E.failCause(Cause.fromReasons([[c],[d],[a,b,d],[a,c,d]][mode] ?? [a,c,d]))
}
function policy(mode, factory, backup = false) {
  return S.fromStepWithMetadata(E.suspend(() => {
    calls += '1'
    if (factory) return failure(mode)
    return E.succeed(({ attempt }) => E.suspend(() => {
      calls += '2'
      if (backup) return E.succeed([90,D.zero])
      return attempt === 1 ? E.succeed([44,D.zero]) : failure(mode)
    }))
  }))
}
async function report(tag, program) {
  calls = ''
  const exit = await E.runPromiseExit(program)
  const result = Exit.isSuccess(exit) ? exit.value : exit.cause.reasons.map(reason =>
    reason._tag === 'Fail' ? 'F' + reason.error : reason._tag === 'Die' ? 'D' + reason.defect : 'I' + reason.fiberId
  ).join('')
  expected.push(tag + calls + '=' + result)
}
const action = E.sync(() => { calls += '3'; return 7 })
for (const factory of [true,false]) {
  for (let mode = 0; mode < 4; mode++) {
    const source = policy(mode, factory)
    await report('R', E.retry(E.flatMap(action, E.fail), source))
    await report('B', E.repeat(action, source))
    await report('C', E.repeatOrElse(action, source, (e, last) => E.gen(function* () {
      calls += '4'
      assert.equal((yield* S.CurrentMetadata).attempt, 0)
      assert.equal(e, 71)
      if (Option.isNone(last)) return 0
      assert.deepEqual([last.value.input, last.value.output, last.value.attempt], [7,44,1])
      return last.value.output
    })))
  }
}
calls = ''
const broken = E.runSync(S.toStepWithMetadata(policy(3, true)))
for (const n of [7,8]) {
  const exit = E.runSyncExit(broken(n))
  assert.deepEqual(exit.cause.reasons.map(r => r._tag), ['Fail','Die','Interrupt'])
}
assert.equal(calls, '1')

const capture = (plan, key, value) => E.runSync(E.provideService(plan.captureRequirements, key, value))
for (const factory of [true,false]) {
  for (let mode = 0; mode < 5; mode++) {
    const stage = key => ({
      provide: Layer.effect(Site, E.map(Port, env => { assert.equal(env, key); return env })),
      attempts: 3, schedule: policy(mode, factory && key === 1, key === 9),
      while: error => E.map(Port, env => {
        assert.equal(env, key)
        if (env === 9) assert.equal(error, 71)
        return true
      })
    })
    const template = P.make(stage(1))
    const plan = capture(P.merge(capture(template, Port, 1), P.make(stage(9))), Port, 9)
    assert.equal(template.steps.length, 1)
    await report('P', E.provideService(E.withExecutionPlan(E.gen(function* () {
      calls += '3'
      if ((yield* Site) === 9) {
        const last = yield* S.CurrentMetadata
        assert.deepEqual([last.input,last.output], [71,71])
        return 90
      }
      return mode === 4 ? 41 : yield* E.fail(7)
    }), plan), Port, 88))
  }
}

{
  const stage = (key, value, output) => ({
    attempts: 2,
    provide: Layer.effect(Site, key),
    while: () => E.map(key, x => x === value),
    schedule: S.fromStepWithMetadata(E.map(key, initial => {
      assert.equal(initial, value)
      return ({ attempt }) => E.flatMap(key, x => {
        assert.equal(x, value)
        return attempt === 2 ? Cause.done(0) : E.succeed([output,D.zero])
      })
    }))
  })
  const a = capture(P.make(stage(Port,7,71)), Port, 7)
  const b = capture(P.make(stage(Enabled,true,91)), Enabled, true)
  const plan = capture(capture(P.merge(a,b), Port, 99), Enabled, false)
  let trace = 'J1='
  const result = await E.runPromise(E.withExecutionPlan(E.gen(function* () {
    const { attempt } = yield* P.CurrentMetadata
    const site = yield* Site
    trace += String(attempt) + (site === true ? 9 : site)
    return site === true ? 42 : yield* E.fail(14)
  }), plan))
  assert.equal(result, 42)
  expected.push(trace)
}

{
  const worker = E.gen(function* () {
    const inner = yield* S.CurrentMetadata
    assert.deepEqual([inner.input,inner.output,(yield* P.CurrentMetadata).attempt],[6,11,3])
    yield* E.provideService(E.map(S.CurrentMetadata, m => assert.equal(m.attempt, 0)),
      S.CurrentMetadata, S.CurrentMetadata.defaultValue())
    assert.equal(yield* S.CurrentMetadata, inner)
    return 19 + (yield* Site) + inner.output
  })
  const start = E.gen(function* () {
    assert.equal((yield* S.CurrentMetadata).output, 7)
    return yield* E.provideService(E.forkDetach(worker), S.CurrentMetadata, { input: 6,output: 11,attempt: 1 })
  })
  const fiber = await E.runPromise(E.provideService(E.provideService(E.provideService(start, Site, 12),
    S.CurrentMetadata, {input: 7,output: 7,attempt: 1}), P.CurrentMetadata, {attempt: 3,stepIndex: 1}))
  assert.equal(await E.runPromise(Fiber.join(fiber)),42)
}

const Zone = Context.Service('zone'), Live = Context.Service('live')
for (let mode = 0; mode < 6; mode++) {
  const live = 4 + mode % 2
  const stage = (key,id) => {
    const read = E.gen(function* () {
      assert.equal(yield* key,id)
      assert.equal(yield* Zone,3)
      assert.equal(yield* Live,live)
      return live
    })
    return {
      attempts: 2,
      provide: Layer.effect(Site,E.map(read,n => { calls += n; return id })),
      while: () => E.map(read,() => { calls += '6'; return true }),
      schedule: S.fromStepWithMetadata(E.flatMap(read,() => {
        calls += id
        if (id === 1 && mode === 1) return failure(0)
        if (id === 1 && mode === 4) return E.fail(71)
        return E.succeed(({input,attempt}) => E.flatMap(read,n => {
          if (id === 2) {
            assert.equal(input,mode === 4 ? 71 : 7)
            return mode === 5 ? E.fail(82) : E.succeed([true,D.zero])
          }
          if (mode === 2) return failure(1)
          if (mode === 3) return failure(3)
          return attempt === 2 ? Cause.done(0) : E.succeed([n,D.zero])
        }))
      }))
    }
  }
  const left = capture(P.make(stage(Port,1)),Port,1)
  const right = capture(P.make(stage(Enabled,2)),Enabled,2)
  const merged = capture(capture(P.merge(left,right),Port,9),Enabled,9)
  const plan = capture(merged,Zone,3)
  const operation = E.gen(function* () {
    assert.equal(yield* Port,7)
    assert.equal(yield* Zone,8)
    return (yield* Site) === 1 ? yield* E.fail(7) : 40 + (yield* Live)
  })
  const runtime = Context.make(Port,7).pipe(Context.add(Enabled,7),Context.add(Zone,8),Context.add(Live,live))
  await report('V',E.provide(E.withExecutionPlan(operation,plan),runtime))
}

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/schedule_boundaries.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
for (const name of ['schedule_split_channels','schedule_policy_causes','plan_policy_causes',
  'plan_joined_capture','schedule_child_context','plan_service_overlays']) assert.match(output,new RegExp('^PASS ' + name + '$','m'))
assert.deepEqual(output.split('\n').filter(line => /^[RBCPJV]\d+=/.test(line)),expected)
console.log('PASS schedule and execution plan boundaries,', expected.length, 'traces')
