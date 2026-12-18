import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Clock, Context, Duration, Effect, Fiber, Metric } = await import(req.resolve('effect'))
const expected = new Map()
const fields = ({ state: s }) => {
  if (s.occurrences) return [s.occurrences.size, ...[...s.occurrences].flat()]
  if (s.buckets || s.quantiles) return [s.count, s.sum, s.min, s.max, ...(s.buckets ?? s.quantiles).flat()]
  return [s.incremental ?? false, s.count ?? s.value]
}
const capture = (stage, points) => expected.set(stage, points.map(p => [
  p.id, p.type, p.description ?? '-', p.attributes?.worker ?? '', p.attributes?.zone ?? '',
  p.attributes?.time_unit ?? '', ...fields(p)
]))
const context = worker => Context.add(Context.make(Metric.MetricRegistry, new Map()), Metric.CurrentMetricAttributes, {worker})
const active = context('ambient')
const separate = context('ambient')
const attributes = {worker: 'base', zone: 'a'}
const metric = Metric.counter('jobs', {incremental: true, attributes})
const alias = Metric.counter('jobs', {attributes: {zone: 'a', worker: 'ambient'}})
const gauge = Metric.gauge('jobs', {attributes})
const inner = Metric.withAttributes(gauge, {worker: 'inner'})
const wrapped = Metric.withAttributes(inner, {worker: 'outer'})
const brand = '~effect/Metric'
for (const item of [metric, gauge, wrapped]) {
  assert.equal(item[brand], brand)
  assert(Metric.isMetric(item))
}
metric.updateUnsafe(2.5, active)
alias.updateUnsafe(-3, active)
alias.modifyUnsafe(1.25, active)
gauge.updateUnsafe(6.5, active)
gauge.modifyUnsafe(-0.25, active)
Metric.counter('jobs', {incremental: true, attributes, description: ''}).updateUnsafe(3, active)
Metric.counter('jobs', {incremental: true, attributes, description: 'pending'}).valueUnsafe(active)
wrapped.updateUnsafe(8, active)
assert.equal(inner.valueUnsafe(active).value, 8)
capture('keys', Metric.snapshotUnsafe(active))
alias.updateUnsafe(-3, separate)
capture('isolated', Metric.snapshotUnsafe(separate))
const reader = ctx => Context.get(ctx, Metric.CurrentMetricAttributes).worker === 'inner' ? 11.5 : 17.5
const hooks = get => ({get, update: assert.fail, modify: assert.fail})
const old = Metric.registerUnsafe(wrapped, active, hooks(() => ({value: -9})))
const current = Metric.registerUnsafe(inner, active, hooks(ctx => ({value: reader(ctx)})))
old.remove()
wrapped.updateUnsafe(0, active)
inner.modifyUnsafe(-2, active)
assert.equal(wrapped.valueUnsafe(active).value, 11.5)
capture('pull', Metric.snapshotUnsafe(active))
Metric.removeUnsafe(gauge, active)
current.remove()
current.remove()
assert.equal(wrapped.valueUnsafe(active).value, 0)
gauge.updateUnsafe(9, active)
capture('reinsert', Metric.snapshotUnsafe(active))

const runtime = context('http')
const child = (worker, action) => Effect.flatMap(Effect.forkChild(action), Fiber.await).pipe(
  Effect.provideService(Metric.CurrentMetricAttributes, {worker}),
  Metric.enableRuntimeMetrics
)
await Effect.runPromise(Effect.gen(function* () {
  capture('empty', yield* Metric.snapshot)
  yield* child('http', Effect.map(Metric.snapshot, points => capture('active', points)))
  yield* child('http', Effect.fail(7))
  yield* child('queue', Effect.void)
  capture('completed', yield* Metric.snapshot)
  const started = Metric.counter('child_fibers_started', {description: 'The total number of child fibers that have been started'})
  assert.equal((yield* Metric.value(started)).count, 2)
  yield* Metric.remove(started)
  yield* child('http', Effect.void)
  capture('reset', yield* Metric.snapshot)
  const registration = Metric.registerUnsafe(started, runtime, hooks(ctx => ({count: reader(ctx), incremental: false})))
  yield* child('http', Effect.fail(7))
  capture('replaced', yield* Metric.snapshot)
  registration.remove()
}).pipe(Effect.provide(runtime)))

