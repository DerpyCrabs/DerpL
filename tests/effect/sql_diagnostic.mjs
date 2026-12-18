import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { SqlError } = await import(req.resolve('effect/sql'))
const { Schema, Effect } = await import(req.resolve('effect'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const SqliteClient = await import(req.resolve('@effect/sql-sqlite-node/SqliteClient'))
const PgConnection = await import(req.resolve('@effect/sql-pg/PgConnection'))
const { classifySqlState } = await import(resolve(req.resolve('@effect/sql-pg/package.json'), '../dist/internal/sqlError.js'))
const codec = Schema.toCodecJson(SqlError.SqlError)
const decode = Schema.decodeUnknownSync(codec)
const encode = Schema.encodeSync(codec)
const encodeReason = Schema.encodeSync(Schema.toCodecJson(SqlError.SqlErrorReason))
const cases = []
const typed = []
const host = new Error('remote', { cause: 33 })
host.stack = 'remote stack'
assert.deepEqual(encodeReason(new SqlError.ConnectionError({cause: host})), {
  _tag: 'ConnectionError', cause: {name: 'Error',message: 'remote',cause: 33}, message: ''
})
function guard(guarded) {
  cases.push({ guarded, wrapper: SqlError.isSqlError(guarded), reason: SqlError.isSqlErrorReason(guarded) })
}
for (const value of [null, 1, [], {}, { '~effect/sql/SqlError': false },
  { '~effect/sql/SqlError/Reason': null }, { '~effect/sql/SqlError': 1, '~effect/sql/SqlError/Reason': 2 }]) guard(value)
function classified(reason, input) {
  const error = new SqlError.SqlError({ reason })
  assert.equal(error.cause, reason)
  assert.equal(error.isRetryable, reason.isRetryable)
  cases.push({ ...input, description: error.message, retry: error.isRetryable,
    wire: JSON.stringify(encode(error)), bare: JSON.stringify(encodeReason(reason)) })
}
for (const [index, tag] of ['AuthenticationError', 'AuthorizationError', 'ConnectionError', 'ConstraintError',
  'DeadlockError', 'LockTimeoutError', 'SerializationError', 'SqlSyntaxError', 'StatementTimeoutError',
  'UniqueViolation', 'UnknownError'].entries()) {
  const decimal = index === 1 ? '-000' : '-000123456789012345678901234567890123456789'
  const inner = new Error('inner', { cause: BigInt(decimal) })
  const cause = new Error('outer', { cause: inner })
  cause.name = 'DatabaseError'
  if (index % 2 === 0) inner.cause = cause
  const native = new SqlError[tag]({ cause, operation: index === 0 ? undefined : 'execute',
    ...[{}, { message: undefined }, { message: 'failed' }][index % 3],
    ...(tag === 'UniqueViolation' ? {constraint:'identifier'} : {}) })
  const wrapped = new SqlError.SqlError({reason: native})
  assert.equal(wrapped.cause.cause, cause)
  typed.push({ decimal, retry: wrapped.isRetryable, description: wrapped.message,
    wire: JSON.stringify(encode(wrapped)), bare: JSON.stringify(encodeReason(native)) })
  const reason = new SqlError[tag]({ cause: { code: 42 }, operation: 'insert',
    ...(index % 2 === 1 ? { message: 'override' } : index === 0 ? { message: '' } : {}),
    ...(tag === 'UniqueViolation' ? { constraint: 'key' } : {}) })
  const value = encode(new SqlError.SqlError({ reason }))
  assert(!SqlError.isSqlError(value))
  const decoded = decode(value)
  assert(SqlError.isSqlError(decoded) && SqlError.isSqlErrorReason(decoded.reason))
  assert(!SqlError.isSqlErrorReason(decoded) && !SqlError.isSqlError(decoded.reason))
  assert.equal(decoded.cause, decoded.reason)
  guard(decoded)
  guard(decoded.reason)
  guard(value)
  guard(value.reason)
  cases.push({ value, valid: true, retry: decoded.isRetryable, description: decoded.message, wire: JSON.stringify(value) })
}
for (const reason of [
  { _tag: 'ConnectionError' },
  { _tag: 'ConnectionError', cause: null, operation: false },
  { _tag: 'UnknownError', cause: 'driver', message: 0 },
  { _tag: 'UniqueViolation', cause: {} },
  { _tag: 'UniqueViolation', cause: {}, constraint: [] },
  { _tag: 'Nonexistent', cause: 'driver' }
]) {
  const value = { _tag: 'SqlError', reason }
  assert.throws(() => decode(value))
  cases.push({ value, valid: false })
}
for (const cause of [null, false, 1, 'driver', [true, { inner: 'data' }], { code: 5 }]) {
  const value = { _tag: 'SqlError', reason: { _tag: 'ConnectionError', cause, operation: null, message: null } }
  const error = decode(value)
  cases.push({ value, valid: true, retry: error.isRetryable, description: error.message })
}
for (const sqlite of [
  { code: 'SQLITE_AUTH_USER' }, { code: 'SQLITE_PERM' }, { code: 'SQLITE_BUSY_TIMEOUT' },
  { code: 'SQLITE_BUSYINVALID' }, { code: 'SQLITE_LOCKED_SHAREDCACHE' }, { code: 'SQLITE_CANTOPEN_ISDIR' },
  { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }, { code: 'SQLITE_CONSTRAINT_UNIQUE', constraint: '  token  ' },
  { code: 'SQLITE_CONSTRAINT', errno: 2067, message: 'db: UNIQUE constraint failed: uid, value  ' },
  { code: 2067, constraint: ' ', message: 'UNIQUE constraint failed: hidden' }, { code: 19, errno: 2067 },
  { code: 2067, constraint: '\uFEFF\u00a0 key \u3000' }, { code: 2067, constraint: '\u0085key\u0085' },
  { code: 2067, constraint: false, message: 'UNIQUE constraint failed: hidden' },
  { code: 'SQLITE_CONSTRAINT_UNIQUE_MORE' }, { code: 2067.25 }, { code: 4294967301 }, { code: -233.5 },
  { code: 2 ** 60, errno: 14 }, { code: '2067' }, { errcode: 2067 }, { code: false, errno: 19 },
  { code: 'DB_ERROR', errno: 262 }, { code: 3, errno: 5 }, { code: 'SQLITE_AUTH', errno: 5 }, null
]) {
  const reason = SqlError.classifySqliteError(sqlite)
  cases.push({ sqlite, constraint: reason.constraint, description: new SqlError.SqlError({ reason }).message })
  classified(SqlError.classifySqliteError(sqlite, { operation: 'execute', message: 'driver failure' }), { sqlite, metadata: true })
}
for (const code of ['08006','28P01','42501','42601','42P01','42703','23505','23502','40P01',
  '40001','55P03','57014','53300','57P01','57P02','57P03','XX000', undefined]) {
  for (const constraint of code === '23505' ? ['  uq_name  ', '', null, undefined] : [undefined]) {
    const postgres = { code, constraint }
    classified(classifySqlState(code, constraint, {
      cause: postgres, operation: 'query', message: 'PgConnection: Query failed'
    }), { postgres })
  }
}

// Compare the actual drivers' primary messages and phases, independent of stack traces.
function snapshot(error) {
  const reason = error.reason
  const cause = reason.cause
  return { wire: JSON.stringify(encode(error)), tag: reason._tag, operation: reason.operation, message: error.message, cause: cause.message,
    constraint: reason.constraint, code: cause.errno ?? cause.code }
}
const create = 'CREATE TEMP TABLE diagnose_case(id INTEGER, CONSTRAINT uq_token UNIQUE(id))'
const insert = 'INSERT INTO diagnose_case VALUES(7)'
const missing = 'SELECT * FROM diagnose_missing'
const live = await Effect.runPromise(Effect.gen(function* () {
  const sql = yield* SqliteClient.make({ filename: ':memory:' })
  yield* sql.unsafe(create)
  yield* sql.unsafe(insert)
  const sqlite = [snapshot(yield* Effect.flip(sql.unsafe(insert))), snapshot(yield* Effect.flip(sql.unsafe(missing)))]
  yield* sql.unsafe('PRAGMA foreign_keys=ON')
  yield* sql.unsafe('CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY)')
  yield* sql.unsafe('CREATE TEMP TABLE child(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)')
  yield* sql.unsafe('BEGIN')
  yield* sql.unsafe('INSERT INTO child VALUES(1)')
  sqlite.push(snapshot(yield* Effect.flip(sql.unsafe('COMMIT'))))
  yield* sql.unsafe('ROLLBACK')
  const postgres = []
  if (process.env.DERP_TEST_PG === 'dbname=postgres' && process.env.PGHOST?.startsWith('/') && process.env.PGUSER) {
    const pg = yield* PgConnection.make({ path: resolve(process.env.PGHOST, '.s.PGSQL.' + (process.env.PGPORT ?? 5432)),
      database: 'postgres', username: process.env.PGUSER })
    yield* pg.query(create)
    yield* pg.query(insert)
    postgres.push(snapshot(yield* Effect.flip(pg.query(insert))), snapshot(yield* Effect.flip(pg.query(missing))))
  }
  return { sqlite, postgres }
}).pipe(Effect.scoped, Effect.provide(Reactivity.layer)))
const cause = live.sqlite[0].cause
const wire = encode(new SqlError.SqlError({ reason: new SqlError.UniqueViolation({
  cause: new Error(cause), constraint: 'diagnose_case.id', operation: 'insert', message: 'duplicate'
}) }))
const mode = process.argv.includes('--miri') ? ['miri', '--test', 'libs/sql/tests/diagnostics.derp', '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'sql_diagnostic'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SQL_TYPED: JSON.stringify(typed), DERP_EFFECT_SQL_REPORTS: JSON.stringify(cases), DERP_EFFECT_SQL_LIVE: JSON.stringify(live), DERP_EFFECT_SQL_WIRE: JSON.stringify(wire) }
})
assert.match(output, /^PASS sql_diagnostic$/m)
if (!live.postgres.length) console.warn('Set PGHOST to a test socket directory, PGUSER and DERP_TEST_PG=dbname=postgres for the live PgConnection comparison')
process.stdout.write(output)
console.log(`Matched ${typed.length} typed faults, ${cases.length} diagnostic cases, ${live.sqlite.length} SQLite and ${live.postgres.length} PostgreSQL errors`)
