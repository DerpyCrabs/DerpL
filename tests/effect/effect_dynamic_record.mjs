import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const { Effect: E, Result } = await import(req.resolve('effect'))
const run = E.runPromise

const lengths = [1, 2, 2.5]
let reads = 0
const sparse = new Proxy(['a', , 'c'], {
  get: (target, key) => key === 'length' ? lengths[reads++] : Reflect.get(target, key)
})
assert.deepEqual(await run(E.forEach(sparse, (item, i) => E.succeed([item, i]))), [['a', 0], [undefined, 1]])
assert.equal(reads, 3)
const bytes = new Uint8Array([40, 41])
Object.defineProperties(bytes, {
  length: { value: 1 },
  [Symbol.iterator]: { value: Array.prototype[Symbol.iterator] }
})
assert.deepEqual(await run(E.forEach(bytes, n => E.succeed(n))), [40, 41])

const set = new Set([1, 2, 3, 4, 5, 3])
let visits = 0
const odds = await run(E.filter(set, (n, index) => {
  assert.equal(index, visits++)
  return E.succeed(n % 2 === 1)
}))
assert.deepEqual(odds, [1, 3, 5])
assert.equal(visits, 5)
visits = 0
const failed = await E.runPromiseExit(E.filter(set, (_, i) => {
  visits++
  return i === 1 ? E.die(17) : E.succeed(true)
}))
assert.equal(failed.cause.reasons[0].defect, 17)
assert.equal(visits, 2)

reads = 0
const key = Symbol('key')
const fields = { a: E.fail(7), get b() { return E.succeed(++reads) } }
const all = E.all(fields)
assert.equal(reads, 0)
for (const n of [1, 2]) {
  assert.equal(await run(E.flip(all)), 7)
  assert.equal(reads, n)
}
Object.defineProperty(fields, 'a', { enumerable: false })
fields[key] = E.succeed(42)
const row = await run(all)
assert.deepEqual(row, { b: 3, [key]: 42 })
const results = E.all(fields, { mode: 'result' })
for (const n of [4, 5]) {
  assert.equal((await run(results)).b.success, n)
  assert.equal(row.b, 3)
}
for (const mode of ['default', 'result']) {
  const prior = reads
  const discarded = E.all(fields, { mode, discard: true })
  assert.equal(reads, prior + 1)
  await run(discarded)
  await run(discarded)
  assert.equal(reads, prior + 1)
}

const ignored = () => assert.fail('read ignored field')
function record(a, b) {
  const input = { a, [key]: b }
  Object.setPrototypeOf(input, Object.create(Object.prototype, {
    inherited: { get: ignored, enumerable: true },
    [Symbol('inherited')]: { get: ignored, enumerable: true }
  }))
  return Object.defineProperties(input, {
    hidden: { get: ignored }, [Symbol('hidden')]: { get: ignored }
  })
}
for (const concurrency of [1, 2]) {
  const success = record(E.succeed(1), E.succeed(2))
  assert.deepEqual(await run(E.all(success, { concurrency })), { a: 1, [key]: 2 })
  const failure = record(E.succeed(1), E.fail(7))
  assert.equal(await run(E.flip(E.all(failure, { concurrency }))), 7)
  assert.deepEqual(await run(E.all(failure, { concurrency, mode: 'result' })), {
    a: Result.succeed(1), [key]: Result.fail(7)
  })
  for (const mode of ['default', 'result']) {
    const order = []
    const effects = record(E.sync(() => order.push('a')), E.sync(() => order.push(key)))
    const discard = E.all(effects, { concurrency, mode, discard: true })
    assert.deepEqual(order, [])
    assert.equal(await run(discard), undefined)
    assert.deepEqual(order, ['a', key])
    const error = E.all(failure, { concurrency, mode, discard: true })
    if (mode === 'default') assert.equal(await run(E.flip(error)), 7)
    else assert.equal(await run(error), undefined)
  }
  const inherited = Symbol('inherited')
  Object.defineProperty(Object.prototype, inherited, { set: ignored, configurable: true })
  try {
    const out = await run(E.all({ ['__proto__']: E.succeed(1), [inherited]: E.succeed(2) }, { concurrency }))
    assert.deepEqual(Reflect.ownKeys(out), ['__proto__', inherited])
    for (const [k, value] of [['__proto__', 1], [inherited, 2]]) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(out, k), {
        value, enumerable: true, writable: true, configurable: true
      })
    }
  } finally {
    delete Object.prototype[inherited]
  }
}

for (const [file, names] of [
  ['effect_iteration', ['indexed_holes', 'set_filter', 'sequential_iteration', 'prefix_cleanup']],
  ['effect_dynamic_record', ['record_replay', 'enumerable_keys', 'own_keys']]
]) {
  const path = 'tests/pass/' + file + '.derp'
  const test = spawnSync(process.env.DERP || 'bin/derp', args.includes('--miri')
    ? ['miri', '--test', path] : ['test', path, '--sanitize'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
  })
  if (test.error) throw test.error
  assert.equal(test.status, 0, test.stdout + test.stderr)
  for (const name of names) assert.match(test.stdout + test.stderr, new RegExp('^PASS ' + name + '$', 'm'))
}
console.log('PASS Effect.forEach sparse and byte inputs, Effect.filter set, Effect.all dynamic records')