let now = 100
const withClock = ctx => Context.add(ctx, Clock.Clock, {currentTimeMillisUnsafe: () => now})
{
  const ctx = withClock(context('ambient'))
  const bounds = Metric.boundariesFromIterable([8, 0, 2, -1, 8])
  assert.deepEqual(bounds, [8, 2, Infinity])
  const h = Metric.histogram('load', {boundaries: [3, -2, 1.5, 1.5, 0]})
  const alias = Metric.histogram('load', {boundaries: bounds, attributes: {worker: 'base'}})
  const words = Metric.frequency('load', {preregisteredWords: ['idle', 'ok', 'idle']})
  const other = Metric.frequency('load', {preregisteredWords: ['ignored']})
  const s = Metric.summaryWithTimestamp('load', {maxSize: 4, maxAge: 10, quantiles: [1, .5, 0, .5, .75]})
  const automatic = Metric.summary('load', {maxSize: 1, maxAge: 0, quantiles: [.25]})
  for (const m of [h, words, s]) {
    assert.equal(m[brand], brand)
    m.valueUnsafe(ctx)
  }
  const frozen = Metric.snapshotUnsafe(ctx)
  capture('initial', frozen)
  h.updateUnsafe(-2, ctx)
  h.modifyUnsafe(1.5, ctx)
  alias.updateUnsafe(99, ctx)
  alias.modifyUnsafe(-.25, ctx)
  other.modifyUnsafe('ok', ctx)
  for (const word of ['ok', 'new', '']) words.updateUnsafe(word, ctx)
  s.updateUnsafe([40, 89], ctx)
  s.modifyUnsafe([-2.5, 90], ctx)
  automatic.updateUnsafe(7.5, ctx)
  s.updateUnsafe([12, 101], ctx)
  capture('age', Metric.snapshotUnsafe(ctx))
  assert.equal(frozen[0].state.count, 0)
  assert.equal(frozen[1].state.occurrences.get('ok'), 0)
  assert.equal(frozen[2].state.quantiles[0][1], undefined)
  s.updateUnsafe([5, 99], ctx)
  automatic.modifyUnsafe(1, ctx)
  now = 101
  capture('wrap', Metric.snapshotUnsafe(ctx))
  now = 112
  capture('expired', Metric.snapshotUnsafe(ctx))
  now = 100
  Metric.removeUnsafe(h, ctx)
  alias.updateUnsafe(2, ctx)
  h.modifyUnsafe(10, ctx)
  Metric.removeUnsafe(s, ctx)
  automatic.updateUnsafe(-7, ctx)
  s.modifyUnsafe([8, 99], ctx)
  Metric.removeUnsafe(words, ctx)
  other.updateUnsafe('fresh', ctx)
  capture('new-policy', Metric.snapshotUnsafe(ctx))
  const zone = Context.add(ctx, Metric.CurrentMetricAttributes, {worker: 'zone'})
  s.modifyUnsafe([3, 100], zone)
  words.updateUnsafe('idle', zone)
  capture('contexts', Metric.snapshotUnsafe(ctx))
}
{
  const ctx = withClock(Context.make(Metric.MetricRegistry, new Map()))
  const timer = Metric.timer('latency', {attributes: {time_unit: 'seconds'}})
  const boundaries = Metric.linearBoundaries({start: -1, width: 1, count: 6})
  const alias = Metric.histogram('latency', {boundaries, attributes: timer.attributes})
  const custom = Metric.timer('custom', {boundaries})
  const unit = Metric.histogram('one', {boundaries: Metric.exponentialBoundaries({start: 4, factor: 2, count: 1})})
  timer.updateUnsafe(Duration.nanos(500000n), ctx)
  timer.modifyUnsafe(Duration.nanos(1250000n), ctx)
  alias.updateUnsafe(16, ctx)
  custom.modifyUnsafe(Duration.nanos(2500000n), ctx)
  unit.updateUnsafe(4, ctx)
  Metric.summary('totals', {maxSize: 0, maxAge: 99, quantiles: [0, 1]}).modifyUnsafe(5.5, ctx)
  capture('timers', Metric.snapshotUnsafe(ctx))
}
{
  const ctx = withClock(context('ambient'))
  const base = Metric.frequency('events', {preregisteredWords: ['idle'], attributes: {worker: 'base'}})
  const inner = Metric.withAttributes(base, {worker: 'inner'})
  const wrapped = Metric.withAttributes(inner, {worker: 'outer'})
  const hist = Metric.timer('events')
  const summary = Metric.summary('events', {maxAge: 0, maxSize: 0, quantiles: [1]})
  const marker = Metric.gauge('marker')
  const pull = hooks(context => {
    Metric.removeUnsafe(marker, context)
    return {occurrences: new Map([['seed', 0], [Context.get(context, Metric.CurrentMetricAttributes).worker, 3]])}
  })
  wrapped.updateUnsafe('start', ctx)
  const stale = Metric.registerUnsafe(wrapped, ctx, pull)
  const current = Metric.registerUnsafe(inner, ctx, pull)
  const histogram = Metric.registerUnsafe(hist, ctx, hooks(() =>
    ({count: 1, min: 2.5, max: 2.5, sum: 2.5, buckets: [[2, 0], [4, 1]]})))
  const registration = Metric.registerUnsafe(summary, ctx, hooks(context =>
    ({count: 1, min: 4.5, max: 4.5, sum: 4.5, quantiles: [[.5,
      Context.get(context, Clock.Clock).currentTimeMillisUnsafe() <= 105 ? 4.5 : undefined]]})))
  stale.remove()
  wrapped.modifyUnsafe('ignored', ctx)
  summary.updateUnsafe(3, ctx)
  hist.updateUnsafe(Duration.nanos(1n), ctx)
  assert.equal(wrapped.valueUnsafe(ctx).occurrences.get('inner'), 3)
  marker.updateUnsafe(5, ctx)
  capture('readers', Metric.snapshotUnsafe(ctx))
  now = 106
  capture('reentrant', Metric.snapshotUnsafe(ctx))
  now = 100
  Metric.removeUnsafe(wrapped, ctx)
  current.remove()
  histogram.remove()
  registration.remove()
  inner.modifyUnsafe('after', ctx)
  summary.updateUnsafe(7, ctx)
  capture('released', Metric.snapshotUnsafe(ctx))
}

