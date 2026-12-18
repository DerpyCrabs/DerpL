// Compile with the real Effect SQL Statement implementation. The SQLite
// adapter executes those statements. DerpL also executes the PostgreSQL
// variants when DERP_TEST_PG is set.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))

const inheritedRow = Object.assign(Object.create({ inherited: 1 }), { own: 2 })
const nestedRows = Statement.defaultTransforms(key => key.toUpperCase())
const flatRows = Statement.defaultTransforms(key => key.toUpperCase(), false)
assert.deepEqual(nestedRows.object(inheritedRow), { OWN: 2 })
assert.deepEqual(nestedRows.array([inheritedRow]), [{ OWN: 2 }])
assert.deepEqual(nestedRows.array([[inheritedRow]]), [[{ OWN: 2 }]])
assert.deepEqual(flatRows.array([inheritedRow]), [{ OWN: 2 }])

function statements(sql) {
  const name = sql('items"q')
  const rows = [
    { id: 1, label: "a'bc $1", score: null },
    { id: 2, label: 'b', score: 7 }
  ]
  const segments = [Statement.literal('SELECT '), name, Statement.parameter('bound'), sql.in([]),
    sql.insert(rows), sql.update(rows[0]), sql.updateValues(rows, 'vals'), Statement.custom('driver')(1, 2, 3)]
  for (const segment of segments) {
    assert.equal(segment[Statement.SegmentTypeId], Statement.SegmentTypeId)
    assert(!Statement.isFragment(segment))
  }
  const combined = Statement.fragment(segments)
  assert.equal(combined[Statement.FragmentTypeId], Statement.FragmentTypeId)
  assert(Statement.isFragment(combined))
  assert.deepEqual(combined.segments, segments)
  const third = { id: 3, label: 'c', score: 8 }
  const returning = sql`${sql('id')} + ${10} AS n`
  const changed = { id: 2, label: 'two', score: 12 }
  const filter = sql.and([
    sql.in('t.id', [1, 2, 3]),
    sql.or([sql`${sql('t.score')} >= ${10}`, sql`${sql('t.label')} = ${"a'bc $1"}`]),
    sql.and([])
  ])
  const projection = sql.csv('SELECT', ['t.id', 't.label', 't.score'].map(name => sql`${sql(name)}`))
  const pick = sql.join(' UNION ALL ', false, 'SELECT 0 AS n')
  const branch = sql.onDialectOrElse({ pg: () => sql.literal('::bigint'), orElse: () => sql.literal('') })
  return [
    sql`INSERT INTO ${name} ${sql.insert(rows).returning(returning)}`,
    sql`INSERT INTO ${name} ${sql.insert(third)}`,
    sql`UPDATE ${name} SET ${sql.update(changed, ['id'])} WHERE ${sql('id')} = ${changed.id} RETURNING ${sql('score')} AS n`,
    sql`${projection} FROM ${name} AS t WHERE ${filter} ORDER BY ${sql('t.id')}`,
    sql`SELECT count(*) AS n FROM ${name} WHERE ${sql.in('id', [])} OR id IN ${sql.in([])}`,
    sql`SELECT count(*) AS n FROM ${name} WHERE id NOT IN ${sql.in([])} AND ${sql.or([])}`,
    sql`${pick([sql`SELECT ${4}${branch} AS n`, sql`SELECT ${5}${branch} AS n`])}`,
    sql`${pick([])}${sql.csv(' ORDER BY', [])}`,
    sql`SELECT count(*) AS n FROM ${name} WHERE ${sql`${sql('id')} iN ${sql.in([1, 3])} AND id >= ${2}`} AND id nOt \nIn  ${sql.in([])} -- ignore NOT IN ${sql.in([])}`,
    sql`SELECT 1 AS n -- ignore IN ${sql.in([])}\nWHERE 3 IN ${sql.in([])}`,
    sql`BEGIN ${sql.in([])} SPIN ${sql.in([])} ${sql.in([])} {}`
  ]
}

function trace(queries, sqlite) {
  return queries.map(q => {
    const compiled = q.compile()
    assert.equal(q.compile(), compiled)
    const [sql, params] = compiled
    // DerpL's SQLite driver shares PostgreSQL's $N convention. None of
    // the trusted literals or identifiers in these queries contains '?'.
    let index = 0
    const text = sqlite ? sql.replaceAll('?', () => '$' + (++index)) : sql
    if (sqlite) assert.equal(index, params.length)
    return [text, ...params.map(x => x === null ? 'NULL' : String(x))].join('|')
  }).join('\n')
}

const { lite, values } = await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TEMP TABLE ${sql('items"q')}(id INTEGER PRIMARY KEY, label TEXT, score BIGINT)`
  const q = statements(sql)
  const compiled = trace(q, true)
  assert.deepEqual((yield* q[0]).map(r => r.n), [11, 12])
  yield* q[1]
  assert.deepEqual((yield* q[2]).map(r => r.n), [12])
  assert.deepEqual(yield* q[3].values, [[1, "a'bc $1", null], [2, 'two', 12]])
  assert.deepEqual((yield* q[3].withoutTransform).map(r => r.id), [1, 2])
  assert.deepEqual((yield* q[3].raw).map(r => r.id), [1, 2])
  assert.deepEqual((yield* sql.batch(q.slice(4, -1))).map(rows => rows.map(r => r.n)), [[0], [3], [4, 5], [0], [1], []])
  // Effect's built-in SQLite compiler has no onRecordUpdate implementation.
  // Compare the actual helper's metadata, then exercise the portable CTE on
  // both DerpL drivers. Returning a fragment must leave the original intact.
  const source = sql.updateValues([
    { id: 2, label: 'second', score: null },
    { id: 3, label: 'third', score: 20 }
  ], 'incoming')
  const output = sql`${sql('id')} AS n`
  const changed = source.returning(output)
  assert.equal(source.returningIdentifier, undefined)
  assert.equal(changed.returningIdentifier, output)
  assert.deepEqual(sql`${changed}`.compile(), ['', []])
  const values = [changed.alias, ...changed.value.flatMap(row =>
    Object.values(row).map(x => x === null ? 'NULL' : String(x))
  )].join('|')
  return { lite: compiled, values }
}))

const pgCompiler = Statement.makeCompiler({
  dialect: 'pg', placeholder: n => '$' + n, onIdentifier: Statement.defaultEscape('"'),
  onRecordUpdate: () => { throw Error('unexpected updateValues') },
  onCustom: () => { throw Error('unexpected custom segment') }
})
const pg = trace(statements(Statement.make(Effect.die('compile only'), pgCompiler, [])), false)
const mode = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'statement_composition'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_STATEMENT_LITE: lite, DERP_EFFECT_STATEMENT_PG: pg, DERP_EFFECT_STATEMENT_VALUES: values }
})
assert.match(output, /^PASS statement_composition$/m)
process.stdout.write(output)
