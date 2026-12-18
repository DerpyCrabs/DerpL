import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect: E, Cause, Result, Option } = await import(req.resolve('effect'))
const run = E.runSync
const reason = Cause.fromReasons([Cause.makeFailReason(4), Cause.makeDieReason(6), Cause.makeInterruptReason(5)])
const recovery = []
const mark = n => E.sync(() => { recovery.push(n) })
const mixed = E.failCause(reason)
const logged = mixed.pipe(
  E.tapError(mark), E.tapDefect(mark),
  E.tapCauseFilter(c => Result.succeed(c.reasons.length), mark),
  E.catchIf(() => true, () => E.succeed(100))
)
const residual = E.runSyncExit(logged).cause
assert.deepEqual(residual.reasons.map(r => r._tag), ['Die', 'Die', 'Interrupt'])
recovery.push(residual.reasons.length)
recovery.push(run(E.catchCauseFilter(mixed, c => Result.succeed(c.reasons[1].defect), (n, c) => E.succeed(n + c.reasons.length))))
recovery.push(run(E.catchIf(E.fail(8), e => e === 8, e => E.succeed(e + 1))))
recovery.push(run(E.flip(E.tapCause(E.fail(1), () => E.fail(7)))))
assert.deepEqual(run(E.flip(E.sandbox(mixed))), reason)
assert.equal(E.runSyncExit(E.ignore(mixed))._tag, 'Failure')
assert.equal(run(E.ignore(E.fail(1))), undefined)

const branches = []
const right = E.zipWith(E.flatMap(E.succeed(4), n => E.succeed(n + 1)), E.succeed(7), (a, b) => a + b)
branches.push(run(right), run(E.flip(E.filterOrFail(right, n => n < 10, n => n + 4))))
branches.push(run(E.filterMapOrElse(right, n => Result.fail(n + 2), n => E.succeed(n * 2))))
branches.push(run(E.flip(E.fromOption(Option.none(), () => 23))))
let state = 0
run(E.whileLoop({ while: () => state < 3, body: () => E.succeed(state + 1), step: n => { state = n } }))
branches.push(state)
assert.deepEqual(run(E.when(E.succeed(10), E.succeed(true))), run(E.transposeOption(Option.some(E.succeed(10)))))
assert.deepEqual(run(E.when(E.die('unexpected'), E.succeed(false))), Option.none())

assert.equal(run(E.flip(E.when(E.die('unexpected'), E.fail(2)))), 2)
const items = [1, 2, 3, 4]
const ordered = []
ordered.push(run(E.reduce(items, () => 10, (n, item, i) => E.succeed(n + item + i))))
ordered.push(Option.getOrThrow(run(E.findFirstFilter(items, n => E.succeed(n > 2 ? Result.succeed(n * 2) : Result.fail(n))))))
ordered.push(run(E.firstSuccessOf(items.map(n => E.suspend(() => {
  ordered.push(n)
  return n === 3 ? E.succeed(n * 2) : E.fail(n)
})))))
const classify = n => n % 2 === 0 ? E.fail(n) : E.succeed(String(n))
assert.deepEqual(run(E.partition(items, classify)), [['1', '3'], [2, 4]])
ordered.push(...run(E.flip(E.validate(items, classify))))
const sum = xs => xs.reduce((a, b) => a + b, 0)
ordered.push(sum(run(E.filter(items, n => E.succeed(n % 2 === 0)))))
ordered.push(sum(run(E.filterMapEffect(items, n => E.succeed(n % 2 === 0 ? Result.fail(n) : Result.succeed(n * 3))))))
assert.equal(run(E.flip(E.firstSuccessOf(items.map(n => E.fail(n))))), 4)
const empty = E.runSyncExit(E.firstSuccessOf([])).cause.reasons[0]
assert.equal(empty._tag, 'Die')
assert.ok(empty.defect instanceof Error)
assert.equal(empty.defect.message, 'Received an empty collection of effects')
assert.equal(E.runSyncExit(E.firstSuccessOf([E.die(1), E.succeed(2)])).cause.reasons[0]._tag, 'Die')
const visited = []
assert.equal(run(E.flip(E.forEach([1, 3, 2, 5], n => E.suspend(() => {
  visited.push(n)
  return classify(n)
})))), 2)
assert.deepEqual(visited, [1, 3, 2])
const selection = []
const numbers = [8, 4, 7, 9]
selection.push(Option.getOrThrow(run(E.findFirst(numbers, (n, i) => {
  selection.push(i)
  return E.succeed(i > 0 && n > 5)
}))))
assert.ok(Option.isNone(run(E.findFirst([], () => E.die('empty')))))
assert.ok(Option.isNone(run(E.findFirst(numbers, () => E.succeed(false)))))
selection.push(run(E.flip(E.findFirst(numbers, (n, i) => {
  selection.push(n)
  return i === 1 ? E.fail(12) : E.succeed(false)
}))))
selection.push(...run(E.filterMap(numbers, n => n > 6 ? Result.succeed(2 * n) : Result.fail(n))))
assert.deepEqual(selection, [0, 1, 2, 7, 8, 4, 12, 16, 14, 18])
const alternatives = []
for (const mode of ['empty', 'won', 'defect', 'mixed', 'failed']) {
  let opened = 0, calls = 0, advances = 0
  const flow = E.firstSuccessOf({
    [Symbol.iterator]() {
      opened++
      return {
        next() {
          const index = ++advances
          if (mode === 'empty' || index > 4) return { done: true }
          return { done: false, value: E.suspend(() => {
            assert.equal(index, ++calls)
            assert.equal(advances, index + 1)
            if (mode === 'won' && index === 2) return E.succeed(index)
            if (mode === 'defect') return E.die(17)
            if (mode === 'mixed' && index === 4) {
              return E.failCause(Cause.fromReasons([Cause.makeFailReason(index), Cause.makeDieReason(18)]))
            }
            return E.fail(index)
          }) }
        }
      }
    }
  })
  assert.equal(opened, 0)
  const exit = E.runSyncExit(flow)
  assert.equal(opened, 1)
  if (mode === 'won') assert.equal(exit.value, 2)
  else if (mode === 'empty') assert.equal(exit.cause.reasons[0].defect.message, empty.defect.message)
  else {
    const reasons = exit.cause.reasons.map(r => [r._tag, r.error ?? r.defect])
    assert.deepEqual(reasons, mode === 'defect' ? [['Die', 17]]
      : mode === 'mixed' ? [['Fail', 4], ['Die', 18]] : [['Fail', 4]])
  }
  alternatives.push(calls, advances)
}
const path = 'tests/pass/effect_composition.derp'
const proc = spawnSync(process.env.DERP || 'bin/derp', process.argv.includes('--miri')
  ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (proc.error) throw proc.error
assert.equal(proc.status, 0, proc.stdout + proc.stderr)
const lines = proc.stdout.split('\n').filter(line => /^[0-9,]+$/.test(line))
assert.deepEqual(lines, [recovery, branches, ordered, selection, alternatives].map(t => t.join(',')))
for (const name of ['recovery', 'branches', 'ordered', 'selection', 'linear', 'alternatives']) {
  assert.match(proc.stdout + proc.stderr, new RegExp('^PASS effect_' + name + '$', 'm'))
}
console.log('PASS recovery, sequential branches, ordered traversal and linear cleanup', ...lines)