{
  const ctx = withClock(Context.make(Metric.MetricRegistry, new Map()))
  const later = Metric.gauge('later')
  const recreated = Metric.gauge('recreated')
  const ring = Metric.summary('ring', {maxSize: 1024, maxAge: 10, quantiles: [0,.5,1]})
  const ticket = Metric.registerUnsafe(Metric.gauge('first'), ctx, hooks(context => {
    ring.updateUnsafe(-5, context)
    Metric.removeUnsafe(ring, context)
    ring.updateUnsafe(999, context)
    later.modifyUnsafe(2, context)
    Metric.removeUnsafe(recreated, context)
    recreated.updateUnsafe(9, context)
    Metric.counter('added', {incremental: true}).updateUnsafe(1, context)
    return {value: 1}
  }))
  later.updateUnsafe(4, ctx)
  recreated.updateUnsafe(5, ctx)
  for (let i = 0; i < 67; i++) ring.updateUnsafe(i, ctx)
  capture('membership', Metric.snapshotUnsafe(ctx))
  ticket.remove()
  capture('after-reader', Metric.snapshotUnsafe(ctx))
}
{
  const ctx = withClock(context('ambient'))
  const attributes = [['zone','old'], ['worker','default'], ['zone','new']]
  const count = Metric.counter('exact', {bigint: true, incremental: true, attributes})
  const gauge = Metric.gauge('exact', {bigint: true, attributes})
  const signed = Metric.counter('signed', {bigint: true})
  await Effect.runPromise(Effect.gen(function* () {
    yield* Metric.update(count, 9007199254740993n)
    yield* Metric.modify(count, -5n)
    yield* Metric.modify(count, 2n)
    yield* Metric.update(gauge, 10n)
    yield* Metric.update(gauge, -9007199254740993n)
    yield* Metric.modify(gauge, -4n)
    yield* Metric.update(signed, 0n)
    yield* Metric.modify(signed, -7n)
    assert.equal((yield* Metric.value(count)).count, 9007199254740995n)
    const fractional = Metric.summaryWithTimestamp('fraction', {maxAge: '500 micros', maxSize: 4, quantiles: [1,.5,0]})
    const instant = Metric.summaryWithTimestamp('instant', {maxAge: -1, maxSize: 2, quantiles: [0]})
    yield* Metric.update(fractional, [9,99.49])
    yield* Metric.modify(fractional, [3,99.5])
    yield* Metric.update(fractional, [5,99.75])
    yield* Metric.modify(fractional, [1,100.1])
    yield* Metric.update(instant, [2,99.99])
    yield* Metric.modify(instant, [4,100])
    capture('numbers', yield* Metric.snapshot)
  }).pipe(Effect.provide(ctx)))
  const histogram = Metric.histogram('special', {boundaries: [2,Infinity,NaN,-Infinity]})
  const duplicate = Metric.histogram('duplicates', {boundaries: Metric.boundariesFromIterable([Infinity,0,NaN,3,Infinity])})
  const counter = Metric.counter('special', {incremental: true})
  const variable = Metric.gauge('special')
  histogram.updateUnsafe(-Infinity, ctx)
  histogram.modifyUnsafe(2, ctx)
  histogram.updateUnsafe(NaN, ctx)
  duplicate.updateUnsafe(Infinity, ctx)
  counter.updateUnsafe(4, ctx)
  counter.modifyUnsafe(NaN, ctx)
  variable.updateUnsafe(Infinity, ctx)
  variable.modifyUnsafe(-Infinity, ctx)
  capture('special', Metric.snapshotUnsafe(ctx))
}

