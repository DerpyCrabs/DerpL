import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Context, Effect: E, Exit, Fiber, Logger, References: R, Scheduler, Tracer } = await import(req.resolve('effect'))
const rows = []
const scheduler = new Scheduler.MixedScheduler()
const started = []
const tracer = Tracer.make({ span(options) {
  started.push(options.name)
  return new Tracer.NativeSpan(options)
} })
const remote = Tracer.externalSpan({ traceId: '0123456789abcdef0123456789abcdef', spanId: '0000000000000009' })
const events = []
const sink = Logger.make(({ logLevel }) => events.push(logLevel))
let reads = 0
const frame = {
  name: 'leaf', stack: () => { reads++; return 'leaf.js' },
  parent: { name: 'root', stack: () => 'root.js', parent: undefined }
}
const bindings = [
  [R.CurrentLogAnnotations, { job: 3 }], [R.CurrentLoggers, new Set([sink])],
  [R.CurrentLogLevel, 'Warn'], [R.CurrentLogSpans, [['io', 25], ['task', 10]]],
  [R.CurrentStackFrame, frame], [R.CurrentTraceLevel, 'Debug'], [R.DisablePropagation, true],
  [R.LogToStderr, true], [R.MinimumLogLevel, 'Warn'], [R.MinimumTraceLevel, 'Error'],
  [R.Scheduler, scheduler], [R.Tracer, tracer], [R.TracerEnabled, false],
  [R.TracerSpanAnnotations, { tag: 4 }], [R.TracerSpanLinks, [{ span: remote, attributes: { tag: 5 } }]],
  [R.TracerTimingEnabled, false], [R.UnhandledLogLevel, undefined],
  [R.MaxOpsBeforeYield, 7], [R.PreventSchedulerYield, true]
]
assert.deepEqual(new Set(bindings.map(([ref]) => ref)), new Set(Object.values(R)))

const inspect = stage => E.gen(function* () {
  const values = {}
  for (const [key, ref] of Object.entries(R)) values[key] = yield* ref
  const { CurrentStackFrame: current, CurrentLoggers: loggers, TracerSpanLinks: links } = values
  const local = current !== undefined
  assert.deepEqual([...loggers], local ? [sink] : [Logger.defaultLogger, Logger.tracerLogger])
  assert.equal(values.Tracer, local ? tracer : Tracer.nativeTracer)
  if (local) assert.equal(values.Scheduler, scheduler)
  else assert.ok(values.Scheduler instanceof Scheduler.MixedScheduler)
  assert.equal(current?.parent?.parent, undefined)
  assert.equal(Object.keys(values.CurrentLogAnnotations).length, local ? 1 : 0)
  assert.equal(Object.keys(values.TracerSpanAnnotations).length, local ? 1 : 0)
  assert.equal(links.length, local ? 1 : 0)
  if (local) assert.equal(links[0].span, remote)
  rows.push(['refs', stage, loggers.size, values.CurrentLogAnnotations.job ?? '-',
    values.CurrentLogSpans.map(([label, ms]) => label + ms).join(','), values.LogToStderr,
    values.CurrentLogLevel.toUpperCase(), values.MinimumLogLevel.toUpperCase(),
    values.UnhandledLogLevel?.toUpperCase() ?? '-', current?.name, current?.stack(),
    current?.parent?.name, current?.parent?.stack(), values.Scheduler.executionMode,
    values.MaxOpsBeforeYield, values.PreventSchedulerYield, values.Tracer === tracer,
    values.TracerEnabled, values.TracerTimingEnabled, values.DisablePropagation,
    values.CurrentTraceLevel, values.MinimumTraceLevel, values.TracerSpanAnnotations.tag ?? '-',
    links[0]?.attributes.tag ?? '-'].join('|'))
})

const local = E.gen(function* () {
  assert.equal(reads, 0)
  yield* inspect('local')
  const muted = yield* E.makeSpan('muted')
  assert.equal(Context.get(muted.annotations, R.DisablePropagation), true)
  muted.end(0n, Exit.void)
  yield* E.provideService(E.gen(function* () {
    const active = yield* E.makeSpan('active')
    assert.equal(Context.get(active.annotations, R.DisablePropagation), false)
    assert.equal(active.sampled, false)
    assert.equal(active.status.startTime, 0n)
    assert.equal(active.attributes.get('tag'), 4)
    assert.equal(active.links[0].span, remote)
    active.end(0n, Exit.void)
    const hidden = yield* E.makeSpan('hidden', { annotations: Context.make(R.DisablePropagation, true) })
    assert.equal(Context.get(hidden.annotations, R.DisablePropagation), true)
    hidden.end(0n, Exit.void)
  }), R.TracerEnabled, true)
  const child = yield* E.forkChild(E.gen(function* () {
    yield* inspect('child')
    yield* E.logInfo('filtered')
    yield* E.log('recorded')
    yield* E.provideService(inspect('edited'), R.CurrentLogAnnotations, { job: 8 })
  }), { startImmediately: true })
  yield* Fiber.join(child)
  yield* inspect('joined')
})
assert.equal(Context.get(Context.empty(), R.Scheduler).executionMode, 'async')
E.runSync(E.gen(function* () {
  yield* inspect('root')
  yield* bindings.reduce((body, [ref, value]) => E.provideService(body, ref, value), local)
  yield* inspect('restored')
}))
assert.deepEqual(events, ['Warn'])
assert.deepEqual(started, ['active'])
assert.equal(reads, 4)

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/ambient.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
assert.deepEqual(output.split('\n').filter(line => line.startsWith('refs|')), rows)
assert.match(output, /1 passed, 0 failed/)
console.log('PASS ambient Effect references, logged fork and restoration')
