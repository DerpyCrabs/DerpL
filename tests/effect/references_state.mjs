import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Ref, SynchronizedRef: S, Option, Exit, Cause, Context, Fiber, Deferred } = await import(req.resolve('effect'))

const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const source = resolve(modules, '../references-state.mts')
const host = ts.createCompilerHost(options)
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Ref } from "effect"
  type Fits<X, Y> = [Ref.Ref.Variance<X>] extends [Ref.Ref.Variance<Y>] ? true : false
  declare function no<X extends false>(): void
  declare const cell: Ref.Ref<1>
  const variance: Ref.Ref.Variance<1> = cell
  no<Fits<1, 1 | 2>>()
  no<Fits<1 | 2, 1>>()
`
assert.deepEqual(ts.getPreEmitDiagnostics(ts.createProgram([source], options, host))
  .map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const step = Context.Service('Increment')
const plus = n => n + 2
const some = n => Option.some(plus(n))
const none = () => Option.none()
const advance = n => E.map(step, amount => n + amount)
const start = task => E.forkChild(task, { startImmediately: true })
const interrupted = exit => assert(Exit.isFailure(exit) && exit.cause.reasons.every(Cause.isInterruptReason))
const expected = await E.runPromise(E.provideService(E.gen(function* () {
  const traces = []
  for (const R of [Ref, S]) {
    const make = R.make(1)
    const a = yield* make, b = yield* make
    const read = R.get(a)
    assert.equal(yield* read, 1)
    yield* R.set(a, 2)
    assert.equal(yield* read, 2)
    assert.equal(yield* R.get(b), 1)
    const cell = R.makeUnsafe(1)
    const values = [R.getUnsafe(cell)]
    if (R === Ref) {
      assert.equal(cell['~effect/Ref']._A(cell), cell)
      cell.ref.current = 3
    } else {
      assert.equal(cell['~effect/SynchronizedRef'], '~effect/SynchronizedRef')
      yield* Ref.set(cell.backing, 3)
    }
    values.push(yield* R.get(cell))
    yield* R.set(cell, 5)
    values.push(yield* R.getAndSet(cell, 6), yield* R.setAndGet(cell, 7))
    values.push(yield* R.getAndUpdate(cell, plus), yield* R.getAndUpdateSome(cell, none), yield* R.getAndUpdateSome(cell, some))
    values.push(yield* R.modify(cell, n => [n * 3, n + 1]), yield* R.modifySome(cell, n => [n * 4, none()]),
      yield* R.modifySome(cell, n => [n * 5, some(n)]))
    yield* R.update(cell, plus)
    yield* R.updateSome(cell, none)
    values.push(R.getUnsafe(cell))
    yield* R.updateSome(cell, some)
    values.push(yield* R.updateAndGet(cell, plus), yield* R.updateSomeAndGet(cell, none), yield* R.updateSomeAndGet(cell, some))
    if (R === Ref) {
      assert.equal(yield* Ref.modify(cell, n => [String(Ref.getUnsafe(cell)), n]), '22')
      yield* E.all(Array.from({ length: 16 }, () => Ref.update(cell, plus)), { concurrency: 'unbounded' })
      values.push(yield* Ref.get(cell))
    }
    traces.push(values)
  }

  for (const replace of [true, false]) {
    const apply = S.modifySomeEffect(n => E.succeed(replace
      ? ['updated', Option.some(n + 1)]
      : ['unchanged', Option.none()]))
    const target = yield* S.make(1)
    assert.equal(yield* apply(target), replace ? 'updated' : 'unchanged')
    assert.equal(yield* S.get(target), replace ? 2 : 1)
  }

  const cell = yield* S.make(4)
  const effects = [yield* S.getAndUpdateEffect(cell, advance),
    yield* S.getAndUpdateSomeEffect(cell, () => E.succeed(none())),
    yield* S.getAndUpdateSomeEffect(cell, n => E.succeed(some(n))),
    yield* S.modifyEffect(cell, n => E.succeed([n * 3, n + 1]))]
  for (const apply of [false, true]) {
    effects.push(yield* S.modifySomeEffect(cell, n => E.succeed([n * 4, apply ? some(n) : none()])))
  }
  yield* S.updateEffect(cell, advance)
  effects.push(yield* S.updateAndGetEffect(cell, advance))
  yield* S.updateSomeEffect(cell, () => E.succeed(none()))
  effects.push(yield* S.get(cell))
  yield* S.updateSomeEffect(cell, n => E.succeed(some(n)))
  effects.push(yield* S.updateSomeAndGetEffect(cell, () => E.succeed(none())),
    yield* S.updateSomeAndGetEffect(cell, n => E.succeed(some(n))))
  assert.deepEqual(yield* E.exit(S.updateEffect(cell, () => E.fail(7))), Exit.fail(7))
  assert.deepEqual(yield* E.exit(S.modifyEffect(cell, () => E.die(true))), Exit.die(true))
  interrupted(yield* E.exit(S.updateSomeEffect(cell, () => E.interrupt)))
  effects.push(yield* S.get(cell), yield* S.getAndSet(cell, 31), S.getUnsafe(cell))
  traces.push(effects)

  const shared = yield* S.make(10)
  const holder = yield* start(S.modifyEffect(shared, () => E.never))
  const contention = [yield* S.get(shared)]
  assert.equal(yield* shared.semaphore.takeIfAvailable(1), false)
  yield* Ref.set(shared.backing, 12)
  contention.push(S.getUnsafe(shared))
  let called = false
  const queued = yield* start(S.update(shared, n => { called = true; return n + 4 }))
  yield* Fiber.interrupt(queued)
  interrupted(yield* Fiber.await(queued))
  assert.equal(called, false)
  contention.push(yield* S.get(shared))
  yield* Fiber.interrupt(holder)
  interrupted(yield* Fiber.await(holder))
  contention.push(yield* S.get(shared))

  const ready = yield* Deferred.make()
  const writer = yield* start(S.updateEffect(shared, n => E.as(Deferred.await(ready), n + 5)))
  contention.push(yield* S.get(shared))
  const next = yield* start(S.getAndUpdate(shared, plus))
  yield* Deferred.succeed(ready, undefined)
  yield* Fiber.join(writer)
  contention.push(yield* Fiber.join(next), yield* S.get(shared))
  traces.push(contention)
  return traces.map(values => values.join('/'))
}), step, 3))

const output = execFileSync(process.env.DERP ?? 'bin/derp', ['miri', '--test', 'tests/pass/references_state.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60000
})
assert.deepEqual(output.split('\n').filter(line => /^\d+(\/\d+)+$/.test(line)), expected)
for (const name of ['reference_state', 'synchronized_state', 'synchronized_effects', 'synchronized_contention', 'reference_replay']) {
  assert(output.includes('PASS ' + name + '\n'))
}
process.stdout.write(output)
