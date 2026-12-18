import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Cause,Context,Effect,Exit,Schema,SchemaTransformation,Tracer } = await import(req.resolve('effect'))
const { Model } = await import(req.resolve('effect/schema'))
const { SqlModel,SqlResolver } = await import(req.resolve('effect/sql'))
const delta = Context.Service('test/sql/model/delta')
const positive = Schema.Int.check(Schema.isGreaterThan(0))
const shifted = Schema.Int.pipe(Schema.decodeTo(positive,SchemaTransformation.transformEffect({
  encode: n => Effect.map(delta,d => n+d), decode: n => Effect.map(delta,d => n-d)
})))
class Item extends Model.Class('Item')({
  id: Model.Field({ select: positive,update: positive }),
  n: shifted,
  removed: Model.GeneratedByDb(Schema.NullOr(Schema.String))
}) {}
const expected = []
const record = value => expected.push('model '+value)
await withSqlite(sql => Effect.gen(function* () {
  const options = { tableName: 'items',spanPrefix: 'Item',idColumn: 'id',softDeleteColumn: 'removed' }
  yield* sql`CREATE TABLE items(id INTEGER PRIMARY KEY,n INTEGER,removed TIMESTAMP)`
  const repo = yield* SqlModel.makeRepository(Item,options)
  const resolvers = yield* SqlModel.makeResolvers(Item,options)
  const base = yield* Effect.tracer
  const spans = []
  const tracer = Tracer.make({ ...base,span(options) {
    const span = base.span(options)
    if (span.name.startsWith('Item.')) spans.push(span)
    return span
  } })
  const batch = (resolver,requests) => Effect.forEach(requests,([input,d]) =>
    Effect.match(SqlResolver.request(input,resolver),{
      onSuccess: row => row?.n ?? 'ok', onFailure: error => error._tag
    }).pipe(Effect.provideService(delta,d)),{ concurrency: 'unbounded' })
  yield* Effect.gen(function* () {
    record((yield* repo.insert({ n: 10 })).n)
    yield* repo.insertVoid({ n: 11 })
    record((yield* repo.update({ id: 1,n: 12 })).n)
    yield* repo.updateVoid({ id: 2,n: 13 })
    record((yield* repo.findById(2)).n)
    yield* repo.delete(1)
    record((yield* Effect.flip(repo.findById(1)))._tag)
    const missing = yield* Effect.exit(repo.update({ id: 1,n: 14 }))
    assert(Exit.isFailure(missing) && Cause.hasDies(missing.cause))
    record('defect')
    record((yield* batch(resolvers.insert,[[{n:20},5],[{n:-1},6],[{n:22},7]])).join('/'))
    record((yield* batch(resolvers.insertVoid,[[{n:30},5],[{n:31},7]])).join('/'))
    record((yield* batch(resolvers.findById,[[6,5],[1,6],[3,7],[6,9]])).join('/'))
    record((yield* batch(resolvers.delete,[[3,5],[4,7]])).join('/'))
    record((yield* sql`SELECT count(*) AS n FROM items WHERE removed IS NULL`)[0].n)
  }).pipe(Effect.provideService(delta,5),Effect.withSpan('caller'),Effect.withTracer(tracer))
  assert.equal(spans.length,12)
  for (const span of spans) record([span.name,span.attributes.get('id') ?? '-',
    span.attributes.get('batchSize') ?? '-',span.links.length].join('/'))
}))
const child = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql','--filter','traced_models'],{encoding:'utf8'})
assert.equal(child.status,0,child.stdout+child.stderr)
assert.match(child.stdout,/^PASS traced_models$/m)
assert.deepEqual(child.stdout.split(/\r?\n/).filter(s=>s.startsWith('model ')),expected)
console.log('PASS',expected)
