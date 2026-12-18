import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Context, Effect, Exit, Option, References, Tracer } = await import(req.resolve('effect'))
const key = Context.Service('app/trace-key')
const tags = Context.make(key, 3)
const disabled = Context.add(tags, Tracer.DisablePropagation, true)
const remote = Tracer.externalSpan({
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', annotations: disabled
})
let parent, worker, noop, frames = 0
const seen = []
const captures = []
const tracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options)
    captures.push(span)
    return span
  },
  context(primitive, fiber) {
    const before = fiber.cache.span
    const result = primitive['~effect/Effect/evaluate'](fiber)
    if (before) seen.push(before)
    return result
  }
})
const value = span => Context.get(span.annotations, key)
const outcome = await Effect.runPromise(Effect.gen(function* () {
  assert.equal((yield* Effect.currentParentSpan)._tag, 'ExternalSpan')
  assert.ok(Option.isNone(yield* Effect.option(Effect.currentSpan)))
  const snapshot = yield* Effect.gen(function* () {
    parent = yield* Effect.currentSpan
    assert.equal(parent._tag, 'Span')
    assert.ok(Option.isNone(parent.parent))
    assert.ok(parent.sampled && !parent.attributes.has('key'))
    const frame = yield* References.CurrentStackFrame
    assert.equal(frames, 0)
    assert.equal(frame.stack(), 'module:7')
    assert.equal(frames, 1)
    const saved = yield* Effect.gen(function* () {
      noop = yield* Effect.currentSpan
      assert.equal(yield* Effect.currentParentSpan, noop)
      assert.equal(noop.spanId, 'noop')
      assert.equal(noop.status._tag, 'Ended')
      assert.equal(noop.parent.value, parent)
      yield* Effect.annotateCurrentSpan('ignored', true)
      assert.equal(noop.attributes.size, 0)
      return yield* Effect.context()
    }).pipe(Effect.withSpan('quiet', { annotations: disabled }, { captureStackTrace: false }),
      Effect.annotateSpans('key', 5), Effect.linkSpans([parent, remote], { key: 3 }), Effect.withTracerTiming(false))
    assert.equal(yield* Effect.currentSpan, parent)
    return saved
  }).pipe(Effect.withSpan('parent', { level: 'Trace', annotations: Context.make(key, 4) }, {
    captureStackTrace: () => { frames++; return 'module:7' } }))
  assert.equal(parent.status._tag, 'Ended')
  assert.equal(yield* Effect.currentParentSpan, remote)
  const failure = yield* Effect.exit(Effect.gen(function* () {
    worker = yield* Effect.currentSpan
    assert.equal(worker.parent.value, parent)
    assert.equal(Context.getOrUndefined(worker.annotations, key), undefined)
    yield* Effect.fail(8)
  }).pipe(Effect.withSpan('worker', {}, { captureStackTrace: false }), Effect.provideContext(snapshot)))
  assert.ok(Exit.isFailure(failure) && Exit.isFailure(worker.status.exit))
  assert.equal(worker.status.startTime, 0n)
  assert.equal(worker.status.endTime, 0n)
  assert.equal(yield* Effect.currentParentSpan, remote)
  const owned = yield* Effect.succeed('owned').pipe(Effect.withSpan('explicit', { parent: remote, root: true }))
  assert.equal(captures.at(-1).parent.value, remote)
  return owned
}).pipe(Effect.withParentSpan(remote), Effect.withTracer(tracer)))
assert.ok(seen.includes(remote) && seen.includes(parent) && seen.includes(noop) && seen.includes(worker))
assert.deepEqual(captures.map(s => s.name), ['parent', 'worker', 'explicit'])
const expected = [value(remote), value(parent), value(noop), worker.attributes.get('key'),
  ...worker.links.map(l => (l.span === parent ? 'P' : l.span === remote ? 'R' : '?') + l.attributes.key),
  outcome].join('')

const extra = await Effect.runPromise(Effect.makeSpan('mixed'))
const link = { span: remote, attributes: { key: 7 } }
extra.addLinks([link, link])
extra.end(1n, Exit.die(6))
extra.addLinks([link])
extra.end(2n, Exit.void)
assert.deepEqual(extra.links, [link, link])
assert.ok(Exit.isFailure(extra.status.exit))
const run = process.argv.includes('--miri') ? ['miri', '--test'] : ['test', '--sanitize']
const stdout = execFileSync(process.env.DERP || 'bin/derp', [...run, 'tests/pass/trace_propagation.derp'],
  { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
for (const name of ['trace_propagation_snapshot', 'trace_links_and_exit', 'trace_context_hook']) {
  assert.ok(stdout.split('\n').includes('PASS ' + name), stdout)
}
assert.deepEqual(stdout.split('\n').filter(line => /^(?:\d+.*owned|effect\/)/.test(line)),
  [expected, Tracer.TracerKey, Tracer.ParentSpanKey])
console.log('PASS span metadata, context, scoped propagation and ordered links', expected)