{
  const ctx = withClock(Context.empty())
  const count = Metric.counter('shared', {bigint: true, incremental: true})
  const mapped = Metric.withConstantInput(Metric.mapInput(count, flag => flag ? 3n : -1n), true)
  assert.equal(mapped[brand], brand)
  mapped.updateUnsafe(4, Context.empty())
  assert.equal(mapped.valueUnsafe(ctx).count, 3n)
  assert.equal(mapped.valueUnsafe(Context.make(Metric.MetricRegistry, new Map())).count, 0n)
  const gauge = Metric.gauge('alias')
  gauge.updateUnsafe(2.5, ctx)
  Metric.gauge('alias', {bigint: true}).updateUnsafe(5n, ctx)
  assert.equal(gauge.valueUnsafe(ctx).value, 5n)
  Metric.counter('normal').updateUnsafe(-2, ctx)
  Metric.frequency('words', {preregisteredWords: ['hello']}).valueUnsafe(ctx)
  Metric.summary('window', {maxSize: 1, maxAge: 1, quantiles: [.5]}).updateUnsafe(7, ctx)
  const boundaries = Metric.linearBoundaries({start: -37, width: 1, count: 42})
  Metric.timer('elapsed', {boundaries}).updateUnsafe(Duration.nanos(1700000n), ctx)
  const powers = (start, factor, count) => Metric.exponentialBoundaries({start, factor, count})
  Metric.histogram('unique', {boundaries: powers(7, 1, 100)}).updateUnsafe(7, ctx)
  Metric.histogram('scaled', {boundaries: powers(1.5, 1.1, 10)}).updateUnsafe(2, ctx)
  capture('defaults', Metric.snapshotUnsafe(ctx))
}

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/metric_registry.derp'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8'
})
const lines = output.trim().split('\n')
assert(lines.includes(brand), output)
for (const name of ['identity','fibers','capacity','distributions','timers','readers','membership','numbers','defaults']) assert(lines.includes('PASS metric_registry_' + name), output)
const seen = new Set()
for (const line of lines.filter(l => l.startsWith('snapshot '))) {
  const [header, ...items] = line.split('|')
  const stage = header.slice('snapshot '.length)
  const actual = items.map(s => {
    const [id, type, description, worker, zone, unit, ...fields] = s.split(',')
    const values = fields.map((v, i) => {
      if (type === 'Frequency' && i % 2 === 1) return v
      if (v === '') return undefined
      if (v === 'inf') return Infinity
      if (v === '-inf') return -Infinity
      if (/^-?\d+n$/.test(v)) return BigInt(v.slice(0, -1))
      if (v === 'true' || v === 'false') return JSON.parse(v)
      return Number(v)
    })
    return [id, type, description, worker, zone, unit, ...values]
  })
  assert.deepEqual(actual, expected.get(stage), stage)
  seen.add(stage)
}
assert.deepEqual(seen, new Set(expected.keys()))
console.log('PASS metric registry identity, scoped labels, hook replacement, child fibers and distribution snapshots')
