import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Option, Layer, Schema } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))
const dir = mkdtempSync(join(tmpdir(), 'effect-queue-'))
const file = join(dir, 'contention.db')
const writer = new DatabaseSync(file)
try {
  const factory = Queue.layer.pipe(Layer.provide(Queue.layerStoreSql({ pollInterval: 5 })))
  await withSqlite(sql => Effect.gen(function* () {
    const q = yield* Queue.make({ name: 'blocked', schema: Schema.Int, maxAttempts: 1 })
    yield* sql.withTransaction(q.offer(7, { id: 'item' }))
    const take = q.take((item, meta) => Effect.succeed([item, meta.attempts]))
    yield* sql`PRAGMA busy_timeout=0`
    writer.exec('BEGIN IMMEDIATE')
    try {
      assert.ok(Option.isNone(yield* take.pipe(Effect.timeoutOption(60))))
    } finally {
      writer.exec('ROLLBACK')
    }
    assert.deepEqual(yield* take, [7, 1])
    const [row] = yield* sql`SELECT state FROM effect_queue WHERE id='item'`
    assert.equal(row.state, 'completed')
  }).pipe(Effect.provide(factory)), file)
} finally {
  writer.close()
  rmSync(dir, { recursive: true, force: true })
}
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode,'--filter','queue_contention'], { encoding: 'utf8' })
assert.match(output, /^PASS queue_contention$/m)
process.stdout.write(output)
