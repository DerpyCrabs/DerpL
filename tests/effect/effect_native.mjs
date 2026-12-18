import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Context, Cause } = await import(req.resolve('effect'))
const price = Context.Service('price')
const discount = Context.Service('discount')
const base = Context.make(price, 3)
const run = E.runPromiseWith(base)
const exit = E.runPromiseExitWith(base)
const expected = []
function record(done) {
  if (done._tag === 'Success') return 'S' + done.value
  return (Cause.hasFails(done.cause) ? 'F' : 'D') + Cause.squash(done.cause)
}

const tasks = ['reject', 'throw', 'success', 'defect', 'broken', 'early', 'mixed'].map(mode => {
  if (mode === 'mixed') return E.failCause(Cause.fromReasons([Cause.makeDieReason(9), Cause.makeFailReason(5)]))
  if (mode === 'defect') return E.promise(() => Promise.reject(8))
  return E.updateService(E.flatMap(price, n => E.tryPromise({
    try() {
      if (mode === 'throw' || mode === 'broken') throw 2
      if (mode === 'reject') return Promise.reject(7)
      if (mode === 'early') return { then(resolve) { resolve(n); throw 1 } }
      return Promise.resolve(n)
    },
    catch(e) {
      if (mode === 'broken') throw 17
      return n + e
    }
  })), price, n => n + 10)
})
const exits = await Promise.all(tasks.map(task => exit(task)))
assert.equal(exits.at(-1).cause.reasons.length, 2)
for (const [i, task] of tasks.entries()) {
  const done = exits[i]
  if (done._tag === 'Success') assert.equal(await run(task), done.value)
  else await assert.rejects(run(task), e => e === Cause.squash(done.cause))
}
expected.push('settle ' + exits.map(record).join('/') + '/')
const unknown = await E.runPromise(E.flip(E.tryPromise(() => { throw 19 })))
assert.equal(unknown.cause, 19)
expected.push(unknown.message)

const controller = new AbortController()
let aborts = 0, mapped = 0
const waiting = E.runPromiseExit(E.tryPromise({
  try: signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborts++; reject(9) })
  }),
  catch: error => { mapped++; return error }
}), { signal: controller.signal })
controller.abort()
const aborted = await waiting
assert.equal(aborted.cause.reasons[0]._tag, 'Interrupt')
expected.push(`abort ${aborts}/${mapped}`)

let zip = 'zip '
for (const fail of [false, true]) {
  let entered, finish, closed = 0
  const started = new Promise(resolve => { entered = resolve })
  const left = E.ensuring(E.promise(() => new Promise(resolve => {
    finish = resolve
    entered()
  })), E.sync(() => { closed++ }))
  const right = E.andThen(E.promise(() => started), E.suspend(() => {
    if (fail) return E.fail(7)
    finish('item')
    return E.succeed(42)
  }))
  const pair = await E.runPromiseExit(E.zip(left, right, { concurrent: true }))
  assert.equal(closed, 1)
  zip += (fail ? record(pair) : pair.value.join('')) + '/'
}
expected.push(zip)

let count = 0
const source = E.flatMap(price, n => ++count === 2 ? E.fail(7) : E.succeed(n + count))
const jobs = E.replicate(source, 3)
assert.equal(count, 0)
let index = 'index '
for (const i of [3, 2, 0, 2, 1]) {
  const done = jobs[i] && await exit(jobs[i])
  index += (!done ? 'none' : done._tag === 'Success' ? done.value : record(done)) + '/'
}
assert.equal(count, 4)
let pulls = 0
for (const n of [1, 0, -1]) {
  const values = { *[Symbol.iterator]() { pulls++; if (n) yield n; if (n) assert.fail('pulled tail') } }
  const done = await exit(E.head(n < 0 ? E.fail(8) : E.succeed(values)))
  index += (n > 0 ? done.value : n < 0 ? record(done) : Cause.squash(done.cause)._tag) + '/'
}
assert.equal(pulls, 2)
expected.push(index)

let released = 'release '
const close = observed => E.gen(function* () {
  assert.equal(Cause.squash(observed.cause), 12)
  released += String(yield* price) + (yield* discount)
})
const body = E.gen(function* () {
  yield* E.provideService(E.addFinalizer(close), price, 3)
  yield* E.provideService(E.acquireRelease(E.succeed('lease'), (owner, observed) => {
    assert.equal(owner, 'lease')
    return close(observed)
  }), price, 7)
  return yield* E.fail(12)
})
const closing = Context.add(Context.make(price, 9), discount, 4)
const final = await E.runPromiseExitWith(closing)(E.scoped(E.updateContext(body, Context.omit(discount))))
assert.equal(Cause.squash(final.cause), 12)
expected.push(released)

let runs = 0, calls = 0, attempted = 'try '
const load = E.flatMap(price, n => E.try({
  try() {
    runs++
    if (runs === 2 || runs === 3) throw runs
    return 'ok'
  },
  catch(error) {
    calls++
    if (error === 3) throw 19
    return n + error
  }
}))
assert.equal(runs, 0)
for (const n of [3, 8, 3, 4]) {
  const done = E.runSyncExit(E.provideService(load, price, n))
  attempted += (done._tag === 'Success' ? done.value : record(done)) + '/'
}
assert.deepEqual([runs, calls], [4, 2])
expected.push(attempted)

let attempts = 0, defaults = 'default '
const guarded = E.try(() => {
  attempts++
  if (attempts === 2 || attempts === 3) throw attempts
  return 'ok'
})
assert.equal(attempts, 0)
for (let i = 0; i < 4; i++) {
  const exit = E.runSyncExit(guarded)
  if (exit._tag === 'Success') defaults += exit.value
  else {
    const error = Cause.squash(exit.cause)
    assert.equal(error._tag, 'UnknownError')
    defaults += error.cause + error.message
  }
  defaults += '/'
}
expected.push(defaults)
let inline = 'inline '
for (let i = 0; i < 5; i++) {
  const result = E.runSyncExit(E.promise(() => {
    if (i === 0) throw 5
    return { then(resolve, reject) {
      if (i % 2 === 0) reject(7)
      else resolve(3)
      if (i < 3) throw 9
      resolve(8)
    } }
  }))
  inline += record(result) + '/'
}
expected.push(inline)

const test = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_native.derp'],
  { cwd: root, encoding: 'utf8' })
if (test.error) throw test.error
assert.equal(test.status, 0, test.stdout + test.stderr)
for (const row of expected) assert.ok(test.stdout.split('\n').includes(row), 'Expected ' + row + '\n' + test.stdout)
assert.match(test.stdout, /9 passed, 0 failed/)
console.log('PASS native execution, scoped services, rejection, interruption, concurrent zip and indexed replay', expected)
