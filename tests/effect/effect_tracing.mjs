import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Context, Effect: E, Exit, Fiber, Option, Tracer } = await import(req.resolve('effect'))
const remote = Tracer.externalSpan({ traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', sampled: true })
const spans = []
let order = ''
const custom = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    const n = spans.push(span)
    const end = span.end.bind(span)
    span.end = (time, exit) => {
      order += n
      end(time, exit)
    }
    return span
  }
})
const scoped = E.gen(function* () {
  assert.equal(yield* E.tracer, Tracer.nativeTracer)
  assert.equal(yield* E.currentParentSpan, remote)
  assert.ok(Option.isNone(yield* E.option(E.currentSpan)))
  yield* E.annotateCurrentSpan('x', 2)
  yield* E.withTracer(E.gen(function* () {
    const a = yield* E.makeSpanScoped('first')
    assert.equal(a.parent.value, remote)
    const op = E.gen(function* () {
      const b = yield* E.currentSpan
      assert.equal(yield* E.tracer, custom)
      assert.equal(b.attributes.get('x'), 3)
      yield* E.withTracer(E.annotateCurrentSpan('x', 5), Tracer.nativeTracer)
      assert.equal(b.attributes.get('x'), 5)
      const worker = E.gen(function* () {
        assert.equal(yield* E.tracer, custom)
        assert.equal(yield* E.currentSpan, b)
        assert.deepEqual(yield* E.spanAnnotations, { x: 3 })
        assert.deepEqual(yield* E.spanLinks, [{ span: a, attributes: { x: 2 } }])
        yield* E.annotateCurrentSpan('x', 6)
        return yield* E.withSpan(E.gen(function* () {
          const child = yield* E.currentSpan
          assert.equal(child.parent.value, b)
          assert.deepEqual(child.links.map(l => [l.span.name, l.attributes.x]), [['first', 2], ['second', 9]])
          return 8
        }), 'worker', { attributes: { x: 4 }, links: [{ span: b, attributes: { x: 9 } }] })
      })
      assert.equal(yield* Fiber.join(yield* E.forkChild(worker)), 8)
      assert.equal(yield* E.currentSpan, b)
      return yield* E.fail(7)
    }).pipe(E.withSpanScoped('second'), E.annotateSpans('x', 3), E.linkSpans(a, { x: 2 }), E.withTracerTiming(false))
    assert.equal((yield* E.exit(op)).cause.reasons[0].error, 7)
    assert.equal(yield* E.currentParentSpan, remote)
    assert.deepEqual(yield* E.spanAnnotations, {})
    assert.deepEqual(yield* E.spanLinks, [])
    assert.deepEqual(spans.map(s => s.status._tag), ['Started', 'Started', 'Ended'])
  }), custom)
  assert.equal(yield* E.tracer, Tracer.nativeTracer)
  return yield* E.die(42)
})
const result = await E.runPromiseExit(E.scoped(E.withParentSpan(scoped, remote)))
assert.equal(result.cause.reasons[0].defect, 42)
const [first, second, third] = spans
assert.ok(first.startTime > 0n)
for (const s of [second, third]) assert.deepEqual([s.startTime, s.status.endTime], [0n, 0n])
assert.equal(first.status.exit.cause.reasons[0].defect, 42)
const scopeRow = [second.attributes.get('x'), second.status.exit.cause.reasons[0].defect,
  third.attributes.get('x'), third.status.exit.value, order].join('')

