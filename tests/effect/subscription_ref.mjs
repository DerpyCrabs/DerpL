import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Deferred, Exit, Fiber, Option: O, PubSub: P, Stream, SubscriptionRef: R } = await import(req.resolve('effect'))

const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const source = resolve(modules, '../subscription-ref.mts')
const host = ts.createCompilerHost(options)
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { SubscriptionRef as R } from "effect"
  type V<A> = R.SubscriptionRef.Variance<A>
  type Reject<T extends false> = T
  type Narrow = Reject<V<1 | 2> extends V<1> ? true : false>
  type Wide = Reject<V<1> extends V<1 | 2> ? true : false>
  declare const ref: R.SubscriptionRef<1>
  const variance: V<1> = ref
  const identity: (a: 1) => 1 = variance["~effect/SubscriptionRef"]._A
`
const program = ts.createProgram([source], options, host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const subscribers = ref => ref.pubsub.pubsub.publisherTail.subscribers
const start = task => E.forkChild(task, { startImmediately: true })
const expected = []
await E.runPromise(E.gen(function* () {
  const make = R.make(1)
  const ref = yield* make
  const other = yield* make
  const read = R.get(ref)
  assert.equal(yield* read, 1)
  assert(R.isSubscriptionRef(ref) && !R.isSubscriptionRef(ref.pubsub))
  assert.equal(ref['~effect/SubscriptionRef']._A(ref), ref)
  assert.equal(P.capacity(ref.pubsub), Number.MAX_SAFE_INTEGER)
  assert.equal(ref.semaphore.free, 1)
  assert.equal(R.getUnsafe(ref), 1)
  const inc = n => n + 1
  const some = n => O.some(n + 1)
  const skip = () => O.none()
  const effect = f => n => E.succeed(f(n))
  yield* E.scoped(E.gen(function* () {
    const pull = yield* Stream.toPull(R.changes(ref))
    const out = [...yield* pull]
    ref.value = 2
    out.push(yield* read)
    assert.equal(R.getUnsafe(other), 1)
    assert.equal(P.sizeUnsafe(ref.pubsub), 0)
    out.push(yield* R.getAndSet(ref, 3))
    out.push(yield* R.setAndGet(ref, 3))
    out.push(yield* R.getAndUpdate(ref, inc))
    out.push(yield* R.getAndUpdateEffect(ref, effect(inc)))
    for (const f of [skip,some]) out.push(yield* R.getAndUpdateSome(ref, f))
    for (const f of [skip,some]) out.push(yield* R.getAndUpdateSomeEffect(ref, effect(f)))
    out.push(yield* R.modify(ref, n => [n * 10, n + 1]))
    out.push(yield* R.modifyEffect(ref, n => E.succeed([n * 10, n + 1])))
    out.push(yield* R.modifySome(ref, n => [90, skip(n)]))
    out.push(yield* R.modifySome(ref, n => [91, some(n)]))
    out.push(yield* R.modifySomeEffect(ref, n => E.succeed([100, skip(n)])))
    out.push(yield* R.modifySomeEffect(ref, n => E.succeed([101, some(n)])))
    yield* R.update(ref, inc)
    yield* R.updateEffect(ref, effect(inc))
    out.push(yield* R.updateAndGet(ref, inc))
    out.push(yield* R.updateAndGetEffect(ref, effect(inc)))
    for (const f of [skip,some]) yield* R.updateSome(ref, f)
    for (const f of [skip,some]) yield* R.updateSomeEffect(ref, effect(f))
    for (const f of [skip,some]) out.push(yield* R.updateSomeAndGet(ref, f))
    for (const f of [skip,some]) out.push(yield* R.updateSomeAndGetEffect(ref, effect(f)))
    out.push(R.getUnsafe(ref), ...yield* pull)
    expected.push(out.join('/'))
  }))
  assert.equal(subscribers(ref), 0)
  assert.equal(ref.semaphore.free, 1)
}))

await E.runPromise(E.gen(function* () {
  const ref = yield* R.make(0)
  const release = yield* Deferred.make()
  yield* E.scoped(E.gen(function* () {
    const slow = yield* Stream.toPull(R.changes(ref))
    yield* R.set(ref, 10)
    assert.equal(subscribers(ref), 0)
    const writer = yield* start(R.updateEffect(ref, old => E.as(Deferred.await(release), old + 1)))
    assert.equal(ref.semaphore.free, 0)
    assert.equal(yield* R.get(ref), 10)
    const out = [...yield* slow]
    const queued = yield* start(R.set(ref, 99))
    assert.equal(ref.semaphore.waiters.size, 1)
    yield* Fiber.interrupt(queued)
    assert(Exit.hasInterrupts(yield* Fiber.await(queued)))
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(writer)
    assert.equal(ref.semaphore.free, 1)
    assert.equal(ref.semaphore.waiters.size, 0)
    const early = yield* E.exit(E.scoped(E.gen(function* () {
      const fast = yield* Stream.toPull(R.changes(ref))
      out.push(...yield* fast)
      assert.equal(subscribers(ref), 2)
      for (let n = 12; n < 28; n++) yield* R.set(ref, n)
      out.push(...yield* fast)
      return yield* E.fail(8)
    })))
    assert.deepEqual(early, Exit.fail(8))
    assert.equal(subscribers(ref), 1)
    assert.equal(P.sizeUnsafe(ref.pubsub), 17)
    out.push(...yield* slow)
    expected.push(out.join('/'))
  }))
  assert.equal(subscribers(ref), 0)
  assert.equal(P.sizeUnsafe(ref.pubsub), 0)
}))

await E.runPromise(E.gen(function* () {
  const ref = yield* R.make(42)
  const out = []
  yield* E.scoped(E.gen(function* () {
    const pull = yield* Stream.toPull(R.changes(ref))
    out.push(...yield* pull)
    for (const action of [E.fail(7), E.die(8), E.interrupt]) {
      const failed = yield* E.exit(R.modifyEffect(ref, () => action))
      assert.deepEqual(failed, yield* E.exit(action))
      assert.equal(yield* R.get(ref), 42)
      assert.equal(P.sizeUnsafe(ref.pubsub), 0)
    }
    let releases = 0
    const writer = yield* start(R.modifyEffect(ref, () => E.ensuring(E.never, E.sync(() => { releases++ }))))
    assert.equal(ref.semaphore.free, 0)
    yield* Fiber.interrupt(writer)
    assert(Exit.hasInterrupts(yield* Fiber.await(writer)))
    assert.equal(releases, 1)
    assert.equal(ref.semaphore.free, 1)
    assert.equal(P.sizeUnsafe(ref.pubsub), 0)
    out.push(yield* R.get(ref))
    yield* R.set(ref, 44)
    out.push(...yield* pull)
    const blocked = yield* start(pull)
    yield* Fiber.interrupt(blocked)
    assert(Exit.hasInterrupts(yield* Fiber.await(blocked)))
  }))
  assert.equal(subscribers(ref), 0)
  yield* R.set(ref, 45)
  out.push(...yield* Stream.runCollect(Stream.take(R.changes(ref), 1)))
  assert.equal(subscribers(ref), 0)
  yield* P.shutdown(ref.pubsub)
  yield* R.set(ref, 46)
  out.push(R.getUnsafe(ref))
  assert.deepEqual(yield* Stream.runCollect(R.changes(ref)), [])
  expected.push(out.join('/'))
}))

const native = spawnSync(process.env.DERP ?? 'bin/derp', ['miri','--test','tests/pass/subscription_ref.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (native.error) throw native.error
process.stdout.write(native.stdout)
process.stderr.write(native.stderr)
assert.equal(native.status, 0)
assert.deepEqual(native.stdout.split('\n').filter(line => /^\d+(\/\d+)+$/.test(line)), expected)
for (const name of ['updates','race','rollback']) {
  assert.match(native.stdout + native.stderr, new RegExp('^PASS subscription_ref_' + name + '$', 'm'))
}
