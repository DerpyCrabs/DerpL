import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const dir = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(dir, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, TxRef: T, TxQueue: Q, Fiber, Request, RequestResolver, Context } = await import(req.resolve('effect'))
const expected = []
const record = (tag, ...values) => expected.push([tag, ...values].join(' '))
const a = T.makeUnsafe(3)
const b = T.makeUnsafe(false)
const journal = E.runSync(E.tx(E.gen(function* () {
  const tx = yield* E.Transaction
  assert.equal(tx.journal.size, 0)
  assert.equal(tx.journal.get(b), undefined)
  yield* T.set(b, true)
  yield* T.set(a, 111)
  assert(tx.journal.delete(a) && !tx.journal.delete(a) && tx.journal.size === 1)
  tx.journal.clear()
  assert.equal(tx.journal.size, 0)
  const x = yield* T.get(a)
  assert(!tx.journal.get(a).written)
  yield* E.tx(E.gen(function* () {
    assert.equal(yield* E.Transaction, tx)
    yield* T.set(b, true)
    yield* T.update(a, n => n + 1)
    const draft = tx.journal.get(a)
    draft.value *= 2
    draft.written = true
  }))
  assert.equal(yield* T.get(b), true)
  const order = [...tx.journal].reduce((n, [key, draft]) => draft.written ? n * 10 + (key === a ? 1 : 2) : n, 0)
  if (tx.attempt === 1) {
    E.runSync(T.set(a, 8))
    assert.equal(x, 3)
    assert.equal(yield* T.get(a), 8)
    return yield* E.fail(9)
  }
  assert.equal(tx.retryReason, 'conflict')
  const entry = tx.journal.get(a)
  return [tx.attempt, entry.version, entry.value, order]
})))
record('journal', ...journal)
record('versions', a.version, b.version)
const key = T.makeUnsafe(1)
const retry = await E.runPromise(E.tx(E.gen(function* () {
  const tx = yield* E.Transaction
  const n = yield* T.get(key)
  if (tx.attempt === 1) {
    E.runSync(T.set(key, 2))
    assert.equal(yield* T.get(key), 1)
    return yield* E.txRetry
  }
  assert.equal(tx.retryReason, 'retry')
  return [tx.attempt, n]
})).pipe(E.timeout(5000)))
record('retry', ...retry)
const failed = E.runSyncExit(E.tx(E.gen(function* () {
  yield* T.set(key, 13)
  yield* E.exit(E.txRetry)
  assert.equal((yield* E.Transaction).retry, true)
  return yield* E.fail(11)
})))
record('rollback', failed.cause.reasons[0].error, key.value)

const wake = await E.runPromise(E.gen(function* () {
  const x = yield* T.make(3)
  const y = yield* T.make(4)
  const child = yield* E.forkChild(E.tx(E.gen(function* () {
    const tx = yield* E.Transaction
    const n = yield* T.get(x)
    const v = yield* T.get(y)
    if (tx.attempt === 1) {
      yield* T.set(x, 99)
      yield* E.exit(E.txRetry)
      return [0, 0, 0]
    }
    assert.equal(tx.retryReason, 'retry')
    return [tx.attempt, n, v]
  })), { startImmediately: true })
  assert.equal(x.pending.size, 1)
  assert.equal(y.pending.size, 1)
  yield* T.set(y, 4)
  const value = yield* Fiber.join(child)
  assert.equal(x.pending.size + y.pending.size, 0)
  return value
}).pipe(E.timeout(5000)))
record('wake', ...wake)
record('queue', E.runSync(E.tx(E.gen(function* () {
  const queue = yield* Q.unbounded()
  yield* Q.offer(queue, 42)
  return yield* Q.take(queue)
}))))

const opened = Promise.withResolvers()
const release = Promise.withResolvers()
const responses = []
const read = Request.of()
const resolver = RequestResolver.makeWith({
  batchKey: () => 0,
  delay: E.yieldNow,
  collectWhile: entries => entries.size < 3,
  preCheck(entry) { entry.uninterruptible = entry.request.id === 1; return true },
  runAll: entries => E.gen(function* () {
    opened.resolve()
    yield* E.promise(() => release.promise)
    for (const entry of entries) yield* Request.succeed(entry, entry.request.id + 7)
  })
})
const done = Promise.withResolvers()
const submit = id => E.requestUnsafe(read({ id }), {
  resolver, context: Context.empty(), onExit: exit => {
    responses.push(exit.value)
    if (responses.length === 2) done.resolve()
  }
})
const timeout = setTimeout(() => { throw Error('resolver timeout') }, 5000)
try {
  const remove = submit(5)
  remove()
  remove()
  const cancel = submit(2)
  await opened.promise
  cancel()
  cancel()
  release.resolve()
  submit(1)()
  await done.promise
} finally { clearTimeout(timeout) }
assert.deepEqual(responses.sort(), [8, 9])
record('cutoff', responses.length, responses.reduce((n, v) => n + v, 0))

const result = spawnSync(process.env.DERP || 'bin/derp', ['miri', '--test', 'tests/pass/effect_journal.derp'],
  { encoding: 'utf8', cwd: root, timeout: 60000 })
assert.equal(result.status, 0, result.stdout + result.stderr + (result.error ?? ''))
for (const name of ['nested_journal', 'stale_retry', 'dispatch_cutoff', 'retry_registration']) {
  assert.match(result.stdout + result.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
assert.deepEqual(result.stdout.split('\n').filter(row => /^[a-z]+ [0-9 ]+$/.test(row)).sort(), expected.sort())
console.log('PASS optimistic journal, stale retry and request cutoff', ...expected)
