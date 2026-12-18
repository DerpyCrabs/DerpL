import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Clock, Duration } = await import(req.resolve('effect'))
const { CircuitBreaker } = await import(req.resolve('effect/persistence'))
let now = 0
const result = await Effect.runPromise(Effect.gen(function* () {
  const store = yield* CircuitBreaker.CircuitBreakerStore
  const policy = CircuitBreaker.consecutive(1)
  const ring = CircuitBreaker.rate({ size: 3, minimumCalls: 3, threshold: 0.6 })
  const record = (p, outcome, key = 'main') => store.record({
    generation: p.generation, key, outcome, tripPolicy: key === 'ring' ? ring : policy,
    openFor: Duration.millis(p.consecutiveOpenings === 0 ? 20 : 40)
  })
  let trace = ''
  const observe = (key = 'main') => Effect.map(store.state(key), state => {
    const n = state.consecutiveOpenings
    trace += (state._tag === 'Closed' ? 'C' : state._tag === 'Open'
      ? 'O' + Duration.toMillis(state.retryAfter) + '/' + n : (state.probing ? 'P' : 'H') + n) + ','
  })
  const slow = yield* store.admit('main')
  yield* record(yield* store.admit('main'),'Failure')
  for (now of [9,20,29,30]) yield* observe()
  const fresh = yield* store.admit('main')
  assert(!fresh.probe && fresh.consecutiveOpenings === 0)
  yield* record(slow,'Failure')
  yield* observe()
  yield* record(fresh,'Failure')
  now = 50
  const probe = yield* store.admit('main')
  assert.equal(probe.transition.to,'HalfOpen')
  now = 51
  const old = yield* store.admit('other')
  now = 500
  const sweep = yield* store.admit('sweep')
  assert.equal(yield* record(old,'Failure','other'),undefined)
  yield* record(sweep,'Success','sweep')
  assert(yield* Effect.isFailure(store.admit('main')))
  yield* observe()
  yield* record(probe,'Ignored')
  now = 509
  yield* observe()
  const replacement = yield* store.admit('main')
  assert(replacement.probe && !replacement.transition)
  yield* record(replacement,'Failure')
  yield* observe()
  now = 549
  yield* record(yield* store.admit('main'),'Ignored')
  now = 559
  yield* observe()
  now = 560
  for(const outcome of ['Success','Failure','Success','Failure']) {
    yield* record(yield* store.admit('ring'),outcome,'ring')
    yield* observe('ring')
  }
  return trace
}).pipe(Effect.provide(CircuitBreaker.layerStoreMemory({idleTimeToLive:10})),
  Effect.provideService(Clock.Clock,{currentTimeMillis: Effect.sync(() => now),currentTimeMillisUnsafe: () => now})))
export { result as memoryCircuitTrace }

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','libs/persistence','--filter','memory_circuit'],{
    encoding:'utf8', stdio:['ignore','pipe','inherit'], env:{...process.env,DERP_MEMORY_CIRCUIT:result}
  })
  assert.match(output,/2 passed, 0 failed/)
  process.stdout.write(output)
}
