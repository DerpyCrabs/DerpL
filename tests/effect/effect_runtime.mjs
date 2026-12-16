import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, Deferred, Context, Exit, Cause, Supervisor: S, Schedule, Duration } = await import(req.resolve('effect'))
const run = effect => E.runPromise(effect.pipe(E.timeout('5 seconds')))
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
const native = spawnSync(process.env.DERP || 'bin/derp', ['test', 'tests/pass/effect_runtime.derp', '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_RUNTIME_TRACE: trace }
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
for (const name of ['runtime_mask_restore', 'runtime_external_signal', 'runtime_scoped_children',
  'runtime_scoped_and_detached', 'runtime_sync_exit', 'runtime_observers_and_signal', 'runtime_callback_async',
  'runtime_callback_inline', 'runtime_schedule_from', 'runtime_batch_reuse']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
