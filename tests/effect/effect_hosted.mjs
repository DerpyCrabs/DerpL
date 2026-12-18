import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Fiber, FiberHandle: H, FiberMap: M, FiberSet: S, Context, Cause, Exit,
  Deferred, Scheduler, Layer } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.timeout(effect, '5 seconds'))
const expected = []
const priorities = []
class Local extends Scheduler.MixedScheduler {
  makeDispatcher() {
    const queue = super.makeDispatcher()
    const schedule = queue.scheduleTask.bind(queue)
    queue.scheduleTask = (task, priority) => {
      priorities.push(priority)
      schedule(task, priority)
    }
    return queue
  }
}
const interrupted = async task => {
  await assert.rejects(task, /All fibers interrupted without error/)
  return 'I'
}
let promises = 'promise '
let skipped = 0
const rejected = E.sync(() => { skipped++ })
for (const group of [H, M, S]) {
  const bind = submit => group === M ? (job, options) => submit(3, job, options) : submit
  const [late, pending] = await run(E.scoped(E.gen(function* () {
    const registry = yield* group.make()
    const submit = bind(yield* group.runtimePromise(registry)())
    const held = interrupted(submit(E.never))
    if (group !== S) {
      promises += yield* E.promise(() => interrupted(submit(rejected, { onlyIfMissing: true })))
    }
    const accepted = submit(E.as(E.yieldNowWith(-4), 4), { scheduler: new Local() })
    promises += yield* E.promise(() => accepted)
    assert.equal(yield* E.promise(() => accepted), 4)
    if (group !== S) assert.equal(yield* E.promise(() => held), 'I')
    else assert.equal(yield* S.size(registry), 1)
    const failure = yield* E.flip(E.tryPromise({ try: () => submit(E.fail(7)), catch: n => n + 1 }))
    const broken = yield* E.exit(E.tryPromise({ try: () => submit(E.die(9)), catch: n => { throw n + 1 } }))
    assert(Exit.isFailure(broken) && Cause.hasDies(broken.cause))
    promises += String(failure) + Cause.squash(broken.cause)
    assert.equal(yield* E.promise(() => submit(E.as(E.yieldNowWith(-4), 5))), 5)
    assert.equal(yield* E.flip(group.join(registry)), 7)
    return [submit, held]
  })))
  assert.equal(await pending, 'I')
  await interrupted(late(rejected))
  const captured = await run(E.scoped(E.gen(function* () {
    const launch = bind(yield* group.makeRuntimePromise())
    assert.equal(yield* E.promise(() => launch(E.succeed(6))), 6)
    return launch
  })))
  await interrupted(captured(rejected))
  promises += 'C'
}
assert.equal(skipped, 0)
assert.deepEqual(priorities, [-4, -4, -4])
expected.push(promises)

expected.push(await run(E.gen(function* () {
  let finalizers = 0
  const child = () => E.forkChild(E.ensuring(E.never, E.sync(() => { finalizers++ })), { startImmediately: true })
  const batch = [yield* child(), yield* child()]
  yield* Fiber.interruptAllAs(batch, 28)
  assert.equal(finalizers, 2)
  const ids = batch.map(f => f.pollUnsafe().cause.reasons[0].fiberId)
  const last = yield* child()
  yield* Fiber.interruptAs(last, yield* E.fiberId)
  assert.equal(last.pollUnsafe().cause.reasons[0].fiberId, yield* E.fiberId)
  return 'batch ' + ids.join('') + 'P'
})))

expected.push(await run(E.gen(function* () {
  const source = Context.Service('hosted/interrupt/source')
  const gate = yield* Deferred.make()
  const child = yield* E.forkChild(E.uninterruptible(Deferred.await(gate)), { startImmediately: true })
  for (const name of ['first', 'second']) child.interruptUnsafe(5, Context.make(source, name))
  child.interruptUnsafe()
  assert.equal(child.pollUnsafe(), undefined)
  yield* Deferred.succeed(gate, 0)
  const exit = yield* Fiber.await(child)
  assert.deepEqual([...Cause.interruptors(exit.cause)], [5])
  return 'interrupt ' + exit.cause.reasons.map(reason => reason.fiberId == null ? '-' :
    reason.fiberId + Context.get(Cause.reasonAnnotations(reason), source)).join('')
})))

let disposal = 'dispose '
for (const fail of [false, true]) {
  const exit = await E.runPromiseExit(E.scoped(E.gen(function* () {
    for (const id of [1, 2]) {
      const owner = yield* E.acquireDisposable(E.succeed({
        id,
        [Symbol.dispose]() { assert.fail('asynchronous disposal takes precedence') },
        async [Symbol.asyncDispose]() {
          await Promise.resolve()
          disposal += id
          if (fail && id === 2) throw id
        }
      }))
      assert.equal(owner.id, id)
    }
    return fail ? yield* E.fail(7) : 4
  })))
  if (Exit.isSuccess(exit)) disposal += exit.value
  else for (const reason of exit.cause.reasons) {
    assert.equal(reason._tag, 'Die')
    disposal += reason.defect
  }
}
expected.push(disposal)

let count = 0, closed = '', layerTrace = 'layer '
const Service = Context.Service('hosted/layer')
const layer = Layer.effect(Service, E.acquireRelease(E.sync(() => ++count), (id, exit) => E.gen(function* () {
  closed += id
  if (id <= 2) assert(Exit.isSuccess(exit))
  else assert.equal(Cause.squash(exit.cause), 7)
  if (id === 4) return yield* E.die(9)
})))
const outer = await run(E.provide(E.gen(function* () {
  for (const local of [false, true]) layerTrace += yield* E.provide(E.service(Service), layer, { local })
  assert.equal(closed, '2')
  return yield* Service
}), layer))
layerTrace += String(outer) + closed
for (const next of [layer, layer, Layer.effect(Service, E.fail(8))]) {
  const exit = await E.runPromiseExit(E.provide(E.flatMap(Service, () => E.fail(7)), next))
  for (const reason of exit.cause.reasons) {
    layerTrace += reason._tag === 'Die' ? 'D' + reason.defect : (next === layer ? 'R' : 'L') + reason.error
  }
}
assert.equal(closed, '2134')
expected.push(layerTrace)

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri','--test','tests/pass/effect_hosted.derp'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', timeout: 90000
})
if (result.error) throw result.error
assert.equal(result.status, 0, result.stdout + result.stderr)
assert.deepEqual(result.stdout.split('\n').filter(line => /^(promise|batch|interrupt|dispose|layer) /.test(line)), expected)
assert.match(result.stdout + result.stderr, /5 passed, 0 failed/)
console.log('PASS hosted effects', expected)
