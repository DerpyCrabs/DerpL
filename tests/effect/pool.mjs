import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Pool: P, Exit, Fiber } = await import(req.resolve('effect'))
const trace = []
let created = 0
const closed = []
await E.runPromise(E.scoped(E.gen(function* () {
  let failing = true
  const p = yield* P.makeWithTTL({
    min: 0, max: 1, concurrency: 2, timeToLive: '1 hour',
    acquire: E.suspend(() => {
      if (failing) {
        failing = false
        return E.fail(19)
      }
      return E.acquireRelease(E.sync(() => ++created), n => E.sync(() => closed.push(n)))
    })
  })
  assert.ok(P.isPool(p))
  assert.equal(yield* E.flip(P.use(p, () => E.die('unexpected success'))), 19)
  trace.push((yield* P.stats(p)).acquiring)
  yield* E.scoped(E.gen(function* () {
    const a = yield* P.get(p)
    trace.push(a)
    yield* P.reserve(p, a)
    const borrower = yield* E.forkChild(P.use(p, E.succeed))
    while ((yield* P.stats(p)).pending === 0) yield* E.yieldNow
    trace.push((yield* P.stats(p)).used)
    yield* Fiber.interrupt(borrower)
    assert.equal((yield* P.stats(p)).pending, 0)
  }))
  yield* P.use(p, a => E.gen(function* () {
    yield* P.use(p, b => E.gen(function* () {
      assert.equal(a, b)
      trace.push(b, (yield* P.stats(p)).used)
      yield* P.invalidate(p, b)
      yield* P.invalidate(p, a)
      trace.push(closed.length)
      trace.push(yield* P.use(p, E.succeed))
      trace.push((yield* P.stats(p)).used)
    }))
    trace.push(closed.length, a)
  }))
  trace.push(closed.length)
  assert.ok(Exit.isFailure(yield* E.exit(P.use(p, () => E.fail(3)))))
  trace.push((yield* P.stats(p)).idle)
  trace.push(yield* P.use(p, E.succeed))
})).pipe(E.timeout('5 seconds')))
trace.push(closed.length)
assert.deepEqual(closed, [1, 2])
console.log('Pool acquire, reserve, retire, retry and dispose', trace.join('/'))
const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri') ? ['miri','--test','tests/pass/resource_pool.derp'] : ['test', 'tests/pass/resource_pool.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_POOL_TRACE: trace.join('/') }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
assert.match(result.stdout + result.stderr, /^PASS pool_reference$/m)
