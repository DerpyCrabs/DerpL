import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const program = ts.createProgram(['runtime_names', 'schedule_contracts', 'effect_fields'].map(
  name => resolve(root, 'tests/effect/fixtures', name + '.ts')
), {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Cause, Context, Effect: E, Exit, Fiber, Metric, References, Schedule, Scheduler, Tracer } =
  await import(req.resolve('effect'))
const expected = []
let attempts = 0
const lookup = E.effectify((id, offset, reply) => {
  attempts++
  reply(attempts === 1 ? id : null, offset + attempts)
}, (e, [, offset]) => e + offset)(7, 10)
assert.equal(attempts, 0)
let replies = 'callback ' + E.runSyncExit(lookup).cause.reasons[0].error + E.runSync(lookup) + '/'
let mapped = 0
for (let id = 0; id < 4; id++) {
  const operation = E.effectify((key, offset, reply) => {
    reply(key || null, offset + 7)
    reply(9)
    if (key >= 2) throw key === 2 ? 20 : 40
  }, (e, [key, offset]) => { mapped++; assert.equal(key, e); return e + offset },
  id === 2 ? (e, [, offset]) => e + offset : undefined)
  const result = E.runSyncExit(operation(id, 10))
  if (Exit.isSuccess(result)) replies += 'S' + result.value
  else {
    const reason = result.cause.reasons[0]
    replies += reason._tag[0] + (reason.error ?? reason.defect)
  }
}
assert.equal(E.runSync(E.effectify(reply => reply(null))()), undefined)
expected.push(replies + mapped)

const snapshot = c => [c.scheduler.executionMode, c.maxOpsBeforeYield, +c.preventYield,
  c.logLevel.toUpperCase(), c.minimumLogLevel.toUpperCase(), +!!c.tracer, +!!c.tracerContext,
  +c.tracerEnabled, +!!c.span, c.stackFrame?.name ?? '-', +!!c.runtimeMetrics].join('/')
let intercepted = 0
const primitive = E.sync(() => 5)
const tracer = Tracer.make({
  span: assert.fail,
  context(effect, fiber) {
    if (effect === primitive) intercepted++
    return effect['~effect/Effect/evaluate'](fiber)
  }
})
assert.equal(E.runSync(E.provideService(primitive, Tracer.Tracer, tracer)), 5)
assert.equal(intercepted, 1)
E.runSync(E.withFiber(fiber => {
  assert.equal(fiber, Fiber.getCurrent())
  const original = fiber.context
  const base = snapshot(fiber.cache)
  const span = Tracer.externalSpan({ traceId: '0123456789abcdef0123456789abcdef', spanId: '0123456789abcdef' })
  const frame = { name: 'local', stack: () => undefined }
  let context = original
  for (const [key, value] of [
    [Scheduler.Scheduler, new Scheduler.MixedScheduler('async')], [Scheduler.MaxOpsBeforeYield, 7],
    [Scheduler.PreventSchedulerYield, true], [References.CurrentLogLevel, 'Debug'],
    [References.MinimumLogLevel, 'Warn'], [Tracer.Tracer, tracer], [References.TracerEnabled, false],
    [Tracer.ParentSpan, span], [References.CurrentStackFrame, frame], [Metric.FiberRuntimeMetrics, Metric.FiberRuntimeMetricsImpl]
  ]) context = Context.add(context, key, value)
  fiber.setContext(context)
  assert.equal(fiber.cache.tracerContext, tracer.context)
  assert.equal(fiber.cache.span, span)
  assert.equal(fiber.cache.stackFrame, frame)
  assert.equal(fiber.cache.runtimeMetrics, Metric.FiberRuntimeMetricsImpl)
  expected.push('fiber ' + base + ' ' + snapshot(fiber.cache))
  fiber.setContext(original)
  assert.equal(snapshot(fiber.cache), base)
  return E.void
}))

const key = Context.Service('field')
const reasons = [Cause.makeFailReason(5), Cause.makeDieReason(6), Cause.makeInterruptReason(7)]
const tagged = reasons.map((r, i) => {
  assert.equal(r[Cause.ReasonTypeId], Cause.ReasonTypeId)
  const first = r.annotate(Context.make(key, 1))
  const next = first.annotate(Context.make(key, 2), { overwrite: i !== 0 })
  assert.equal(r.annotations.size, 0)
  return next._tag[0] + next.annotations.get(key.key)
})
const completion = Cause.Done(9)
assert(Cause.isDone(completion))
for (const exit of [Exit.succeed(2), Exit.fail(3)]) {
  assert.equal(exit['~effect/Exit'], '~effect/Exit')
  assert(E.isEffect(exit))
  assert.equal(E.runSyncExit(exit)._tag, exit._tag)
}
expected.push('reason ' + tagged.join('') + completion.value)

function* body(n) { return (yield* Exit.succeed(3)) + n }
const tasks = {
  g: E.gen(() => body(1)), u: E.fnUntraced(body)(2), t: E.fn(body)(3)
}
const row = E.runSync(E.all(tasks))
const pair = E.runSync(E.all([tasks.t, E.fail(8)], { mode: 'result' }))
const iterable = E.runSync(E.all(new Set([tasks.g, tasks.u])))
assert.equal(E.runSync(E.all(tasks, { discard: true })), undefined)
expected.push('collect ' + [row.g, row.u, row.t, pair[0].success, pair[1].failure, ...iterable].join(''))

for (const retry of [false, true]) {
  const run = retry ? E.retry : E.repeat
  let line = retry ? 'retry ' : 'repeat '
  for (const limit of [0, 1, 3]) {
    let calls = 0
    const action = E.suspend(() => retry ? E.fail(++calls) : E.succeed(++calls))
    const result = await E.runPromiseExit(run(action, {
      schedule: Schedule.recurs(2), times: limit,
      while: n => E.sync(() => { line += '1' + n; return true }),
      until: n => E.sync(() => { line += '2' + n; return false })
    }))
    line += '=' + (Exit.isSuccess(result) ? result.value : result.cause.reasons[0].error)
  }
  expected.push(line)
}

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/runtime_names.derp'],
  { cwd: root, encoding: 'utf8', timeout: 60000 })
assert.deepEqual(output.split('\n').filter(line => /^(callback|fiber|reason|collect|retry|repeat) /.test(line)), expected)
assert.match(output, /5 passed, 0 failed/)
console.log('PASS runtime namespace types and behavior', expected)
