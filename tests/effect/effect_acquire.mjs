import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Scope, Cause } = await import(req.resolve('effect'))
let trace = ''
for (let mode = 0; mode < 11; mode++) {
  const cancel = Effect.gen(function* () {
    const fiber = yield* Effect.fiber
    yield* Effect.sync(() => fiber.interruptUnsafe(41))
    yield* Effect.sync(() => { trace += 'r' })
  })
  const get = n => Effect.acquireRelease(
    Effect.gen(function* () {
      trace += n
      if (n === 2) {
        if ([1,2,3,7].includes(mode)) yield* cancel
        if (mode === 4 || mode === 7) return yield* Effect.fail(8)
      }
      return n
    }),
    (value, exit) => Effect.gen(function* () {
      trace += '-' + value + (Exit.isSuccess(exit) ? 'S' : exit.cause.reasons.map(r => r._tag[0]).join(''))
      if (value === 2 && (mode === 5 || mode === 6 || mode === 10)) yield* cancel
      if (mode === 10) return yield* Effect.die(8)
      if ([6,8,9].includes(mode)) return yield* Effect.die(value)
    }),
    { interruptible: mode === 2 || mode === 3 }
  )
  const scoped = Effect.scoped(Effect.gen(function* () {
    assert.equal(yield* get(1), 1)
    assert.equal(yield* get(2), 2)
    trace += 'b'
    if (mode === 8) return yield* Effect.fail(5)
    return 7
  }))
  const exit = Effect.runSyncExit(mode === 3 ? Effect.uninterruptible(scoped) : scoped)
  trace += ':' + (Exit.isSuccess(exit) ? 'S' : exit.cause.reasons.map(r =>
    r._tag[0] + (r.error ?? r.defect ?? '')).join('')) + '/'
}
const late = []
Effect.runSync(Effect.gen(function* () {
  const scope = yield* Scope.make()
  yield* Scope.close(scope, Exit.fail(7))
  const register = n => Effect.acquireRelease(Effect.succeed(n), (value, exit) => Effect.gen(function* () {
    late.push([value, exit.cause.reasons[0].error])
    if (value === 5) return yield* Effect.die(5)
  })).pipe(Effect.provideService(Scope.Scope,scope))
  assert.equal(yield* register(4), 4)
  const failed = yield* Effect.exit(register(5))
  assert.equal(failed.cause.reasons[0].defect, 5)
}))
assert.deepEqual(late, [[4,7],[5,7]])
const record = exit => Exit.isSuccess(exit) ? 'S' : exit.cause.reasons.map(r =>
  r._tag[0] + (r.error ?? r.defect ?? '')).join('')
let nested = ''
const release = (id, fail) => exit => Effect.gen(function* () {
  nested += '-' + id + record(exit)[0]
  if (fail) yield* Effect.die(id)
})
const acquire = (id, fail) => Effect.acquireRelease(
  Effect.sync(() => { nested += id; return id }),
  (id, exit) => release(id, fail)(exit)
)
const result = Effect.runSyncExit(Effect.scoped(Effect.gen(function* () {
  const parent = yield* Effect.scope
  yield* acquire(1, false)
  const inner = yield* Effect.exit(Effect.scoped(Effect.gen(function* () {
    assert.notEqual(yield* Effect.scope, parent)
    yield* Effect.addFinalizer(release(3, true))
    yield* acquire(4, true)
    return yield* Effect.fail(7)
  })))
  nested += record(inner)
  assert.equal(yield* Effect.scope, parent)
  yield* Effect.scopedWith(explicit => Effect.gen(function* () {
    assert.equal(yield* Effect.scope, parent)
    assert.notEqual(explicit, parent)
    yield* Scope.addFinalizerExit(explicit, release(5, false))
    yield* Effect.addFinalizer(release(6, false))
    return 2
  }))
  return yield* Effect.fail(8)
})))
nested += 'nested=' + record(result)