const parentRow = E.runSync(E.gen(function* () {
  const parent = yield* E.makeSpan('parent')
  assert.ok(Option.isNone(yield* E.option(E.currentSpan)))
  let child, sibling
  yield* E.withParentSpan(E.gen(function* () {
    yield* E.annotateSpans(E.gen(function* () {
      const op = E.gen(function* () {
        const noop = yield* E.currentSpan
        assert.equal(noop.spanId, 'noop')
        assert.equal(yield* E.currentParentSpan, noop)
        yield* E.annotateCurrentSpan('x', 9)
        assert.equal(noop.attributes.size, 0)
        child = yield* E.withTracerEnabled(E.useSpan('child', span => E.gen(function* () {
          assert.equal(yield* E.currentSpan, noop)
          assert.equal(span.parent.value, parent)
          return span
        })), true)
        return yield* E.fail(7)
      }).pipe(E.withSpan('noop'), E.withTracerEnabled(false), E.annotateSpans('x', 2))
      assert.equal((yield* E.exit(op)).cause.reasons[0].error, 7)
      assert.equal(yield* E.currentSpan, parent)
      assert.deepEqual(yield* E.spanAnnotations, { x: 1 })
      assert.deepEqual((yield* E.linkSpans(E.spanLinks, [parent, parent], { x: 4 })).map(l => l.attributes.x), [4, 4])
      sibling = yield* E.withSpan(E.currentSpan, 'root', { root: true })
      assert.ok(Option.isNone(sibling.parent))
      assert.deepEqual(sibling.links, [])
    }), 'x', 1)
    assert.deepEqual(yield* E.spanAnnotations, {})
    yield* E.annotateCurrentSpan('x', 8)
  }), parent)
  parent.end(parent.startTime + 1n, Exit.succeed(9))
  yield* E.withParentSpan(E.annotateCurrentSpan('x', 3), parent)
  return [child.attributes.get('x'), sibling.attributes.get('x'), parent.attributes.get('x'), parent.status.exit.value].join('')
}))
const lookup = E.fn('lookup', { attributes: { x: 7 }, captureStackTrace: false })(function* () {
  return yield* E.currentSpan
})()
const runs = [E.runSync(lookup), E.runSync(lookup)]
assert.notEqual(runs[0], runs[1])
assert.ok(runs.every(s => s.status._tag === 'Ended'))
const plain = E.fn(function* () { return yield* E.option(E.currentSpan) })
assert.ok(Option.isNone(E.runSync(plain())))
const callRow = runs.map(s => s.name + s.attributes.get('x')).join('')

let interrupted
const cancelled = await E.runPromiseExit(E.scoped(E.gen(function* () {
  interrupted = yield* E.makeSpanScoped('stop')
  return yield* E.interrupt
})))
assert.ok(Exit.isFailure(cancelled))
const interruptRow = interrupted.status.exit.cause.reasons[0]._tag
assert.equal(interruptRow, 'Interrupt')

const key = Context.Service('app/private')
const tags = ['a', 'b', 'c'].reduce((context, name) =>
  Context.add(context, Context.Service(name), true), Context.make(key, 41))
