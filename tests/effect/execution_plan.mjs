import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect:E,ExecutionPlan:P,Context,Layer,Schedule:S,Cause,Duration:D,Exit,Option,Clock,Stream,Fiber,Latch,Scheduler } = await import(req.resolve('effect'))
const run = E.runPromise
const Service = Context.Service('provider'), Site = Context.Service('site')
let trace=''
function stage(key,attempts) {
  return {
    attempts,
    provide:Layer.effect(Service,E.acquireRelease(
      E.flatMap(Site,n=>{
        trace+='2'
        return key===3 ? E.fail(31) : E.succeed(n+key)
      }),
      ()=>E.sync(()=>{trace+='4'})
    )),
    while:error=>E.sync(()=>{
      trace+='5'
      return key!==1 && (error===41 || error===31)
    })
  }
}
const capture = (plan,n)=>run(E.provideService(plan.captureRequirements,Site,n))
for (const index of [0, 1]) {
  const valid = Array.from({ length: index }, () => ({ provide: Context.empty() }))
  assert.throws(() => P.make(...valid, { provide: Context.empty(), attempts: 0 }), {
    message: `ExecutionPlan.make: step[${index}].attempts must be greater than 0`
  })
}

const observed = []
const successful = Stream.withExecutionPlan(Stream.make(1, 2, 3), P.make({ provide: Context.empty() }), {
  onEvent: event => E.andThen(E.sync(() => observed.push([event._tag, event.attempt, event.stepIndex, event.stepAttempt])),
    E.die('observer-defect'))
})
assert.deepEqual(await E.runPromiseExit(Stream.runCollect(successful)), Exit.succeed([1, 2, 3]))
assert.deepEqual(observed, [['AttemptStart', 1, 0, 1], ['AttemptSuccess', 1, 0, 1]])

await run(E.gen(function* () {
  const retried = yield* Latch.make()
  let items = 0
  const partial = Stream.concat(Stream.succeed(1), Stream.fail('boom'))
  const repeating = Stream.withExecutionPlan(partial, P.make({ provide: Context.empty(), attempts: Number.MAX_SAFE_INTEGER }))
  const drain = Stream.runForEach(repeating, () => E.suspend(() => ++items === 2 ? retried.open : E.void))
  const child = yield* E.forkChild(E.provideService(drain, Scheduler.PreventSchedulerYield, true))
  yield* retried.await
  yield* Fiber.interrupt(child)
  assert(Exit.hasInterrupts(yield* Fiber.await(child)))
  assert(items > 1)
}))
const first=await capture(P.make(stage(0,2)),10)
const pair=await capture(P.merge(first,P.make(stage(1))),20)
const plan=P.merge(pair,await capture(P.make(stage(2)),30))
assert(P.isExecutionPlan(plan) && !P.isExecutionPlan({steps:plan.steps}))
assert.equal(plan.steps.length,3)
const task=E.gen(function*(){
  const n=yield* Service
  const meta=yield* P.CurrentMetadata
  trace+='3'
  if(meta.stepIndex===0){
    assert.equal(n,10)
    return yield* E.fail(41)
  }
  assert.equal(meta.attempt,3)
  assert.equal(meta.stepIndex,2)
  return n
})
for(const env of [100,101]){
  trace=''
  const result=await run(E.provideService(E.withExecutionPlan(task,plan,{
    onEvent:e=>E.sync(()=>{trace+=({AttemptStart:'1',AttemptFailure:'6',AttemptSuccess:'7'})[e._tag]})
  }),Site,env))
  assert.equal(result,32)
  assert.equal(trace,'1234651234655512347')
}
trace=''
const fallback=P.make(stage(3),stage(2))
assert.equal(await run(E.provideService(E.withExecutionPlan(Service,fallback),Site,90)),92)
assert.equal(trace,'2524')

