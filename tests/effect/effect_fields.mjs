import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const root = fileURLToPath(new URL('../..', import.meta.url))
const ts = req('typescript')
const program = ts.createProgram([resolve(root, 'tests/effect/fixtures/effect_fields.ts')], {
  strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  paths: { effect: [req.resolve('effect').replace(/\.js$/, '.d.ts')] }
})
const diagnostics = ts.getPreEmitDiagnostics(program)
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, {
  getCanonicalFileName: s => s, getCurrentDirectory: () => root, getNewLine: () => '\n'
}))

const { Effect: E, Context, Result, Cause, Deferred, Fiber } = await import(req.resolve('effect'))
const input = Context.Service('Input')
function collect(options) {
  let names = 0, scores = 0
  const jobs = {
    name: E.flatMap(input, n => {
      names++
      return n === 0 ? E.fail('M') : E.succeed(names)
    }),
    score: E.flatMap(input, n => {
      scores++
      if (n === 1) return E.fail(scores)
      if (n === 2) return E.die(9)
      if (n === 4) return E.failCause(Cause.fromReasons([
        Cause.makeFailReason(8), Cause.makeDieReason(9), Cause.makeInterruptReason(12)
      ]))
      if (n === 5) return E.failCause(Cause.fromReasons([Cause.makeInterruptReason(5)]))
      return E.succeed(n + scores)
    })
  }
  const task = E.all(jobs, options)
  assert.deepEqual([names, scores], [0, 0])
  return { run: n => E.runSyncExit(E.provideService(task, input, n)), scores: () => scores }
}

assert.deepEqual(E.runSync(E.all({})), {})
const values = collect({})
const results = collect({ mode: 'result' })
const strict = collect({ discard: true })
const recover = collect({ discard: true, mode: 'result' })
let first = '', second = '', discarded = ''
for (let n = 0; n < 6; n++) {
  if (n < 4) {
    const a = values.run(n), b = results.run(n)
    first += a._tag === 'Success' ? '' + a.value.name + a.value.score : Cause.squash(a.cause)
    if (b._tag === 'Failure') second += Cause.squash(b.cause)
    else {
      second += Result.isSuccess(b.value.name) ? b.value.name.success : b.value.name.failure
      second += Result.isSuccess(b.value.score) ? b.value.score.success : 'F'
    }
  }
  const a = strict.run(n), b = recover.run(n)
  if (n === 4) {
    assert.deepEqual(a.cause.reasons.map(r => r._tag), ['Fail', 'Die', 'Interrupt'])
    assert.deepEqual(b.cause.reasons.map(r => r._tag), ['Die', 'Die', 'Interrupt'])
    assert.deepEqual(b.cause.reasons.map(r => r.defect ?? r.fiberId), [8, 9, 12])
  }
  for (const exit of [a, b]) {
    if (exit._tag === 'Success') assert.equal(exit.value, undefined)
    if (n === 5) assert.equal(exit.cause.reasons[0].fiberId, 5)
    discarded += exit._tag[0]
  }
}
discarded += '' + strict.scores() + recover.scores()
// Use the same context on each replay of both positional programs.
function positional(mode) {
  let left = 0, right = 0, scores = 0
  const read = E.sync(() => ++left)
  const score = E.flatMap(input, n => {
    scores++
    return n === 1 ? E.fail('F') : n === 2 ? E.die(9) : E.succeed(n + scores)
  })
  const task = mode === 'result' ? E.all([read, score], { mode })
    : E.all([read, E.sync(() => ++right), score])
  return n => E.runSyncExit(E.provideService(task, input, n))
}
const triple = positional('default'), pair = positional('result')
const unwrap = item => Result.isSuccess(item) ? item.success : item.failure
let positions = ''
for (const n of [1, 3, 2]) {
  const values = triple(n), results = pair(n)
  positions += values._tag === 'Success' ? values.value.join('') : Cause.squash(values.cause)
  positions += results._tag === 'Success' ? results.value.map(unwrap).join('') : Cause.squash(results.cause)
  positions += '/'
}

const twice = E.runSync(E.all([E.succeed(1), E.succeed(4)]))
const thrice = E.runSync(E.all([E.succeed(1), E.succeed(4), E.succeed(1)], { mode: 'result' }))
positions += twice.join('') + thrice[1].success

let closed = 0, starts = 0
function workers(action, masked) {
  const check = effect => E.withFiber(fiber => {
    assert.equal(fiber.interruptible, !masked)
    return effect
  })
  return {
    name: E.onExit(check(action === 'fail' ? E.fail('N') : E.succeed(8)), exit => {
      closed++
      if (action === 'fail') assert.equal(Cause.squash(exit.cause), 'N')
      else assert.equal(exit.value, 8)
      return action === 'release' ? E.fail('N') : E.void
    }),
    score: E.onExit(check(action === 'pass' ? E.succeed(42) : action === 'die' ? E.die(9) : E.fail(7)), exit => {
      closed++
      if (action !== 'pass') assert.equal(Cause.squash(exit.cause), action === 'die' ? 9 : 7)
      return action === 'both' ? E.die(6) : E.void
    }),
    active: check(E.sync(() => { starts++; return true }))
  }
}

