import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Schema } = await import(req.resolve('effect'))
const { Model } = await import(req.resolve('effect/schema'))
const { SqlModel, SqlResolver } = await import(req.resolve('effect/sql'))

class Catalog extends Model.Class('Catalog')({
  id: Model.Field({ select: Schema.Int, update: Schema.Int }),
  label: Schema.String,
  score: Model.Field({ select: Schema.Int, insert: Schema.Int }),
  removed: Model.GeneratedByDb(Schema.NullOr(Schema.String))
}) {}

const trace = await withSqlite(sql => Effect.gen(function* () {
  const name = 'catalog"items'
  const table = sql(name)
  const options = { tableName: name, spanPrefix: 'Catalog', idColumn: 'id' }
  const filtered = { ...options, softDeleteColumn: 'removed' }
  yield* sql`CREATE TABLE ${table}(id INTEGER PRIMARY KEY, label TEXT UNIQUE, score INTEGER, removed TIMESTAMP)`
  const repo = yield* SqlModel.makeRepository(Catalog, filtered)
  const resolvers = yield* SqlModel.makeResolvers(Catalog, filtered)
  const batch = (requests, resolver) => Effect.forEach(requests, SqlResolver.request(resolver), { concurrency: 'unbounded' })
  const first = yield* repo.insert({ label: 'first', score: 9 })
  assert.equal(first.id, 1)
  yield* repo.insertVoid({ label: 'second', score: 8 })
  const updated = yield* repo.update({ id: 1, label: "new'one" })
  assert.equal(updated.score, 9)
  yield* repo.updateVoid({ id: 2, label: 'changed' })
  const second = yield* repo.findById(2)
  yield* Effect.flip(sql.withTransaction(Effect.andThen(repo.delete(1), Effect.fail('undo'))))
  assert.equal((yield* repo.findById(1)).id, 1)
  const inserted = yield* batch([{ label: 'third', score: 7 }, { label: 'fourth', score: 6 }], resolvers.insert)
  assert.deepEqual(inserted.map(row => row.id), [3, 4])
  yield* batch([{ label: 'fifth', score: 5 }, { label: 'sixth', score: 4 }], resolvers.insertVoid)
  yield* repo.delete(1)
  yield* repo.delete(1)
  yield* repo.updateVoid({ id: 1, label: 'revived' })
  const values = yield* Effect.forEach([4,1,3,4,88,1,88], key => Effect.match(SqlResolver.request(key, resolvers.findById), {
    onSuccess: row => row.label,
    onFailure: error => { assert.equal(error._tag, 'NoSuchElementError'); return '-' }
  }), { concurrency: 'unbounded' })
  yield* batch([5,6,6], resolvers.delete)
  const [hidden] = yield* sql`SELECT count(*) AS n FROM ${table} WHERE removed IS NOT NULL`
  const hard = yield* SqlModel.makeRepository(Catalog, options)
  const permanent = yield* SqlModel.makeResolvers(Catalog, options)
  assert.equal((yield* hard.findById(1)).label, "new'one")
  yield* hard.delete(1)
  yield* batch([3,4], permanent.delete)
  const [remaining] = yield* sql`SELECT count(*) AS n FROM ${table}`
  yield* sql`CREATE TABLE bound_batch(n INTEGER PRIMARY KEY)`
  const commands = [sql`INSERT INTO bound_batch VALUES(1)`,sql`INSERT INTO bound_batch VALUES(1)`]
  yield* Effect.flip(sql.withTransaction(sql.batch(commands)))
  yield* Effect.flip(sql.batch(commands))
  const [committed] = yield* sql`SELECT count(*) AS n FROM bound_batch`
  return [updated.label, second.label, ...values, hidden.n, remaining.n, committed.n].join(',')
}))
assert.equal(trace, "new'one,changed,fourth,-,third,fourth,-,-,-,3,3,1")
const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','sql_model'], {
  encoding: 'utf8', env: { ...process.env, DERP_EFFECT_SQL_MODEL: trace }
})
assert.match(output, /^PASS sql_model$/m)
process.stdout.write(output)
