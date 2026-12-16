import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Pool: P } = await import(req.resolve('effect'))
const trace = []
let created = 0, closed = 0, acquired = 0, reclaimed = 0, stopped = false, started = false
await E.runPromise(E.scoped(E.gen(function* () {
  const pool = yield* P.makeWithStrategy({
    min: 2, max: 2, concurrency: 2,
    acquire: E.acquireRelease(E.sync(() => ++created), () => E.sync(() => ++closed)),
    strategy: {
      run: () => E.gen(function* () {
        started = true
        yield* E.never
      }).pipe(E.ensuring(E.sync(() => { stopped = true }))),
      onAcquire: item => E.sync(() => {
        assert.equal(item.exit._tag, 'Success')
        acquired++
      }),
      reclaim: () => E.sync(() => { reclaimed++ })
    }
  })
  while (!started || acquired !== 2) yield* E.yieldNow
  const state = pool.state
  assert.equal(state.availableHead.availableNext, state.availableTail)
  assert.equal(state.availableTail.availablePrevious, state.availableHead)
  trace.push(acquired)
  yield* E.scoped(E.gen(function* () {
    const a = yield* P.get(pool)
    trace.push(a)
    yield* P.reserve(pool,a)
    assert.equal(state.availableHead, state.availableTail)
    trace.push(state.usage)
    yield* P.use(pool, b => E.sync(() => trace.push(state.usage, b)))
  }))
  assert.equal(state.usage, 0)
  trace.push((yield* P.stats(pool)).idle)
})).pipe(E.timeout('5 seconds')))
assert.ok(stopped && reclaimed === 2 && closed === 2)
console.log('Pool strategy, ordered reservation, usage, idle and shutdown', trace.join('/'))
const result = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/pool_strategy.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_POOL_STRATEGY: trace.join('/') }
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
for (const name of ['pool_strategy_scope','pool_background_refill','pool_oldest_idle']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