function scheduled(id) {
  return P.make({
    attempts: 1,
    provide: Layer.effect(Service, E.acquireRelease(
      E.map(Site, env => {
        assert.equal(env, 10 * id)
        return env
      }),
      () => E.sync(() => { trace += '4' })
    )),
    schedule: S.fromStepWithMetadata(E.flatMap(Site, site => {
      assert(id > 0 && site === id * 10)
      trace += '1'
      if (id === 1) return E.fail(51)
      return E.succeed(({input, attempt}) => E.flatMap(Site, env => {
        assert.equal(env, site)
        trace += '2'
        if (id === 2) {
          assert.equal(input, 51)
          return E.fail(52)
        }
        if (id === 3) {
          assert.equal(input, 52)
          return Cause.done([input, attempt])
        }
        if (id === 4 && attempt === 1) assert.equal(input, 52)
        else assert(input === 54 || input === 55)
        return E.succeed([[env + input, attempt], D.millis(attempt)])
      }))
    })),
    while: error => E.flatMap(Site, env => {
      assert.equal(env, 10 * id)
      trace += '3'
      if (id === 4 && error === 54) return E.fail(55)
      if (id === 6) assert.equal(error, 55)
      return E.succeed(id !== 5)
    })
  })
}

trace = ''
const stages = await Promise.all(Array.from({ length: 6 }, (_, id) => capture(scheduled(id), id * 10)))
const selected = P.merge(...stages, scheduled(6))
let events = ''
const runSelected = E.withExecutionPlan(E.gen(function* () {
  const value = yield* Service
  const meta = yield* P.CurrentMetadata
  const last = yield* S.CurrentMetadata
  if (meta.stepIndex === 0) {
    assert.equal(last.attempt, 0)
    return yield* E.fail(50)
  }
  const input = meta.stepIndex === 4 ? 52 : 55
  assert.deepEqual([last.attempt, last.input, last.output], [1, input, input])
  if (meta.stepIndex === 4) return yield* E.fail(54)
  assert.deepEqual([meta.stepIndex, meta.attempt], [6, 3])
  return value
}), selected, {
  onEvent: event => E.sync(() => {
    assert.equal(event.stepAttempt, 1)
    events += String(event.stepIndex + 1)
  })
})
assert.equal(await run(E.provideService(runSelected, Site, 60)), 60)
assert.equal(events, '115577')
assert.equal(trace, '4112121234231231234')

const metadata = E.gen(function* () {
  const plan = yield* P.CurrentMetadata
  const step = yield* S.CurrentMetadata
  return [plan.attempt, plan.stepIndex, step.attempt, step.input, step.output]
})
const zero = [0, 0, 0, undefined, undefined]
const parent = [2, 0, 1, 41, 41]
const child = [1, 0, 1, 41, 41]
const next = [2, 1, 1, 31, 31]
const nestedEvents = []
const childPlan = P.make({ provide: Context.empty() }, {
  provide: Context.empty(),
  while: () => E.map(metadata, m => {
    assert.deepEqual(m, parent)
    return true
  })
})
const nested = E.withExecutionPlan(E.gen(function* () {
  const m = yield* metadata
  if (m[0] === 1) {
    assert.deepEqual(m, child)
    return yield* E.fail(31)
  }
  assert.deepEqual(m, next)
  return 4
}), childPlan, { onEvent: () => E.map(metadata, m => nestedEvents.push(m)) })
const outer = E.withExecutionPlan(E.gen(function* () {
  const m = yield* metadata
  if (m[0] === 1) {
    assert.deepEqual(m, [1, 0, 0, undefined, undefined])
    return yield* E.fail(41)
  }
  assert.deepEqual(m, parent)
  assert.equal(yield* nested, 4)
  assert.deepEqual(yield* metadata, parent)
  const retried = E.retry(E.flatMap(metadata, m => {
    if (m[2] === 0) return E.fail(9)
    assert.deepEqual(m, [2, 0, 1, 9, 9])
    return E.fail(10)
  }), {
    schedule: S.upTo(S.identity(), { times: 1 }),
    while: () => E.map(metadata, m => {
      assert.deepEqual(m, parent)
      return true
    })
  })
  assert.equal(yield* E.catch(retried, error => E.as(metadata, error)), 10)
  assert.deepEqual(yield* metadata, parent)
  return 10
}), P.make({ provide: Context.empty(), attempts: 2 }))
await run(E.gen(function* () {
  assert.deepEqual(yield* metadata, zero)
  assert.equal(yield* outer, 10)
  assert.deepEqual(yield* metadata, zero)
}))
assert.deepEqual(nestedEvents, [child, child, next, next])

