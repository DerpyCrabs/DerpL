import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, FiberSet: S, Cause, Exit, Deferred, Metric, Queue, Scheduler, References, Context } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
let trace = ''
for (let test = 0; test < 3; test++) {
  let released = 0
  let interrupted = 0
  const enter = (index, effect) => E.suspend(() => {
    trace += index
    return effect.pipe(
      E.onInterrupt(() => E.sync(() => { interrupted |= 1 << index })),
      E.ensuring(E.sync(() => {
        assert.equal(released & (1 << index), 0)
        released |= 1 << index
      }))
    )
  })
  const values = [
    enter(0, E.never),
    enter(1, E.fail(7)),
    enter(2, test === 2 ? E.andThen(E.yieldNow, E.sync(() => { trace += 'r'; return 8 })) : E.succeed(8)),
    enter(3, E.never)
  ]
  const race = test === 0 ? E.raceAllFirst : E.raceAll
  const result = await run(E.exit(race(values, {
    onWinner({ index, fiber, parentFiber }) {
      assert.notEqual(fiber.id, parentFiber.id)
      assert.ok(fiber.pollUnsafe())
      trace += 'w' + index
    }
  })))
  if (test === 0) assert.equal(Cause.squash(result.cause), 7)
  else assert.equal(result.value, 8)
  assert.equal(released, [3, 7, 15][test])
  assert.equal(interrupted, test === 2 ? 9 : 1)
}
assert.equal(trace, '01w1012w20123rw2')
const failed = await run(E.exit(E.raceAll([
  E.andThen(E.yieldNow, E.fail(4)),
  E.ensuring(E.succeed(2), E.die(2)),
  E.fail(4)
])))
assert.deepEqual(failed.cause.reasons.map(reason => [reason._tag, reason.defect]), [['Die', 2], ['Die', 4], ['Die', 4]])
let drained = false
await run(E.gen(function* () {
  const child = yield* E.forkChild(E.onInterrupt(E.never, () => E.sync(() => { drained = true })), { startImmediately: true })
  const scope = yield* E.exit(E.scoped(E.gen(function* () {
    const group = yield* S.make()
    yield* S.add(group, child)
    yield* S.add(group, child)
    assert.equal(yield* S.size(group), 1)
    yield* S.run(group, E.fail(7))
    assert.equal(yield* E.flip(S.join(group)), 7)
    assert.equal(child.pollUnsafe(), undefined)
    return yield* E.interrupt
  })))
  assert.ok(Exit.isFailure(scope) && Cause.hasInterrupts(scope.cause))
  assert.ok(drained && Cause.hasInterrupts((yield* Fiber.await(child)).cause))
}))
for (const race of [E.raceFirst, E.race]) {
  await run(E.gen(function* () {
    const ready = Deferred.makeUnsafe()
    let continued = false, loser
    const competing = Deferred.succeed(ready, 42).pipe(
      E.andThen(E.sync(() => { continued = true; return 41 })),
      E.onExit(exit => E.sync(() => { loser = exit }))
    )
    assert.equal(yield* race(Deferred.await(ready), competing), 42)
    assert.equal(continued, false)
    assert.ok(Exit.isFailure(loser) && Cause.hasInterruptsOnly(loser.cause))

    const signal = Deferred.makeUnsafe()
    let starts = 0, ends = 0
    const observed = race(Deferred.await(signal), E.sync(() => assert.fail('evaluated during construction')))
    const result = yield* E.provideService(observed, Metric.FiberRuntimeMetrics, {
      recordFiberStart() { if (++starts === 2) Deferred.doneUnsafe(signal, E.succeed(42)) },
      recordFiberEnd() { ends++ }
    })
    assert.deepEqual([result, starts, ends], [42, 2, 2])

    loser = undefined
    const tasks = []
    let parent, paused = false
    const scheduler = {
      executionMode: 'async',
      makeDispatcher: () => ({ scheduleTask: task => tasks.push(task), flush() {} }),
      shouldYield(fiber) {
        if (!paused || fiber !== parent) return false
        paused = false
        return true
      }
    }
    const winner = Deferred.makeUnsafe()
    const frame = { name: 'race', stack: () => undefined }
    const [queue, fiber] = yield* E.provideService(E.gen(function* () {
      const q = yield* Queue.unbounded()
      const child = yield* E.withFiber(current => {
        parent = current
        return race(E.onExit(Queue.take(q), exit => E.sync(() => { loser = exit })), Deferred.await(winner))
      }).pipe(E.provideService(References.CurrentStackFrame, frame), E.forkChild({ startImmediately: true }))
      return [q, child]
    }), Scheduler.Scheduler, scheduler)
    Queue.offerUnsafe(queue, 41)
    paused = true
    Deferred.doneUnsafe(winner, E.succeed(42))
    while (tasks.length) tasks.shift()()
    assert.equal(yield* Fiber.join(fiber), 42)
    assert.equal(yield* Queue.size(queue), 1)
    assert.ok(Exit.isFailure(loser) && Cause.hasInterruptsOnly(loser.cause))
    assert.equal(Context.getOrUndefined(Cause.reasonAnnotations(loser.cause.reasons[0]), Cause.InterruptorStackTrace), frame)
  }))
}
console.log('Effect eager race', trace, 'and scope interruption')
for (const [file, cases] of [
  ['tests/pass/fiber_lifecycle.derp', ['race_eager_start', 'race_cleanup_and_cancellation', 'registry_failed_scope']],
  ['tests/pass/effect_competition.derp', ['race_startup', 'race_queued_take', 'race_inline_selection', 'race_cleanup_settles_waiter']]
]) {
  const result = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
    ? ['miri', '--test', file] : ['test', file, '--sanitize'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_EAGER_RACE: trace }
  })
  if (result.error) throw result.error
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  assert.equal(result.status, 0)
  for (const name of cases) assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
