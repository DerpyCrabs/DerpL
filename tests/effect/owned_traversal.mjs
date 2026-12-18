import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect: E, Deferred: D, Fiber, Result } = await import(req.resolve('effect'))
const run = f => E.runPromise(E.timeout(E.gen(f), '5 seconds'))
const options = { concurrency: 2 }
const inputs = [0, 1, 2, 3, 4, 5]
const order = await run(function* () {
  const gate = yield* D.make()
  const values = yield* E.forEach(inputs, i => E.gen(function* () {
    if (i === 0) yield* D.await(gate)
    if (i === 5) yield* D.succeed(gate, undefined)
    return { index: i }
  }), options)
  const next = yield* D.make()
  const selected = yield* E.filterMapEffect(inputs.slice(0, 5), i => E.gen(function* () {
    if (i === 0) yield* D.await(next)
    if (i === 4) yield* D.succeed(next, undefined)
    return [0, 1, 3].includes(i) ? Result.succeed(i) : Result.fail(i)
  }), options)
  const discard = yield* E.forEach(inputs, i => E.succeed({ index: i }), { ...options, discard: true })
  assert.equal(discard, undefined)
  return [values.map(item => item.index), selected].map(a => a.join('')).join('/')
})
const validate = options => run(function* () {
  const results = yield* E.all(inputs.map(i => E.ensuring(i === 2 ? E.fail(7) : E.succeed(i),
    i === 3 ? E.fail(8) : E.void)), { ...options, mode: 'result' })
  const check = i => i % 2 === 0 ? E.fail(i) : E.succeed(i)
  const [values, errors] = yield* E.partition(inputs, check, options)
  const invalid = yield* E.flip(E.validate(inputs, check, { ...options, discard: true }))
  return [results.map(r => Result.isSuccess(r) ? 'S' + r.success : 'F' + r.failure),
    values, errors, [], invalid].map(a => a.join('')).join('/')
})
const validation = await validate(options)
const unbounded = await validate({ concurrency: 'unbounded' })
let rollback = ''
for (const mode of [0, 1, 2]) rollback += await run(function* () {
  const ready = yield* D.make()
  const cancel = yield* D.make()
  const work = E.forEach(inputs, i => {
    if (i === 0) return E.onInterrupt(E.andThen(D.succeed(ready, undefined), E.never), () => E.die(8))
    if (i !== 4) return E.succeed(i)
    return E.andThen(D.await(ready), mode === 0 ? E.fail(7) : mode === 1 ? E.die(7)
      : E.andThen(D.succeed(cancel, undefined), E.never))
  }, options)
  const fiber = yield* E.forkChild(work)
  if (mode === 2) {
    yield* D.await(cancel)
    yield* Fiber.interrupt(fiber)
  }
  const exit = yield* Fiber.await(fiber)
  return exit.cause.reasons.map(reason => reason._tag === 'Interrupt' ? 'I'
    : reason._tag === 'Fail' ? 'F' + reason.error : 'D' + reason.defect).join('') + '/'
})
assert.equal(order, '012345/130')
assert.equal(validation, 'S0S1F7F8S4S5/135/024//024')
assert.equal(rollback, 'D7D8/D7D8/ID8/')
const runtime = await run(function* () {
  const gate = yield* D.make()
  const started = yield* D.make()
  const width = { concurrency: 3 }
  let busy = 0
  const values = yield* E.forEach(Array.from({ length: 9 }, (_, i) => i), i => E.gen(function* () {
    assert(++busy <= 3)
    if (busy === 3) yield* D.succeed(started, undefined)
    if (i < 3) yield* D.await(started)
    if (i < 2) yield* D.await(gate)
    if (i === 8) yield* D.succeed(gate, undefined)
    busy--
    return i + 1
  }), width)
  assert.equal(busy, 0)
  const kept = yield* E.filter([5, 3, 4, 6, 3, 8], n => E.succeed(n % 2 === 1), width)
  const errors = yield* E.flip(E.validate([10, 11, 12, 13, 14, 15, 16],
    n => n % 2 === 0 ? E.fail(n) : E.succeed(n + 1), { ...width, discard: true }))
  return [values, kept, errors].map(xs => xs.join('')).join('/')
})
let filters = ''
for (const mode of [0, 1, 2, 3]) filters += await run(function* () {
  const ready = yield* D.make()
  const gate = yield* D.make()
  const source = inputs.map(index => ({ index }))
  let finished = 0
  const work = E.filter(source, (item, i) => E.ensuring(E.gen(function* () {
    assert.equal(item.index, i)
    if (i === 0) {
      yield* D.succeed(ready, undefined)
      yield* E.onInterrupt(D.await(gate), () => E.die(8))
    }
    if (mode === 2 && i === 3) {
      yield* D.await(ready)
      return yield* E.fail(7)
    }
    if (i === 5) yield* D.succeed(gate, undefined)
    return i % 2 === 0
  }), E.sync(() => { finished++ })), { concurrency: mode === 1 ? 'unbounded' : 2 })
  if (mode === 2) {
    const exit = yield* E.exit(work)
    assert.equal(finished, 4)
    return exit.cause.reasons.map(r => 'D' + r.defect).join('') + '/'
  }
  const hits = yield* (mode === 3 ? E.asVoid(work) : work)
  assert.equal(finished, 6)
  return (hits ?? []).map(item => item.index).join('') + '/'
})
assert.equal(runtime, '123456789/533/10121416')
assert.equal(filters, '024/024/D7D8//')
const path = 'tests/pass/owned_traversal.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', args.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000,
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.deepEqual(proc.stdout.split('\n').filter(line => /^[0-9SFID/]+$/.test(line)), [order, validation, unbounded, rollback, runtime, filters])
for (const name of ['owned_order', 'owned_validation', 'owned_rollback', 'owned_refill_after_release_failure', 'runtime_width', 'owned_filter']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS Effect traversal with exclusive owners', order, validation, rollback, runtime, filters)
