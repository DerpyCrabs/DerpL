import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect } = await import(req.resolve('effect'))
const trace = await withSqlite(sql => Effect.gen(function* () {
  assert.deepEqual(yield* sql.batch([]), [])
  yield* sql`CREATE TEMP TABLE batch_users(id INTEGER PRIMARY KEY, label TEXT, score BIGINT)`
  const read = sql`SELECT score,label,id FROM batch_users ORDER BY id`
  const size = sql`SELECT count(*) AS n FROM batch_users`
  const [written, rows, [initial]] = yield* sql.batch([
    sql`INSERT INTO batch_users VALUES(1,${"O'Neil"},${null}),(2,${'Bob'},${7})`, read, size
  ])
  assert.deepEqual(written, [])
  const write = sql`INSERT INTO batch_users VALUES(3,'Eve',1)`
  const bad = [write, sql`INSERT INTO batch_users VALUES(3,'duplicate',1)`, sql`INSERT INTO batch_users VALUES(4,'unreachable',1)`]
  yield* Effect.flip(sql.batch(bad))
  assert.equal((yield* size)[0].n, 3)
  yield* sql`DELETE FROM batch_users WHERE id >= 3`
  yield* sql.withTransaction(Effect.gen(function* () {
    yield* Effect.flip(sql.withTransaction(sql.batch(bad)))
    assert.equal((yield* size)[0].n, 2)
    const [, people, [count]] = yield* sql.withTransaction(sql.batch([write,read,size]))
    assert.equal(people[2].label, 'Eve')
    assert.equal(count.n, 3)
  }))
  return [...rows.map(row => row.label + ':' + (row.score ?? -1)),initial.n,(yield* size)[0].n].join(',')
}))
assert.equal(trace, "O'Neil:-1,Bob:7,2,3")
const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','statement_batch'], {
  encoding: 'utf8', env: { ...process.env, DERP_EFFECT_BATCH: trace }
})
assert.match(output, /^PASS statement_batch$/m)
process.stdout.write(output)
