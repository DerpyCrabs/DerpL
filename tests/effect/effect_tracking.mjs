import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Cause, Effect, Exit, ErrorReporter, Metric } = await import(req.resolve('effect'))
const reasons = [Cause.makeInterruptReason(5),Cause.makeDieReason(2),Cause.makeFailReason(3),
  Cause.makeFailReason(6),Cause.makeDieReason(8)]
const mixed = Cause.fromReasons(reasons)
const observed = [], reports = []
const reporter = ErrorReporter.make(event=>observed.push(event.error.message))
const collector = {report(event){reports.push(event.cause);reporter.report(event)}}
const metrics = ['all','values','failures','defects','durations'].map(name=>Metric.counter(name))
const [all,values,failures,defects,durations] = metrics
const totals = Effect.runSync(Effect.gen(function* () {
  const cases = [Effect.succeed(9), Effect.failCause(mixed), Effect.fail(4), Effect.interrupt]
  for (const [i,source] of cases.entries()) {
    const exit = yield* Effect.exit(source.pipe(
      Effect.track(all,exit=>Exit.isSuccess(exit)?1:2),
      Effect.trackSuccesses(values),
      Effect.trackErrors(failures),
      Effect.trackDefects(defects),
      Effect.trackDuration(durations,()=>1),
      Effect.withErrorReporting({defectsOnly:true})
    ))
    if (i===1) assert.deepEqual(exit.cause.reasons,reasons)
  }
  assert.equal(reports.length,1)
  assert.deepEqual(reports[0].reasons,reasons)
  yield* Effect.exit(Effect.withErrorReporting(Effect.interrupt))
  assert.equal(reports.length,2)
  const totals = []
  for (const metric of metrics) totals.push((yield* Metric.value(metric)).count)
  return totals
}).pipe(Effect.provideService(ErrorReporter.CurrentErrorReporters,new Set([collector]))))
const expected = [...totals,observed.join('')].join(' ')
const stdout = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/effect_tracking.derp'] : ['test','tests/pass/effect_tracking.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(stdout,/^PASS effect_tracking_clock$/m)
assert.equal(stdout.split('\n').find(line=>/^\d+ /.test(line)),expected)
console.log('PASS exit metrics, duration and mixed cause reporting',expected)
