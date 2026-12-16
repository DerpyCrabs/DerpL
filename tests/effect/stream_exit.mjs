import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Stream, ExecutionPlan, Context, Scope, Cause, Schedule, Layer, Deferred, Fiber, Queue } =
  await import(req.resolve('effect'))
const f = Cause.makeFailReason(1)
const g = Cause.makeFailReason(2)
const d = Cause.makeDieReason(3)
const i = Cause.makeInterruptReason(7)
const mixed = Cause.fromReasons([i, f, g])
const format = cause => cause
  ? cause.reasons.map(r => r._tag[0] + (r.error ?? r.defect ?? r.fiberId)).join('')
  : 'ok'
const observe = events => event => Effect.sync(() => {
  events.push(event._tag === 'AttemptStart' ? '>' + event.attempt : '!' + format(event.cause))
})
const scenarios = []
for (const release of ['pass', 'die', 'interrupt']) {
  for (const mode of ['end', 'fail', 'mixed', 'fatal', 'interrupt', 'sink', 'sinkMixed', 'sinkInterrupt', 'take', 'acquire']) {
    const events = []
    const cause = mode === 'mixed' ? mixed : mode === 'fatal' ? Cause.fromReasons([i, f, d])
      : mode === 'interrupt' ? Cause.interrupt(7) : Cause.fail(1)
    const provide = Layer.fromBuildMemo((memo, scope) => Effect.gen(function* () {
      events.push('[')
      yield* Scope.addFinalizerExit(scope, exit => Effect.suspend(() => {
        events.push(']' + format(exit.cause))
        return release === 'die' ? Effect.die(8)
          : release === 'interrupt' ? Effect.failCause(Cause.interrupt(9)) : Effect.void
      }))
      if (mode === 'acquire') return yield* Effect.failCause(mixed)
      return Context.empty()
    }))
    const plan = ExecutionPlan.make({
      provide, attempts: 2, schedule: Schedule.spaced(0),
      while: error => { events.push('p' + error); return true }
    })
    const source = Stream.concat(Stream.make(1), mode === 'end' ? Stream.empty : Stream.failCause(cause))
    const planned = Stream.withExecutionPlan(source, plan, { onEvent: observe(events) })
    const exit = await Effect.runPromiseExit(Stream.runForEach(mode === 'take' ? Stream.take(planned, 1) : planned, () => {
      events.push('x')
      return mode === 'sink' ? Effect.fail(4) : mode === 'sinkMixed' ? Effect.failCause(mixed)
        : mode === 'sinkInterrupt' ? Effect.failCause(Cause.interrupt(6)) : Effect.void
    }))
    scenarios.push(events.join('') + '=' + format(exit.cause) + '|')
  }
}
assert.equal(scenarios.length, 30)
assert.equal(scenarios[12], '>1[x!I7F1F2]I7F1F2=D8|')
assert.equal(scenarios[16], '>1[x]I7F1F2!I7F1F2=I7D1D2D8|')

const interrupts = []
for (const mode of ['sink', 'close', 'source', 'acquire', 'offer']) {
  const events = []
  const exit = await Effect.runPromise(Effect.gen(function* () {
    const gate = yield* Deferred.make()
    const ready = yield* Deferred.make()
    const queue = yield* Queue.bounded(1)
    if (mode === 'offer') yield* Queue.offer(queue, 'first')
    const wait = Effect.flatMap(Effect.fiberId, id => Effect.andThen(Deferred.succeed(ready, id),
      mode === 'offer' ? Queue.offer(queue, 'pending') : Deferred.await(gate)))
    const provide = Layer.fromBuildMemo((memo, scope) => Effect.gen(function* () {
      events.push('[')
      yield* Scope.addFinalizerExit(scope, exit => Effect.gen(function* () {
        events.push(']' + format(exit.cause))
        if (mode === 'close') yield* wait
        events.push('done')
      }))
      if (mode === 'acquire') yield* wait
      return Context.empty()
    }))
    const plan = ExecutionPlan.make({ provide, attempts: 2 })
    const source = mode === 'source' ? Stream.fromEffect(wait) : Stream.make(1)
    const stream = Stream.withExecutionPlan(source, plan, { onEvent: observe(events) })
    const fiber = yield* Effect.forkChild(Stream.runForEach(stream, () => {
      events.push('x')
      return mode === 'sink' || mode === 'offer' ? wait : Effect.void
    }))
    assert.equal(yield* Deferred.await(ready), fiber.id)
    if (mode === 'offer') {
      // Completing ready can resume the parent before Queue.offer registers.
      while (queue.state.offers.size === 0 && fiber.pollUnsafe() === undefined) yield* Effect.yieldNow
      assert.equal(queue.state.offers.size, 1)
    }
    // Interrupt without joining. In the close case the finalizer is waiting
    // on the parent, so joining it before opening the gate would deadlock.
    fiber.interruptUnsafe(77)
    if (mode === 'close') {
      fiber.interruptUnsafe(88)
      yield* Deferred.succeed(gate, 2)
    }
    const outcome = yield* Fiber.await(fiber)
    if (mode === 'offer') {
      assert.equal(queue.state.offers.size, 0)
      assert.equal(yield* Queue.take(queue), 'first')
      assert.equal(yield* Queue.size(queue), 0)
    }
    return outcome
  }).pipe(Effect.timeout(5000)))
  interrupts.push(events.join('') + '=' + format(exit.cause) + '|')
}
console.log('Stream interruption', interrupts)
const result = execFileSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/stream_exit.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_STREAM_EXIT: scenarios.join(''), DERP_STREAM_INTERRUPT: interrupts.join('') }
})
assert.match(result, /^PASS scoped_stream_causes$/m)
assert.match(result, /^PASS interrupt_stream_worker$/m)
console.log('Stream exit comparisons', scenarios.length)