// The event emitter masks interruption, restoring it for acquisition and
// the body. A request during the last event still prevents result delivery.
for (const mode of [0, 1, 2, 3, 4]) {
  trace = ''
  const events = []
  const cancel = E.flatMap(E.fiber, f => E.sync(() => f.interruptUnsafe(90)))
  const work = E.withExecutionPlan(E.gen(function* () {
    trace += '3'
    if (mode === 2) yield* cancel
    if (mode === 4) return yield* E.fail(41)
    return yield* Service
  }), P.make(stage(0, 2), stage(1)), {
    onEvent: event => E.gen(function* () {
      events.push(yield* metadata)
      if (event._tag === 'AttemptStart' && mode === 1) yield* cancel
      if (event._tag === 'AttemptSuccess' && mode === 3) yield* cancel
      if (event._tag === 'AttemptFailure') assert.equal(Exit.hasInterrupts(Exit.failCause(event.cause)), mode !== 4)
      trace += ({ AttemptStart: '1', AttemptFailure: '6', AttemptSuccess: '7' })[event._tag]
    })
  })
  const action = mode === 0 ? E.andThen(cancel, work) : work
  const clock = { monotonicTimeNanosUnsafe: () => 7n, currentTimeMillisUnsafe: () => 0, sleep: () => cancel }
  const exit = await E.runPromiseExit(E.provideService(E.provideService(action, Clock.Clock, clock), Site, 1))
  assert(Exit.hasInterrupts(exit))
  assert.equal(trace, ['', '16', '12346', '12347', '123465'][mode])
  assert.deepEqual(events, mode === 0 ? [] : Array(2).fill([1, 0, 0, undefined, undefined]))
}

const policy = S.map(S.upTo(S.identity(), { times: 1 }), item => E.flatMap(S.CurrentMetadata, current => {
  assert.equal(current.attempt, 0)
  return item.input === 9 ? E.fail(71) : E.succeed(item.input)
}))
const unexpected = () => E.die('unexpected recovery')
assert.equal(await run(E.retryOrElse(E.succeed(7), policy, unexpected)), 7)
const failedPolicy = await E.runPromiseExit(E.retryOrElse(E.fail(9), policy, unexpected))
assert.equal(failedPolicy.cause.reasons[0].error, 71)
for (const fail of [false, true]) {
  const op = E.flatMap(S.CurrentMetadata, p => E.fail(p.attempt === 0 ? 3 : 4))
  const result = await E.runPromiseExit(E.retryOrElse(op, policy, (error, out) => E.flatMap(S.CurrentMetadata, p => {
    assert.deepEqual([error, out, p.attempt], [4, 4, 0])
    return fail ? E.fail(501) : E.succeed(true)
  })))
  if (fail) assert.equal(result.cause.reasons[0].error, 501)
  else assert.equal(result.value, true)
  const repeat = E.flatMap(S.CurrentMetadata, p =>
    p.attempt === 0 ? E.succeed(3) : fail ? E.fail(501) : E.succeed(9))
  assert.equal(await run(E.repeatOrElse(repeat, policy, (error, previous) => E.map(S.CurrentMetadata, p => {
    const item = Option.getOrThrow(previous)
    assert.deepEqual([p.attempt, item.output, item.attempt, error], [0, 3, 1, fail ? 501 : 71])
    return item.input
  }))), 3)
}

// Compare what the finalizer and observer saw independently of the
// caller's result. The observer itself dies after every notification.
const reasons = cause => cause?.reasons.map(r => Cause.isFailReason(r) ? 'F' + r.error
  : Cause.isDieReason(r) ? 'D' + r.defect : 'I').join('') ?? ''
