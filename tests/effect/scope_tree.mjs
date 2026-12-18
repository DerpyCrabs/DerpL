import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect:E, Scope:S, Exit, Queue:Q, Cause } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const env = { ...process.env }
const tag = exit => Exit.isSuccess(exit) ? '+' + exit.value : '-' + exit.cause.reasons[0].error
env.DERP_SCOPE_DETACH = await run(E.gen(function* () {
  const log = []
  const mark = label => E.gen(function* () {
    const current = yield* S.Scope
    yield* S.addFinalizerExit(current, exit => E.sync(() => log.push(label + tag(exit))))
  })
  const root = S.makeUnsafe()
  const child = S.forkUnsafe(root)
  assert.equal(child.parent, root)
  assert.equal(child.strategy, 'sequential')
  assert.equal(root.state._tag, 'Open')
  yield* S.provide(mark('a'), child)
  yield* S.provide(mark('b'), child)
  const failure = Exit.fail(7)
  const ok = Exit.succeed(4)
  const work = S.closeUnsafe(child, failure)
  assert(work)
  assert.equal(child.state.exit, failure)
  assert.equal(root.state._tag, 'Empty')
  yield* S.close(child, ok)
  const grandchild = S.forkUnsafe(child, 'parallel')
  yield* S.provide(mark('c'), grandchild)
  yield* S.provide(E.gen(function* () {
    yield* mark('d')
    const second = yield* S.fork(root)
    yield* S.provide(mark('e'), second)
    yield* mark('f')
  }), root)
  yield* S.close(root, ok)
  yield* work
  return log.join('')
}))
env.DERP_SCOPE_PARALLEL = await run(E.gen(function* () {
  const parent = yield* S.make('parallel')
  const left = yield* Q.bounded(1)
  const right = yield* Q.bounded(1)
  const handshake = (signal, wait, id) => E.gen(function* () {
    yield* Q.offer(signal, id)
    assert.equal(yield* Q.take(wait), 3-id)
    yield* E.die(id)
  })
  yield* S.addFinalizer(parent, handshake(left,right,1))
  yield* S.addFinalizer(parent, handshake(right,left,2))
  const exit = yield* E.exit(S.close(parent,Exit.succeed(9)))
  return exit.cause.reasons.map(r => r.defect).join('')
}))
const defects = exit => exit.cause.reasons.map(r => r.defect).join('')
env.DERP_SCOPE_BRANCHES = await run(E.gen(function* () {
  const parent = yield* S.make('parallel')
  const child = yield* S.fork(parent)
  const left = yield* Q.bounded(1)
  const right = yield* Q.bounded(1)
  const handshake = (signal, wait, id) => E.gen(function* () {
    yield* Q.offer(signal, id)
    assert.equal(yield* Q.take(wait), 3-id)
    yield* E.die(id)
  })
  yield* S.addFinalizer(child,handshake(left,right,1))
  yield* S.addFinalizer(child,E.die(3))
  yield* S.addFinalizer(parent,handshake(right,left,2))
  return defects(yield* E.exit(S.close(parent,Exit.succeed(9))))
}))
env.DERP_SCOPE_OWNED = await run(E.gen(function* () {
  const parent = yield* S.make()
  const child = yield* S.fork(parent)
  const token = yield* S.use(E.succeed({ id: 8 }),child)
  const compound = id => exit => E.failCause(Cause.fromReasons([
    Cause.makeDieReason(id),Cause.makeDieReason(exit.value.id)
  ]))
  yield* S.addFinalizerExit(parent,compound(1))
  yield* S.addFinalizerExit(parent,compound(2))
  const closed = yield* E.exit(S.use(E.succeed({ id: 7 }),parent))
  const late = yield* E.exit(S.addFinalizerExit(child,compound(3)))
  return token.id + defects(closed) + defects(late)
}))
const used = await E.runPromiseExit(E.gen(function* () {
  const root = yield* S.make()
  const child = yield* S.fork(root,'parallel')
  return yield* S.use(E.gen(function* () {
    yield* S.addFinalizer(yield* S.Scope, E.die(1))
    yield* S.addFinalizer(child, E.die(2))
    yield* S.addFinalizer(child, E.die(3))
    return yield* E.fail(7)
  }), root)
}))
env.DERP_SCOPE_ORDER = used.cause.reasons.map(r => r.defect).join('')
assert.equal(env.DERP_SCOPE_DETACH,'c-7f+4e+4d+4b-7a-7')
assert.equal(env.DERP_SCOPE_PARALLEL,'21')
assert.equal(env.DERP_SCOPE_ORDER,'7132')
console.log('Scope receipts, concurrent finalizers and use',env.DERP_SCOPE_DETACH,env.DERP_SCOPE_PARALLEL,env.DERP_SCOPE_ORDER,env.DERP_SCOPE_BRANCHES,env.DERP_SCOPE_OWNED)
const native = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/scope_tree.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['tree_order','tree_detached','tree_parallel','tree_exit_to_queue','tree_late_release','tree_independent_branches','tree_owned_exit']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
