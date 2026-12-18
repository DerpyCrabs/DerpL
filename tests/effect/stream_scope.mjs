import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Stream: S, Cause, Exit, Channel, Pull, Scope, Context, Option } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const lifetime = []
await run(E.gen(function* () {
  const parent = yield* E.scope
  const acquire = Channel.acquireRelease(E.sync(() => { lifetime.push('A'); return 7 }),
    () => E.sync(() => lifetime.push('Z')))
  const next = yield* Channel.toPullScoped(acquire, parent)
  const n = yield* next
  const child = S.transformPullBracket(S.make(n), (read, _, child) =>
    E.as(Scope.addFinalizer(child, E.sync(() => lifetime.push('F'))), read))
  const pull = yield* S.toPull(child)
  lifetime.push(...yield* pull)
  const end = yield* E.exit(pull)
  assert.ok(Exit.isFailure(end) && Pull.isDoneCause(end.cause))
  lifetime.push(9)
}))
const first = Context.Service('first')
const second = Context.Service('second')
let builds = 0
const provided = await run(S.runCollect(S.range(0, 2).pipe(
  S.mapEffect(n => E.gen(function* () { return n + (yield* first) + (yield* second) })),
  S.updateService(first, n => n + 1),
  S.provideContext(Context.make(first, 2)),
  S.provideServiceEffect(second, E.sync(() => ++builds * 4))
)))
assert.equal(builds, 1)
assert.ok(Option.isNone((await run(S.runCollect(S.serviceOption(second))))[0]))
assert.deepEqual(await run(S.runCollect(S.provideService(S.service(first), first, 3))), [3])
const taps = []
const ended = await run(E.exit(S.runDrain(S.fail({ _tag: 'Network', id: 7 }).pipe(
  S.tapErrorTag('Network', e => E.andThen(E.sync(() => taps.push(e.id)), E.fail(11))),
  S.tapDefect(d => E.sync(() => taps.push(d)))
))))
assert.ok(Exit.isFailure(ended) && Cause.hasFails(ended.cause))
assert.equal(ended.cause.reasons[0].error, 11)
await run(E.exit(S.runDrain(S.tapDefect(S.die(8), d => E.sync(() => taps.push(d))))))
assert.deepEqual(taps, [7, 8])
let endedEarly = false
await run(S.runDrain(S.take(S.ensuring(S.scoped(S.make(1, 2)),
  E.sync(() => { endedEarly = true })), 1)))
assert.ok(endedEarly)
const span = await run(S.runCollect(S.withSpan(S.fromEffect(E.currentSpan), 'source')))
assert.equal(span[0].name, 'source')
const traces = { lifetime: lifetime.join(''), provided: provided.join('') }
console.log('Stream scopes, service overrides, taps and finalizer timing', traces)
const env = { ...process.env }
for (const [k, value] of Object.entries(traces)) env['DERP_SCOPE_' + k.toUpperCase()] = value
const native = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/stream_scope.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['stream_scope_lifetime', 'stream_scope_failures', 'stream_scope_environment',
  'stream_scope_tap_reason', 'stream_scope_traced']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
