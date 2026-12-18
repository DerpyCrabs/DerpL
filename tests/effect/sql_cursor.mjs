// The SQLite driver exposes native value arrays, including duplicate labels.
// Effect selects the driver operation and closes a reserved stream on take.
import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Stream } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const db = new DatabaseSync(':memory:')
const operations = []
const prepared = new Map()
const run = (cached, values) => (sql, params, transform) => Effect.sync(() => {
  operations.push([cached, values])
  const statement = (cached && prepared.get(sql)) || db.prepare(sql)
  if (cached) prepared.set(sql, statement)
  statement.setReturnArrays(values)
  const rows = statement.all(...params)
  return transform ? transform(rows) : rows
})
let leases = 0
let consumed = 0
const driver = {
  execute: run(true, false),
  executeUnprepared: run(false, false),
  executeValues: run(true, true),
  executeValuesUnprepared: run(false, true),
  executeStream: (sql, params, transform) => Stream.fromIterable({
    *[Symbol.iterator]() {
      for (const row of db.prepare(sql).iterate(...params)) {
        assert.equal(leases, 1)
        consumed++
        yield transform ? transform([row])[0] : row
      }
    }
  }, { chunkSize: 1 })
}
const scenario = Effect.gen(function* () {
  const sql = yield* SqlClient.make({
    driver: 'node:sqlite',
    acquirer: Effect.acquireRelease(Effect.sync(() => { leases++; return driver }), () => Effect.sync(() => { leases-- })),
    borrower: use => use(driver),
    compiler: Statement.makeCompilerSqlite(), spanAttributes: []
  })
  const named = sql`SELECT label,score,id FROM feed WHERE id>=${2} ORDER BY id`
  const positional = sql`SELECT label AS z,id AS z,score FROM feed WHERE id>=${2} ORDER BY id`
  const ids = rows => rows.map(row => row.id).join('')
  const values = rows => rows.map(row => row.map(v => v ?? 'NULL').join(',')).join('|')
  const result = [ids(yield* named.unprepared), values(yield* positional.valuesUnprepared), values(yield* positional.values)]
  assert.deepEqual(operations, [[false, false], [false, true], [true, true]])
  result.push(ids(yield* named.stream.pipe(Stream.take(3), Stream.runCollect)))
  assert.equal(leases, 0)
  assert.equal(consumed, 3)
  result.push(ids(yield* named.stream.pipe(Stream.runCollect)))
  assert.equal(leases, 0)
  assert.equal(consumed, 7)
  const mapped = yield* SqlClient.make({
    driver: 'node:sqlite',
    acquirer: sql.reserve, borrower: use => use(driver),
    compiler: Statement.makeCompilerSqlite(label => label.replace(/([^.]+)$/, 'db_$1')),
    transformRows: Statement.defaultTransforms(label => label.replace(/^db_/, '')).array,
    spanAttributes: []
  })
  yield* mapped`CREATE TEMP TABLE db_events(db_n BIGINT)`
  const written = yield* mapped`INSERT INTO ${mapped('events')} ${mapped.insert([{ n: 7 }, { n: 8 }]).returning(mapped`${mapped('n')}`)}`.unprepared
  assert.deepEqual(written.map(row => row.n), [7, 8])
  const select = mapped`SELECT ${mapped('t.n')} FROM ${mapped('events')} AS t ORDER BY ${mapped('t.n')}`
  result.push(select.compile()[0])
  result.push((yield* Stream.runCollect(select.stream)).map(row => row.n).join(''))
  const last = mapped`SELECT max(db_n) AS db_n FROM db_events`
  assert.equal((yield* last)[0].n, 8)
  result.push((yield* last.withoutTransform)[0].db_n)
  result.push(mapped`${mapped('t.n')}`.compile(true)[0])
  return result.join('|')
})
let trace
try {
  db.exec("CREATE TEMP TABLE feed(id BIGINT PRIMARY KEY, label TEXT, score BIGINT); INSERT INTO feed VALUES(1,'one',NULL),(2,'two',3),(3,'three',5),(4,'four',NULL),(5,'five',0)")
  trace = await Effect.runPromise(scenario.pipe(Effect.provide(Reactivity.layer), Effect.scoped, Effect.timeout(5000)))
} finally {
  db.close()
}
const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('libs/sql', '--filter', 'statement_cursor'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_CURSOR: trace }
})
assert.match(output, /^PASS statement_cursor$/m)
process.stdout.write(output)
