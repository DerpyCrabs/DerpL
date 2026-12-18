import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Request, RequestResolver: R } = await import(req.resolve('effect'))
class Item extends Request.Class {}

let calls = 0
const lengths = []
const ordered = R.fromFunctionBatched(function* (entries) {
  const wave = Math.floor(entries[0].request.id / 10)
  lengths.push(entries.length)
  calls++
  for (const [i, entry] of entries.entries()) {
    if (i === 2 && wave === 1) return
    if (i === 2 && wave === 2) throw new Error('producer stopped')
    yield entry.request.id
  }
  if (wave === 3) yield 99
})
const resolver = R.make((entries, key) => {
  if (entries[0].request.id < 40) return ordered.runAll(entries, key)
  entries[1].completeUnsafe(Exit.succeed(entries[1].request.id))
  return ordered.runAll(entries.filter((_, i) => i !== 1), key)
}).pipe(R.setDelayEffect(Effect.never), R.batchN(4))

const rows = await Effect.runPromise(Effect.forEach([0,10,20,30,40], base =>
  Effect.forEach([1,2,2,3], n => Effect.gen(function* () {
    const item = new Item({ id: base+n })
    const exit = yield* Effect.exit(Effect.request(item, resolver))
    if (Exit.isSuccess(exit)) return exit.value
    const [reason] = exit.cause.reasons
    assert.equal(reason._tag, 'Die')
    if (base === 10) {
      assert.equal(reason.defect.cause, item)
      assert.match(reason.defect.message, /did not complete request/)
      return 'missing'
    }
    assert.equal(reason.defect.message, 'producer stopped')
    return 'failed'
  }), { concurrency: 'unbounded' })
).pipe(Effect.timeout(4000)))
assert.deepEqual(rows, [[1,2,2,3], [11,12,'missing','missing'], [21,22,'failed','failed'],
  [31,32,32,33], [41,42,42,43]])
assert.equal(calls, 5)
assert.deepEqual(lengths, [4,4,4,4,3])
const mode = process.argv.includes('--miri') ? ['miri','--test'] : ['test','--sanitize']
execFileSync(process.env.DERP ?? 'bin/derp', [...mode, 'tests/pass/resolver_values.derp'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit'
})
console.log('PASS ordered producer, duplicate keys, partial and extra replies, producer failure and prior completion')
