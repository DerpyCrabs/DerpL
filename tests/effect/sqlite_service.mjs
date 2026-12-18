// SQLite's backup and extension APIs require the native backend.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('@effect/sql-sqlite-node/package.json').version,'4.2.1')
const { Effect, Exit, Path, FileSystem, Layer } = await import(req.resolve('effect'))
const { SqliteClient, SqliteMigrator } = await import(req.resolve('@effect/sql-sqlite-node'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const dir = mkdtempSync(join(tmpdir(),'derpl-sqlite-'))
const output = []
const prepare = DatabaseSync.prototype.prepare
const warm = 'SELECT 123456 AS warm'
let prepared = 0
try {
  const built = spawnSync('clang',['-x','c','-shared','-fPIC','-o','extra.so','-'],{ cwd:dir, encoding:'utf8', input:`
#include <sqlite3ext.h>
SQLITE_EXTENSION_INIT1
static void answer(sqlite3_context *c, int n, sqlite3_value **v) { sqlite3_result_int(c,42); }
int sqlite3_extension_init(sqlite3 *db, char **error, const sqlite3_api_routines *api) {
  SQLITE_EXTENSION_INIT2(api)
  return sqlite3_create_function(db,"answer",0,SQLITE_UTF8,0,answer,0,0);
}` })
  assert.equal(built.status,0,built.stderr)
  const create = 'CREATE TABLE records(number INTEGER)'
  mkdirSync(join(dir,'migrations'))
  writeFileSync(join(dir,'migrations','001_create.sql'),create)
  mkdirSync(join(dir,'js'))
  writeFileSync(join(dir,'js','001_create.mjs'),`
    import { Effect } from ${JSON.stringify(pathToFileURL(req.resolve('effect')))}
    import { SqlClient } from ${JSON.stringify(pathToFileURL(req.resolve('effect/sql')))}
    export default Effect.flatMap(SqlClient.SqlClient, sql => sql.unsafe(${JSON.stringify(create)}))
  `)
  const loader = SqliteMigrator.fromFileSystem(join(dir,'js')).pipe(
    Effect.provide(FileSystem.layerNoop({ readDirectory: path => Effect.sync(() => readdirSync(path)) })),
    Effect.provide(Path.layer))
  DatabaseSync.prototype.prepare = function(sql,...args) {
    if (sql === warm) prepared++
    return prepare.call(this,sql,...args)
  }
  const session = (filename,config,body) => Effect.runPromise(Effect.gen(function* () {
    const sql = yield* SqliteClient.SqliteClient
    assert.equal(sql,yield* SqlClient.SqlClient)
    assert.equal(sql[SqliteClient.TypeId],SqliteClient.TypeId)
    assert.equal(sql.config.filename,join(dir,filename))
    yield* body(sql)
  }).pipe(Effect.provide(SqliteClient.layer({filename:join(dir,filename),...config}))))
  const fail = task => Effect.map(Effect.exit(task),exit=>output.push(Number(Exit.isFailure(exit))))
  const report = (sql,query) => Effect.map(sql.unsafe(query),rows=>output.push(Number(rows[0].n)))
  const cache = sql => Effect.gen(function* () {
    prepared = 0
    yield* sql.unsafe(warm)
    yield* sql.unsafe(warm)
    assert([1,2].includes(prepared))
    output.push(prepared === 1 ? 2 : 0)
  })
  const backup = join(dir,'backup.db')
  await session('js.db',{busyTimeout:'38 millis',prepareCacheSize:2,
    transformQueryNames:key=>key==='items'?'records':key,transformResultNames:key=>key==='number'?'n':key
  },sql=>Effect.gen(function* () {
    yield* report(sql,'SELECT timeout AS n FROM pragma_busy_timeout')
    yield* report(sql,"SELECT journal_mode='wal' AS n FROM pragma_journal_mode")
    yield* cache(sql)
    yield* sql.unsafe('SELECT 2')
    yield* sql.unsafe('SELECT 3')
    yield* sql.unsafe(warm)
    output.push(Number(prepared === 1))
    output.push((yield* SqliteMigrator.run({loader})).length)
    yield* Effect.scoped(Layer.build(SqliteMigrator.layer({loader})))
    yield* sql.withTransaction(sql.unsafe('INSERT INTO records VALUES (42)'))
    output.push((yield* sql`SELECT number FROM ${sql('items')}`)[0].n)
    const denied = () => fail(sql.unsafe("SELECT load_extension(?)",[join(dir,'extra.so')]))
    yield* denied()
    yield* fail(sql.loadExtension(join(dir,'missing.so')))
    yield* denied()
    yield* sql.loadExtension(join(dir,'extra.so'))
    yield* report(sql,'SELECT answer() AS n')
    yield* denied()
    const copy = yield* sql.backup(backup)
    output.push(Number(copy.totalPages > 0),copy.remainingPages)
    yield* fail(sql.backup(join(dir,'missing','copy.db')))
  }))
  await session('backup.db',{readonly:true,prepareCacheTTL:0},sql=>Effect.gen(function* () {
    yield* report(sql,'SELECT timeout AS n FROM pragma_busy_timeout')
    yield* sql.withTransaction(report(sql,'SELECT number AS n FROM records'))
    yield* fail(sql.unsafe('DELETE FROM records'))
    yield* cache(sql)
  }))
  await session('no-wal.db',{disableWAL:true,prepareCacheSize:0,busyTimeout:Infinity},sql=>Effect.gen(function* () {
    yield* report(sql,'SELECT timeout AS n FROM pragma_busy_timeout')
    yield* report(sql,"SELECT journal_mode='delete' AS n FROM pragma_journal_mode")
    yield* cache(sql)
  }))
  await Effect.runPromise(Effect.gen(function* () {
    const a = yield* SqliteClient.make({filename:':memory:'})
    const b = yield* SqliteClient.make({filename:':memory:'})
    yield* a.unsafe('PRAGMA user_version=11')
    yield* b.unsafe('PRAGMA user_version=22')
    const linked = yield* SqlClient.make({
      driver:'linked', compiler:Statement.makeCompilerSqlite(), spanAttributes:[],
      acquirer:b.reserve, transactionService:a.transactionService
    })
    const query = 'SELECT user_version AS n FROM pragma_user_version'
    yield* report(linked,query)
    yield* a.withTransaction(Effect.gen(function* () {
      yield* report(linked,query)
      yield* Effect.scoped(Effect.gen(function* () {
        const db = yield* linked.reserve
        const rows = yield* db.execute(query,[],undefined)
        output.push(Number(rows[0].n))
        // The physical lease must prevent both operations until release.
        for (const op of [b.backup(join(dir,'busy.db')),b.loadExtension(join(dir,'extra.so'))]) {
          const exit = yield* Effect.exit(op.pipe(Effect.timeout(10)))
          assert(Exit.isFailure(exit))
          assert.match(String(exit.cause),/Timeout/)
        }
        output.push(1)
      }))
    }))
    yield* fail(a.withTransaction(Effect.gen(function* () {
      yield* a.unsafe('PRAGMA user_version=33')
      yield* a.withTransaction(a.unsafe('RELEASE SAVEPOINT effect_sql_1'))
    })))
    yield* report(a,query)
  }).pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(8000)))
  const native = spawnSync(resolve(process.env.DERP ?? 'bin/derp'),[
    'test',resolve('libs/sql/tests/sqlite_service.derp'),
    ...['sql','postgres','sqlite'].flatMap(x=>['-I',resolve('libs',x)]),'-lpq','-lsqlite3'
  ],{cwd:dir,encoding:'utf8',timeout:60000})
  assert.equal(native.status,0,native.stdout+native.stderr)
  assert.match(native.stdout,/PASS sqlite_service/)
  for (const line of native.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
  assert.deepEqual(native.stdout.split(/\r?\n/).filter(s=>/^\d+$/.test(s)).map(Number),output)
  console.log('sqlite service',output.join('/'))
} finally {
  DatabaseSync.prototype.prepare = prepare
  rmSync(dir,{recursive:true,force:true})
}
