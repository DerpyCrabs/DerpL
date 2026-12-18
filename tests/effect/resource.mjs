import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Deferred, Effect, Exit, Option, Resource, Schedule } = await import(req.resolve('effect'))
const freed = []
const trace = []
let calls = 0
const acquire = Effect.gen(function* () {
  const id = ++calls
  if (id === 1 || id === 4) return yield* Effect.fail(id)
  return yield* Effect.acquireRelease(Effect.succeed(id), n => Effect.sync(() => freed.push(n)))
})
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const r = yield* Resource.manual(acquire)
  for (let i = 1; i <= 5; i++) {
    if (i !== 1) {
      const refreshed = yield* Effect.exit(Resource.refresh(r))
      assert.equal(Exit.isSuccess(refreshed), i !== 4)
    }
    const result = yield* Effect.exit(Resource.get(r))
    trace.push(Exit.isSuccess(result) ? result.value : -Option.getOrThrow(Exit.findErrorOption(result)))
  }
})))
assert.deepEqual(freed, [2, 3, 5])
assert.deepEqual(trace, [-1, 2, 3, 3, 5])
let n = 0
const released = []
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const gate = yield* Deferred.make()
  const ref = yield* Resource.auto(Effect.gen(function* () {
    const id = n++
    if (id === 0 || id === 2) return yield* Effect.fail(1)
    if (id === 4) {
      yield* Deferred.succeed(gate, 1)
      return yield* Effect.interruptible(Effect.never)
    }
    return yield* Effect.acquireRelease(Effect.succeed(id), v => Effect.sync(() => released.push(v)))
  }), Schedule.spaced('1 millis'))
  yield* Deferred.await(gate)
  assert.deepEqual(released, [1])
  trace.push(yield* Resource.get(ref))
})).pipe(Effect.timeout(3000)))
assert.deepEqual(released, [1, 3])
assert.equal(n, 5)
const path = 'tests/pass/resource.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_EFFECT_RESOURCE: trace.slice(0, 5).join('') + ':' + freed.join(''), DERP_EFFECT_LIVE: String(trace[5]) },
  encoding: 'utf8'
})
assert.match(output, /^PASS manual_refresh$/m)
assert.match(output, /^PASS scheduled$/m)
console.log('Resource reads and releases', trace, freed, released)
