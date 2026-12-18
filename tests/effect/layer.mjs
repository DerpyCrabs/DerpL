import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Scope, Layer, Context, Option } = await import(req.resolve('effect'))
const trace = []
const created = []
const released = id => exit => Effect.sync(() => {
  const reason = Exit.isSuccess(exit) ? '+' : Exit.hasInterrupts(exit) ? '!' : '-'
  if (reason === '-') assert.equal(Option.getOrThrow(Exit.findErrorOption(exit)), 9)
  trace.push(reason + id)
})
const layers = new Map()
for (const key of [1, 2, 3, 8, 9]) {
  const service = Context.Service('layer-' + key)
  layers.set(key, Layer.fromBuildMemo((memo, scope) => Effect.gen(function* () {
    const dependency = key === 9 ? 8 : key === 2 || key === 3 ? 1 : undefined
    if (dependency) yield* Layer.buildWithMemoMap(layers.get(dependency), memo, scope)
    if (key === 9) return yield* Effect.fail(9)
    const id = created.push(key)
    yield* Scope.addFinalizerExit(scope, released(id))
    return Context.make(service, id)
  })))
}
await Effect.runPromise(Effect.gen(function* () {
  const memo = yield* Layer.makeMemoMap
  const root = yield* Scope.make()
  const a = yield* Scope.fork(root)
  const b = yield* Scope.fork(root)
  const build = (key, scope, map = memo) => Layer.buildWithMemoMap(layers.get(key), map, scope)
  yield* build(2, a)
  yield* build(3, a)
  yield* build(2, b)
  yield* Scope.close(a, Exit.succeed(undefined))
  yield* Scope.close(a, Exit.fail(9))
  yield* Scope.addFinalizerExit(a, released(6))
  const closed = yield* Scope.fork(a)
  yield* Scope.addFinalizerExit(closed, released(7))
  const child = yield* Scope.fork(root)
  const local = yield* Layer.forkMemoMap(memo, { fresh: [layers.get(2)] })
  yield* build(2, child, local)
  yield* build(2, child, local)
  yield* Scope.close(child, Exit.interrupt())
  const failed = yield* Effect.exit(build(9, b))
  assert.equal(Option.getOrThrow(Exit.findErrorOption(failed)), 9)
  assert.deepEqual(trace, ['+3', '+6', '+7', '!4', '-5'])
  yield* Scope.close(root, Exit.fail(9))
}))
assert.deepEqual(created, [1, 2, 3, 2, 8])
assert.equal(trace.join(''), '+3+6+7!4-5-2-1')
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('tests/pass/layer.derp'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_LAYER: trace.join('') }, encoding: 'utf8'
})
assert.match(output, /^PASS effect_layer$/m)
console.log('Layer creation and releases', created, trace.join(''))