const enabled = Context.add(tags, Tracer.DisablePropagation, false)
const blocked = Context.add(enabled, Tracer.DisablePropagation, true)
const external = Tracer.externalSpan({ traceId: remote.traceId, spanId: remote.spanId, annotations: blocked })
const privateId = span => Context.get(span.annotations, key)
const metadataRow = E.runSync(E.withParentSpan(E.gen(function* () {
  assert.equal(Context.get(tags, Tracer.DisablePropagation), false)
  const annotations = Context.add(enabled, key, 42)
  const parent = yield* E.makeSpan('visible', { annotations })
  assert.ok(Option.isNone(parent.parent) && !parent.attributes.has('app/private'))
  assert.match(parent.traceId, /^[0-9a-f]{32}$/)
  assert.match(parent.spanId, /^[0-9a-f]{16}$/)
  const row = yield* E.withParentSpan(E.gen(function* () {
    const skipped = yield* E.makeSpan('skipped', {
      annotations: blocked, sampled: true, kind: 'server', attributes: { x: 3 }
    })
    skipped.attribute('x', 2)
    skipped.event('ignored', 1n, { x: 3 })
    assert.deepEqual([skipped.parent.value, skipped.sampled, skipped.kind, skipped.attributes.size],
      [parent, false, 'internal', 0])
    assert.deepEqual([skipped.status._tag, skipped.status.startTime, skipped.status.endTime, skipped.status.exit],
      ['Ended', 0n, 0n, Exit.void])
    const child = yield* E.withParentSpan(E.makeSpan('child'), skipped)
    assert.equal(child.parent.value, parent)
    child.end(1n, Exit.interrupt())
    const explicit = yield* E.withParentSpan(E.makeSpan('explicit', { root: true, parent: external }), skipped)
    assert.equal(explicit.parent.value, external)
    explicit.end(1n, Exit.interrupt())
    skipped.end(2n, Exit.interrupt())
    assert.equal(skipped.status.exit, Exit.void)
    const off = yield* E.withTracerEnabled(E.makeSpan('off', { annotations }), false)
    assert.equal(Context.get(off.annotations, Tracer.DisablePropagation), true)
    assert.equal(Context.get(annotations, Tracer.DisablePropagation), false)
    return 'metadata|' + [external, parent, skipped, off].map(privateId).join('')
  }), parent)
  parent.end(3n, Exit.interrupt())
  assert.equal(privateId(parent), 42)
  return row
}), external))

let completions = 0
const delegated = Tracer.make({
  span(options) {
    const span = Tracer.nativeTracer.span(options)
    const end = span.end.bind(span)
    span.end = (time, exit) => {
      if (span.status._tag === 'Started') completions++
      end(time, exit)
    }
    return span
  }
})
const liveRow = E.runSync(E.scoped(E.gen(function* () {
  const parent = yield* E.withTracer(E.makeSpanScoped('long-lived'), delegated)
  assert.equal(parent.status._tag, 'Started')
  yield* E.withParentSpan(E.gen(function* () {
    for (let i = 0; i < 35; i++) {
      const child = yield* E.makeSpan('short')
      assert.equal(child.parent.value, parent)
      assert.equal(child.traceId, parent.traceId)
      assert.notEqual(child.spanId, parent.spanId)
      child.end(1n, Exit.void)
      if (i === 34) {
        const link = { span: child, attributes: { x: 5 } }
        parent.addLinks([link, link])
      }
    }
    yield* E.annotateCurrentSpan('x', 7)
    parent.event('ready', 8n, { x: 9 })
  }), parent)
  parent.end(10n, Exit.succeed(13))
  parent.end(11n, Exit.succeed(14))
  parent.event('late', 11n, { x: 2 })
  parent.attribute('x', 3)
  return parent
})))
assert.equal(liveRow.status.endTime, 10n)
assert.deepEqual(liveRow.events, [['ready', 8n, { x: 9 }]])
const live = 'live|' + [liveRow.attributes.get('x'), liveRow.events[0][1],
  ...liveRow.links.map(link => link.attributes.x), liveRow.status.exit.value, completions].join('')

const direct = E.runSync(E.makeSpan('direct'))
const lazy = []
const number = direct.spanId
if (direct._traceId === undefined && direct._spanId === number) lazy.push('span')
const trace = direct.traceId
if (direct._traceId === trace && direct.spanId === number) lazy.push('trace')
const nested = E.runSync(E.makeSpan('nested', { parent: direct }))
if (nested.traceId === trace && nested._spanId === undefined && nested.spanId !== number) lazy.push('parent')
nested.end(1n, Exit.void)
direct.end(2n, Exit.void)
const lazyRow = 'lazy|' + lazy.join(',')

const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_tracing.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
for (const row of [scopeRow, parentRow, callRow, interruptRow, metadataRow, live, lazyRow]) assert.ok(output.split('\n').includes(row), output)
assert.match(output, /7 passed, 0 failed/)
console.log('PASS runtime tracer inheritance, scoped exits and parent restoration', scopeRow, parentRow, callRow, interruptRow, metadataRow, live)
