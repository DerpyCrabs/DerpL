// Observe row-set replacement before typed projections, on a cursor and in mixed batches.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Exit, Stream } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const db = new DatabaseSync(':memory:')
const expected = []
const read = (sql, params, transform) => Effect.sync(() => {
  const rows = db.prepare(sql).all(...params)
  return transform ? transform(rows) : rows
})
const connection = {
  execute: read, executeUnprepared: read, executeRaw: read,
  executeValues: (sql, params) => Effect.map(read(sql,params),rows=>rows.map(Object.values)),
  executeStream: (sql, params, transform) =>
    Stream.fromIterableEffect(Effect.map(read(sql,params),rows=>rows.flatMap(row=>transform([row]))))
}
const main = Effect.gen(function* () {
  const sql = yield* SqlClient.make({
    driver: 'sqlite3', compiler: Statement.makeCompilerSqlite(), spanAttributes: [],
    acquirer: Effect.succeed(connection),
    transformRows: rows => rows.length === 0 ? [{n:-1}] : rows.toReversed().flatMap(({n})=>{
      if (n === 9) throw new Error('row rejected')
      return n === 2 ? [] : [{n:n*10},{n:n*10+1}]
    })
  })
  const text = 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3'
  const s = sql.unsafe(text)
  const plain = sql.withoutTransforms().unsafe(text)
  const append = rows => { for (const row of rows) expected.push(String(row.n ?? row[0])) }
  for (const read of [s,s.unprepared,s.values,s.raw]) append(yield* read)
  append((yield* s).slice(0,1))
  append(yield* plain)
  append(yield* Stream.runCollect(Stream.take(s.stream,3)))
  for (const result of yield* sql.batch([s,plain,sql.unsafe('SELECT 0 AS n WHERE 0')])) append(result)
  assert(Exit.isFailure(yield* Effect.exit(sql.unsafe('SELECT 9 AS n UNION ALL SELECT 1'))))
  append((yield* s).slice(0,1))
})
try {
  await Effect.runPromise(main.pipe(Effect.scoped,Effect.provide(Reactivity.layer)))
} finally { db.close() }
const run = spawnSync(process.env.DERP ?? 'bin/derp',[
  'miri','--test','libs/sql/tests/sql_options.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_options'
],{encoding:'utf8',timeout:60000})
assert.equal(run.status,0,run.stdout+run.stderr)
assert.match(run.stdout,/^PASS sql_options$/m)
assert.deepEqual(run.stdout.split(/\r?\n/).filter(s=>s && !s.startsWith('PASS ') && !s.includes(' passed,')),expected)
console.log('PASS sql_options',expected.length,'transformed and plain results')
