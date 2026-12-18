import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from '../../../tests/effect/sql.mjs'

const req = createRequire(resolve(process.argv[2], '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Context, Deferred, Effect, Exit, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { SqlClient, SqlResolver } = await import(req.resolve('effect/sql'))

export const compare = (left, right = left) => Effect.gen(function* () {
  const postgres = left === right
  if (postgres) yield* left`CREATE TABLE entries(n INTEGER)`
  const Offset = Context.Service('Offset')
  const ready = yield* Deferred.make()
  const closed = yield* Deferred.make()
  const balance = sql => Effect.map(sql`SELECT CAST(coalesce(sum(n),0) AS INTEGER) AS n FROM entries`, rows => rows[0].n)
  let encodes = 0, writes = 0, decodeReads = 0
  const Request = Schema.Int.pipe(Schema.decodeTo(Schema.Struct({ ids: Schema.Array(Schema.Int) }),
    SchemaTransformation.transformEffect({
      encode: key => Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const { base, delta } = yield* Offset
        encodes++
        if (delta !== 0) assert.equal(yield* balance(sql), base)
        return key.ids[0] + key.ids[1] + delta
      }),
      decode: n => Effect.succeed({ ids: [n,0] })
    })))
  const Result = Schema.Struct({ n: Schema.Int, leader: Schema.Int }).pipe(Schema.decodeTo(Schema.Int,
    SchemaTransformation.transformEffect({
      decode: row => Effect.gen(function* () {
        const s = yield* Offset
        assert.equal(row.leader, 7 + s.delta)
        if (s.delta === 0) {
          decodeReads++
          yield* balance(yield* SqlClient.SqlClient)
        }
        return row.n
      }),
      encode: n => Effect.succeed({ n, leader: 0 })
    })))
  let windows = 0
  const resolver = SqlResolver.ordered({ Request, Result, execute: input => Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const s = yield* Offset
    // With one pure encoder the write runs under the expired context.
    if (input.length === 1) {
      assert.deepEqual(input, [7])
      writes++
      return yield* sql`INSERT INTO entries VALUES(999) RETURNING n,7 AS leader`
    }
    assert.equal(input.length, 2)
    assert.equal(input[0], 7 + s.delta)
    if (s.delta === 0) return input.map(n => ({ n, leader: input[0] }))
    if (++windows === 2) yield* Deferred.succeed(ready, undefined)
    yield* Deferred.await(ready)
    if (postgres) return yield* sql`SELECT n+value AS n,${input[0]}::int AS leader FROM entries
      CROSS JOIN (VALUES (1,${input[0]}::int),(2,${input[1]}::int)) t(pos,value) ORDER BY pos`
    return yield* sql`SELECT n+value AS n,${input[0]} AS leader FROM entries
      CROSS JOIN json_each(json_array(${input[0]},${input[1]})) ORDER BY key`
  }) })
  const pair = (base, deltas = [1,2]) => Effect.forEach(deltas, delta => SqlResolver.request({ ids: [3,4] }, resolver).pipe(
    Effect.provideService(Offset, { base, delta }), Effect.exit), { concurrency: 'unbounded' })
  const read = base => Effect.map(pair(base), replies => {
    assert.deepEqual(replies.map(r => r.value), [base+8, base+9])
    return replies[0].value + replies[1].value
  })
  let first, second, stale, again, rolled
  yield* Effect.forEach([100,200], base => Effect.gen(function* () {
    const sql = base === 100 ? left : right
    if (!postgres) yield* sql`CREATE TABLE entries(n INTEGER)`
    let saved
    const result = yield* Effect.exit(sql.withTransaction(Effect.gen(function* () {
      saved = yield* Effect.context()
      yield* sql`INSERT INTO entries VALUES(${base})`
      if (base === 100) {
        first = yield* read(base)
        return yield* Effect.fail('rollback')
      }
      second = yield* read(base)
      yield* Deferred.await(closed)
      again = yield* read(base)
    })))
    if (base === 100) {
      assert.equal(result.cause.reasons[0].error, 'rollback')
      const replies = yield* pair(base).pipe(Effect.updateContext(() => saved))
      for (const reply of replies) {
        assert(Exit.isFailure(reply))
        const failure = reply.cause.reasons[0].error
        assert.equal(failure._tag, 'SchemaError')
        assert.equal(failure.issue.issue._tag, 'SqlError')
        assert.match(failure.issue.issue.message, /transaction has already ended/)
      }
      stale = replies.length
      const mixed = yield* pair(base, [1,0]).pipe(Effect.updateContext(() => saved))
      const [encoding, execution] = mixed.map(reply => {
        assert(Exit.isFailure(reply))
        return reply.cause.reasons[0].error
      })
      assert.equal(encoding._tag, 'SchemaError')
      assert.equal(encoding.issue.issue._tag, 'SqlError')
      assert.equal(execution._tag, 'SqlError')
      assert.equal(execution.reason._tag, 'UnknownError')
      assert.equal(execution.message, encoding.issue.issue.message)
      assert.match(execution.message, /transaction has already ended/)
      const decoded = yield* pair(base, [0,0]).pipe(Effect.updateContext(() => saved))
      for (const reply of decoded) {
        assert(Exit.isFailure(reply))
        const failure = reply.cause.reasons[0].error
        assert.equal(failure._tag, 'SchemaError')
        assert.deepEqual(failure.issue.issues[0].path, [0])
        const cause = failure.issue.issues[0].issue.issue
        assert.equal(cause._tag, 'SqlError')
        assert.equal(cause.message, execution.message)
      }
      rolled = yield* balance(left)
      yield* Deferred.succeed(closed, undefined)
    } else assert(Exit.isSuccess(result))
  }).pipe(Effect.provideService(SqlClient.SqlClient, base === 100 ? left : right)), { concurrency: 'unbounded' })
  return [windows, first, second, stale, again, rolled, yield* balance(right), encodes, writes, decodeReads].join('/')
})

export function checkBindings(trace, env) {
  assert.equal(trace, '3/217/417/2/417/0/200/12/1/1')
  execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/sql/tests/bindings.derp','-I','libs/sql',
    '-I','libs/sqlite','-I','libs/postgres','-I','libs/tls','-lssl','-lcrypto','-lsqlite3','-lpq','--filter','sql_binding_windows'], {
    cwd: fileURLToPath(new URL('../../..', import.meta.url)), stdio: 'inherit',
    env: { ...env, DERP_SQL_BINDINGS: trace }
  })
  console.log('PASS concurrent SQL bindings', trace)
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const trace = await withSqlite(left => Effect.promise(() => withSqlite(right => compare(left,right))))
  checkBindings(trace, { ...process.env, DERP_BINDINGS_PG: '' })
}
