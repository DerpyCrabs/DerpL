import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, FileSystem, Path } = await import(req.resolve('effect'))
const { Migrator } = await import(req.resolve('effect/sql'))
const { fromFileSystem } = await import(req.resolve('effect/sql/MigratorFileSystem'))
const dir = await mkdtemp(join(tmpdir(), 'effect-migrator-'))
let trace
try {
  await writeFile(join(dir, '003_items.mjs'),
    'import { Effect } from ' + JSON.stringify(pathToFileURL(req.resolve('effect'))) + '\n' +
    'import { SqlClient } from ' + JSON.stringify(pathToFileURL(req.resolve('effect/sql'))) + '\n' +
    'export default Effect.flatMap(SqlClient.SqlClient, sql => sql`INSERT INTO migration_target VALUES(1)`)\n')
  await writeFile(join(dir, '003_ignored.test.mjs'), 'throw Error("unexpected import")')
  const files = fromFileSystem(dir).pipe(
    Effect.provide(FileSystem.layerNoop({ readDirectory: path => Effect.promise(() => readdir(path)) })),
    Effect.provide(Path.layer))
  trace = await withSqlite(sql => Effect.gen(function* () {
    const history = () => sql`SELECT migration_id, name, created_at FROM "Derp Log" ORDER BY migration_id`
    const dumps = []
    const migrate = Migrator.make({
      dumpSchema: (path, table) => Effect.gen(function* () {
        dumps.push([path, table])
        assert.equal((yield* sql`SELECT SUM(id) AS n FROM migration_target`)[0].n, 10)
        return yield* new Migrator.MigrationError({ kind: 'Failed', message: 'dump rejected' })
      })
    })
    const run = loader => migrate({ loader, table: 'Derp Log', schemaDirectory: dir })
    const first = Migrator.fromRecord({ '0_': Effect.die('invalid'), '1_open': sql`CREATE TABLE migration_target(id INTEGER PRIMARY KEY)` })
    const program = Migrator.fromBabelGlob({ _5_programMjs: Effect.gen(function* () {
      assert.equal((yield* history()).length, 4)
      yield* sql`INSERT INTO migration_target VALUES(2)`
      yield* sql`INSERT INTO migration_target VALUES(3)`
    }) })
    const last = n => Migrator.fromGlob({
      'ignored/2_skip.test.ts': () => Promise.reject(new Error('invalid')),
      'dir/007_finish.mts': async () => ({ default: sql`INSERT INTO migration_target VALUES(${n})` })
    })
    const combine = (...parts) => Effect.map(Effect.all(parts), entries => entries.flat().sort((a, b) => a[0] - b[0]))
    const missing = Migrator.fromGlob({ '003_items.mjs': async () => ({}) })
    assert.equal((yield* Effect.flip(run(combine(first, missing)))).kind, 'ImportError')
    assert.equal((yield* Effect.flip(run(combine(last(1), program, first, files)))).kind, 'Failed')
    assert.deepEqual(yield* history(), [])
    const plan = combine(last(4), program, files, first)
    const result = yield* run(plan)
    const rows = yield* history()
    assert.ok(rows.every(row => row.created_at))
    assert.deepEqual(rows.map(row => [row.migration_id, row.name]), result)
    const old = Migrator.fromGlob({ '2_older.js': () => Promise.reject(new Error('already installed')) })
    assert.deepEqual(yield* run(combine(old, plan)), [])
    const duplicate = Migrator.fromRecord({ '5_dupe': Effect.void })
    assert.equal((yield* Effect.flip(run(combine(duplicate, plan)))).kind, 'Duplicates')
    assert.deepEqual(dumps, [[dir + '/_schema.sql', 'Derp Log']])
    return result.map(([id, name]) => id + '_' + name).join(',')
  }))
} finally {
  await rm(dir, { recursive: true, force: true })
}
assert.equal(trace, '1_open,3_items,5_program,7_finish')
const mode = process.argv.includes('--miri') ? ['miri', '--test', 'libs/sql'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'migration_loader'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_MIGRATIONS: trace }
})
assert.match(output, /^PASS migration_loader$/m)
process.stdout.write(output)
