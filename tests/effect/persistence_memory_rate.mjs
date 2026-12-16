import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Duration } = await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))
const { RateLimiter } = await import(req.resolve('effect/persistence'))
const scenario = Effect.gen(function* () {
  const memory = yield* RateLimiter.makeMemoryStore
  const limiter = yield* RateLimiter.make.pipe(Effect.provideService(RateLimiter.RateLimiterStore, memory.store))
  const key = 'shared'
  const trace = []
  const ms = time => Math.ceil(Duration.toMillis(time))
  function* charge(algorithm, tokens, onExceeded = 'fail') {
    const status = yield* Effect.result(limiter.consume({ key, tokens, onExceeded, algorithm, limit: 3, window: 10 }))
    if (status._tag === 'Success') {
      const row = status.success
      trace.push([row.remaining,ms(row.delay),ms(row.resetAfter)].join('/'))
    } else trace.push('!' + ms(status.failure.reason.retryAfter))
  }
  function* probe(tokens) {
    const row = yield* limiter.adaptiveConsume({ key, tokens, fallbackWindow: Duration.millis(10), fallbackLimit: 3 })
    trace.push([row.phase,row.epoch,ms(row.delay)].join('/'))
    return retryAfter => limiter.adaptiveFeedback({ key, tokens, epoch: row.epoch, status: 429, retryAfter: Duration.millis(retryAfter) })
  }
  yield* charge('fixed-window', 3)
  yield* charge('token-bucket', 3)
  yield* (yield* probe(1))(10)
  trace.push(memory.size)
  yield* TestClock.adjust(3)
  yield* charge('fixed-window', 1)
  yield* charge('token-bucket', 1)
  yield* charge('token-bucket', 2, 'delay')
  yield* probe(1)
  yield* TestClock.adjust(7)
  const stale = yield* probe(2)
  yield* (yield* probe(1))(10)
  yield* stale(20)
  yield* probe(1)
  yield* TestClock.adjust(59990)
  trace.push(memory.size)
  yield* TestClock.adjust(60000)
  trace.push(memory.size)
  assert.equal(memory.size, 0)
  return trace.join(',')
})
const trace = await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.timeout(5000)))
console.log('Effect memory budget', trace)
const args = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','memory_rate'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_MEMORY_RATE: trace }
})
assert.match(output,/^PASS memory_rate$/m)
process.stdout.write(output)
