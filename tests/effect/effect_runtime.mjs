import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, Deferred, Context, Exit, Cause, Supervisor: S, Schedule, Duration, ErrorReporter } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
const childAndSpan = await run(E.gen(function* () {
  const child = yield* E.forkChild(E.never)
  const other = yield* E.forkDetach(E.never)
  const answer = yield* E.withFiber(f => f.succeedWith([
    f.children().has(child), f.children().has(other), f.currentSpanLocal?.name
  ])).pipe(E.withSpan('span'))
  yield* Fiber.interrupt(child)
  yield* Fiber.interrupt(other)
  assert.equal(yield* E.withFiber(f => E.succeed(f.children().has(child))), false)
  return answer
}))
assert.deepEqual(childAndSpan, [true, false, 'span'])

const observations = []
let nested = 0
const hooks = {
  onStart() { observations.push(1) },
  onBlock() { observations.push(2) },
  onUnblock() { observations.push(3) },
  onEnd(_, exit) { observations.push(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause) ? 4 : 5) }
}
const count = () => { nested++ }
const second = { onStart: count, onBlock: count, onUnblock: count, onEnd: count }
const context = Context.make(S.Supervisor, S.combine(hooks, S.combine(second, hooks)))
const awake = Deferred.makeUnsafe()
let actions = 0
let observed
const task = E.uninterruptibleMask(restore => E.gen(function* () {
  yield* Deferred.await(awake)
  actions++
  yield* restore(E.sync(() => { actions += 10 }))
}))
const worker = E.runForkWith(context)(task, { onFiberStart: f => { observed = f.id } })
assert.equal(observed, worker.id)
worker.interruptUnsafe(88)
assert.equal(worker.pollUnsafe(), undefined)
E.runSync(Deferred.succeed(awake, undefined))
const stopped = await run(Fiber.await(worker))
assert.ok(Exit.isFailure(stopped) && Cause.hasInterrupts(stopped.cause))
assert.equal(actions, 1)
assert.equal(nested, 4)
const trace = observations.join('')
assert.equal(trace, '1234')

// A nested resource using the cancellation signal supplied at suspension
// observes both forms of interruption. It never aborts its caller.
for (const external of [true,false]) {
  const request = new AbortController()
  let stopped = 0, closed = 0
  const nested = E.ensuring(E.callback((_,signal) => {
    signal.addEventListener('abort', () => stopped++, { once:true })
  }),E.sync(() => closed++))
  const resumePeer = Deferred.makeUnsafe()
  const peer = E.runFork(Deferred.await(resumePeer),{ signal:request.signal })
  const job = E.runFork(nested,{ signal:request.signal })
  if (external) request.abort()
  else job.interruptUnsafe(37)
  const exit = await run(Fiber.await(job))
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert.equal(request.signal.aborted,external)
  if (!external) assert.deepEqual([...Cause.interruptors(exit.cause)],[37])
  assert.deepEqual([stopped,closed],[1,1])
  if (external) {
    const other = await run(Fiber.await(peer))
    assert.ok(Exit.isFailure(other) && Cause.hasInterruptsOnly(other.cause))
  } else {
    assert.equal(peer.pollUnsafe(),undefined)
    E.runSync(Deferred.succeed(resumePeer,19))
    assert.equal(await run(Fiber.join(peer)),19)
  }
}
{
  const request = new AbortController()
  const resume = Deferred.makeUnsafe()
  let finished = 0
  const masked = E.runFork(E.uninterruptible(E.andThen(Deferred.await(resume),E.sync(() => finished++))),
    { signal:request.signal })
  request.abort()
  assert.equal(masked.pollUnsafe(),undefined)
  E.runSync(Deferred.succeed(resume,undefined))
  const exit = await run(Fiber.await(masked))
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert.equal(finished,1)
}
for (const cancel of [0,1,2]) {
  const sources = [new AbortController(), new AbortController()]
  const signal = AbortSignal.any(sources.map(source => source.signal))
  let closed = 0
  const job = E.runFork(E.ensuring(E.never,E.sync(() => closed++)),{ signal })
  if (cancel === 2) job.interruptUnsafe(37)
  else sources[cancel].abort()
  const exit = await run(Fiber.await(job))
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert.equal(exit.cause.reasons.length,1)
  assert.equal(closed,1)
  if (cancel === 2) assert.deepEqual([...Cause.interruptors(exit.cause)],[37])
  assert.deepEqual(sources.map(source => source.signal.aborted),[cancel===0,cancel===1])
}
const abort = new AbortController()
const callback = new Promise(onExit => E.runCallback(E.never, { signal: abort.signal, onExit }))
abort.abort()
const aborted = await callback
assert.ok(Exit.isFailure(aborted) && Cause.hasInterrupts(aborted.cause))

