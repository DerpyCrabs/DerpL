import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Resource, Exit, Deferred, Schedule, ScopedRef, Fiber, SynchronizedRef } = await import(req.resolve('effect'))
const expected = []
const exercise = (automatic, custom = false) => E.scoped(E.gen(function* () {
  let n = 0
  const gate = yield* Deferred.make()
  const acquire = E.gen(function* () {
    const index = ++n
    for (const id of [10 * index, 10 * index + 1]) {
      yield* E.addFinalizer(status => E.gen(function* () {
        expected.push(id + (Exit.isSuccess(status) ? '+' : '-'))
        if (id === 21 || id === 41) yield* E.die(id)
      }))
    }
    if (index === 1 || index === 3) return yield* E.fail(index)
    if (automatic && index === 6) {
      yield* Deferred.succeed(gate, undefined)
      return yield* E.interruptible(E.never)
    }
    return index
  })
  const steps = []
  const base = Schedule.spaced('1 millis')
  const policy = custom ? Schedule.while(base, ({ attempt }) => E.gen(function* () {
    steps.push(attempt)
    if (attempt === 5) yield* Deferred.succeed(gate, undefined)
    return attempt < 5
  })) : base
  const r = yield* (automatic ? Resource.auto(acquire, policy) : Resource.manual(acquire))
  assert(Resource.isResource(r))
  if (automatic) {
    yield* Deferred.await(gate)
    if (custom) assert.deepEqual(steps, [1,2,3,4,5])
    assert.equal(yield* Resource.get(r), 5)
    return
  }
  assert.deepEqual(yield* ScopedRef.get(r.scopedRef), Exit.fail(1))
  assert.deepEqual(expected, [])
  yield* Resource.refresh(r)
  assert.deepEqual(expected, ['11+', '10+'])
  assert.deepEqual(yield* E.exit(Resource.refresh(r)), Exit.fail(3))
  assert.equal(yield* Resource.get(r), 2)
  assert.deepEqual(yield* E.exit(Resource.refresh(r)), Exit.die(41))
  assert.equal(yield* Resource.get(r), 2)
  yield* Resource.refresh(r)
  assert.equal(yield* Resource.get(r), 5)
  const backing = r.scopedRef.backing
  const [scope] = yield* SynchronizedRef.get(backing)
  yield* SynchronizedRef.update(backing, ([current]) => {
    assert.equal(current, scope)
    assert.deepEqual(ScopedRef.getUnsafe(r.scopedRef), Exit.succeed(5))
    return [current, Exit.succeed(50)]
  })
  assert.equal(yield* E.scoped(r.acquire), 6)
  assert.equal(yield* Resource.get(r), 50)
  return yield* E.fail(9)
}))
assert.deepEqual(await E.runPromiseExit(exercise(false)), Exit.fail(9))
await E.runPromise(exercise(true).pipe(E.timeout('5 seconds')))
await E.runPromise(exercise(true, true).pipe(E.timeout('5 seconds')))
const interruptedWriter = await E.runPromiseExit(E.scoped(E.gen(function* () {
  let n = 0
  const ref = yield* Resource.manual(E.gen(function* () {
    const index = ++n
    for (const id of [10 * index, 10 * index + 1]) {
      yield* E.addFinalizer(status => E.gen(function* () {
        expected.push(id + (Exit.isSuccess(status) ? '+' : '-'))
        if (id === 21) return yield* E.die(id)
      }))
    }
    if (index === 1) return yield* E.fail(1)
    return index
  }))
  yield* SynchronizedRef.updateEffect(ref.scopedRef.backing, current => E.gen(function* () {
    const child = yield* E.forkChild(Resource.refresh(ref))
    yield* E.yieldNow
    yield* Fiber.interrupt(child)
    const exit = yield* Fiber.await(child)
    assert(exit.cause.reasons.every(r => r._tag === 'Interrupt'))
    assert.equal(n,1)
    return current
  }))
  assert.deepEqual(yield* E.exit(Resource.get(ref)),Exit.fail(1))
  yield* Resource.refresh(ref)
  assert.equal(yield* Resource.get(ref),2)
  return yield* E.fail(7)
})).pipe(E.timeout('5 seconds')))
assert.deepEqual(interruptedWriter.cause.reasons.map(r => r.defect),[7,21])
const path = 'tests/pass/scoped_resource.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
const out = execFileSync(process.env.DERP ?? 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
assert.match(out, /^PASS scoped_resource_manual$/m)
assert.match(out, /^PASS scoped_resource_auto$/m)
assert.match(out, /^PASS scoped_resource_policy$/m)
assert.match(out, /^PASS scoped_resource_cancel_writer$/m)
assert.deepEqual(out.split('\n').filter(line => /^\d+[+-]$/.test(line)), expected)
console.log('PASS scoped manual and scheduled resource,', expected.length, 'finalizers')
