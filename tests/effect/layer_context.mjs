import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context: C, Exit, Scope, Layer: L, Option: O, Cause } = await import(req.resolve('effect'))
const k1 = C.Service('first')
let calls = 0
const k2 = C.Reference('second', { defaultValue: () => { calls++; return 42 } })
const k3 = C.Service('third')
const k4 = C.Service('fourth')
const a = C.make(k1, 11)
const b = C.add(a, k2, 12)
const all = C.mergeAll(b, C.make(k3, 13), C.add(a, k1, 21))
const context = [
  C.get(all, k1), C.getOrElse(a, k1, () => assert.fail('fallback')), C.getOrElse(a, k4, () => 32)
]
const removed = C.addOrOmit(all, k2, O.none())
const pick = C.pick(k1, k1, k3, k4)(all)
const omit = C.omit(k2)(all)
for (const ctx of [removed, pick, omit]) context.push(C.get(ctx, k3))
for (const ctx of [all, removed, pick, all]) context.push(O.getOrThrow(C.getOption(ctx, k2)))
assert.equal(calls, 1)
const selection = await E.runPromise(E.gen(function* () {
  const values = []
  const memo = yield* L.makeMemoMap
  const root = yield* Scope.make()
  const resources = []
  const keys = [0, k1, k2, k3]
  const acquire = n => L.effect(keys[n], E.acquireRelease(
    E.sync(() => n), id => E.sync(() => { resources.push(id) })
  ))
  const shared = acquire(1)
  const base = L.provide(acquire(2), shared)
  const dynamic = L.provide(acquire(3), shared)
  yield* L.buildWithMemoMap(shared, memo, root)
  let attempts = 0
  let observed = 0
  const selected = L.suspend(() => {
    attempts++
    return L.flatMap(base, ctx => {
      assert.equal(C.get(ctx, k2), 2)
      return L.unwrap(E.succeed(L.provideMerge(dynamic, L.merge(base, shared))))
    })
  }).pipe(
    L.tap(ctx => attempts === 1 ? E.fail(7) : E.succeed(C.get(ctx, k3))),
    L.tapError(error => E.sync(() => { assert.equal(error, 7); observed++ }))
  )
  const resolve = E.gen(function* () {
    const child = yield* Scope.fork(root)
    const result = yield* E.exit(L.buildWithMemoMap(selected, memo, child))
    if (Exit.isFailure(result)) {
      yield* Scope.close(child, result)
      values.push(Number(resources.splice(0).join('')))
      return yield* E.failCause(result.cause)
    }
    return result.value
  })
  const ctx = yield* E.retry(resolve, { times: 1 })
  assert.equal(attempts, 2)
  assert.equal(observed, 1)
  values.push(Number(resources.splice(0).join('')))
  for (const key of [k1, k2, k3]) values.push(C.get(ctx, key))
  yield* Scope.close(root, Exit.succeed(undefined))
  return values.concat(resources)
}).pipe(E.timeout(5000)))

const fallback = await E.runPromise(E.scoped(E.gen(function* () {
  let trace = ''
  for (let mode = 0; mode < 4; mode++) {
    const source = L.effect(k3, mode === 0 ? E.succeed(2) : mode === 3 ? E.failCause(Cause.interrupt()) :
      E.fail({ _tag: mode === 1 ? 'Offline' : 'Missing' }))
    const recovered = source.pipe(
      L.tapCause(cause => E.sync(() => {
        trace += Cause.hasInterrupts(cause) ? 'I' : cause.reasons[0].error._tag === 'Offline' ? '7' : '6'
      })),
      L.catchTag('Offline', () => L.succeed(k3, 3)),
      L.catchCause(cause => L.succeed(k3, Cause.hasInterrupts(cause) ? 5 : 4))
    )
    const built = yield* L.build(recovered)
    trace += C.get(built, k3) + ','
  }
  return trace
})).pipe(E.timeout(5000)))

const adapter = await E.runPromise(E.scoped(E.gen(function* () {
  const initial = C.make(k1, 10)
  const base = L.succeedContext(initial)
  const configured = L.merge(L.syncContext(() => C.make(k1, 20)), L.effectContext(E.succeed(C.make(k3, 30))))
  const adapted = L.effect(k3, E.map(k1, n => n + 1)).pipe(
    L.updateService(k1, n => n * 2), L.provide(base)
  )
  const output = yield* L.build(adapted)
  assert.ok(O.isNone(C.getOption(output, k1)))
  // Effect stores the current memo table in every built context. DerpL
  // passes it separately, so only compare exported application services.
  const exports = context => {
    assert.ok(O.isSome(C.getOption(context, L.CurrentMemoMap)))
    return C.omit(L.CurrentMemoMap)(context).mapUnsafe.size
  }
  return [exports(yield* L.build(L.empty)), exports(yield* L.build(configured)),
    C.get(output, k3), C.get(initial, k1)]
})))

console.log('service context', context, 'scoped selection', selection, 'recovery', fallback, 'adapter', adapter)
const result = spawnSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/layer_context.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SERVICE_ADAPTER: adapter.join(',') + ',', DERP_SERVICE_FALLBACK: fallback, DERP_SERVICE_CONTEXT: context.join(',') + ',', DERP_SERVICE_SELECTION: selection.join(',') + ',' }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const test of ['context_services', 'layer_runtime_selection', 'layer_observation_lifetime', 'layer_provision_errors', 'layer_recover_build', 'layer_context_adapter']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + test + '$', 'm'))
}
