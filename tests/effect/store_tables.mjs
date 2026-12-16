// Use the same SQLite file across Effect -> DerpL -> Effect. Each side
// closes its connection before the next side opens the on-disk database.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Schema } = await import(req.resolve('effect'))
const { Persistence, Persistable } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Receipt', { primaryKey: ({ id }) => id, success: Schema.Int, error: Schema.Int })
const key = id => new Key({ id })
const directory = mkdtempSync(join(tmpdir(), 'effect-tables-'))
const file = join(directory, 'tables.sqlite')

async function step(before) {
  await withSqlite(() => Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const storage = yield* Persistence.BackingPersistence
      const one = yield* storage.make('shard-1')
      const two = yield* storage.make('shard-"2')
      if (before) {
        yield* one.setMany([['remote', { task: 3 }, undefined], ['remove', { task: 4 }, undefined]])
        yield* one.remove('remove')
        yield* two.set('remote', { task: 7 }, undefined)
      } else {
        const batch = yield* one.getMany(['remote', 'fresh', 'rollback', 'fresh', 'edited'])
        assert.deepEqual(batch, [undefined, { task: 16 }, undefined, { task: 16 }, { task: 23 }])
        assert.equal(yield* two.get('remote'), undefined)
        yield* one.clear
        assert.equal(yield* one.get('fresh'), undefined)
      }
    }).pipe(Effect.provide(Persistence.layerBackingSqlMultiTable))
    yield* Effect.gen(function* () {
      const storage = yield* Persistence.Persistence
      const store = yield* storage.make({ storeId: 'issued' })
      if (before) {
        yield* store.setMany([[key('2'), Exit.succeed(17)], [key('3'), Exit.fail(9)]])
      } else {
        const batch = yield* store.getMany(['one', 'two', 'one', 'skip', 'three', '3'].map(key))
        assert.deepEqual(batch, [Exit.fail(9), Exit.succeed(17), Exit.fail(9), undefined, undefined, undefined])
      }
    }).pipe(Effect.provide(Persistence.layerSqlMultiTable))
  }), file)
}

try {
  await step(true)
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
  const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','store_tables'], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_EFFECT_STORE: file }
  })
  assert.match(output, /^PASS store_tables$/m)
  await step(false)
  process.stdout.write(output)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
