import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Scope:S, Exit, Layer:L, Context:C, Deferred:D, Fiber:F } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const env = { ...process.env }
const Raw = C.Service('Raw')
const One = C.Service('One')
const Two = C.Service('Two')
const service = (key, id, release) => L.effect(key,E.acquireRelease(E.succeed(id),release))
for (const rollback of [false,true]) await run(E.gen(function* () {
  const map = yield* L.makeMemoMap
  const a = yield* S.make()
  const b = yield* S.make()
  const entered = yield* D.make()
  const go = yield* D.make()
  let released = 0
  const dispose = id => E.gen(function* () {
    if (id === 1) {
      yield* D.succeed(entered, undefined)
      yield* D.await(go)
    }
    released += id
  })
  const raw = service(Raw,3,dispose)
  const one = L.provide(service(One,1,dispose),raw)
  if (!rollback) yield* L.buildWithMemoMap(one,map,a)
  yield* L.buildWithMemoMap(L.provide(service(Two,2,dispose),raw),map,b)
  const closing = yield* E.forkChild(rollback ? E.gen(function* () {
    const exit = yield* E.exit(L.buildWithMemoMap(L.tap(one, () => E.fail(7)),map,a))
    assert.equal(exit.cause.reasons[0].error,7)
    yield* S.close(a,exit)
  }) : S.close(a,Exit.void))
  yield* D.await(entered)
  yield* S.close(b,Exit.void)
  assert.equal(released,2)
  yield* D.succeed(go,undefined)
  yield* F.join(closing)
  assert.equal(released,6)
}))
env.DERP_LAYER_RELEASE = await run(E.gen(function* () {
  const root = yield* S.make()
  const gates = [yield* D.make(),yield* D.make()]
  let released = 0
  const release = (id, exit) => E.gen(function* () {
    assert.equal(exit.cause.reasons[0].error,7)
    if (id === 3) assert.equal(released,3)
    else {
      yield* D.succeed(gates[id-1],undefined)
      yield* D.await(gates[2-id])
    }
    released += id
    return yield* E.die(id)
  })
  const raw = service(Raw,3,release)
  const one = L.provide(service(One,1,release),raw)
  const two = L.provide(service(Two,2,release),raw)
  yield* L.buildWithScope(L.merge(one,two),root)
  const failed = yield* E.exit(S.close(root,Exit.fail(7)))
  assert.equal(released,6)
  return failed.cause.reasons.map(r => r.defect).join('')
}))
console.log('Concurrent layers and deferred shared release',env.DERP_LAYER_RELEASE)
assert.equal(env.DERP_LAYER_RELEASE,'213')
let provided = ''
for (const mode of [0,1,2,3]) {
  const observations = []
  const release = (id, exit) => E.gen(function* () {
    observations.push(Exit.isSuccess(exit) ? exit.value : exit.cause.reasons[0].error ?? 'I')
    return yield* E.die(id)
  })
  const raw = service(Raw,3,release)
  const pair = L.merge(L.provide(service(One,1,release),raw),L.provide(service(Two,2,release),raw))
  const body = E.gen(function* () {
    const total = (yield* One) + (yield* Two)
    if (mode === 1) return yield* E.fail(7)
    if (mode === 2) return yield* E.interrupt
    if (mode === 3) {
      const current = yield* E.fiber
      yield* E.sync(() => current.interruptUnsafe(41))
    }
    return total
  })
  const exit = await E.runPromiseExit(E.provide(body,pair))
  assert.deepEqual(observations,Array(3).fill(mode === 0 ? 3 : mode === 1 ? 7 : 'I'))
  provided += exit.cause.reasons.map(r => r._tag === 'Interrupt' ? 'I' : r.defect).join('') + '/'
}
assert.equal(provided,'213/7213/I213/I213/')
const path = 'tests/pass/layer_release.derp'
const native = spawnSync(process.env.DERP || 'bin/derp',process.argv.includes('--miri') ?
  ['miri','--test',path] : ['test',path,'--sanitize'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status,0)
assert.equal(native.stdout.split('\n').find(line => /^[0-9I/]+$/.test(line)),provided)
for (const name of ['layer_masked_release','layer_shared_release','layer_release_waves','layer_shared_rollback']) {
  assert.match(native.stdout + native.stderr,new RegExp('^PASS '+name+'$','m'))
}
