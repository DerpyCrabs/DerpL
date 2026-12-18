import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, Deferred, Cause, Exit } = await import(req.resolve('effect'))
const join = fiber => E.runPromise(E.timeout(Fiber.await(fiber), '5 seconds'))
let trace = ''
for (const concurrency of [2, 'unbounded']) {
  for (const mode of ['open', 'masked', 'child', 'parent']) {
    const gate = Deferred.makeUnsafe()
    let entered, completed = 0, observed
    const worker = E.gen(function* () {
      const current = yield* E.fiber
      entered = current.interruptible ? 'O' : 'M'
      yield* Deferred.await(gate)
      completed++
      if (mode === 'child') yield* E.interruptible(E.sync(() => { completed++ }))
      return 8
    })
    const group = E.all([
      E.onExit(worker, exit => E.sync(() => { observed = exit })),
      E.fail(7)
    ], { concurrency })
    const run = mode === 'open' ? group : E.uninterruptibleMask(restore => mode === 'parent' ? restore(group) : group)
    const fiber = E.runFork(run)
    assert.ok(entered)
    E.runSync(Deferred.succeed(gate, undefined))
    const result = await join(fiber)
    assert.equal(result.cause.reasons.length, 1)
    assert.equal(result.cause.reasons[0].error, 7)
    if (Exit.isFailure(observed)) {
      assert.ok(Cause.hasInterrupts(observed.cause))
      assert.deepEqual([...Cause.interruptors(observed.cause)], [fiber.id])
    }
    trace += entered + completed + (Exit.isSuccess(observed) ? 'S' : 'I')
  }
}

const release = Deferred.makeUnsafe()
let pending = ''
const parent = E.runFork(E.uninterruptible(E.gen(function* () {
  yield* Deferred.await(release)
  const values = yield* E.all([1, 2, 3, 4].map(n => E.withFiber(f => {
    assert.equal(f.interruptible, false)
    return E.succeed(n)
  })), { concurrency: 2, mode: 'result' })
  pending += values.map(item => item.success).join('')
})))
parent.interruptUnsafe(31)
E.runSync(Deferred.succeed(release, undefined))
assert.ok(Cause.hasInterrupts((await join(parent)).cause))
pending += 'I'
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_inheritance.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 30000
})
for (const row of [trace, pending]) assert.ok(output.split('\n').includes(row), output)
assert.match(output, /2 passed, 0 failed/)
console.log('PASS inherited traversal masks and sibling interruption', trace, pending)
