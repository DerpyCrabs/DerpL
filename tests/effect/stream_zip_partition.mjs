import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const modules = process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(root, modules, '../package.json'))
const { Array: A, Effect, Result, Stream } = await import(req.resolve('effect'))

let copied = 0
class Batch extends Array {
  slice(...bounds) {
    const tail = super.slice(...bounds)
    copied += tail.length
    return tail
  }
}
const values = A.range(1, 1000)
const one = Stream.fromIterable(values, { chunkSize: 1 })
const many = Stream.fromArray(Batch.from(values))
const counts = []
for (const [left, right] of [[many, one], [one, many]]) {
  const zip = Stream.zipWith(left, right, (x, y) => x + y)
  counts.push(await Effect.runPromise(Stream.runCount(zip)))
}
assert.deepEqual(counts, [1000, 1000])
assert.ok(copied <= 2000)

const empty = Stream.fromIterable([]).pipe(
  Stream.partitionEffect(n => Effect.succeed(n % 2 ? Result.fail(n) : Result.succeed(n))),
  Effect.flatMap(([pass, fail]) => Stream.runCollect(Stream.mergeResult(fail, pass))),
  Effect.scoped
)
const runs = await Effect.runPromise(Effect.all(A.makeBy(100, () => empty)).pipe(Effect.timeout(5000)))
assert.equal(runs.length, 100)
assert.ok(runs.every(values => values.length === 0))

// The unread-suffix assertion requires ASan. The 100 scopes also exceed
// the interpreter's thread identity limit, even with no live workers left.
const run = spawnSync(process.env.DERP || 'bin/derp',
  ['test', 'tests/effect/stream_zip_partition.derp', '--sanitize'],
  { cwd: root, encoding: 'utf8', timeout: 60000 })
if (run.error) throw run.error
const trace = run.stdout + run.stderr
assert.equal(run.status, 0, trace)
assert.match(trace, /^PASS zip_unread_suffix$/m)
assert.match(trace, /^PASS partition_reopen_100$/m)
assert.deepEqual(trace.split(/\r?\n/).filter(s => /^[0-9/]+$/.test(s)).sort(),
  [counts.join('/'), String(runs.length)].sort())
console.log('PASS Stream zip in both directions and 100 scoped partition merges against Effect')
