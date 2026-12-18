import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Context, Effect, Exit, Option, Tracer } = await import(req.resolve('effect'))
const { HttpTraceContext, Headers } = await import(req.resolve('effect/http'))
const incoming = Option.getOrThrow(HttpTraceContext.w3c(Headers.fromInput({
  traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-02', tracestate: 'acme=abc'
})))
assert.equal(incoming._tag, 'ExternalSpan')
assert.equal(incoming.sampled, false)
assert.equal(incoming.traceId, '4bf92f3577b34da6a3ce929d0e0e4736')
assert.equal(incoming.spanId, '00f067aa0ba902b7')
const seen = []
const record = Effect.gen(function* () {
  const span = yield* Effect.currentSpan
  assert.ok(span instanceof Tracer.NativeSpan)
  seen.push(span)
})
const run = Effect.gen(function* () {
  yield* record.pipe(Effect.withSpan('inherit', { level: 'Error' }))
  yield* Effect.gen(function* () {
    yield* record
    const root = yield* Effect.currentSpan
    yield* Effect.andThen(record, Effect.fail(17)).pipe(
      Effect.withSpan('force', { root: true, parent: incoming, sampled: true }),
      Effect.ignore
    )
    assert.equal(yield* Effect.currentSpan, root)
    yield* record.pipe(
      Effect.withSpan('grandchild'),
      Effect.withSpan('skip', { annotations: Context.make(Tracer.DisablePropagation, true) })
    )
  }).pipe(Effect.withSpan('root', { root: true }))
  yield* record.pipe(Effect.withSpan('warn', { root: true, level: 'Warn' }))
}).pipe(
  Effect.withParentSpan(incoming),
  Effect.provideService(Tracer.CurrentTraceLevel, 'Debug'),
  Effect.provideService(Tracer.MinimumTraceLevel, 'Warn')
)
await Effect.runPromise(run)
const trace = seen.map(span => {
  const parent = Option.getOrUndefined(span.parent)
  const source = !parent ? '0' : parent === incoming ? 'R' : parent === seen[1] ? 'P' : '?'
  if (parent) assert.equal(span.traceId, parent.traceId)
  assert.equal(span.status._tag, 'Ended')
  return span.name + ':' + source + (span.sampled ? '+' : '-') + (Exit.isSuccess(span.status.exit) ? '+' : '!')
}).join(',')
assert.equal(trace, 'inherit:R-+,root:0-+,force:R+!,grandchild:P-+,warn:0++')
const runDerp = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
const result = execFileSync(process.env.DERP || 'bin/derp', [...runDerp, 'tests/pass/trace_context.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SPANS: trace }
})
for (const name of ['trace_context', 'trace_details', 'trace_workers', 'trace_state_headers']) assert.match(result, new RegExp('^PASS ' + name + '$', 'm'))
console.log('PASS Effect native span parent, sampled and exit comparison', trace)
