// One driver protocol, then an actual SQLite migration on a single lease.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context, Effect, Option, Stream } = await import(req.resolve('effect'))
const { SqlClient, Statement, Migrator } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const expected = []
const tenant = Context.Service('test/sql/tenant')
const escape = Statement.defaultEscape('"')
const compiler = Statement.makeCompiler({
  dialect: 'sqlite',placeholder: n => '$' + n,
  onIdentifier: (name,plain) => escape(plain ? name : 'db_' + name)
})
const activity = release => Effect.gen(function* () {
  let active = false, reject = false
  const send = method => (text,params,transform) => Effect.gen(function* () {
    expected.push(method + ' ' + text)
    if (text.startsWith('SELECT')) {
      assert.deepEqual(params,[41])
      const row = { [text.includes('db_n') ? 'db_n' : 'n']: params[0],enabled: true,label: 'ok',empty: null,
        data: Uint8Array.of(97,98),weight: 1.25 }
      if (method.startsWith('values')) return [Object.values(row)]
      return transform ? transform([row]) : [row]
    }
    if (text.startsWith('BEGIN')) active = true
    if (text === 'reject' || text === 'end and reject') reject = text
    if (text === 'END' && reject) {
      if (reject === 'end and reject') active = false
      reject = false
      return yield* Effect.fail('commit rejected')
    }
    if (['END','RECOVER','UNDO','abort'].includes(text)) active = false
    return []
  })
  const connection = {
    execute: send('execute'),executeUnprepared: send('plain'),executeRaw: send('raw'),
    executeValues: send('values'),executeValuesUnprepared: send('valuesPlain'),
    executeStream: (...args) => Stream.fromIterableEffect(send('stream')(...args))
  }
  const done = () => Effect.sync(() => { expected.push('release') })
  const acquire = label => Effect.sync(() => { expected.push(label); return connection })
  const id = name => name.replace(/^effect_sql_/,'')
  const sql = yield* SqlClient.make({
    driver: 'wire', compiler, spanAttributes: [],
    transformRows: Statement.defaultTransforms(key => key.replace(/^db_/,'')).array,
    borrower: run => Effect.ensuring(Effect.flatMap(acquire('borrow'),run),done()),
    acquirer: Effect.acquireRelease(acquire('cursor'),done),
    transactionAcquirer: Effect.acquireRelease(acquire('lease'),done),
    prepareTransactionControls: true,beginTransaction: 'BEGIN default',commit: 'END',rollback: 'UNDO',
    onCommitFailure: c => c.executeUnprepared('RECOVER',[]),isTransaction: () => active,
    savepoint: name => 'SAVE ' + id(name),rollbackSavepoint: name => 'RESET ' + id(name),
    releaseSavepoint: release ? name => 'DROP ' + id(name) : undefined
  })
  if (!release) {
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql.withTransaction(Effect.void)
      yield* Effect.flip(sql.withTransaction(Effect.fail('drop')))
    }))
  } else {
    expected.push(sql.driver)
    const hook = n => sql.afterCommit(Effect.gen(function* () {
      assert(Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
      const value = yield* tenant
      if (!value) {
        expected.push('callback failed')
        return yield* Effect.die('callback failure')
      }
      yield* sql.unsafe('notify ' + value)
    })).pipe(Effect.provideService(tenant,n))
    yield* hook(7)
    const query = sql`SELECT ${41} AS ${sql('n')}`
    assert.equal((yield* query)[0].n,41)
    for (const effect of [query.unprepared,query.values,query.valuesUnprepared,query.raw]) {
      assert.deepEqual(Object.values((yield* effect)[0]),[41,true,'ok',null,Uint8Array.of(97,98),1.25])
    }
    const [a,b] = yield* sql.batch([sql`SELECT ${41} AS n`,sql`SELECT ${41} AS n`])
    assert.equal(a[0].n + b[0].n,82)
    let expired
    yield* sql.withTransaction(Effect.gen(function* () {
      const outer = yield* sql.transactionService
      yield* hook(7)
      yield* sql.withTransaction(Effect.gen(function* () {
        expired = yield* sql.transactionService
        yield* hook(0)
        yield* Effect.flip(sql.withTransaction(Effect.andThen(hook(0),Effect.fail('rollback'))))
        yield* hook(8)
        const rows = yield* Stream.runCollect(Stream.take(query.stream,1))
        assert.equal(rows[0].n,41)
      }))
      assert.equal(yield* sql.transactionService,outer)
      yield* Effect.flip(SqlClient.activeTransactionConnection(expired))
    })).pipe(Effect.provideService(SqlClient.BeginTransaction,'BEGIN chosen'))
    assert.equal(yield* Effect.flip(sql.withTransaction(Effect.fail(23))),23)
    for (const text of ['reject','end and reject']) {
      assert.equal(yield* Effect.flip(sql.withTransaction(Effect.andThen(hook(7),sql.unsafe(text)))),'commit rejected')
    }
    yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
      yield* sql`abort`
      yield* Effect.flip(sql`unexpected`)
      yield* Effect.flip(sql.withTransaction(Effect.void))
      return yield* Effect.fail('aborted')
    })))
    yield* sql.withTransaction(Effect.void)
  }
  assert.equal(active,false)
  expected.push('close')
})
for (const release of [true,false]) {
  await Effect.runPromise(activity(release).pipe(Effect.scoped,Effect.provide(Reactivity.layer)))
}
await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TABLE changes(n INTEGER)`
  const migrate = Migrator.make({
    dumpSchema: (path,table) => Effect.gen(function* () {
      assert(Option.isNone(yield* Effect.serviceOption(sql.transactionService)))
      assert.equal(table,'effect_sql_migrations')
      assert.equal((yield* sql`SELECT COUNT(*) AS n FROM changes`)[0].n,1)
      expected.push('dump ' + path)
      return yield* new Migrator.MigrationError({ kind: 'Failed',message: 'failed export' })
    })
  })
  const keys = ['sub/9_finish.ts','sub/01_begin.js','2_skip.test.js','sub/1_second.mjs','bad\ndir/3_skip.ts']
  const modules = yield* Migrator.fromGlob(Object.fromEntries(keys.map(key => [key, async () => {
    expected.push('resolve ' + key)
    return Effect.sync(() => expected.push('execute inspected'))
  }])))
  for (const [id,name,load] of modules) {
    expected.push('entry ' + name)
    if (id === 1) yield* (yield* load)
  }
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id INTEGER PRIMARY KEY,name TEXT,created_at DATETIME DEFAULT '1969-12-31 23:59:59.875')`
  for (const attempt of [0,1,2]) {
    const loader = Effect.gen(function* () {
      assert(Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      expected.push('load')
      if (!attempt) {
        yield* sql`INSERT INTO changes VALUES(1)`
        return yield* new Migrator.MigrationError({ kind: 'ImportError',message: 'failed service' })
      }
      return yield* Migrator.fromRecord({ '1_init': sql`INSERT INTO changes VALUES(1)` })
    })
    const run = migrate({ loader,schemaDirectory: 'schema' })
    if (!attempt) {
      assert.equal((yield* Effect.flip(run)).kind,'ImportError')
      expected.push('import failed')
    } else {
      const rows = yield* run
      assert.deepEqual(rows,attempt === 1 ? [[1,'init']] : [])
      expected.push(rows.length ? 'applied' : 'current')
      if (rows.length) {
        const [row] = yield* sql`SELECT created_at FROM effect_sql_migrations`
        expected.push('millis ' + Date.parse(row.created_at.replace(' ','T') + 'Z'))
      }
    }
  }
}))
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','libs/sql/tests/driver.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_driver_contract'
], { cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8',timeout: 30000 })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_driver_contract$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS sql_driver_contract (' + expected.length + ' matching driver, transaction and migration events)')
