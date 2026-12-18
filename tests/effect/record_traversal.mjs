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

const ordered = options => run(function* () {
  const gate = yield* D.make()
  let finished = 0
  const observed = []
  const tracked = job => E.onExit(job, exit => E.sync(() => {
    observed.push(exit.value)
    finished++
  }))
  const jobs = {
    title: tracked(E.as(D.await(gate), 'Book')),
    score: tracked(E.succeed(42)),
    active: tracked(E.as(D.succeed(gate, undefined), true)),
  }
  const row = yield* E.all(jobs, options)
  assert.deepEqual(row, { title: 'Book', score: 42, active: true })
  assert.equal(finished, 3)
  assert.equal(yield* E.all(jobs, { ...options, discard: true }), undefined)
  assert.equal(finished, 6)
  assert.deepEqual(observed.filter(value => typeof value === 'string'), ['Book', 'Book'])
  assert.deepEqual(yield* E.all({}, options), {})
  return row.title + row.score + (row.active ? '/active' : '')
})

const order = await ordered(options)
const unbounded = await ordered({ concurrency: 'unbounded' })
const results = await run(function* () {
  const jobs = {
    title: E.onExit(E.succeed('Book'), exit => {
      assert.equal(exit.value, 'Book')
      return E.fail(6)
    }),
    score: E.fail(7),
    active: E.succeed(true),
  }
  const row = yield* E.all(jobs, { ...options, mode: 'result' })
  assert(Result.isFailure(row.title) && Result.isFailure(row.score) && Result.isSuccess(row.active))
  assert.equal(yield* E.all(jobs, { mode: 'result', discard: true, concurrency: 0 }), undefined)
  return [row.title.failure, row.score.failure].join('') + (row.active.success ? '/active' : '')
})

await run(function* () {
  let starts = ''
  const jobs = {
    title: E.sync(() => { starts += 't'; return 'Book' }),
    score: E.suspend(() => { starts += 's'; return E.fail(7) }),
    active: E.sync(() => { starts += 'a'; return true }),
  }
  assert.equal(yield* E.flip(E.all(jobs, { concurrency: 1 })), 7)
  assert.equal(starts, 'ts')
  const mixed = yield* E.all(jobs, { mode: 'result', concurrency: 1 })
  assert.equal(starts, 'tstsa')
  assert.equal(mixed.title.success, 'Book')
  assert.equal(mixed.score.failure, 7)
  assert.equal(mixed.active.success, true)
})

let rollback = ''
for (const mode of ['fail', 'defect', 'cancel']) rollback += await run(function* () {
  const started = yield* D.make()
  const cancel = yield* D.make()
  let late = false
  let closed = 0
  let senders
  const tracked = job => E.ensuring(job, E.sync(() => { closed++ }))
  const jobs = {
    title: tracked(E.onInterrupt(E.andThen(D.succeed(started, undefined), E.never), ids => {
      senders = [...ids]
      return E.die(8)
    })),
    score: tracked(E.andThen(D.await(started), mode === 'fail' ? E.fail(7)
      : mode === 'defect' ? E.die(7) : E.andThen(D.succeed(cancel, undefined), E.never))),
    active: tracked(E.sync(() => { late = true })),
  }
  const fiber = yield* E.forkChild(E.all(jobs, mode === 'fail' ? options : { ...options, mode: 'result' }))
  if (mode === 'cancel') {
    yield* D.await(cancel)
    yield* Fiber.interrupt(fiber)
  }
  const exit = yield* Fiber.await(fiber)
  assert.equal(late, false)
  assert.equal(closed, 2)
  assert.deepEqual(senders, [fiber.id])
  return exit.cause.reasons.map(r => r._tag === 'Interrupt' ? 'I'
    : r._tag === 'Fail' ? 'F' + r.error : 'D' + r.defect).join('') + '/'
})
assert.equal(rollback, 'D7D8/D7D8/ID8/')
const path = 'tests/pass/record_traversal.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', args.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000,
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
assert.deepEqual(proc.stdout.split('\n').filter(line => line.includes('/')), [order, unbounded, results, rollback])
for (const name of ['record_order', 'record_results', 'record_rollback', 'record_completed_prefix']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS Effect.all records', order, results, rollback)
