import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Fiber:F, Deferred:D, Context:C, Scheduler:S, Tracer, Exit } = await import(req.resolve('effect'))
const env = { ...process.env }
const compare = (key, value, expected) => {
  assert.equal(value, expected)
  env['DERP_FIBER_' + key] = value
}

assert.equal(F.getCurrent(),undefined)
const turn = await E.runPromise(E.gen(function* () {
  const local = F.getCurrent()
  let trace = ''
  for (let i=0; i<3; i++) {
    yield* E.yieldNow
    assert.equal(F.getCurrent(),local)
    trace += local.currentOpCount
    if (i < 2) yield* E.sync(() => { trace += F.getCurrent().currentOpCount })
  }
  return trace
}))
compare('TURN',turn,'12121')
assert.equal(F.getCurrent(),undefined)

const inheritance = await E.runPromise(E.gen(function* () {
  const ref = C.Reference('fiber/test/local',{ defaultValue: () => 'x' })
  const local = F.getCurrent()
  const original = local.context
  const queue = local.currentDispatcher
  const initial = local.cache
  let trace = local.getRef(ref)
  local.setContext(C.add(original, ref, 'y'))
  assert.equal(local.cache,initial)
  trace += local.getRef(ref)
  local.setContext(C.add(local.context,S.MaxOpsBeforeYield,8))
  assert.notEqual(local.cache,initial)
  assert.equal(local.currentDispatcher,queue)
  trace += local.cache.maxOpsBeforeYield
  const child = yield* E.forkChild(E.sync(() => {
    const current = F.getCurrent()
    assert.equal(current.cache,local.cache)
    assert.notEqual(current.currentDispatcher,queue)
    trace += current.getRef(ref)
    current.setContext(original)
    trace += current.getRef(ref)
  }),{startImmediately:true})
  yield* F.join(child)
  trace += local.getRef(ref)
  queue.scheduleTask(() => { trace += 'w' },1)
  queue.flush()
  local.setContext(C.add(local.context,S.Scheduler,new S.MixedScheduler('sync')))
  assert.notEqual(local.currentDispatcher,queue)
  trace += local.cache.scheduler.executionMode[0]
  local.setContext(original)
  return trace
}))
compare('INHERIT',inheritance,'xy8yxyws')

const readSettings = E.withFiber(f => E.succeed([f.cache.scheduler, f.getRef(S.Scheduler), f.context]))
E.runSync(E.void)
const scheduler = new S.MixedScheduler('sync')
const warmed = E.runFork(readSettings, { scheduler }).pollUnsafe()
assert.ok(warmed && Exit.isSuccess(warmed))
assert.equal(warmed.value[0], scheduler)
assert.equal(warmed.value[1], scheduler)

for (const maxDepth of [undefined, NaN, -1, 1.5, Infinity]) {
  let sampled = C.makeUnsafe(new Map(), { maxDepth })
  for (let i = 0; i < 8; i++) sampled = C.addUnsafe(sampled, 'sample' + i, i)
  assert.equal(sampled.depth, 8)
  assert.equal(C.addUnsafe(sampled, 'extra', 8).depth, 0)
}
const base = C.makeUnsafe(new Map(), { maxDepth: 2 })
const overridden = E.runForkWith(base)(readSettings, { scheduler }).pollUnsafe()
assert.ok(overridden && Exit.isSuccess(overridden))
const context = overridden.value[2]
assert.equal(context.maxDepth, 2)
assert.equal(C.get(context, S.Scheduler), scheduler)
assert.equal(base.mapUnsafe.size, 0)
const shadow = C.add(context, S.Scheduler, scheduler)
assert.equal(shadow.depth, 1)
const second = C.addUnsafe(shadow, 'effect/References/CurrentLogLevel', 'Debug')
assert.equal(second.depth, 2)
assert.equal(C.addUnsafe(second, 'effect/References/MinimumLogLevel', 'Warn').depth, 0)

for (const first of [false, true]) {
  const prior = new S.MixedScheduler('async')
  const root = first ? C.make(S.Scheduler, prior) : C.empty()
  const policy = C.add(C.add(root, S.MaxOpsBeforeYield, 7), S.PreventSchedulerYield, true)
  const parent = first ? policy : C.add(policy, S.Scheduler, prior)
  let observed
  const wait = E.withFiber(f => {
    observed = [f.cache.scheduler, f.cache.maxOpsBeforeYield, f.cache.preventYield]
    return E.never
  })
  const worker = E.runForkWith(parent)(wait, { scheduler })
  assert.equal(worker.pollUnsafe(), undefined)
  assert.deepEqual(observed, [scheduler, 7, true])
  assert.equal(C.get(parent, S.Scheduler), prior)
  worker.interruptUnsafe()
  assert.ok(Exit.hasInterrupts(worker.pollUnsafe()))
}

const settings = [
  ['scheduler', 'effect/Scheduler', scheduler],
  ['maxOpsBeforeYield', 'effect/Scheduler/MaxOpsBeforeYield', 4096],
  ['preventYield', 'effect/Scheduler/PreventSchedulerYield', true],
  ['tracer', 'effect/Tracer', Tracer.make({ span: () => assert.fail('unexpected span') })],
  ['span', 'effect/Tracer/ParentSpan', Tracer.externalSpan({ traceId: 'trace', spanId: 'span' })],
  ['tracerEnabled', 'effect/References/TracerEnabled', false],
  ['stackFrame', 'effect/References/CurrentStackFrame', { name: 'first', stack: () => undefined }],
  ['logLevel', 'effect/References/CurrentLogLevel', 'Debug'],
  ['minimumLogLevel', 'effect/References/MinimumLogLevel', 'Debug'],
  ['runtimeMetrics', 'effect/Metric/FiberRuntimeMetrics', { recordFiberStart() {}, recordFiberEnd() {} }],
  ['supervisor', 'effect/Supervisor', { onStart() {}, onEnd() {}, onBlock() {}, onUnblock() {} }]
]
for (const [field, key, value] of settings) {
  const read = E.withFiber(f => E.succeed(f.cache[field]))
  const changed = E.updateContext(read, ctx => C.addUnsafe(ctx, key, value))
  const [before, inside, after] = E.runSync(E.all([read, changed, read]))
  assert.notEqual(before, value, field)
  assert.equal(inside, value, field)
  assert.equal(after, before, field)
}

const requests = await E.runPromise(E.gen(function* () {
  const gate = yield* D.make()
  const child = yield* E.forkChild(E.uninterruptible(E.andThen(D.await(gate),E.succeed(1))),{startImmediately:true})
  for (const id of [11,22,11,undefined]) child.interruptUnsafe(id)
  assert.equal(child.pollUnsafe(),undefined)
  yield* D.succeed(gate,undefined)
  const exit = yield* F.await(child)
  assert(Exit.isFailure(exit))
  child.interruptUnsafe(44)
  assert.equal(child.pollUnsafe(),exit)
  return exit.cause.reasons.map(reason => reason.fiberId ?? '-').join('')
}))
compare('REQUESTS',requests,'1122-')

const output = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/fiber_context.derp'), {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), env, encoding:'utf8'
})
if (output.error) throw output.error
process.stdout.write(output.stdout)
process.stderr.write(output.stderr)
assert.equal(output.status,0)
for (const name of ['turn','inheritance','requests']) assert.match(output.stdout + output.stderr,new RegExp('^PASS fiber_context_' + name + '$','m'))
for (const name of ['warmed_fiber_settings', 'named_fiber_settings', 'fiber_settings_admission']) assert.match(output.stdout + output.stderr,new RegExp('^PASS ' + name + '$','m'))
