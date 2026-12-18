import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, FileSystem, Path, Option, Exit, Tracer, Logger, References } = await import(req.resolve('effect'))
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
    const rejected = yield* Effect.flip(run(combine(duplicate, plan)))
    assert.equal(rejected.kind, 'Duplicates')
    assert.equal(rejected.message, "Found duplicate migration id's")
    assert.deepEqual(dumps, [[dir + '/_schema.sql', 'Derp Log']])
    return result.map(([id, name]) => id + '_' + name).join(',')
  }))
} finally {
  await rm(dir, { recursive: true, force: true })
}
assert.equal(trace, '1_open,3_items,5_program,7_finish')
const historyTrace = await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TABLE migration_trace(n INTEGER)`
  const event = n => sql`INSERT INTO migration_trace VALUES(${n})`
  const history = () => sql`SELECT migration_id,name,created_at FROM effect_sql_migrations ORDER BY migration_id`
  const records = Migrator.fromRecord({ "0_a.b's": event(4), '1_a\nb': Effect.die('invalid') })
  const babel = Migrator.fromBabelGlob({ _02_Js: Effect.void, _7_nameMts: Effect.void, '_8_name.extJs': Effect.die('invalid') })
  const glob = Migrator.fromGlob({
    'dir/3_invalid.sql': async () => { throw Error('invalid') },
    'dir/20_late.mjs': async () => ({ default: { default: Effect.gen(function* () {
      assert.equal((yield* history()).length, 5)
      yield* event(5)
    }) } }),
    'dir/10_middle.ts': async () => Effect.void
  })
  const loader = Effect.map(Effect.all([records, babel, glob]), groups =>
    groups.flat().sort(([a],[b]) => a - b).map(([id, name, load]) => [
      id, name, id !== 20 ? load : Effect.gen(function* () {
        assert.deepEqual(yield* history(), [])
        yield* event(3)
        return yield* load
      })
    ]))
  const run = (source = loader) => {
    let count = 0
    return Migrator.make({
      transformWrites: write => Effect.andThen(event(++count), write),
      dumpSchema: (path, table) => Effect.gen(function* () {
        assert.equal(path, 'schema/_schema.sql')
        assert.equal(table, 'effect_sql_migrations')
        yield* event(Option.isSome(yield* Effect.serviceOption(sql.transactionService)) ? 7 : 6)
      })
    })({ loader: source, schemaDirectory: 'schema' })
  }
  const events = () => sql`SELECT n FROM migration_trace ORDER BY rowid`.pipe(Effect.map(rows => rows.map(row => row.n).join('')))
  assert.equal(yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    assert.equal((yield* run()).length, 5)
    assert.equal(yield* events(), '132457')
    return yield* Effect.fail('undo')
  }))), 'undo')
  assert.equal(yield* events(), '')
  const applied = yield* run()
  const rows = yield* history()
  assert.deepEqual(rows.map(row => [row.migration_id, row.name]), applied)
  assert(rows.every(row => row.created_at))
  assert.deepEqual(yield* run(), [])
  const result = applied.map(([id,name]) => id + '_' + name + '|').join('') + (yield* events())
  const missing = Migrator.fromGlob({ 'dir/21_missing.js': async () => ({}) })
  assert.equal((yield* Effect.flip(run(missing))).kind, 'ImportError')
  // SQLite executes CREATE IF NOT EXISTS before loading pending modules.
  assert.equal(yield* events(), '13245611')
  yield* sql`CREATE TABLE clashes(migration_id INTEGER PRIMARY KEY,name TEXT UNIQUE,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`
  yield* sql`INSERT INTO clashes(migration_id,name) VALUES(1,'same')`
  const race = plan => Migrator.make({ dumpSchema: () => event(9) })({
    loader: Migrator.fromRecord(plan), table: 'main.clashes', schemaDirectory: 'schema'
  })
  assert.deepEqual(yield* race({ '2_new': sql`DELETE FROM migration_trace`, '3_same': Effect.void }), [])
  assert.equal(yield* events(), '13245611')
  const broken = yield* Effect.flip(race({ '2_new': sql`INSERT INTO clashes(migration_id,name) VALUES(3,'same')` }))
  assert.equal(broken.kind, 'Failed')
  assert.equal(broken.cause.reason._tag, 'UniqueViolation')
  assert.equal((yield* sql`SELECT COUNT(*) AS n FROM clashes`)[0].n, 1)
  return result
}))
assert.equal(historyTrace, "0_a.b's|2_Js|7_name|10_middle|20_late|1324561")
const migrationLogs = []
const messages = []
const migrationSpans = []
const logger = Logger.make(({ message, logLevel, cause, fiber }) => {
  const annotations = fiber.getRef(References.CurrentLogAnnotations)
  const fields = ['migration_id','migration_name','latest_migration_id','latest_migration_name']
    .filter(key => key in annotations).map(key => key + '=' + annotations[key])
  migrationLogs.push(['migration-log', logLevel.toUpperCase(), ...message, ...fields,
    ...(cause.reasons.length ? ['cause'] : [])].join(' '))
})
await withSqlite(sql => Effect.gen(function* () {
  const base = yield* Effect.tracer
  const tracer = Tracer.make({ ...base, span(options) {
    const span = base.span(options)
    if (span.name.startsWith('Migrator')) migrationSpans.push(span)
    return span
  } })
  const run = loader => Migrator.make({ dumpSchema: () => Effect.fail('rejected') })({
    loader, table: 'hook_log', schemaDirectory: 'schema'
  })
  yield* Effect.gen(function* () {
    for (const [key, load] of [
      ['1_none.js', async () => ({})],
      ['1_wrong.js', async () => ({ default: 42 })],
      ['1_broken.js', async () => { throw 'Invalid SQL payload' }],
      ['1_failure.js', async () => sql`INSERT INTO no_such_table VALUES(1)`]
    ]) {
      const problem = yield* Effect.flip(run(Migrator.fromGlob({ [key]: load })))
      assert.equal(problem._tag,'MigrationError')
      assert.equal(problem.kind,key === '1_failure.js' ? 'Failed' : 'ImportError')
      assert.equal(problem.cause !== undefined,key === '1_failure.js')
      if (key === '1_broken.js') assert.equal(problem.message,'Could not import migration "1_broken"\n\nInvalid SQL payload')
      else messages.push(problem.message)
    }
    const loader = Migrator.fromGlob({ 'migrations/001_open.mts': async () => ({ default: Effect.gen(function* () {
      const fields = yield* References.CurrentLogAnnotations
      assert.equal(fields.migration_id,'1')
      assert.equal(fields.migration_name,'open')
      assert.equal((yield* Effect.currentSpan).name,'Migrator 1_open')
      yield* sql`CREATE TABLE mig_traced(n INTEGER)`
    }) }) })
    assert.deepEqual(yield* run(loader),[[1,'open']])
    assert.deepEqual(yield* run(loader),[])
  }).pipe(Effect.withTracer(tracer),Effect.provideService(Logger.CurrentLoggers,new Set([logger])),
    Effect.provideService(References.MinimumLogLevel,'Debug'))
}))
assert.equal(migrationSpans.length,8)
for (const [index,span] of migrationSpans.entries()) {
  if (span.name === 'Migrator.run') assert.equal(span.attributes.get('effect.sql.migrator.table'),'hook_log')
  assert.equal(Exit.isFailure(span.status.exit),index < 5)
}

const typed = await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TABLE migration_domain(n INTEGER)`
  const key = '7_' + 'a'.repeat(1500)
  const cause = 'rejected by application'
  const loader = Migrator.fromRecord({ [key]: Effect.gen(function* () {
    yield* sql`INSERT INTO migration_domain VALUES(3)`
    return yield* Effect.fail(cause)
  }) })
  const error = yield* Effect.flip(Migrator.make({})({loader,table:'domain_history'}))
  assert.equal(error.kind,'Failed')
  assert.equal(error.cause,cause)
  assert.deepEqual(yield* sql`SELECT * FROM migration_domain`,[])
  assert.deepEqual(yield* sql`SELECT * FROM domain_history`,[])
  return ['typed ' + error._tag + ' ' + error.message + ' ' + error.cause,
    new Migrator.MigrationError({kind:'BadState',message:'operator message'}).message]
}))
const mode = process.argv.includes('--miri') ? ['miri', '--test', 'libs/sql/tests/migrations.derp', '-I', 'libs/sql',
  '-I', 'libs/postgres', '-I', 'libs/sqlite', '-lpq', '-lsqlite3'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'migration_loader'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_MIGRATIONS: trace, DERP_EFFECT_HISTORY: historyTrace }
})
assert.match(output, /^PASS migration_loader$/m)
const lines = output.trim().split('\n')
assert.deepEqual(lines.filter(line => line.startsWith('migration-log ')),migrationLogs)
assert.deepEqual(lines.filter(line => line.startsWith('Migrator')),migrationSpans.map(span => span.name))
assert.deepEqual(lines.filter(line => /^(Default export |Migration ")/.test(line)),messages)
assert.deepEqual(lines.filter(line => /^(typed |operator message)/.test(line)),typed)
process.stdout.write(lines.filter(line => !line.startsWith('typed ')).join('\n')+'\n')
