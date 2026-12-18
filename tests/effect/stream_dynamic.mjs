import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Stream: S, Deferred, Exit, Scope, Channel } = await import(req.resolve('effect'))
const options = { concurrency: 'unbounded', bufferSize: 1 }
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const traces = []
  for (const size of [7, 4]) {
    const gate = yield* Deferred.make()
    let started = 0
    let closed = 0
    const children = Array.from({ length: size }, (_, i) => S.ensuring(S.unwrap(E.gen(function* () {
      if (++started === size) yield* Deferred.succeed(gate, undefined)
      yield* Deferred.await(gate)
      return size === 7 ? S.succeed(i + 1) : S.forever(S.succeed(4))
    })), E.sync(() => { closed++ })))
    const merged = S.mergeAll(children, options)
    const values = yield* S.runCollect(size === 7 ? merged : S.take(merged, 1))
    traces.push(values.reduce((a, b) => a + b, 0) + '/' + closed)
  }
  const ready = yield* Deferred.make()
  const first = S.fromEffect(E.andThen(Deferred.succeed(ready, undefined), E.never))
  const failing = S.fromChannel(Channel.fromTransform((_, scope) => E.gen(function* () {
    yield* Scope.addFinalizer(scope, E.fail(7))
    let sent = false
    return E.suspend(() => {
      if (sent) return E.fail(7)
      sent = true
      return E.succeed([3])
    })
  })))
  const outer = S.concat(S.succeed(first), S.fromEffect(E.as(Deferred.await(ready), failing)))
  const prefix = []
  const exit = yield* E.exit(S.runForEach(S.flatten(outer, options), n => E.sync(() => prefix.push(n))))
  assert.ok(Exit.isFailure(exit))
  traces.push([...prefix, ...exit.cause.reasons.map(r => r.error)].join('/'))

  const resume = yield* Deferred.make()
  const tail = S.concat(S.fromArrayEffect(E.as(Deferred.await(resume), [3, 5])), S.fail(8))
  const keyed = S.groupByKey(S.concat(S.make(1, 2, 4, 6), tail), n => n % 2, {
    bufferSize: 1, idleTimeToLive: '30 millis'
  })
  const pull = yield* S.toPull(keyed)
  const pending = []
  const group = E.gen(function* () {
    if (!pending.length) pending.push(...yield* pull)
    return pending.shift()
  })
  const [a, odd] = yield* group
  const [b, even] = yield* group
  const firstOdds = yield* S.runCollect(odd)
  const evens = yield* S.runCollect(even)
  yield* Deferred.succeed(resume, undefined)
  const [c, later] = yield* group
  assert.deepEqual([a, b, c], [1, 0, 1])
  const lastOdds = yield* S.runCollect(later)
  const failure = yield* E.exit(pull)
  assert.ok(Exit.isFailure(failure))
  traces.push([firstOdds.join(''), evens.join(''), lastOdds.join(''), failure.cause.reasons[0].error].join('/'))

  const groups = S.groupBy(S.rechunk(S.range(1, 12), 1), n => E.succeed([n % 4, n]), { bufferSize: 1 })
  const values = [0, 0, 0, 0]
  yield* S.runForEach(S.flatMap(groups, ([, sub]) => sub, options), n => E.sync(() => {
    values[n % 4] = values[n % 4] * 100 + n
  }))
  traces.push(values.join('/') + '/')
  return traces.sort()
})).pipe(E.timeout('5 seconds')))

const file = 'tests/pass/stream_dynamic.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
if (result.error) throw result.error
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
assert.equal(result.status, 0)
const combined = result.stdout + result.stderr
for (const name of ['gate', 'failure', 'group_expiry', 'join_groups', 'leftover']) {
  assert.match(combined, new RegExp('^PASS dynamic_' + name + '$', 'm'))
}
assert.deepEqual(combined.split(/\r?\n/).filter(line => /^[0-9/]+$/.test(line)).sort(), expected)