const runs = []
const ReplicaSite = Context.Service('replica-site')
for (let mode = 0; mode < 18; mode++) {
  let line = ''
  const cancel = E.flatMap(E.fiber, f => E.sync(() => f.interruptUnsafe(90)))
  const release = (_, exit) => E.gen(function* () {
    line += 'r' + reasons(exit.cause)
    if (mode === 1 || mode === 2) yield* cancel
    if (mode === 3 || mode === 4) yield* E.die(8)
  })
  const primary = await capture(P.make({
    attempts: mode === 14 ? 2 : undefined,
    provide: Layer.effect(Service, E.acquireRelease(E.gen(function* () {
      assert.equal(yield* Site, 12)
      line += 'a'
      if (mode === 0) yield* cancel
      if (mode === 10) return yield* E.fail(2)
      return 12
    }), release)),
    while: error => E.sync(() => {
      assert.equal(error, 4)
      line += 'p'
      return true
    })
  }), 12)
  const replica = P.make({
    provide: Layer.effect(Service, E.acquireRelease(E.gen(function* () {
      assert.equal(yield* ReplicaSite, true)
      line += 'b'
      if (mode === 11) return yield* E.fail(3)
      return { value: 23 }
    }), release)),
    while: error => E.gen(function* () {
      assert.equal(yield* ReplicaSite, true)
      line += 'q' + error
      if (mode === 12) return yield* E.fail(5)
      if (mode === 13) return yield* E.die(6)
      return mode !== 9
    })
  })
  const joined = await run(E.provideService(E.provideService(
    P.merge(primary, replica).captureRequirements, Site, 99), ReplicaSite, true))
  const work = E.withExecutionPlan(E.gen(function* () {
    const service = yield* Service
    line += 'u'
    if (typeof service === 'object') return service.value
    if ([1, 3, 15].includes(mode)) return 12
    if (mode === 7) return yield* E.interrupt
    if ([5, 6, 9].includes(mode)) return yield* E.failCause(Cause.fromReasons([
      Cause.makeFailReason(4), Cause.makeFailReason(5),
      mode === 5 ? Cause.makeDieReason(7) : Cause.makeInterruptReason(7)
    ]))
    return yield* E.fail(4)
  }), joined, {
    onEvent: event => E.gen(function* () {
      line += ({ AttemptStart: 's', AttemptFailure: 'f', AttemptSuccess: 'y' })[event._tag] + reasons(event.cause)
      if ((mode === 8 && event._tag === 'AttemptFailure') ||
          (mode === 15 && event._tag === 'AttemptSuccess') ||
          (mode === 16 && event._tag === 'AttemptStart')) yield* cancel
      return yield* E.die(9)
    })
  })
  const clock = { monotonicTimeNanosUnsafe: () => 7n, currentTimeMillisUnsafe: () => 0,
    sleep: () => mode === 14 ? cancel : E.void }
  const exit = await E.runPromiseExit(E.provideService(work, Clock.Clock, clock))
  if (Exit.isSuccess(exit)) assert.equal(exit.value, 23)
  runs.push(line + '=' + (Exit.isSuccess(exit) ? 'S' : reasons(exit.cause)))
}

