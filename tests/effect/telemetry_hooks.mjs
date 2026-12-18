import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect, Exit, Fiber, Metric, References, Tracer } = await import(req.resolve('effect'))
const registry = new Map()
const count = Metric.counter('callbacks', { incremental: true })
const events = []
const observe = context => {
  assert.equal(Context.get(context, Metric.MetricRegistry), registry)
  assert.equal(Context.get(context, References.CurrentLogLevel), 'Warn')
  count.updateUnsafe(1, context)
  return Context.get(context, Metric.CurrentMetricAttributes).worker
}
const hooks = {
  recordFiberStart(context) { events.push(observe(context) + '+') },
  recordFiberEnd(context, exit) {
    const detail = Exit.isSuccess(exit) ? 'S' + exit.value : '!' + exit.cause.reasons.map(reason =>
      reason._tag[0] + (reason.error ?? reason.defect ?? reason.fiberId)).join('')
    events.push(observe(context) + detail + '|')
  }
}
const child = effect => Effect.flatMap(Effect.forkChild(effect), fiber => Fiber.await(fiber))
const mixed = Cause.fromReasons([Cause.makeFailReason(2), Cause.makeDieReason(3), Cause.makeInterruptReason(5),
  Cause.makeFailReason(2), Cause.makeDieReason(8)])
const report = await Effect.runPromise(Effect.gen(function* () {
  for (const action of [Effect.succeed(4), Effect.failCause(mixed), Effect.failCause(Cause.empty),
    Effect.ensuring(Effect.succeed(1), Effect.die(9))]) {
    yield* child(action).pipe(Effect.provideService(Metric.FiberRuntimeMetrics, hooks))
  }
  assert.equal((yield* Metric.value(count)).count, 8)
  yield* Metric.enableRuntimeMetrics(child(Effect.failCause(Cause.empty)))
  const states = new Map((yield* Metric.snapshot).map(p => [p.id, p.state.count ?? p.state.value]))
  assert.equal(states.get('child_fiber_failures'), 1)
  assert.equal(states.has('child_fiber_successes'), false)
  return yield* Metric.dump
}).pipe(Effect.provideService(Metric.MetricRegistry, registry),
  Effect.provideService(Metric.CurrentMetricAttributes, { worker: 'q' }),
  Effect.provideService(References.CurrentLogLevel, 'Warn')))

const reports = Effect.runSync(Effect.gen(function* () {
  const ordinary = Metric.gauge('load')
  const exact = Metric.gauge('load', { bigint: true, attributes: {} })
  const outer = Metric.withAttributes(ordinary, {})
  const context = yield* Effect.context()
  assert.equal(outer.attributes, undefined)
  assert.deepEqual(exact.attributes, {})
  yield* Metric.update(outer, 2.5)
  yield* Metric.update(exact, 9007199254740993n)
  assert.equal((yield* Metric.snapshot)[0].attributes, undefined)
  assert.throws(() => ordinary.modifyUnsafe(1, context), TypeError)
  yield* Metric.modify(exact, 2n)
  const first = yield* Metric.dump
  yield* Metric.remove(ordinary)
  yield* Metric.update(exact, 7n)
  yield* Metric.update(ordinary, 0.5)
  assert.throws(() => exact.modifyUnsafe(3n, context), TypeError)
  yield* Metric.modify(ordinary, 0.75)
  assert.deepEqual((yield* Metric.snapshot)[0].attributes, {})
  const second = yield* Metric.dump
  const tagged = Metric.withAttributes(ordinary, { region: 'west' })
  yield* Metric.value(tagged)
  assert.equal(tagged.attributes, undefined)
  assert.deepEqual((yield* Metric.snapshot)[1].attributes, { region: 'west' })
  assert.equal(Metric.timer('time').attributes.time_unit, 'milliseconds')
  return [first, second]
}).pipe(Effect.provideService(Metric.MetricRegistry, new Map())))

const levels = ['All', 'Trace', 'Debug', 'Info', 'Warn', 'Error', 'Fatal', 'None']
assert.equal(Effect.runSync(Tracer.CurrentTraceLevel), 'Info')
assert.equal(Effect.runSync(Tracer.MinimumTraceLevel), 'All')
const decisions = levels.map(min => Effect.runSync(Effect.gen(function* () {
  let bits = ''
  for (const level of levels) {
    const span = yield* Effect.makeSpan('check', level === 'All' ? {} : { level })
    bits += span.sampled ? '+' : '-'
    span.event('work', 21n)
    span.end(42n, Exit.void)
    assert.deepEqual(span.events, [['work', 21n, {}]])
  }
  return bits
}).pipe(Effect.provideService(Tracer.CurrentTraceLevel, 'All'),
  Effect.provideService(Tracer.MinimumTraceLevel, min)))).join('')
const output = execFileSync(process.env.DERP || 'bin/derp',
  ['miri', '--test', 'libs/opentelemetry', '--filter', 'telemetry_hooks_'],
  { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
for (const part of [events.join(''), report, ...reports, decisions]) {
  assert.ok(output.includes(part), part + '\n' + output)
}
for (const name of ['runtime', 'metadata', 'sampling']) assert.ok(output.includes('PASS telemetry_hooks_' + name))
console.log('PASS telemetry hooks', events.join(''), reports.length, 'gauge reports,', decisions.length, 'sampling decisions')
