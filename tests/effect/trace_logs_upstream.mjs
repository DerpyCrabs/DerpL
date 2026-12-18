import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Exit, Fiber, Logger, References, Scheduler, Scope, Tracer } = await import(req.resolve('effect'))

const sentinel = new Error('logger failed')
const events = []
const sink = Logger.make(({ fiber, message }) => {
  assert.equal(fiber, Fiber.getCurrent())
  events.push([fiber.id, String(message)])
  if (String(message) === 'boom') throw sentinel
})
await E.runPromise(E.gen(function* () {
  const id = yield* E.fiberId
  yield* E.log('ok')
  events.push('after-ok')
  const failed = yield* E.exit(E.log('boom'))
  assert.deepEqual(events, [[id, 'ok'], 'after-ok', [id, 'boom']])
  assert.equal(failed.cause.reasons.length, 1)
  assert.equal(failed.cause.reasons[0].defect, sentinel)
}).pipe(E.provide(Logger.layer([sink]))))

const received = []
const destination = name => Logger.layer([Logger.make(({ message, logLevel, fiber }) => {
  received.push([name, String(message), logLevel, fiber.getRef(References.CurrentLogAnnotations).request])
})])
await E.runPromise(E.gen(function* () {
  const scope = yield* Scope.make()
  const logger = yield* Logger.batched(Logger.make(({ message, logLevel }) => {
    assert.equal(logLevel, 'Info')
    return String(message)
  }), { window: '1 hour', flush: lines => E.log(lines.join(',')) }).pipe(
    Scope.provide(scope), E.provide(destination('construction')), E.annotateLogs('request', 42),
    E.provideService(References.MinimumLogLevel, 'Warn'), E.provideService(References.CurrentLogLevel, 'Warn'))
  yield* E.log('buffered').pipe(E.provide(Logger.layer([logger])))
  assert.deepEqual(received, [])
  yield* Scope.close(scope, Exit.void).pipe(E.provide(destination('closing')), E.annotateLogs('request', 99))
  assert.deepEqual(received, [['construction', 'buffered', 'Warn', 42]])
}))

let cases = 0, started = 0, checked = 0
for (let ops = 3; ops <= 6; ops++) {
  for (let prefix = 0; prefix < 4; prefix++) {
    for (let yields = 0; yields < 6; yields++) {
      const spans = []
      const tracer = Tracer.make({ span(options) {
        const span = Tracer.nativeTracer.span(options)
        spans.push(span)
        return span
      } })
      let seen
      const cleanup = E.flatMap(E.orDie(E.currentParentSpan), parent =>
        E.sync(() => { seen = [parent.name, parent.status._tag] }))
      let work = E.withSpan(E.ensuring(E.withSpan(E.never, 'inner'), cleanup), 'outer')
      for (let i = 0; i < prefix; i++) work = E.andThen(E.void, work)
      await E.runPromise(E.gen(function* () {
        const child = yield* E.forkChild(work)
        for (let i = 0; i < yields; i++) yield* E.yieldNow
        yield* Fiber.interrupt(child)
      }).pipe(E.withTracer(tracer), E.provideService(Scheduler.MaxOpsBeforeYield, ops)))
      for (const span of spans) assert.equal(span.status._tag, 'Ended', JSON.stringify({ ops, prefix, yields }))
      if (seen !== undefined) {
        assert.deepEqual(seen, ['outer', 'Started'])
        checked++
      }
      started += spans.length
      cases++
    }
  }
}
assert.equal(cases, 96)
assert.ok(started > 0 && checked > 0)

function verify(file, filter, names) {
  const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/' + file + '.derp',
    ...(filter ? ['--filter', filter] : [])], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
  for (const name of names) assert.ok(output.split('\n').includes('PASS ' + name), output)
}
verify('logger_upstream', '', ['layer_replacement_and_defect', 'interrupted_log_skips_sink', 'batch_construction_context', 'batch_in_flight_close'])
verify('tracer_upstream', 'interrupted_span', ['interrupted_spans_restore_finalizer', 'interrupted_span_matrix_3_4', 'interrupted_span_matrix_5_6'])
console.log('PASS Effect 4.2.1 and Miri preserve logger defects, batch construction context and interrupted spans in 96 schedules')
