import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, HashSet: H, TxHashSet: S, Equal, Hash } = await import(req.resolve('effect'))
class Key {
  constructor(n) { this.n = n }
  [Hash.symbol]() { return 7 }
  [Equal.symbol](other) { return other instanceof Key && this.n % 10 === other.n % 10 }
}

const expected = await E.runPromise(E.gen(function* () {
  let initial = H.remove(H.fromIterable([1, 2, 3, 4, 14].map(n => new Key(n))), new Key(2))
  const set = yield* S.fromHashSet(initial)
  initial = H.remove(initial, new Key(11))
  const snapshot = yield* E.tx(E.gen(function* () {
    assert.equal(yield* S.size(set), 3)
    assert(yield* S.has(set, new Key(11)))
    assert(yield* S.remove(set, new Key(13)))
    yield* S.add(set, new Key(5))
    return yield* S.toHashSet(set)
  }))
  const changed = H.remove(snapshot, new Key(21))
  const failed = yield* E.flip(E.tx(E.gen(function* () {
    yield* S.clear(set)
    assert.equal(H.size(yield* S.toHashSet(set)), 0)
    return yield* E.fail(8)
  })))
  assert.equal(failed, 8)
  const final = yield* S.toHashSet(set)
  return [initial, changed, final].map(values =>
    [1, 2, 3, 4, 5].filter(n => H.has(values, new Key(n))).join('')).join('/')
}))
const file = 'tests/pass/stm_set_snapshot.derp'
const args = process.argv.includes('--miri') ? ['miri', '--test', file] : ['test', file, '--sanitize']
const result = spawnSync(process.env.DERP || 'bin/derp', args, {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (result.error) throw result.error
const output = result.stdout + result.stderr
assert.equal(result.status, 0, output)
assert.match(output, /^PASS set_snapshot$/m)
assert.equal(output.split(/\r?\n/).find(s => s.includes('/')), expected)
console.log('PASS transactional hash set import, draft, rollback and independent snapshots', expected)
