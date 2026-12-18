// Compare the real 4.2.1 schema codecs, resolver batching and transaction
// service on node:sqlite with the DerpL SQLite and PostgreSQL drivers.
import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const require = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Option, Schema, SchemaIssue } = await import(require.resolve('effect'))
const { SqlError, SqlResolver, SqlSchema } = await import(require.resolve('effect/sql'))

const reference = await withSqlite(sql => Effect.gen(function* () {
  const Request = Schema.NumberFromString.check(Schema.isGreaterThan(0))
  const Result = Schema.Struct({ code: Schema.NumberFromString.check(Schema.isFinite()) })
  yield* sql`CREATE TEMP TABLE map_rows(id INTEGER, code TEXT, rank_no INTEGER)`
  yield* sql`INSERT INTO map_rows VALUES (2,'20',3),(1,'11',2),(2,'21',1),(3,'bad',4)`
  const schema = { Request, Result, execute: id => {
    assert.equal(typeof id, 'string')
    return sql`SELECT id,code FROM map_rows WHERE id>=${id} ORDER BY rank_no`
  } }
  let trace = String((yield* SqlSchema.findOne(schema)(1)).code)
  assert(Option.isNone(yield* SqlSchema.findOneOption(schema)(9)))
  assert.equal((yield* Effect.flip(SqlSchema.findNonEmpty(schema)(1)))._tag, 'SchemaError')
  trace += '/decode'
  assert.equal((yield* Effect.flip(SqlSchema.findOne(schema)(9)))._tag, 'NoSuchElementError')
  trace += '/none'
  const write = SqlSchema.void({ Request, execute: code => sql`INSERT INTO map_rows VALUES (4,${code},9)` })
  assert.equal((yield* Effect.flip(write(-1)))._tag, 'SchemaError')
  yield* write(40)
  const ids = [2, 1, 2, 9, -1]
  function* collect(resolver) {
    const results = yield* Effect.forEach(ids, id => Effect.match(SqlResolver.request(id, resolver), {
      onSuccess: data => Array.isArray(data) ? data.map(x => x.code).join(',') : String(data.code),
      onFailure: err => {
        if (err._tag === 'SchemaError') return id < 0 ? 'encode' : 'decode'
        if (err._tag === 'NoSuchElementError') return 'none'
        if (err._tag === 'ResultLengthMismatch') return err.message
        throw err
      }
    }), { concurrency: 'unbounded' })
    return '/' + results.join('/')
  }
  for (const byId of [false, true]) {
    const batches = []
    const execute = inputs => {
      assert(inputs.every(x => typeof x === 'string'))
      batches.push(inputs)
      return sql`SELECT id,code FROM map_rows WHERE id IN ${sql.in(inputs)} ORDER BY rank_no`
    }
    const resolver = byId
      ? SqlResolver.findById({ Id: Request, Result, ResultId: (_, row) => row.id, execute })
      : SqlResolver.grouped({ Request, Result, RequestGroupKey: x => x, ResultGroupKey: (_, row) => row.id, execute })
    const suffix = yield* collect(resolver)
    assert.equal(batches.length, 1)
    trace += '|' + batches[0].length + suffix
  }
  const malformed = SqlResolver.findById({
    Id: Request, Result, ResultId: (_, row) => row.id, execute: () => sql`SELECT id,code FROM map_rows ORDER BY rank_no`
  })
  trace += yield* collect(malformed)
  trace += yield* collect(SqlResolver.ordered({ Request, Result, execute: () => sql`SELECT id FROM map_rows LIMIT 1` }))
  const batchWrite = SqlResolver.void({
    Request, execute: codes => sql`INSERT INTO map_rows ${sql.insert(codes.map(code => ({ id: 5, code, rank_no: 10 })))}`
  })
  assert.deepEqual(yield* Effect.forEach(ids, x => Effect.match(SqlResolver.request(x, batchWrite), {
    onSuccess: () => 'ok', onFailure: e => e._tag
  }), { concurrency: 'unbounded' }), ['ok','ok','ok','ok','SchemaError'])
  const count = SqlSchema.findOne({
    Request: Schema.Void, Result: Schema.Struct({ n: Schema.Int }),
    execute: () => sql`SELECT count(*) AS n FROM map_rows`
  })
  trace += '|' + (yield* count()).n
  const noArgs = SqlResolver.findById({
    Id: Schema.Void, Result: Schema.Int, ResultId: () => undefined,
    execute: ids => Effect.succeed([ids.length])
  })
  const counts = yield* Effect.forEach([undefined, undefined], SqlResolver.request(noArgs), { concurrency: 'unbounded' })
  assert.deepEqual(counts, [1,1])

  const format = SchemaIssue.makeFormatterStandardSchemaV1()
  const invalidRequest = Schema.Struct({ id: Schema.Int, label: Schema.String.check(Schema.isPattern(/^[^\0]*$/)) })
  const reject = SqlSchema.void({ Request: invalidRequest, execute: () => { throw Error('unexpected SQL') } })
  const inputError = yield* Effect.flip(reject({ id: 1, label: 'bad\0text' }))
  const [field] = format(inputError.issue).issues[0].path
  assert.equal(field, 'label')
  const invalidResult = Schema.Struct({ id: Schema.Int, code: Schema.String })
  const read = SqlSchema.findAll({
    Request, Result: invalidResult,
    execute: id => sql`SELECT id,CASE WHEN id = ${id} THEN NULL ELSE code END AS code
      FROM map_rows WHERE id IN (1,2) ORDER BY rank_no`
  })
  const outputError = yield* Effect.flip(read(1))
  const [row, column] = format(outputError.issue).issues[0].path
  assert.deepEqual([row,column], [1,'code'])
  trace += '|' + Object.keys(invalidRequest.fields).indexOf(field) +
    '/' + row + ',' + Object.keys(invalidResult.fields).indexOf(column)
  const batches = []
  const ordered = SqlResolver.ordered({
    Request, Result, execute: codes => {
      batches.push(codes.map(Number).sort((a,b) => a - b).join(','))
      return sql`SELECT value AS code FROM json_each(${JSON.stringify(codes)}) ORDER BY key`
    }
  })
  const idle = yield* Effect.context()
  let released
  yield* sql.withTransaction(Effect.gen(function* () {
    const outer = yield* Effect.context()
    yield* sql.withTransaction(Effect.gen(function* () {
      released = yield* Effect.context()
      const inputs = [[1,idle],[2,outer],[3,released],[4,outer],[5,idle],[6,released]]
      const results = yield* Effect.forEach(inputs, ([id, ctx]) =>
        Effect.updateContext(SqlResolver.request(id, ordered), () => ctx), { concurrency: 'unbounded' })
      assert.deepEqual(results.map(x => x.code), [1,2,3,4,5,6])
    }))
    const stale = yield* Effect.flip(Effect.provideContext(sql`SELECT 1`, released))
    assert.equal(stale._tag, 'SqlError')
  }))
  assert.deepEqual(batches.sort(), ['1,5','2,4','3,6'])
  trace += '|' + batches.join('/')
  for (const code of [23,3,19,2067,5,262,14,1]) {
    const error = new SqlError.SqlError({ reason: SqlError.classifySqliteError({ code }) })
    trace += '/' + error.message + Number(error.isRetryable)
  }
  return trace
}))

const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('libs/sql', '--filter', 'schema_resolver'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_SQL_SCHEMA: reference }
})
assert.match(output, /^PASS schema_resolver$/m)
process.stdout.write(output)