let childClosed = 0
let failedClosed = 0
const scopedValue = await run(E.gen(function* () {
  const started = yield* Deferred.make()
  const pending = yield* E.forkChild(E.andThen(Deferred.succeed(started, undefined), E.never)
    .pipe(E.ensuring(E.sync(() => { childClosed++ }))))
  yield* Deferred.await(started)
  const outcome = yield* E.exit(E.awaitAllChildren(E.gen(function* () {
    yield* E.forkChild(E.fail(31).pipe(E.ensuring(E.sync(() => { failedClosed++ }))))
    return yield* E.fail(77)
  })))
  assert.ok(Exit.isFailure(outcome))
  assert.equal(pending.pollUnsafe(), undefined)
  assert.equal(failedClosed, 1)
  return 17
}))
assert.equal(scopedValue, 17)
assert.equal(childClosed, 1)
const [child, independent] = await run(E.scoped(E.gen(function* () {
  const a = yield* E.forkScoped(E.never)
  const b = yield* E.forkDetach(E.never)
  return [a, b]
})))
assert.ok(Exit.isFailure(child.pollUnsafe()))
assert.equal(independent.pollUnsafe(), undefined)
await run(Fiber.interrupt(independent))
assert.ok(Exit.isFailure(E.runSyncExit(E.never)))
assert.equal(E.runSync(E.uninterruptibleMask(restore => restore(E.succeed(41)))), 41)

const observerCalls = []
const scopedAbort = await run(E.scoped(E.gen(function* () {
  const signal = yield* E.abortSignal
  const root = E.runFork(E.never, { signal })
  root.addObserver(() => observerCalls.push(1))
  const remove = root.addObserver(() => observerCalls.push(2))
  remove()
  remove()
  root.addObserver(() => observerCalls.push(3))
  return root
})))
assert.ok(Exit.isFailure(await run(Fiber.await(scopedAbort))))
scopedAbort.addObserver(() => observerCalls.push(4))
assert.deepEqual(observerCalls, [1, 3, 4])
assert.equal(E.runSync(E.callback(resume => {
  resume(E.succeed(41))
  resume(E.succeed(42))
})), 41)
const failedReply = E.effectify(cb => cb(8, 41), e => e + 1)
assert.equal(E.runSync(E.flip(failedReply())), 9)
assert.equal(await run(E.callback(resume => { setTimeout(() => resume(E.succeed(47)), 2) })), 47)
let cleanup = 0
const waiting = E.runFork(E.callback((resume, signal) => E.sync(() => {
  assert.ok(signal.aborted)
  resume(E.succeed(5))
  cleanup++
})))
await run(Fiber.interrupt(waiting))
assert.equal(cleanup, 1)
assert.ok(Exit.isFailure(waiting.pollUnsafe()))
const inputs = []
const steps = Schedule.fromStepWithMetadata(E.succeed(({ attempt, input }) => {
  inputs.push(input)
  return attempt === 3 ? Cause.done(input) : E.succeed([input, Duration.zero])
}))
const action = E.map(Schedule.CurrentMetadata, meta => meta.output + 1)
assert.equal(E.runSync(E.scheduleFrom(action, 5, steps)), 7)
assert.deepEqual(inputs, [5, 6, 7])
assert.equal(E.runSync(E.schedule(E.die('early run'), Schedule.recurs(0))), 0)
console.log('Masks, nested supervisors, child snapshots, detach, abort and synchronous suspension', { trace, actions })
let yields = 'yield '
for (let mode = 0; mode < 3; mode++) {
  const tasks = []
  const scheduler = {
    executionMode: 'async',
    shouldYield: () => false,
    makeDispatcher: () => ({ scheduleTask: (f, priority) => tasks.push({ f, priority }) })
  }
  let blocks = 0
  const onBlock = () => { blocks++ }
  const supervisor = { onStart() {}, onEnd() {}, onBlock, onUnblock: onBlock }
  const fiber = E.runForkWith(Context.make(S.Supervisor, supervisor))(
    E.as(E.andThen(E.yieldNow, E.yieldNowWith(-3)), 42), { scheduler })
  for (let stage = 0; stage < 2; stage++) {
    assert.equal(fiber.pollUnsafe(), undefined)
    const { f, priority } = tasks.shift()
    assert.equal(priority, stage === 0 ? 0 : -3)
    if (mode === stage) fiber.interruptUnsafe(77)
    const prior = fiber.pollUnsafe()
    f()
    if (mode === stage) {
      assert.equal(fiber.pollUnsafe(), prior)
      assert.deepEqual([...Cause.interruptors(prior.cause)], [77])
      yields += 'X'
      break
    }
    yields += 'Y'
  }
  if (mode === 2) yields += fiber.pollUnsafe().value
  yields += '/'
  assert.equal(tasks.length, 0)
  assert.equal(blocks, 0)
}
assert.equal(E.runSync(E.yieldNow), undefined)

