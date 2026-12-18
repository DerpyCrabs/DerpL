import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Duration, Clock, Cause, Exit, Fiber, Schedule, Deferred } = await import(req.resolve('effect'))
const { CircuitBreaker: C, RateLimiter: L } = await import(req.resolve('effect/persistence'))
const ms = Duration.toMillis
let now = 0
const check = E.clockWith(clock => E.gen(function* () {
  const asleep = yield* Deferred.make()
  const timer = {
    currentTimeMillis: E.sync(() => now), currentTimeMillisUnsafe: () => now,
    sleep: d => ms(d) === 5000 ? E.andThen(Deferred.succeed(asleep, undefined), clock.sleep(d)) : clock.sleep(d)
  }
  return yield* E.gen(function* () {
    const b = yield* C.make({ tripPolicy: C.consecutive(1), openDuration: 20 })
    const key = 'retry'
    const state = name => E.map(b.state(name), s => s._tag === 'Closed' ? 'C' :
      (s._tag === 'Open' ? 'O' + ms(s.retryAfter) + '/' : s.probing ? 'P' : 'H') + s.consecutiveOpenings)
    yield* E.flip(b.execute(E.fail(1), { key }))
    now = 20
    let trace = (yield* state(key)) + ','
    let attempts = 0, releases = 0
    const probe = (delay, recover) => b.execute(E.ensuring(E.retry(E.gen(function* () {
      assert.equal((yield* Schedule.CurrentMetadata).attempt, attempts)
      if (++attempts === 3 && recover) return 42
      return yield* E.fail(7)
    }), { schedule: Schedule.spaced(delay), times: 2 }), E.sync(() => { releases++ })), { key })
    const waiting = yield* E.forkChild(probe(5000, false))
    yield* Deferred.await(asleep)
    now = 0
    assert.equal(yield* state(key), 'P1')
    const busy = yield* E.flip(b.execute(E.die('duplicate probe'), { key }))
    assert.equal(busy.reason._tag, 'CircuitHalfOpen')
    yield* Fiber.interrupt(waiting)
    const stopped = yield* Fiber.await(waiting)
    assert(Exit.isFailure(stopped) && Cause.hasInterruptsOnly(stopped.cause))
    assert.equal(releases, 1)
    trace += attempts + (yield* state(key)) + ','
    for (const recover of [false, true]) {
      if (recover) now = 20
      attempts = 0
      if (recover) assert.equal(yield* probe(0, true), 42)
      else assert.equal(yield* E.flip(probe(0, false)), 7)
      trace += attempts + (yield* state(key)) + ','
    }
    assert.equal(releases, 3)
    for (now of [39, 79]) {
      yield* E.flip(b.execute(E.fail(1), { key }))
      trace += (yield* state(key)) + ','
      if (now === 39) {
        now = 59
        yield* b.execute(E.void, { key })
      }
    }

    const memory = yield* L.makeMemoryStore
    const limiter = yield* L.make.pipe(E.provideService(L.RateLimiterStore, memory.store))
    let deadlines = ''
    for (const inside of [false, true]) {
      const key = inside ? 'inside' : 'outside'
      yield* E.flip(b.execute(E.fail(1), { key }))
      now += 20
      const request = { key, limit: 1, window: 60000, algorithm: 'token-bucket' }
      let held
      const delay = E.ensuring(L.sleep(limiter, { ...request, tokens: 2 }), E.map(state(key), s => { held = s }))
      const call = inside ? b.execute(E.timeout(delay, 30), { key }) : E.timeout(b.execute(delay, { key }), 30)
      assert.equal((yield* E.flip(call))._tag, 'TimeoutError')
      assert.equal(held, 'P1')
      const denied = yield* E.flip(limiter.consume(request))
      deadlines += (yield* state(key)) + '=' + ms(denied.reason.retryAfter) + ','
    }
    return [trace, deadlines]
  }).pipe(E.provide(C.layerStoreMemory()), E.provideService(Clock.Clock, timer))
}))
const [trace, deadlines] = await E.runPromise(check.pipe(E.scoped, E.timeout(8000)))
console.log('Effect 4.2.1', trace, deadlines)
for (const [file, name, expected, count] of [
  ['tests/pass/resilience_probe.derp', 'resilience_', trace, 2],
  ['libs/persistence', 'resilience_deadlines', deadlines, 1]
]) {
  const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test',file,'--filter',name],
    { encoding: 'utf8', stdio: ['ignore','pipe','inherit'] })
  assert(output.split('\n').includes(expected), output)
  assert(output.split('\n').includes(`${count} passed, 0 failed`), output)
  process.stdout.write(output)
}
