import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Fiber, Pull, Cause, Context, Scope, Sink, Stream } = await import(req.resolve('effect'))
const delta = Context.Service('delta')
const stage = (seed, reject = false) => Sink.fromTransform(upstream => E.gen(function* () {
  const values = yield* Pull.catchDone(upstream, () => E.succeed([]))
  if (!values.length) return [seed]
  if (reject) return yield* E.fail(7)
  const [n, ...rest] = values
  return [seed + n + (yield* E.service(delta)), rest.length ? rest : undefined]
}))
const run = (sink, read) => E.scoped(E.gen(function* () {
  let reads = 0
  const [value, rest] = yield* sink.transform(E.suspend(() => read(++reads)), yield* E.scope)
  return value + '/' + (rest ?? []).join('') + '/' + reads + '|'
})).pipe(E.provideService(delta, 1))
const expected = await E.runPromise(E.gen(function* () {
  let lazy = '', live = 0
  for (const skip of [false, true]) {
    const first = Sink.unwrap(E.sync(() => Sink.fromTransform((pull, scope) => E.gen(function* () {
      live++
      yield* Scope.addFinalizer(scope, E.sync(() => { live-- }))
      return yield* stage(0).transform(pull, scope)
    }))))
    const local = skip ? Sink.provideContext(first, Context.make(delta, 3)) : Sink.provideService(first, delta, 2)
    const program = local.pipe(
      Sink.flatMap(value => skip ? Sink.succeed(10 * value, [9]) : stage(10 * value)),
      Sink.mapEffect(value => E.map(E.service(delta), n => { assert.equal(live, 1); return value + n }))
    )
    assert.equal(live, 0)
    for (const empty of [false, false, true]) {
      lazy += yield* run(program, () => empty ? Cause.done() : E.succeed([1, 2, 3]))
      assert.equal(live, 0)
    }
  }
  const recovered = Sink.orElse(stage(0, true), e => stage(e * 10))
  const next = yield* run(recovered, n => E.succeed([n, 9]))
  const reason = yield* E.flip(Stream.run(Stream.fail(8), recovered))
  let calls = 0
  const source = Stream.fromEffect(E.withFiber(fiber => {
    fiber.interruptUnsafe(90)
    return E.succeed(1)
  }))
  const mapped = Sink.mapInputArrayEffect(Sink.head(), batch => E.sync(() => { calls++; return batch }))
  const child = yield* E.forkChild(Stream.run(source, mapped))
  const interrupted = yield* Fiber.await(child)
  assert.ok(Cause.isInterruptReason(interrupted.cause.reasons[0]))
  assert.equal(calls, 0)
  return [lazy, next + reason + calls]
}))
const file = 'tests/pass/sink_plan.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['lazy', 'recover']) assert.match(combined, new RegExp('^PASS sink_plan_' + name + '$', 'm'))
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/|]+$/.test(line)), expected)
