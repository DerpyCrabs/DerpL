import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Deferred: D, Fiber, Result } = await import(req.resolve('effect'))
const run = f => E.runPromise(E.timeout(E.gen(f), '5 seconds'))
const options = { concurrency: 'unbounded' }
const ordered = await run(function* () {
  const gate = yield* D.make()
  let started = 0
  let finalized = 0
  const tracked = effect => E.ensuring(effect, E.sync(() => { finalized++ }))
  yield* tracked(E.succeed(8))
  const values = yield* E.forEach([0, 1, 2, 3, 4, 5, 6], i => tracked(E.gen(function* () {
    if (++started === 7) yield* D.succeed(gate, undefined)
    yield* D.await(gate)
    return i + 1
  })), options)
  const results = yield* E.all([10, 11, 12, 13].map(i => tracked(i === 11 ? E.fail(11) : E.succeed(i + 1))),
    { ...options, mode: 'result' })
  for (const [count, concurrency] of [[9, 'unbounded'], [21, 1]]) {
    assert.equal(yield* E.replicateEffect(tracked(E.succeed(21)), count,
      { concurrency, discard: true }), undefined)
  }
  return [values.join(''), results.map(r => Result.isSuccess(r) ? 'S' + r.success : 'F' + r.failure).join(''), finalized].join('/')
})

let cleanup = ''
for (const mode of [0, 1, 2]) cleanup += await run(function* () {
  const gate = yield* D.make()
  let started = 0
  const interrupted = []
  const work = E.forEach([0, 1, 2, 3, 4], i => E.onInterrupt(E.gen(function* () {
    if (++started === 5) yield* D.succeed(gate, undefined)
    if (i === 4 && mode < 2) {
      yield* D.await(gate)
      return yield* E.fail(7)
    }
    return yield* E.never
  }), ids => E.gen(function* () {
    interrupted.push([...ids])
    if (i === 0 && mode > 0) return yield* E.die(8)
  })), { ...options, discard: true })
  const fiber = yield* E.forkChild(work)
  if (mode === 2) {
    yield* D.await(gate)
    yield* Fiber.interrupt(fiber)
  }
  const exit = yield* Fiber.await(fiber)
  for (const ids of interrupted) assert.deepEqual(ids, [fiber.id])
  return exit.cause.reasons.map(r => r._tag === 'Interrupt' ? 'I' : r._tag === 'Fail' ? 'F' + r.error : 'D' + r.defect).join('') +
    '/' + interrupted.length + '/'
})
assert.equal(ordered, '1234567/S11F11S13S14/42')
assert.equal(cleanup, 'F7/4/D7D8/4/ID8/5/')
let admission = ''
for (const concurrency of [0, 2, 'unbounded']) {
  let pulls = 0, calls = 0
  function* source(n) {
    for (let i = 0; i < n; i++) yield ++pulls
  }
  const failure = await E.runPromise(E.flip(E.forEach(source(6), (n, index) => {
    assert.equal(n, index + 1)
    calls++
    return index === 2 ? E.fail(7) : E.succeed(n)
  }, { concurrency })))
  admission += `${pulls}${calls}${failure}/`
  pulls = 0
  const values = await E.runPromise(E.forEach(source(8), (n, i) =>
    i % 2 === 0 ? E.as(E.yieldNow, i + 1) : E.succeed(n), { concurrency }))
  admission += values.join('') + '/'
  for (const n of [0, 3]) admission += (await E.runPromise(E.replicateEffect(E.succeed(4), n, { concurrency }))).join('') + '/'
}
let clean = 0
const failed = await E.runPromiseExit(E.forEach([1, 2, 3, 4], (_, i) => {
  if (i === 0) return E.onInterrupt(E.never, () => E.suspend(() => { clean++; return E.die(8) }))
  assert.equal(i, 1)
  return E.fail(7)
}, options))
admission += failed.cause.reasons.map(r => { assert.equal(r._tag, 'Die'); return r.defect }).join('') + clean
const path = 'tests/pass/unbounded_traversal.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.deepEqual(proc.stdout.split('\n').filter(line => /^[0-9SFID/]+$/.test(line)), [ordered, cleanup, admission])
for (const name of ['unbounded_gate', 'unbounded_cleanup', 'iterator_admission']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS Effect unbounded traversal', ordered, cleanup, admission)
