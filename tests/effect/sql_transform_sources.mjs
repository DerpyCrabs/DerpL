import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context, Effect, Stream } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const offset = Context.Service('sql/test/offset')
const seen = []
const wrap = (source,sql,fiber,span) => Effect.sync(() => {
  const delta = Context.get(fiber.context,offset)
  assert.deepEqual(source.segments.map(item => item._tag),['Literal','Parameter','Literal','Identifier'])
  assert.equal(source.segments[3].value,'n')
  assert.equal(source.segments[1].value,seen.length + 1)
  seen.push(span)
  span.attribute('segments',source.segments.length)
  return sql`SELECT ${delta} + (${source}) + (${source}) AS ${sql('n')}`
})
const expected = await withSqlite(sql => Effect.gen(function* () {
  const make = n => sql`SELECT ${n} AS ${sql('n')}`
  const a = yield* make(1)
  const b = yield* make(2).raw
  const c = yield* Stream.runCollect(make(3).stream)
  const [d,e] = yield* sql.batch([make(4),make(5)])
  return [a,b,c,d,e].map(rows => 'row '+rows[0].n)
}).pipe(Effect.provideService(offset,5), Effect.provideService(Statement.CurrentTransformer,wrap)))
assert.equal(seen.length,5)
assert.equal(seen[3],seen[4])
const child = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql','--filter','sql_transform_sources'],{encoding:'utf8'})
assert.equal(child.status,0,child.stdout+child.stderr)
assert.match(child.stdout,/^PASS sql_transform_sources$/m)
assert.deepEqual(child.stdout.split(/\r?\n/).filter(s=>s.startsWith('row ')),expected)
console.log('PASS',expected)
