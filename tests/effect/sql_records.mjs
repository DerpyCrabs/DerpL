import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))

function records(dialect) {
  const quote = Statement.defaultEscape('"')
  const delta = Statement.custom('delta')
  const tag = Statement.custom('tag')
  const options = {
    dialect,
    placeholder: index => '$' + index,
    onIdentifier: (name, plain) => quote(plain ? name : 'db_' + name),
    onCustom(segment, bind, plain) {
      if (Statement.isCustom('tag')(segment)) return [bind(segment.paramA), [segment.paramA]]
      assert.ok(Statement.isCustom('delta')(segment))
      const args = [plain ? segment.paramB : segment.paramA, segment.paramC]
      return [args.map(value => 'CAST(' + bind(value) + ' AS BIGINT)').join(' + '), args]
    },
    onInsert(columns, placeholders, values, returning) {
      const sql = '(' + columns.join(',') + ') VALUES ' + placeholders
      return [sql + ' /*rows*/ RETURNING ' + returning[0], [...values.flat(), ...returning[1]]]
    },
    onRecordUpdateSingle(columns, values, returning) {
      assert.deepEqual(columns, ['"db_n"'])
      return [columns[0] + ' = $1 WHERE db_id = 2 RETURNING ' + returning[0], values]
    },
    onRecordUpdate(placeholders, alias, columns, values, returning) {
      const flat = values.flat()
      let i = 0
      const body = dialect === 'pg' ? placeholders.replaceAll(/\$\d+/g, marker =>
        marker + (flat[i++] === null ? '' : '::bigint')) : placeholders
      return [alias + columns + ' AS (VALUES ' + body + ')' +
        ' UPDATE totals SET db_n = src.db_n FROM src WHERE totals.db_id = src.db_id RETURNING ' +
        returning[0], [...flat, ...returning[1]]]
    }
  }
  const sql = Statement.make(Effect.die('compile only'), Statement.makeCompiler(options), [])
  const rows = [
    { id: 1, n: sql`${delta(5, 6, 9)}`, label: sql`${tag("a'$9")}` },
    { extra: sql`${Statement.custom('unused')()}`, n: 8, id: 2 },
    { id: 3 }
  ]
  const output = sql`${sql('id')} + ${delta(10, 20, 1)} AS n`
  const base = Statement.recordInsertHelper(rows)
  const insert = base.returning(output)
  assert.equal(base.returningIdentifier, undefined)
  assert.equal(insert.returningIdentifier, output)
  assert.equal(insert.value, rows)
  const child = sql`INSERT INTO totals ${insert}`
  assert.deepEqual(child.compile()[1], [1, 5, "a'$9", 2, 8, null, 3, null, null, 10, 1])
  const parent = sql`WITH seed AS (SELECT CAST(${40} AS BIGINT)) ${child}`
  const patch = sql.update({ id: 2, n: 17 }, ['id'])
  const updated = patch.returning(sql('n'))
  assert.deepEqual(updated.omit, ['id'])
  assert.deepEqual(updated.value, { id: 2, n: 17 })
  assert.equal(patch.returningIdentifier, undefined)
  const update = sql`UPDATE totals SET ${updated}`
  const incoming = [{ id: 1, n: 21 }, { id: 2 }, { n: 23, extra: 99, id: 3 }]
  const src = sql.updateValues(incoming, 'src')
  const bulk = src.returning(sql`COALESCE(totals.db_n, CAST(${7} AS BIGINT)) AS n`)
  assert.equal(src.returningIdentifier, undefined)
  assert.equal(bulk.value, incoming)
  assert.equal(bulk.alias, 'src')
  const add = sql`INSERT INTO totals ${sql.insert({ id: 4, n: 31 }).returning('db_id AS n')}`
  const stock = Statement.make(Effect.die('compile only'), Statement.makeCompiler({
    ...options, onRecordUpdateSingle: undefined
  }), [])
  const single = Statement.recordUpdateHelperSingle({ id: 1, n: 32 }, ['id'])
  const reset = stock`UPDATE totals SET ${single.returning(stock`${stock('n')} + ${3} AS n`)}`
  return [parent.compile(), parent.compile(true), update.compile(), sql`WITH ${bulk}`.compile(), add.compile(), reset.compile()]
}
const lite = records('sqlite')
const pg = records('pg')
const sums = await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TABLE totals(db_id INTEGER, db_n INTEGER, db_label TEXT, id INTEGER, n INTEGER, label TEXT)`
  const results = []
  for (const [text, binds] of lite) {
    const rows = yield* sql.unsafe(text.replaceAll(/\$\d+/g, '?'), binds)
    results.push(rows.reduce((total, row) => total + (row.n ?? row.db_n), 0))
    if (results.length === 2) {
      assert.deepEqual(yield* sql`SELECT db_id,db_n,db_label FROM totals WHERE db_id IS NOT NULL ORDER BY db_id`.values,
        [[1, 5, "a'$9"], [2, 8, null], [3, null, null]])
    }
  }
  return results
}))
assert.deepEqual(sums, [39, 69, 17, 51, 4, 245])
const trace = plans => plans.map(([sql, binds], i) => [sql, ...binds.map(v => v ?? 'NULL'), sums[i]].join('|')).join('\n')
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', 'libs/sql/tests/statements.derp', '-I', 'libs/sql', '-I', 'libs/postgres',
  '-I', 'libs/sqlite', '-lpq', '-lsqlite3', '--filter', 'statement_records_returning'
], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_RETURNING_LITE: trace(lite), DERP_RETURNING_PG: trace(pg) }
})
assert.match(output, /^PASS statement_records_returning$/m)
process.stdout.write(output)
