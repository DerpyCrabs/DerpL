import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Queue, Result, Stream: S, Deferred, Exit } = await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))
const input = S.concat(S.fromArrays([2, 4, 6, 1, 3, 5], [12, 14, 16, 11, 13, 15]), S.fail(9))
const classify = n => n % 2 === 0 ? Result.succeed(String(n)) : Result.fail(n)
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const traces = []
  let pulled = 0
  yield* E.scoped(E.gen(function* () {
    yield* S.range(0, 31).pipe(S.rechunk(1), S.tap(() => E.sync(() => pulled++)), S.partition(Result.succeed))
    yield* TestClock.adjust(0)
    assert.equal(pulled, 17)
    traces.push(String(pulled))
  })).pipe(E.provide(TestClock.layer()))
  for (const capacity of [0, 1]) {
    const [yes, no] = yield* S.partitionQueue(input, classify, { capacity })
    let trace = ''
    for (const side of [no, yes, yes, no]) {
      for (let i = 0; i < 3; i++) trace += yield* Queue.take(side)
      trace += '/'
    }
    const a = yield* E.exit(Queue.take(yes))
    const b = yield* E.exit(Queue.take(no))
    assert.ok(Exit.isFailure(a) && Exit.isFailure(b))
    assert.equal(a.cause.reasons[0].error, b.cause.reasons[0].error)
    traces.push(trace + a.cause.reasons[0].error)
  }
  const [yes, no] = yield* S.partition(input, classify, { capacity: 0 })
  const head = yield* S.runCollect(S.take(yes, 1))
  const odds = []
  const tail = yield* E.exit(S.runForEach(no, n => E.sync(() => odds.push(n))))
  assert.ok(Exit.isFailure(tail))
  assert.equal(tail.cause.reasons[0].error, 9)
  traces.push(head.join('') + '/' + odds.join(''))

  let interrupted = 0
  const started = yield* Deferred.make()
  let finalized
  const blocked = E.onExit(E.andThen(Deferred.succeed(started, undefined), E.never),
    exit => E.sync(() => { if (Exit.hasInterrupts(exit)) interrupted++ }))
  const child = S.onExit(S.fromEffect(blocked), exit => E.sync(() => {
    finalized = exit.cause.reasons[0].error
  }))
  const outer = S.concat(S.succeed(child), S.fromEffect(E.andThen(Deferred.await(started), E.fail(8))))
  const exit = yield* E.exit(S.runDrain(S.flatten(outer, { concurrency: 'unbounded', bufferSize: 1 })))
  assert.ok(Exit.isFailure(exit))
  traces.push([exit.cause.reasons[0].error, interrupted, finalized].join('/'))
  return traces.sort()
})).pipe(E.timeout('5 seconds')))
const file = 'tests/pass/stream_pressure.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['default_capacity', 'partition', 'shutdown', 'outer_interrupt']) {
  assert.match(combined, new RegExp('^PASS pressure_' + name + '$', 'm'))
}
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/]+$/.test(line)).sort(), expected)
