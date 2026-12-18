import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause: C, Effect: E, Exit, Result, Context } = await import(req.resolve('effect'))
const key = Context.Service('Replay')
const run = E.runSyncExit
const at = (task, n) => run(E.provideService(task, key, n))
const trace = exit => (Exit.isSuccess(exit) ? 'S' + exit.value : exit.cause.reasons.map(r =>
  C.isFailReason(r) ? 'F' + r.error : C.isDieReason(r) ? 'D' + r.defect : 'I' + (r.fiberId ?? '')).join('')) + '/'
const a = C.makeFailReason(3)
const b = C.makeFailReason(5)
const stop = C.makeInterruptReason(8)
const mixed = C.fromReasons([a, C.makeDieReason(7), stop, C.makeDieReason(9)])
const inputs = [E.succeed(2), E.failCause(C.fromReasons([stop, a, b, a])), E.failCause(mixed),
  E.failCause(C.fromReasons([stop])), E.failCause(C.fromReasons([])), E.fail(5)]

let built = 0
function child(n) {
  built++
  let visits = 0
  return E.flatMap(E.serviceOption(key), service => {
    const value = n + ++visits + (service.value ?? 0)
    return n === 5 || n === 7 ? E.fail(value) : E.succeed(value)
  })
}
let recover = 'recover '
for (const input of inputs) {
  const before = built
  const inspect = cause => child(cause.reasons.length)
  const tasks = [E.catch(input, child), E.catchCause(input, inspect), E.catchDefect(input, child),
    E.matchCauseEffect(input, { onSuccess: n => child(n + 3), onFailure: inspect })]
  const resolved = E.result(input)
  assert(Exit.isExit(resolved) && tasks.every(t => !Exit.isExit(t)))
  assert.equal(built, before)
  for (const n of [10, 20]) for (const task of tasks) recover += trace(at(task, n))
  const r = run(resolved)
  recover += (Exit.isFailure(r) ? trace(r) : Result.isSuccess(r.value)
    ? 'ok' + r.value.success : 'err' + r.value.failure) + ' '
}
recover += built

let suspended = 'suspend '
let factories = 0
let texts = 0
const projected = E.result(E.suspend(() => child(++factories)))
const owned = E.result(E.sync(() => ({ text: String(++texts) })))
assert(!Exit.isExit(projected) && !Exit.isExit(owned))
assert.equal(factories + texts, 0)
for (let i = 0; i < 7; i++) {
  suspended += trace(run(E.fromResult(E.runSync(projected))))
  suspended += E.runSync(owned).success.text
}
const raised = E.failCause(mixed)
assert(Exit.isExit(raised))
suspended += trace(run(raised)) + trace(run(raised))

let bindings = 'bind '
for (const input of inputs) for (const fail of [false, true]) {
  const bound = E.provideServiceEffect(E.flatMap(key, n => {
    bindings += 'body' + n
    return fail ? E.fail(n) : E.succeed(n + 1)
  }), key, E.flatMap(key, n => {
    assert.equal(n, 11)
    return E.map(input, value => n + value)
  }))
  const matched = E.matchEffect(E.onExit(bound, exit => E.sync(() => { bindings += trace(exit) })), {
    onSuccess: n => E.fail(n + 1),
    onFailure: e => E.map(key, n => e + n)
  })
  const exit = at(matched, 11)
  bindings += trace(exit)
}
bindings += trace(run(E.catch(E.fail(6), n => E.succeed(n + 3))))
bindings += trace(run(E.catchDefect(E.die(8), n => E.fail(n + 1))))

let cancel = 'cancel '
for (let phase = 0; phase < 4; phase++) {
  const task = E.withFiber(fiber => {
    const interrupt = i => { if (i === phase) fiber.interruptUnsafe() }
    interrupt(0)
    const bound = E.provideServiceEffect(E.flatMap(key, n => E.sync(() => {
      assert.equal(n, 42)
      cancel += 'B'
      interrupt(2)
      return 'abc'
    })), key, E.sync(() => {
      cancel += 'A'
      interrupt(1)
      return 42
    }))
    return E.matchCauseEffect(bound, {
      onSuccess: () => { cancel += 'C'; interrupt(3); return E.fail(9) },
      onFailure: assert.fail
    })
  })
  const exit = at(task, 11)
  cancel += trace(exit)
}

const test = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_replay.derp'],
  { cwd: root, encoding: 'utf8' })
if (test.error) throw test.error
assert.equal(test.status, 0, test.stdout + test.stderr)
for (const row of [recover, suspended, bindings, cancel]) {
  assert.ok(test.stdout.split('\n').includes(row), 'Expected ' + row + '\n' + test.stdout)
}
assert.match(test.stdout, /4 passed, 0 failed/)
console.log('PASS Effect replay, recovery, service scope and cancellation', [recover, suspended, bindings, cancel])
