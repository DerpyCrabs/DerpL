import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Exit, Option, Tracer } = await import(req.resolve('effect'))
let sibling, child, outer, interrupted, first, second
const remote = Tracer.externalSpan({traceId:'11111111111111111111111111111111',spanId:'2222222222222222',sampled:true})
const program = Effect.gen(function* () {
  outer = yield* Effect.makeSpan('outer')
  assert.ok(Option.isNone(yield* Effect.option(Effect.currentParentSpan)))
  const failed = yield* Effect.exit(Effect.gen(function* () {
    assert.equal((yield* Effect.spanLinks)[0].span,outer)
    assert.equal((yield* Effect.spanAnnotations).x,1)
    yield* Effect.useSpan('sibling',span=>Effect.gen(function* () {
      sibling = span
      assert.equal(yield* Effect.currentSpan,outer)
    }))
    yield* Effect.gen(function* () {
      child = yield* Effect.currentSpan
      assert.equal(child.parent.value,outer)
      yield* Effect.useSpan('skip',span=>Effect.sync(()=>assert.equal(span.sampled,false))).pipe(
        Effect.withTracerEnabled(false))
      const skipped = yield* Effect.exit(Effect.gen(function* () {
        const noop = yield* Effect.currentSpan
        assert.equal(noop.spanId, 'noop')
        assert.equal(noop.parent.value, child)
        yield* Effect.annotateCurrentSpan('x', 4)
        assert.equal(noop.attributes.size, 0)
        yield* Effect.fail(8)
      }).pipe(Effect.withSpan('inert'), Effect.withTracerEnabled(false)))
      assert.ok(Exit.isFailure(skipped))
      assert.equal(yield* Effect.currentSpan, child)
      yield* Effect.fail(7)
    }).pipe(Effect.withSpan('child',{attributes:{x:4},links:[{span:sibling,attributes:{}}]}))
  }).pipe(Effect.withParentSpan(outer),Effect.withTracerTiming(false),
    Effect.annotateSpans({x:1,z:5}),Effect.linkSpans(outer)))
  assert.ok(Exit.isFailure(failed) && Exit.isFailure(child.status.exit))
  assert.ok(Option.isNone(yield* Effect.option(Effect.currentParentSpan)))
  assert.deepEqual(yield* Effect.spanAnnotations,{})
  outer.end(outer.status.startTime+1n,Exit.void)
  yield* Effect.exit(Effect.gen(function* () {
    interrupted = yield* Effect.currentSpan
    yield* Effect.interrupt
  }).pipe(Effect.withSpan('cancel')))
  assert.ok(Exit.isFailure(interrupted.status.exit) && interrupted.status.exit.cause.reasons[0]._tag === 'Interrupt')
  yield* Effect.exit(Effect.scoped(Effect.gen(function* () {
    assert.ok(Option.isNone(yield* Effect.option(Effect.currentSpan)))
    assert.equal(yield* Effect.currentParentSpan,remote)
    first = yield* Effect.makeSpanScoped('first')
    yield* Effect.gen(function* () {
      second = yield* Effect.currentSpan
      yield* Effect.annotateCurrentSpan('a',2)
    }).pipe(Effect.withSpanScoped('second'))
    assert.equal(second.status._tag,'Started')
    yield* Effect.die(42)
  }).pipe(Effect.withParentSpan(remote))))
  assert.equal(first.parent.value,remote)
  assert.equal(second.attributes.get('a'),2)
  assert.ok(Exit.isFailure(first.status.exit) && Exit.isFailure(second.status.exit))
})
await Effect.runPromise(program)
const expected = [sibling.attributes.get('x'),child.attributes.get('x'),child.attributes.get('z'),
  ...child.links.map(link=>link.span.name),child.status.startTime,child.status.endTime-child.status.startTime].join(' ')
const stdout = execFileSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ?
  ['miri','--test','tests/pass/trace_scopes.derp'] : ['test','tests/pass/trace_scopes.derp','--sanitize'],
  {cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'})
assert.match(stdout,/^PASS trace_lifetime$/m)
assert.equal(stdout.split('\n').find(line=>/^\d+ /.test(line)),expected)
console.log('PASS scoped tracing, propagation, timing, annotation order and delayed finalization',expected)
