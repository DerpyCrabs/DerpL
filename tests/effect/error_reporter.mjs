import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause: C, Effect: E, ErrorReporter: R, Clock, Exit } = await import(req.resolve('effect'))
assert.equal(R.TypeId, '~effect/ErrorReporter')
for (const key of ['ignore', 'severity', 'attributes']) assert.equal(R[key], R.TypeId + '/' + key)
const warning = Object.assign(new Error('busy'), { [R.severity]: 'Warn', [R.attributes]: { code: 503 } })
const ignored = Object.assign(new Error('missing'), { [R.ignore]: true })
const invalid = Object.assign(new Error('other'), { [R.severity]: 'warn' })
assert.equal(R.isIgnored(ignored), true)
for (const error of [warning, 42, null, { [R.ignore]: 1 }]) assert.equal(R.isIgnored(error), false)
assert.equal(R.getAttributes(warning), warning[R.attributes])
assert.deepEqual(R.getAttributes(invalid), {})
assert.equal(R.getSeverity(warning), 'Warn')
assert.equal(R.getSeverity(invalid), 'Info')
for (const level of ['All', 'None', 'Off']) {
  assert.equal(R.getSeverity({ [R.severity]: level }), level === 'Off' ? 'Info' : level)
}

const expected = []
let reads = 0, fiberId, factories = 0
const clock = { ...E.runSync(Clock.Clock), currentTimeNanosUnsafe: () => BigInt(++reads) }
const timed = effect => E.provideService(effect, Clock.Clock, clock)
const header = (name, { fiber, timestamp, cause }) => {
  assert.equal(fiber.id, fiberId)
  assert.equal(timestamp, BigInt(reads))
  return `report ${name} ${timestamp} ${cause.reasons.length}`
}
const sink = name => R.make(event => {
  const { error, attributes, severity } = event
  assert.ok(error instanceof Error)
  expected.push(`${header(name, event)} ${severity} ${attributes.code ?? '-'} ${error.name}: ${error.message}`)
})
const a = sink('a'), b = sink('b')
assert.equal(a[R.TypeId], R.TypeId)
const raw = { [R.TypeId]: R.TypeId, report(event) { expected.push(header('raw', event)) } }
const acquire = reporter => E.sync(() => { factories++; return reporter })
const mixed = C.fromReasons([C.makeInterruptReason(5), C.makeFailReason(warning), C.makeDieReason(warning),
  C.makeFailReason(ignored), C.makeDieReason(invalid)])
const report = cause => timed(R.report(cause))
const observe = (effect, defectsOnly) => timed(E.exit(E.withErrorReporting(effect, { defectsOnly })))
const merged = E.gen(function* () {
  assert.deepEqual([...(yield* R.CurrentErrorReporters)], [a, raw, b])
  yield* report(mixed)
  const fresh = Object.assign(new Error('busy'), { [R.severity]: 'Fatal' })
  const next = C.fromReasons([C.makeFailReason(warning), C.makeDieReason(fresh)])
  assert.ok(Exit.isFailure(yield* observe(E.fail(fresh), true)))
  assert.deepEqual((yield* observe(E.failCause(next), true)).cause.reasons, next.reasons)
  const one = C.fail(new Error('inner'))
  yield* E.provide(report(one), R.layer([b]))
  yield* report(one)
}).pipe(E.provide(R.layer([acquire(a), acquire(b)], { mergeWithExisting: true })))
await E.runPromise(E.gen(function* () {
  assert.equal((yield* R.CurrentErrorReporters).size, 0)
  yield* report(mixed)
  assert.equal(reads, 0)
  yield* E.provide(E.gen(function* () {
    fiberId = yield* E.fiberId
    assert.deepEqual([...(yield* R.CurrentErrorReporters)], [a, raw])
    yield* report(mixed)
    yield* report(mixed)
    yield* merged
    const broken = R.layer([acquire(b), E.fail(8)], { mergeWithExisting: true })
    assert.equal(yield* E.flip(E.provide(report(mixed), broken)), 8)
    assert.deepEqual([...(yield* R.CurrentErrorReporters)], [a, raw])
    assert.ok(Exit.isFailure(yield* observe(E.interrupt, false)))
  }), R.layer([a, raw, a, raw]))
}))
assert.equal(factories, 3)
assert.equal(reads, 7)
const values = () => C.fromReasons([C.makeFailReason(7), C.makeFailReason(7), C.makeDieReason(0)])
const primitive = R.make(({ error, severity, attributes }) => {
  assert.equal(severity, 'Info')
  assert.deepEqual(attributes, {})
  expected.push('report value ' + error.name + ': ' + error.message)
})
const cause = values()
E.runSync(E.withFiber(fiber => {
  primitive.report({ fiber, cause, timestamp: 8n })
  primitive.report({ fiber, cause, timestamp: 9n })
  return E.void
}))
await E.runPromise(E.exit(E.withErrorReporting(E.failCause(values()))).pipe(E.provide(R.layer([primitive]))))
assert.equal(expected.filter(line => line.startsWith('report value ')).length, 6)

const run = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/error_reporter.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (run.error) throw run.error
assert.equal(run.status, 0, run.stdout + run.stderr)
for (const name of ['layers','values']) assert.match(run.stdout + run.stderr, new RegExp('^PASS error_reporter_' + name + '$', 'm'))
assert.deepEqual(run.stdout.split(/\r?\n/).filter(line => line.startsWith('report ')), expected)
console.log('PASS ErrorReporter 4.2.1', expected.length, 'deliveries')
