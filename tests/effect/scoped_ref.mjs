import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Exit, ScopedRef } = await import(req.resolve('effect'))
const expected = []
let log = ''
const acquire = n => E.gen(function* () {
  yield* E.addFinalizer(status => E.gen(function* () {
    log += n + (Exit.isSuccess(status) ? '+' : '-')
    if (n === 3 || n === 4 || n === 7) yield* E.die(n)
  }))
  if (n === 2 || n === 7) yield* E.fail(n)
  return n
})
const final = await E.runPromiseExit(E.scoped(E.gen(function* () {
  let calls = 0
  const ref = yield* ScopedRef.make(() => { calls++; return 0 })
  assert.equal(ScopedRef.getUnsafe(ref), 0)
  assert.equal(calls, 1)
  for (let n = 1; n <= 5; n++) {
    const changed = yield* E.exit(ScopedRef.set(ref, acquire(n)))
    if (n === 4) assert.deepEqual(changed.cause.reasons.map(r => r.defect), [4])
    else if (n === 2) assert.deepEqual(changed, Exit.fail(2))
    else assert(Exit.isSuccess(changed))
    const value = yield* ScopedRef.get(ref)
    assert.equal(value, ScopedRef.getUnsafe(ref))
    log += '/' + value
  }
  return yield* E.fail(6)
})))
assert.deepEqual(final, Exit.fail(6))
expected.push(log)
log = ''
assert.deepEqual(await E.runPromiseExit(E.scoped(ScopedRef.fromAcquire(acquire(2)))), Exit.fail(2))
assert.deepEqual(await E.runPromiseExit(E.scoped(ScopedRef.fromAcquire(acquire(7)))), Exit.die(7))
expected.push(log)
console.log('ScopedRef replacements and finalizers', expected)
const path = 'tests/pass/scoped_ref.derp'
const args = process.argv.includes('--miri') ? ['miri','--test',path] : ['test',path,'--sanitize']
const out = execFileSync(process.env.DERP ?? 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
assert.deepEqual(out.split('\n').filter(line => /^[0-9+/-]+$/.test(line)), expected)
assert.match(out, /^PASS scoped_ref_replacement$/m)
assert.match(out, /^PASS scoped_ref_initial_failure$/m)
process.stdout.write(out)
