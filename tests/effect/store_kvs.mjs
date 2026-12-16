// Both runtimes use the real KeyValueStore SQL layout and share one file.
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
const { Persistence, Persistable, KeyValueStore } = await import(req.resolve('effect/persistence'))
const Key = Persistable.Class()('Receipt', { primaryKey: ({ id }) => id, success: Schema.Int, error: Schema.Int })
const key = id => new Key({ id })
const directory = mkdtempSync(join(tmpdir(), 'effect-kvs-'))
const file = join(directory, 'kvs.sqlite')

function exchange(before) {
  return withSqlite(() => Effect.gen(function* () {
    const kv = yield* KeyValueStore.KeyValueStore
    yield* Effect.gen(function* () {
      const storage = yield* Persistence.BackingPersistence
      const raw = yield* storage.make('A:%_')
      const escaped = yield* storage.make('A%3A%_')
      const parent = yield* storage.make('A')
      if (before) {
        yield* raw.setMany([['remote', { task: 3 }], ['x:y', { task: 7 }]])
        yield* escaped.set('x:y', { task: 9 })
        yield* parent.set('%_:x:y', { task: 11 })
        assert.equal(yield* kv.get('A%3A%25_:x:y'), '[{"task":7},null]')
        yield* kv.set('A%3A%25_:stale', '[{"task":33},100]')
        yield* kv.set('A%3A%25_:space', '  [  {"task":-11},null] ')
        yield* kv.set('A%3A%25_:not-array', '{}')
        yield* kv.set('A%3A%25_:malformed', '!')
        yield* kv.set('A%3A%25_:bytes', new Uint8Array([0,255]))
        yield* kv.set('a%3A%25_:lowercase', 'raw')
      } else {
        const batch = yield* raw.getMany(['remote', 'fresh', 'rollback', 'fresh', 'edited'])
        assert.deepEqual(batch, [undefined, { task: 16 }, undefined, { task: 16 }, { task: 23 }])
        assert.deepEqual(yield* escaped.get('x:y'), { task: 9 })
        assert.deepEqual(yield* parent.get('%_:x:y'), { task: 11 })
        assert.equal(yield* kv.get('a%3A%25_:lowercase'), 'raw')
        assert.equal(yield* kv.get('A%3A%25_:fresh'), '[{"task":16},null]')
        assert.equal(yield* kv.get('A%3A%25_:edited'), '[{"task":23},9999999999999]')
        yield* raw.clear
        assert.equal(yield* raw.get('fresh'), undefined)
      }
    }).pipe(Effect.provide(Persistence.layerBackingKvs))
    yield* Effect.gen(function* () {
      const storage = yield* Persistence.Persistence
      const store = yield* storage.make({ storeId: 'issued' })
      if (before) {
        yield* store.setMany([[key('2'), Exit.succeed(17)], [key('3'), Exit.fail(9)]])
      } else {
        const batch = yield* store.getMany(['one', 'two', 'one', 'skip', 'three', '3', '2'].map(key))
        assert.deepEqual(batch, [Exit.fail(9), Exit.succeed(17), Exit.fail(9), undefined, undefined, Exit.fail(9), undefined])
      }
    }).pipe(Effect.provide(Persistence.layerKvs))
  }).pipe(Effect.provide(KeyValueStore.layerSql())), file)
}

try {
  await exchange(true)
  const args = process.argv.includes('--miri') ? ['miri','--test','libs/persistence'] : ['test','libs/persistence','--sanitize']
  const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','store_kvs'], {
    cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
    env: { ...process.env, DERP_EFFECT_KVS: file }
  })
  assert.match(output, /^PASS store_kvs$/m)
  await exchange(false)
  process.stdout.write(output)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
