import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Cause } = await import(req.resolve('effect'))
const { SqlClient,Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const SqliteClient = await import(req.resolve('@effect/sql-sqlite-node/SqliteClient'))
const expected = []
const record = value => expected.push('row ' + value)
await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqliteClient.make({ filename: ':memory:',
    transformQueryNames: key => 'db_' + key, transformResultNames: key => key.replace(/^db_/,'') })
  const plain = sql.withoutTransforms()
  assert.equal(sql.safe,sql)
  assert.equal(plain.safe,plain)
  assert.equal(plain.withoutTransforms(),plain)
  const mapped = sql`SELECT ${sql('n')} FROM t`
  const raw = plain`SELECT ${plain('n')} FROM t`
  yield* sql`CREATE TABLE t(db_n INTEGER,n INTEGER)`
  yield* sql.safe.withTransaction(Effect.gen(function* () {
    yield* plain`INSERT INTO t VALUES(${41},${2})`
    record((yield* mapped)[0].n)
    assert.equal(yield* Effect.flip(plain.withTransaction(Effect.gen(function* () {
      yield* sql`UPDATE t SET n = n+1`
      record((yield* raw)[0].n)
      return yield* Effect.fail('aborted')
    }))), 'aborted')
    record((yield* raw)[0].n)
  }))
  record((yield* mapped)[0].n)
  record((yield* raw)[0].n)
  const render = Statement.make(Effect.die('compile only'),Statement.makeCompiler({
    dialect: 'sqlite',placeholder: () => '?',
    onIdentifier: (name,plain) => (plain ? 'raw(' : 'mapped(') + name + ')'
  }),[])
  const query = render`SELECT ${render('n')} FROM t`
  expected.push(query.compile()[0],query.compile(true)[0])
  yield* sql`CREATE TABLE numbers(n INTEGER)`
  const read = sql`SELECT n FROM numbers ORDER BY rowid`
  for (const change of [
    'INSERT INTO numbers VALUES(-9007199254740991),(9007199254740991)',
    'INSERT INTO numbers VALUES(9007199254740992),(-9223372036854775808),(9223372036854775807)',
    'DELETE FROM numbers WHERE n >= 0'
  ]) {
    yield* sql.unsafe(change)
    for (const method of [read,read.unprepared,read.values,read.raw]) {
      for (const exact of [false,true,false]) {
        yield* method.pipe(Effect.provideService(SqlClient.SafeIntegers,exact),
          Effect.match({
            onFailure(e) {
              const match = /too large to be represented as a JavaScript number: (-?\d+)/.exec(e.reason.cause.message)
              assert.ok(match,e.message)
              expected.push('overflow')
              record(match[1])
            },
            onSuccess(rows) {
              for (const row of rows) {
                const value = Object.values(row)[0]
                expected.push(typeof value)
                record(value)
              }
            }
          }))
      }
    }
  }
  const other = yield* SqliteClient.make({filename: ':memory:'})
  assert.notEqual(other.transactionService.key,sql.transactionService.key)
  assert.equal(plain.transactionService.key,sql.transactionService.key)
  const linked = yield* SqlClient.make({
    driver: 'linked', compiler: Statement.makeCompilerSqlite(), spanAttributes: [],
    acquirer: other.reserve, transactionService: sql.transactionService
  })
  const marker = '~effect/sql/SqlClient'
  expected.push(linked[marker],linked.transactionService.key)
  yield* other`CREATE TABLE identity_rows AS SELECT 70 AS n`
  yield* plain`CREATE TABLE identity_rows AS SELECT 10 AS n`
  const readIdentity = client => Effect.map(client`SELECT n FROM identity_rows`, rows => record(rows[0].n))
  const constructor = Statement.make(other.reserve,Statement.makeCompilerSqlite(),[])
  yield* constructor`UPDATE identity_rows SET n=n`
  record((yield* constructor`SELECT changes() AS n`)[0].n)
  const captured = constructor`SELECT n FROM identity_rows`
  record((yield* captured)[0].n)
  yield* plain.withTransaction(Effect.gen(function* () {
    yield* plain`UPDATE identity_rows SET n=n+10`
    yield* readIdentity(plain)
    record((yield* captured.raw)[0].n)
    yield* readIdentity(plain)
    yield* plain`UPDATE identity_rows SET n=n-10`
  }))
  record((yield* captured)[0].n)
  yield* readIdentity(linked)
  yield* sql.withTransaction(Effect.gen(function* () {
    yield* plain`UPDATE identity_rows SET n=n+1`
    yield* readIdentity(other)
    yield* readIdentity(linked)
    yield* Effect.scoped(Effect.gen(function* () {
      const conn = yield* linked.reserve
      record((yield* conn.execute('SELECT n FROM identity_rows',[],undefined))[0].n)
    }))
    // Effect allocates the semaphore per constructor, even for a shared
    // transaction tag. Only the creating client can enter its savepoint.
    const nested = yield* Effect.exit(linked.withTransaction(Effect.void))
    assert.equal(nested._tag,'Failure')
    assert.match(Cause.pretty(nested.cause),/Service not found: effect\/sql\/SqlClient\/TransactionSemaphore\//)
    assert.equal(yield* Effect.flip(plain.withTransaction(Effect.gen(function* () {
      yield* linked`UPDATE identity_rows SET n=n+1`
      yield* readIdentity(plain)
      return yield* Effect.fail('aborted')
    }))), 'aborted')
    yield* readIdentity(plain)
  }))
  yield* readIdentity(linked)
}).pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(8000)))

const run = spawnSync(process.env.DERP || 'bin/derp',[
  'miri','--test','libs/sql/tests/client_views.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_client_views'
],{ cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8',timeout: 60000 })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_client_views$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
// The two processes allocate identities independently. Compare the public
// encoding for the actual native identity using the upstream constructor.
const index = expected.indexOf('~effect/sql/SqlClient') + 1
assert.ok(index > 0)
const serial = /^effect\/sql\/SqlClient\/TransactionConnection\/(\d+)$/.exec(output[index])
assert.ok(serial)
assert.equal(output[index],SqlClient.TransactionConnection(Number(serial[1])).key)
assert.match(expected[index],/TransactionConnection\/\d+$/)
expected[index] = SqlClient.TransactionConnection(Number(serial[1])).key
assert.deepEqual(output,expected)
const stale = spawnSync(process.env.DERP || 'bin/derp',[
  'check','tests/effect/sql_client_owner.derp','-I','libs/sql','-I','libs/postgres','-I','libs/sqlite'
],{ cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8',timeout: 30000 })
if (stale.error) throw stale.error
assert.notEqual(stale.status,0)
assert.match(stale.stdout + stale.stderr,/sql_client_owner\.derp:6:\d+: error\[DL3002\]/)
console.log('PASS sql_client_views (' + output.length + ' matching observations)')
