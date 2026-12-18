import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Stream: S, Deferred, Result, Exit } = await import(req.resolve('effect'))
const run = effect => E.runPromise(E.scoped(effect).pipe(E.timeout('5 seconds')))
const source = S.concat(S.make(1, 2, 3, 4, 5, 6), S.fail(9))
const split = n => n % 2 === 0 ? Result.succeed(String(n)) : Result.fail(n)
const failed = stream => E.gen(function* () {
  const values = []
  const exit = yield* E.exit(S.runForEach(stream, n => E.sync(() => values.push(n))))
  assert.ok(Exit.isFailure(exit))
  return [values, exit.cause.reasons[0].error]
})
const expected = []
for (const capacity of [0, 1, 'unbounded']) {
  const concurrency = capacity === 'unbounded' ? 'unbounded' : 3
  await run(E.gen(function* () {
    const third = yield* Deferred.make()
    const [yes, no] = yield* S.partitionEffect(source, n => E.gen(function* () {
      if (n === 1) yield* Deferred.await(third)
      if (n === (capacity === 'unbounded' ? 6 : 3)) yield* Deferred.succeed(third, undefined)
      return split(n)
    }), { capacity, concurrency })
    const [[evens, a], [odds, b]] = yield* E.all([failed(yes), failed(no)], { concurrency: 2 })
    assert.deepEqual([a, b], [9, 9])
    expected.push(odds.map((odd, i) => odd + evens[i]).join('') + '/' + a)
  }))
}

for (const concurrency of [3, 'unbounded']) {
  let interrupted = 0
  const errors = await run(E.gen(function* () {
    const first = yield* Deferred.make()
    const pulling = yield* Deferred.make()
    const blocked = gate => E.onInterrupt(E.andThen(Deferred.succeed(gate, undefined), E.never),
      () => E.sync(() => interrupted++))
    const input = S.concat(S.make(1, 2), S.fromEffect(blocked(pulling)))
    const streams = yield* S.partitionEffect(input, n => n === 1 ? blocked(first) : E.gen(function* () {
      yield* Deferred.await(first)
      yield* Deferred.await(pulling)
      return yield* E.fail(7)
    }), { concurrency, capacity: 1 })
    const results = yield* E.all(streams.map(failed), { concurrency: 2 })
    assert.deepEqual(results, [[[], 7], [[], 7]])
    return results.map(r => r[1])
  }))
  expected.push([...errors, interrupted].join('/'))
}

await run(E.gen(function* () {
  const started = yield* Deferred.make()
  const failing = yield* Deferred.make()
  const [yes, no] = yield* S.partitionEffect(source, n => E.gen(function* () {
    if (n === 1) return Result.succeed(1)
    if (n === 2) {
      yield* Deferred.succeed(started, undefined)
      return yield* E.never
    }
    yield* Deferred.await(started)
    yield* Deferred.succeed(failing, undefined)
    return yield* E.fail(8)
  }), { concurrency: 2, capacity: 0 })
  yield* Deferred.await(failing)
  const [values, a] = yield* failed(yes)
  const [others, b] = yield* failed(no)
  assert.deepEqual(others, [])
  expected.push([...values, a, b].join('/'))
}))

await run(E.gen(function* () {
  const [yes, no] = yield* S.partitionEffect(source, n => E.succeed(split(n)), { capacity: 0, concurrency: 3 })
  const first = yield* S.runCollect(S.take(no, 1))
  const [evens, error] = yield* failed(yes)
  assert.equal(error, 9)
  expected.push(first.join('') + '/' + evens.join(''))
}))

await run(E.gen(function* () {
  const ready = yield* Deferred.make()
  const resume = yield* Deferred.make()
  const gate = E.andThen(Deferred.succeed(ready, undefined), Deferred.await(resume))
  const input = S.concat(S.rechunk(S.make(1, 2, 3), 1),
    S.concat(S.fromEffect(E.as(gate, 4)), S.concat(S.rechunk(S.make(5, 6), 1), S.fail(9))))
  const bus = yield* S.broadcast(input, { capacity: 1, replay: 2 })
  yield* Deferred.await(ready)
  const live = yield* S.toPull(bus)
  const values = [...yield* live]
  const short = yield* S.runCollect(S.take(S.tap(bus, () => Deferred.succeed(resume, undefined)), 3))
  const exit = yield* E.exit(E.forever(E.flatMap(live, chunk => E.sync(() => values.push(...chunk)))))
  assert.ok(Exit.isFailure(exit))
  const [late, error] = yield* failed(bus)
  assert.deepEqual([exit.cause.reasons[0].error, error], [9, 9])
  expected.push([short, values, late].map(items => items.join('')).join('/'))
}))

const file = 'tests/pass/stream_partition_effect.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['order', 'failure', 'handoff', 'shutdown', 'broadcast']) {
  assert.match(combined, new RegExp('^PASS classified_' + name + '$', 'm'))
}
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/]+$/.test(line)).sort(), expected.sort())