// The same joined plan runs with both previously bound and call-site
// requirements. Observe the policy boundary separately from the service.
const scheduledRuns = []
const caller = [8, 3, 1, 9, 9]
const inCaller = E.map(metadata, m => assert.deepEqual(m, caller))
for (let mode = 0; mode < 18; mode++) {
  let line
  const cancel = E.flatMap(E.fiber, f => E.sync(() => f.interruptUnsafe(90)))
  const region = first => {
    const site = first ? Site : ReplicaSite
    const expected = first ? 12 : 23
    return {
      attempts: first && mode === 10 ? 1 : 2,
      provide: Layer.effect(Service, E.acquireRelease(E.gen(function* () {
        assert.equal(yield* site, expected)
        line += first ? 'a' : 'b'
        if (first && mode === 11) return yield* E.fail(2)
        return expected
      }), (_, exit) => E.gen(function* () {
        line += 'r' + reasons(exit.cause)
        if (mode === 12) return yield* E.die(8)
        if (mode === 14 && Exit.isSuccess(exit)) yield* cancel
      }))),
      schedule: S.fromStepWithMetadata(E.gen(function* () {
        yield* inCaller
        assert.equal(yield* site, expected)
        line += first ? 'o' : 'O'
        if (mode === 6) yield* cancel
        if (first && (mode === 1 || mode === 2)) return yield* E.fail(1)
        if (!first && mode === 13) return yield* E.fail(7)
        let pulls = 0
        return ({ input, attempt }) => E.gen(function* () {
          yield* inCaller
          assert.equal(yield* site, expected)
          assert.equal(++pulls, attempt)
          line += 'd' + input
          if (mode === 7) yield* cancel
          if (first && mode === 3) return yield* E.fail(3)
          if (!first && mode === 17) return yield* E.fail(6)
          const out = [expected + input, attempt]
          if (first && mode === 4) return yield* Cause.done(out)
          return [out, D.millis(attempt)]
        })
      })),
      while: () => E.gen(function* () {
        yield* inCaller
        assert.equal(yield* site, expected)
        line += 'p'
        if (first && mode === 8) yield* cancel
        if (first && mode === 5 && line.includes('s22')) return yield* E.fail(5)
        return true
      })
    }
  }
  const both = P.merge(await capture(P.make(region(true)), 12), P.make(region(false)))
  const provide = work => E.provideService(E.provideService(work, Site, 99), ReplicaSite, 23)
  const joined = mode % 2 === 0 ? await run(provide(both.captureRequirements)) : both
  const work = E.withExecutionPlan(E.gen(function* () {
    const { stepIndex } = yield* P.CurrentMetadata
    const step = yield* S.CurrentMetadata
    const value = yield* Service
    line += 'u'
    if (stepIndex === 0 && mode !== 1) return yield* E.fail(4)
    if (stepIndex === 1 && (step.attempt === 1 || mode === 16)) return yield* E.fail(6)
    return value
  }), joined, {
    onEvent: event => E.gen(function* () {
      const current = yield* P.CurrentMetadata
      const step = yield* S.CurrentMetadata
      assert.equal(current.attempt, event.attempt)
      assert.equal(current.stepIndex, event.stepIndex)
      assert.equal(step.input, step.output)
      if (event._tag === 'AttemptStart') {
        line += 's' + event.attempt + event.stepAttempt + (step.attempt ? '' + step.attempt + step.input : '-')
      } else {
        line += event._tag === 'AttemptSuccess' ? 'y' : 'f' + reasons(event.cause)
      }
      return yield* E.die(9)
    })
  })
  const clock = {
    monotonicTimeNanosUnsafe: () => 7n, currentTimeMillisUnsafe: () => 0,
    sleep: duration => E.gen(function* () {
      yield* inCaller
      line += 'w' + D.toMillis(duration)
      if (mode === 9) yield* cancel
      if (mode === 15) return yield* E.fail(8)
    })
  }
  const scoped = E.provideService(E.provideService(work, P.CurrentMetadata,
    { attempt: 8, stepIndex: 3 }), S.CurrentMetadata, { attempt: 1, input: 9, output: 9 })
  for (let round = 0; round < (mode === 0 ? 2 : 1); round++) {
    line = 'T'
    const exit = await E.runPromiseExit(E.provideService(mode % 2 === 0 ? scoped : provide(scoped), Clock.Clock, clock))
    if (Exit.isSuccess(exit)) assert.equal(exit.value, mode === 1 ? 12 : 23)
    scheduledRuns.push(line + '=' + (Exit.isSuccess(exit) ? 'S' : reasons(exit.cause)))
  }
}

const path='tests/pass/execution_plan.derp'
const args=process.argv.includes('--miri')?['miri','--test',path]:['test',path,'--sanitize']
const proc = spawnSync(process.env.DERP || 'bin/derp', args, {
  encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url))
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
for (const name of ["joined_plan_order", "runtime_execution_plan", "runtime_scheduled_plan",
  "plan_capture_requirements", "acquisition_fallback", "stream_attempt_events", "interrupt_partial_stream", "stream_wait_exits"]) {
  assert.match(proc.stdout + proc.stderr, new RegExp("^PASS " + name + "$", "m"))
}
assert.deepEqual(proc.stdout.split('\n').filter(line => /^s.*=/.test(line)), runs)
assert.deepEqual(proc.stdout.split('\n').filter(line => /^T.*=/.test(line)), scheduledRuns)
console.log('PASS execution plan capture, scheduling, mixed causes, masked release and stream retry interruption')
