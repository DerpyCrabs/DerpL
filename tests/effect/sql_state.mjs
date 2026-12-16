import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { SqlError } = await import(req.resolve('effect/sql'))
const reasons = ['UniqueViolation', 'ConstraintError', 'SqlSyntaxError', 'SerializationError',
  'LockTimeoutError', 'StatementTimeoutError', 'UnknownError', 'DeadlockError']
const trace = reasons.map(name => {
  const cause = new Error('test')
  const reason = new SqlError[name]({ cause, operation: 'test', ...(name === 'UniqueViolation' ? { constraint: 'unique_id' } : {}) })
  const error = new SqlError.SqlError({ reason })
  assert.ok(SqlError.isSqlError(error))
  assert.ok(SqlError.isSqlErrorReason(reason))
  assert.equal(error.isRetryable, reason.isRetryable)
  return error.reason._tag + Number(error.isRetryable)
}).join(',')
const mode = process.argv.includes('--miri') ? ['miri', '--test', 'libs/sql'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'postgres_sqlstate'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SQLSTATE: trace }
})
assert.match(output, /^PASS postgres_sqlstate$/m)
if (!process.env.DERP_TEST_PG) console.warn('Set DERP_TEST_PG to test server-reported SQLSTATE values')
process.stdout.write(output)