let masks = 'mask='
const stop = Effect.gen(function* () {
  const fiber = yield* Effect.fiber
  yield* Effect.sync(() => fiber.interruptUnsafe(41))
})
const mixed = Effect.andThen(stop, Effect.failCause(Cause.fromReasons([
  Cause.makeFailReason(4), Cause.makeDieReason(7), Cause.makeDieReason(7)
])))
for (let mode = 0; mode < 12; mode++) {
  const pre = [0,11].includes(mode) ? Effect.succeed(2) : [5,7].includes(mode) ? stop
    : mode === 9 ? Effect.uninterruptible(mixed) : Effect.fail(3)
  const step = mode === 8 ? mixed : Effect.onExitPrimitive(pre, exit => {
    masks += record(exit)[0]
    if (mode === 0) return undefined
    if (mode >= 10) return Effect.uninterruptible(mixed)
    if (mode === 6) return Effect.interrupt
    return Effect.gen(function* () {
      if (![1,7].includes(mode)) {
        yield* stop
        masks += 'r'
      }
      return yield* Effect.die(9)
    })
  }, mode >= 3 && mode !== 7)
  const outcome = Effect.runSyncExit([4,8].includes(mode) ? Effect.uninterruptible(step) : step)
  masks += record(outcome) + '|'
}
const compound = typed => Effect.failCause(Cause.fromReasons([
  Cause.makeFailReason(4), ...(typed
    ? [Cause.makeFailReason(7), Cause.makeFailReason(7)]
    : [Cause.makeDieReason(7), Cause.makeDieReason(7)])
]))
let bracket = 'bracket='
for (let mode = 0; mode < 8; mode++) {
  const operation = Effect.acquireUseRelease(
    Effect.gen(function* () {
      if ([0, 5].includes(mode)) yield* stop
      if ([0, 6].includes(mode)) return yield* compound(mode === 6)
      return 'owner'
    }),
    owner => Effect.suspend(() => {
      assert.equal(owner, 'owner')
      assert.notEqual(mode, 5)
      if (mode === 1) return Effect.fail(3)
      if (mode === 2) return Effect.succeed('value')
      return mode === 4 ? Effect.uninterruptible(Effect.andThen(stop, compound(false))) : compound(false)
    }),
    (owner, exit) => Effect.gen(function* () {
      assert.equal(owner, 'owner')
      bracket += record(exit) + ':'
      if (mode <= 3) yield* stop
      if (mode !== 3 && mode !== 4) return yield* compound(mode === 1)
    })
  )
  const completed = Effect.runSyncExit(operation)
  bracket += record(completed) + '|'
}

let resources = 'resources='
for (let mode = 0; mode < 8; mode++) {
  const close = n => exit => Effect.gen(function* () {
    resources += n + record(exit)
    if (n === 2 && [4, 5, 6].includes(mode)) yield* stop
    if (mode >= 3) return yield* compound(mode === 4)
  })
  const operation = Effect.scoped(Effect.gen(function* () {
    yield* Effect.addFinalizer(close(1))
    const result = yield* Effect.acquireRelease(Effect.gen(function* () {
      if ([1, 2, 7].includes(mode)) yield* stop
      if (mode === 1) return yield* compound(false)
      return 'value'
    }), (_, exit) => close(2)(exit), { interruptible: mode === 7 })
    yield* Effect.acquireDisposable(Effect.succeed({ [Symbol.dispose]() { resources += 'd' } }))
    if (mode === 3 || mode === 4) return yield* compound(mode === 4)
    return result
  }))
  const completed = Effect.runSyncExit(operation)
  resources += ':' + record(completed) + '|'
}
const path = 'tests/pass/effect_acquire.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri','--test',path] : ['test',path,'--sanitize'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8'
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.equal(proc.stdout.split('\n').find(line => line.includes('/')), trace)
assert.match(proc.stdout, /^PASS effect_acquire_release$/m)
assert.match(proc.stdout, /^PASS effect_acquire_registration$/m)
assert.match(proc.stdout, /^PASS effect_scope_binding$/m)
assert.match(proc.stdout, /^PASS effect_mask_causes$/m)
assert.equal(proc.stdout.split('\n').find(line => line.includes('nested=')), nested)
assert.equal(proc.stdout.split('\n').find(line => line.startsWith('mask=')), masks)
assert.match(proc.stdout, /^PASS effect_compound_bracket$/m)
assert.match(proc.stdout, /^PASS effect_owned_scope$/m)
assert.equal(proc.stdout.split('\n').find(line => line.startsWith('bracket=')), bracket)
assert.equal(proc.stdout.split('\n').find(line => line.startsWith('resources=')), resources)
console.log('PASS acquired owners, late registration, masks and ordered causes',trace,nested,masks,bracket,resources)
