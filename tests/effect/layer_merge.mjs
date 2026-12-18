import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context: C, Layer: L, Deferred: D, Fiber, Scope, Cause, Exit } = await import(req.resolve('effect'))
const run = f => E.runPromise(E.scoped(E.gen(f)))
const tag = C.Service('Store')
const env = { ...process.env }
const compare = (name, value, expected) => {
  assert.equal(value, expected)
  env['DERP_LAYER_' + name] = value
  console.log(name, value)
}

const sync = await run(function* () {
  const scope = yield* E.scope
  const map = yield* L.makeMemoMap
  let calls = 0
  const a = L.sync(tag, () => ++calls)
  const b = L.sync(tag, () => ++calls)
  assert.equal(calls, 0)
  const use = layer => L.buildWithMemoMap(layer, map, scope)
  yield* use(a)
  yield* use(a)
  assert.equal(calls, 1)
  const ab = yield* use(L.merge(a, b))
  const ba = yield* use(L.mergeAll(b, a))
  let next = 7
  const ref = C.Reference('Runtime', { defaultValue: () => 1 })
  const empty = C.empty()
  assert.equal(C.getReferenceUnsafe(empty, ref), 1)
  C.shareDefaultValue(ref, () => next++)
  const values = [empty, C.make(ref, 3), empty].map(ctx => C.getReferenceUnsafe(ctx, ref))
  return [C.get(ab, tag), C.get(ba, tag)].join('') + '/' + calls + '/' + values.join('')
})
compare('SYNC', sync, '21/2/738')

const mock = await run(function* () {
  const test = L.mock(tag, { get: n => E.succeed(n * 2) })
  const service = C.get(yield* L.build(test), tag)
  const missing = service.put(1)
  const n = yield* service.get(3)
  const rejected = yield* E.exit(missing)
  assert.ok(Exit.isFailure(rejected))
  const error = rejected.cause.reasons[0].defect
  assert.equal(error.name, 'UnimplementedError')
  assert.match(error.message, /Store.*put/)
  return n + '/D'
})
compare('MOCK', mock, '6/D')

const die = await run(function* () {
  let trace = ''
  for (const effect of [E.fail(7), E.interrupt]) {
    let closed = 0
    const base = L.effectDiscard(E.acquireRelease(E.void, () => E.sync(() => { closed++ })))
    const layer = L.orDie(L.provide(L.effect(tag, effect), base))
    const result = yield* E.exit(E.scoped(L.build(layer)))
    assert.equal(closed, 1)
    assert.ok(Exit.isFailure(result))
    trace += Cause.hasInterruptsOnly(result.cause) ? 'I' : result.cause.reasons[0].defect
  }
  return trace
})
compare('DIE', die, '7I')

const left = C.Service('Read')
const right = C.Service('Write')
const merged = await run(function* () {
  const map = yield* L.makeMemoMap
  const one = yield* Scope.make()
  const two = yield* Scope.make()
  let calls = 0
  let closed = 0
  const service = (key, effect) => L.effect(key, E.acquireRelease(
    E.andThen(E.sync(() => { calls++ }), effect), () => E.sync(() => { closed++ })
  ))
  const shared = service(tag, E.succeed(3))
  const ready = [yield* D.make(), yield* D.make()]
  const child = (key, index) => L.provide(service(key, E.gen(function* () {
    const n = yield* tag
    yield* D.succeed(ready[index], undefined)
    yield* D.await(ready[1-index])
    return n + index + 1
  })), shared)
  const a = child(left, 0)
  const b = child(right, 1)
  const pair = yield* L.buildWithMemoMap(L.mergeAll(a, b, a), map, one)
  assert.equal(C.getOption(pair, tag)._tag === "Some", false)
  const extra = yield* L.buildWithMemoMap(L.merge(a, shared), map, two)
  yield* Scope.close(one, Exit.void)
  assert.equal(closed, 1)
  yield* Scope.close(two, Exit.void)
  assert.equal(closed, 3)
  return [C.get(pair, left), C.get(pair, right), C.get(extra, tag)].join('') + '/' + calls
})
compare('MERGE', merged, '453/3')

const observe = await run(function* () {
  const parent = yield* Scope.make()
  const observer = yield* Scope.make()
  const map = yield* L.makeMemoMap
  const entered = yield* D.make()
  const release = yield* D.make()
  let count = 0
  const layer = L.effect(tag, E.suspend(() => {
    if (count++) return E.succeed(1)
    return E.gen(function* () {
      yield* D.succeed(entered, undefined)
      yield* D.await(release)
      return yield* E.fail(7)
    })
  }))
  const builder = yield* E.forkChild(L.buildWithMemoMap(layer, map, parent))
  yield* D.await(entered)
  const cancelled = yield* E.forkChild(map.get(layer, observer))
  yield* Fiber.interrupt(cancelled)
  const joined = map.get(layer, observer)
  assert.ok(joined)
  yield* D.succeed(release, undefined)
  const failed = yield* E.exit(joined)
  assert.ok(Exit.isFailure(yield* Fiber.await(builder)) && Exit.isFailure(failed))
  yield* Scope.close(parent, failed)
  yield* Scope.close(observer, failed)
  const current = yield* E.scope
  assert.equal(map.get(layer, current), undefined)
  const fresh = yield* L.buildWithMemoMap(layer, map, current)
  return failed.cause.reasons[0].error + '/' + C.get(fresh, tag)
})
compare('OBSERVE', observe, '7/1')

const rollback = await run(function* () {
  const entered = yield* D.make()
  let interrupted = 0
  let closed = 0
  const shared = L.effect(tag, E.acquireRelease(E.succeed(3), () => E.sync(() => { closed++ })))
  const blocked = L.provide(L.effect(left, E.onInterrupt(
    E.andThen(D.succeed(entered, undefined), E.never),
    () => E.sync(() => { interrupted++ })
  )), shared)
  const failing = L.provide(L.effect(right, E.andThen(D.await(entered), E.fail(6))), shared)
  const result = yield* E.exit(E.scoped(L.build(L.merge(blocked, failing))))
  assert.ok(Exit.isFailure(result))
  assert.ok(result.cause.reasons.some(reason => reason.error === 6))
  return '' + interrupted + closed
})
compare('ROLLBACK', rollback, '11')

const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/layer_merge.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['sync', 'mock', 'or_die', 'parallel', 'observe', 'rollback']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS layer_merge_' + test + '$', 'm'))
}