function named(concurrency, masked) {
  return E.gen(function* () {
    let line = masked ? 'M' : 'O'
    const options = { concurrency, mode: 'result' }
    for (const action of ['pass', 'fail', 'release']) {
      const row = yield* E.all(workers(action, masked), options)
      assert.equal(row.active.success, true)
      line += String(unwrap(row.name)) + unwrap(row.score)
    }
    assert.equal(yield* E.all(workers('release', masked), { ...options, discard: true }), undefined)
    return line
  })
}
let mixed = ''
for (const width of [2, 'unbounded']) {
  mixed += await E.runPromise(E.uninterruptibleMask(restore =>
    E.zipWith(named(width, true), restore(named(width, false)), (a, b) => a + b)))
}
assert.equal(closed, 32)
const concurrency = 'unbounded'
const ordered = await E.runPromise(E.all(Object.values(workers('pass', false)), { concurrency }))
assert.equal(ordered[2], true)
const actions = workers('release', false)
const recovered = await E.runPromise(E.all([actions.name, actions.score], { concurrency, mode: 'result' }))
let workerPositions = ordered.slice(0, 2).join('') + recovered.map(unwrap).join('')
const success = workers('pass', false)
workerPositions += (await E.runPromise(E.all([success.name, success.score], { concurrency }))).join('')
const fails = await E.runPromise(E.all(Object.values(workers('fail', false)), { concurrency, mode: 'result' }))
assert.equal(fails[2].success, true)
workerPositions += fails.slice(0, 2).map(unwrap).join('')
starts = 0
for (const action of ['fail', 'release', 'die', 'both']) {
  const options = ['fail', 'release'].includes(action) ? { discard: true } : { mode: 'result' }
  const exit = await E.runPromiseExit(E.all(workers(action, false), options))
  for (const reason of exit.cause.reasons) workerPositions += reason.error ?? reason.defect
}
assert.equal(starts, 0)
const gate = Deferred.makeUnsafe()
let pending = ''
const parent = E.runFork(E.uninterruptible(E.gen(function* () {
  yield* Deferred.await(gate)
  const row = yield* E.all(workers('pass', true), { concurrency: 2 })
  assert.ok(row.active && row.score === 42)
  pending += row.name
})))
parent.interruptUnsafe(31)
E.runSync(Deferred.succeed(gate, undefined))
assert.ok(Cause.hasInterrupts((await E.runPromise(E.timeout(Fiber.await(parent), '5 seconds'))).cause))
pending += 'I'
function inferred(options) {
  function read() {
    let count = 0
    return E.sync(() => ++count)
  }
  let scores = 0
  const score = E.flatMap(input, n => {
    scores++
    if (n === 1) return E.fail(scores)
    if (n === 4) return E.failCause(Cause.fromReasons([
      Cause.makeFailReason(8), Cause.makeDieReason(9), Cause.makeInterruptReason(12)
    ]))
    return E.succeed(n + scores)
  })
  const task = E.all([read(), read(), E.succeed(true), read(), score, read()], options)
  return n => E.runSyncExit(E.provideService(task, input, n))
}
const plain = inferred({})
const projected = inferred({ mode: 'result' })
assert.deepEqual(E.runSync(E.all([])), [])
assert.equal(Cause.squash(plain(1).cause), 1)
const row = projected(1).value
assert.equal(row[4].failure, 1)
assert.ok(Result.isSuccess(row[5]))
assert.equal(inferred({ mode: 'result', discard: true })(1).value, undefined)
const replay = plain(3).value
assert.equal(replay[2], true)
const reasons = projected(4).cause.reasons
assert.deepEqual(reasons.map(r => r.defect ?? r.fiberId), [8, 9, 12])
const sequentialShape = 'F' + row[0].success + replay[0] + replay[4] +
  [replay[0], replay[1], replay[3], replay[5]].join('') + reasons.length

let workerShape = ''
for (const width of [2, 'unbounded']) {
  for (const action of ['pass', 'release', 'die']) {
    const { name, score, active } = workers(action, false)
    const exit = await E.runPromiseExit(E.all([name, active, score, active, active], {
      concurrency: action === 'die' ? 1 : width, mode: action === 'pass' ? 'default' : 'result'
    }))
    if (action === 'pass') workerShape += '' + exit.value[0] + exit.value[2]
    else if (action === 'release') workerShape += '' + exit.value[2].failure + exit.value[0].failure
    else {
      assert.equal(Cause.squash(exit.cause), 9)
      workerShape += 'D'
    }
  }
}
for (const mode of ['result', 'default']) {
  const exit = await E.runPromiseExit(E.all(workers('release', false), { mode, discard: true }))
  workerShape += exit._tag[0]
}
const derp = process.env.DERP || 'bin/derp'
const opts = { cwd: root, encoding: 'utf8' }
const invalid = spawnSync(derp, ['check', 'tests/fail/effect_fields.derp'], opts)
assert.notEqual(invalid.status, 0)
assert.match(invalid.stdout + invalid.stderr, /DL4001.*missing required effect interface .Secret./)
for (const [file, error] of [
  ['effect_duplicate_column', /DL2008.*static_assert/],
  ['effect_column_mode', /DL2002.*expected Exit.*got bool/],
  ['collect_wrong_shape', /DL2002.*expected bool, got u32/],
  ['effect_ambiguous_worker', /DL2008.*static_assert/]
]) {
  const check = spawnSync(derp, ['check', 'tests/fail/' + file + '.derp'], opts)
  assert.notEqual(check.status, 0)
  assert.match(check.stdout + check.stderr, error)
}
const output = execFileSync(derp, ['miri', '--test', 'tests/pass/effect_fields.derp'], opts)
const traces = [first, second, discarded, positions, mixed, workerPositions, pending, sequentialShape, workerShape]
for (const trace of traces) assert.ok(output.split('\n').includes(trace), `Missing ${trace} in ${output}`)
assert.match(output, /9 passed, 0 failed/)
console.log('PASS typed collections, replay and worker masks', ...traces)
