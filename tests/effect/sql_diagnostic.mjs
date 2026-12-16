import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { SqlError } = await import(req.resolve('effect/sql'))
const { Schema } = await import(req.resolve('effect'))
const codec = Schema.toCodecJson(SqlError.SqlError)
const decode = Schema.decodeUnknownSync(codec)
const encode = Schema.encodeSync(codec)
const cases = []
for (const [index, tag] of ['AuthenticationError', 'AuthorizationError', 'ConnectionError', 'ConstraintError',
  'DeadlockError', 'LockTimeoutError', 'SerializationError', 'SqlSyntaxError', 'StatementTimeoutError',
  'UniqueViolation', 'UnknownError'].entries()) {
  const reason = new SqlError[tag]({ cause: { code: 42 }, operation: 'insert',
    ...(index % 2 === 1 ? { message: 'override' } : index === 0 ? { message: '' } : {}),
    ...(tag === 'UniqueViolation' ? { constraint: 'key' } : {}) })
  const value = encode(new SqlError.SqlError({ reason }))
  assert(!SqlError.isSqlError(value))
  const decoded = decode(value)
  assert(SqlError.isSqlError(decoded) && SqlError.isSqlErrorReason(decoded.reason))
  assert(!SqlError.isSqlErrorReason(decoded) && !SqlError.isSqlError(decoded.reason))
  cases.push({ value, valid: true, retry: decoded.isRetryable, description: decoded.message })
}
for (const reason of [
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
for (const sqlite of [
  { code: 'SQLITE_AUTH_USER' }, { code: 'SQLITE_PERM' }, { code: 'SQLITE_BUSY_TIMEOUT' },
  { code: 'SQLITE_BUSYINVALID' }, { code: 'SQLITE_LOCKED_SHAREDCACHE' }, { code: 'SQLITE_CANTOPEN_ISDIR' },
  { code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }, { code: 'SQLITE_CONSTRAINT_UNIQUE', constraint: '  token  ' },
  { code: 'SQLITE_CONSTRAINT', errno: 2067, message: 'db: UNIQUE constraint failed: uid, value  ' },
  { code: 2067, constraint: ' ', message: 'UNIQUE constraint failed: hidden' }, { code: 19, errno: 2067 },
  { code: 'DB_ERROR', errno: 262 }, { code: 3, errno: 5 }, { code: 'SQLITE_AUTH', errno: 5 }, null
]) {
  const reason = SqlError.classifySqliteError(sqlite)
  cases.push({ sqlite, constraint: reason.constraint, description: new SqlError.SqlError({ reason }).message })
}
const cause = 'UNIQUE constraint failed: diagnose_case.id'
const wire = encode(new SqlError.SqlError({ reason: new SqlError.UniqueViolation({
  cause, constraint: 'diagnose_case.id', operation: 'insert', message: 'duplicate'
}) }))
const mode = process.argv.includes('--miri') ? ['miri', '--test', 'libs/sql'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'sql_diagnostic'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SQL_REPORTS: JSON.stringify(cases), DERP_EFFECT_SQL_WIRE: JSON.stringify(wire) }
})
assert.match(output, /^PASS sql_diagnostic$/m)
if (!process.env.DERP_TEST_PG) console.warn('Set DERP_TEST_PG to test PostgreSQL constraint diagnostics')
process.stdout.write(output)
