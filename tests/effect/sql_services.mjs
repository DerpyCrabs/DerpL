import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req(resolve(modules, 'effect/package.json')).version, '4.2.1')
const { Context, Effect, Exit, Schema, SchemaTransformation, Stream, Tracer } = await import(req.resolve('effect'))
const { SqlResolver, Statement } = await import(req.resolve('effect/sql'))

const reference = await withSqlite(sql => Effect.gen(function* () {
  const offset = Context.Service('test/sql/offset')
  const base = yield* Effect.tracer
  const spans = []
  const tracer = Tracer.make({ ...base, span(options) {
    const span = base.span(options)
    spans.push(span)
    return span
  } })
  const seen = []
  const shift = (query, make, fiber, span) => Effect.gen(function* () {
    const delta = yield* offset
    assert.equal(Context.get(fiber.context, offset), delta)
    span.attribute('shift', delta)
    seen.push(span)
    const [text] = query.compile()
    if (text.includes('forbidden')) return yield* Effect.fail('rejected')
    if (text.includes('INSERT')) return query
    return make`SELECT n + delta AS n FROM (${query}) CROSS JOIN (SELECT ${delta} AS delta)`
  })
  const transform = Effect.provideService(Statement.CurrentTransformer, shift)
  const output = []
  yield* sql`CREATE TABLE audit(n INTEGER)`
  yield* Effect.gen(function* () {
    output.push((yield* sql`SELECT ${41} AS n`.raw)[0].n)
    const query = sql`SELECT ${2} AS n`
    const nested = yield* Effect.exit(Effect.gen(function* () {
      output.push((yield* query)[0].n)
      return yield* Effect.fail('restore')
    }).pipe(Effect.provideService(Statement.CurrentTransformer, undefined)))
    assert(Exit.isFailure(nested))
    output.push((yield* query)[0].n)
    output.push((yield* Stream.runCollect(sql`SELECT ${3} AS n`.stream))[0].n)
    const results = yield* sql.batch([sql`SELECT ${7} AS n`, sql`SELECT 9 AS n`])
    output.push(...results.map(rows => rows[0].n))
    const rejected = yield* Effect.exit(sql.batch([sql`INSERT INTO audit VALUES(7)`, sql`SELECT 1 AS forbidden`]))
    assert(Exit.isFailure(rejected))
    output.push((yield* sql`SELECT ${8} AS n`.pipe(Effect.withTracerEnabled(false)))[0].n)
  }).pipe(transform, Effect.provideService(offset, 5), Effect.withTracer(tracer),
    Effect.provideService(Statement.SpanPropagationEnabled, true))
  assert.equal(spans.length, 6)
  assert.equal(spans[0], seen[0])
  assert.equal(spans[1].attributes.has('shift'), false)
  assert.equal(spans[2].attributes.get('shift'), 5)
  assert.match(spans[3].attributes.get('db.query.text'), /delta/)
  assert.equal(seen[3], spans[4])
  assert.equal(seen[4], spans[4])
  assert.equal(seen[5], spans[5])
  assert.equal(seen[6], spans[5])
  assert(Exit.isFailure(spans[5].status.exit))
  output.push((yield* sql`SELECT count(*) AS n FROM audit`)[0].n)

  const Request = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    encode: n => Effect.map(offset, delta => n + delta), decode: Effect.succeed
  })))
  const Row = Schema.Struct({ n: Schema.Int })
  const Result = Row.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    decode: row => Effect.map(offset, delta => {
      assert.equal(delta, 10)
      return row.n - delta
    }), encode: n => Effect.succeed({ n })
  })))
  const resolver = SqlResolver.ordered({ Request, Result, execute: ids => {
    assert.deepEqual(ids, [11, 22])
    return sql`SELECT value AS n FROM json_each(${JSON.stringify(ids)}) ORDER BY key`
  } })
  const values = yield* sql.withTransaction(Effect.forEach([1, 2], n =>
    SqlResolver.request(n, resolver).pipe(transform, Effect.provideService(offset, n * 10)),
    { concurrency: 'unbounded' }).pipe(Effect.withTracer(tracer)))
  assert.deepEqual(values, [11, 22])
  assert.equal(spans.at(-1).attributes.get('shift'), 10)
  output.push(values[0] + values[1])
  return output.join('/')
}))
assert.equal(reference, '46/2/7/8/12/14/13/0/33')
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/sql','--filter','statement_services'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_SQL_SERVICES: reference }
})
assert.match(output,/^PASS statement_services$/m)
process.stdout.write(output)