let reports = 'reports '
let current, snapshot
const reporter = id => ({ report(event) {
  assert.equal(event.fiber, current)
  if (id === 4) snapshot = event
  else assert.equal(event, snapshot)
  const { cause } = event
  reports += id + (Cause.hasDies(cause) && Cause.hasFails(cause) ? '3' :
    Cause.hasFails(cause) ? '2' : Cause.hasInterruptsOnly(cause) ? '1' : '0')
} })
const a = reporter(4), b = reporter(5)
E.runSync(E.gen(function* () {
  current = yield* E.fiber
  const mixed = Cause.fromReasons([Cause.makeFailReason(3), Cause.makeDieReason(6)])
  for (const [i, step] of [E.succeed(42), E.fail(7), E.fail(7), E.failCause(mixed), E.fail(7), E.interrupt].entries()) {
    const reporters = new Set(i === 1 ? [] : [a, b, a])
    const exit = yield* E.exit(E.provideService(E.withErrorReporting(step, { defectsOnly: i === 2 || i === 3 }),
      ErrorReporter.CurrentErrorReporters, reporters))
    if (i === 3) assert.deepEqual(exit.cause.reasons, mixed.reasons)
  }
}))
const { TestClock } = await import(req.resolve('effect/testing'))
await run(E.gen(function* () {
  for (const body of [E.void, E.uninterruptible(E.void)]) {
    const loop = yield* E.forkChild(E.timeoutOption(E.forever(body), 10))
    yield* TestClock.adjust(10)
    assert.equal((yield* Fiber.join(loop))._tag, 'None')
  }
  assert.equal((yield* E.uninterruptible(E.timeoutOption(E.void, 20000)))._tag, 'Some')
  const timeout = yield* E.forkChild(E.flip(E.timeout(E.never, 1500)))
  yield* TestClock.adjust(1500)
  assert.equal(String(yield* Fiber.join(timeout)), "TimeoutError: Operation timed out after '1s 500ms'")
  const ready = Deferred.makeUnsafe(), release = Deferred.makeUnsafe()
  let completed = false
  const late = Deferred.succeed(ready, undefined).pipe(
    E.andThen(Deferred.await(release)), E.andThen(E.sync(() => { completed = true; return 19 })), E.uninterruptible
  )
  const source = yield* E.forkChild(E.exit(E.timeout(late, 10)))
  yield* Deferred.await(ready)
  yield* TestClock.adjust(10)
  assert.equal(source.pollUnsafe(), undefined)
  yield* Deferred.succeed(release, undefined)
  assert.equal((yield* Fiber.join(source)).cause.reasons[0].error.message, "Operation timed out after '10ms'")
  assert.ok(completed)
}).pipe(E.provide(TestClock.layer())))

await run(E.gen(function* () {
  const order = [], waiting = Deferred.makeUnsafe()
  const operation = E.timeoutOrElse(E.ensuring(E.never, E.sync(() => order.push('source'))), {
    duration: 0,
    orElse: () => {
      order.push('start')
      return E.andThen(Deferred.succeed(waiting, undefined), E.never).pipe(E.ensuring(E.sync(() => order.push('fallback'))))
    }
  })
  const worker = yield* E.forkChild(operation)
  yield* Deferred.await(waiting)
  yield* Fiber.interrupt(worker)
  assert.ok(Exit.hasInterrupts(yield* Fiber.await(worker)))
  assert.deepEqual(order, ['source', 'start', 'fallback'])
}))
const native = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', 'tests/pass/effect_runtime.derp'] : ['test', 'tests/pass/effect_runtime.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_RUNTIME_TRACE: trace }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const row of [yields, reports]) assert.ok(native.stdout.split('\n').includes(row), row)
for (const name of ['child_and_current_span', 'runtime_mask_restore', 'runtime_external_signal', 'runtime_token_sources', 'runtime_token_nested', 'runtime_token_context', 'runtime_scoped_children',
  'runtime_scoped_and_detached', 'runtime_sync_exit', 'runtime_observers_and_signal', 'runtime_callback_async',
  'runtime_callback_inline', 'runtime_schedule_from', 'runtime_batch_reuse', 'runtime_scheduled_yield', 'runtime_error_reporters',
  'timeout_repetition', 'timeout_masked_parent', 'timeout_masked_source', 'timeout_message', 'fork_interruptibility',
  'interrupted_handlers', 'masked_callback', 'fallback_cancel', 'fallback_context', 'asynchronous_cleanup', 'nested_interruption']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
