import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))

// DerpL uses the two drivers' common $N placeholder form. Supply the
// portable CTE rendering explicitly. The default SQLite compiler omits it.
function plans(dialect) {
  const quote = Statement.defaultEscape('"')
  const compiler = Statement.makeCompiler({
    dialect, placeholder: index => '$' + index,
    onIdentifier: (name, plain) => quote(plain ? name : 'db_' + name),
    onRecordUpdate(placeholders, alias, columns, values) {
      assert.equal(alias,'"src"')
      const flat = values.flat()
      let i = 0
      const body = dialect === 'pg' ? placeholders.replaceAll(/\$\d+/g, marker =>
        marker + (typeof flat[i++] === 'string' ? '::text' : '::bigint')) : placeholders
      return [alias + columns + ' AS (VALUES ' + body + ')', flat]
    },
    onCustom(segment, bind, plain) {
      if (segment.kind === 'empty') return ['7', []]
      if (segment.kind === 'pair') {
        const args = [segment.paramA, segment.paramB]
        if (plain) args.reverse()
        return ['COALESCE(' + args.map(bind).join(',') + ')', args]
      }
      const arg = segment.paramA
      return ['ABS(' + bind(arg) + ')',[arg]]
    }
  })
  const sql = Statement.make(Effect.die('compile only'),compiler,[])
  const custom = x => Statement.fragment([Statement.custom('price')(x,null,null)])
  const primitive = x => Statement.fragment([Statement.parameter(x)])
  const row = { id: 1, n: custom(-7), label: primitive("paid' $3") }
  const insert = sql.insert([row,{ id:2, n:8, label:null }]).returning(sql`${sql('n')} + ${100} AS n`)
  const patch = sql.update({ n:13, label:custom('paid') })
  const bulk = sql.updateValues([{ id:1, n:20 },{ id:2, n:custom(-30) }],'src')
  const queries = [
    sql`INSERT INTO prices ${insert}`,
    sql`UPDATE prices SET ${patch} WHERE ${sql('id')} = ${1} RETURNING ${sql('n')}`,
    sql`WITH ${bulk} UPDATE prices SET db_n = src.db_n FROM src WHERE prices.db_id = src.db_id RETURNING prices.db_n AS n`
  ]
  assert.equal(row.n.segments[0]._tag,'Custom')
  assert.equal(sql.in([1,2])._tag,'ArrayHelper')
  assert(Statement.isFragment(row.label))
  assert(!Statement.isFragment(Statement.parameter(7)))
  assert.deepEqual(queries.map(q => q.segments.map(s => s._tag)),[
    ['Literal','RecordInsertHelper'],
    ['Literal','RecordUpdateHelperSingle','Literal','Identifier','Literal','Parameter','Literal','Identifier'],
    ['Literal','RecordUpdateHelper','Literal']
  ])
  // The head segment alone supplies a cell. In RETURNING the same custom
  // renderer emits both binds and preserves the enclosing marker sequence.
  const pair = (a,b) => sql`${Statement.custom('pair')(a,b,null)}`
  const label = pair("owner'$9",'raw')
  const field = sql`${17} + ${99}`
  const output = sql`${sql('id')} + CAST(${pair(10,20)} AS BIGINT) AS n`
  assert.deepEqual(label.compile()[1],["owner'$9",'raw'])
  assert.deepEqual(output.compile()[1],[10,20])
  const rows = [
    { id:3, n:field, label },
    { id:4, n:sql`ABS(${91})`, label:sql`${sql('id')}` },
    { id:5, n:sql`${Statement.custom('empty')(null,null,null)}`, label:sql`${'kept'} || ${'ignored'}` }
  ]
  const child = sql`INSERT INTO prices ${sql.insert(rows).returning(output)}`
  assert.deepEqual(child.compile()[1],[3,17,"owner'$9",4,null,null,5,null,'kept',10,20])
  const parent = sql`WITH seed AS (SELECT CAST(${6} AS BIGINT)) ${child}`
  const update = sql`UPDATE prices SET ${sql.update({ n:pair(31,32), label:sql`upper(${'ignored'})` })} WHERE ${sql('id')} = ${3} RETURNING ${output}`
  const values = sql`WITH ${sql.updateValues([{ n:pair(23,'alt') }],'src')} SELECT ${sql('n')} AS n FROM src`
  return [...queries.map(q => q.compile()), parent.compile(), parent.compile(true), update.compile(),
    values.compile(), values.compile(true)]
}
const lite = plans('sqlite')
const pg = plans('pg')
await withSqlite(sql => Effect.gen(function* () {
  yield* sql`CREATE TABLE prices(db_id INTEGER PRIMARY KEY, db_n INTEGER, db_label TEXT)`
  // The reference adapter binds positional values. No literal here uses $N.
  const run = ([text,args]) => sql.unsafe(text.replaceAll(/\$\d+/g,'?'),args)
  assert.deepEqual((yield* run(lite[0])).map(r => r.n), [93,108])
  assert.deepEqual((yield* run(lite[1])).map(r => r.db_n),[13])
  assert.deepEqual((yield* run(lite[2])).map(r => r.n).sort((a,b) => a - b),[-30,20])
  assert.deepEqual((yield* run(lite[3])).map(r => r.n),[13,14,15])
  assert.deepEqual(yield* sql`SELECT * FROM prices WHERE db_id >= 3 ORDER BY db_id`.values,
    [[3,17,"owner'$9"],[4,null,null],[5,null,'kept']])
  assert.deepEqual((yield* run(lite[5])).map(r => r.n),[13])
  assert.equal((yield* sql`SELECT db_n FROM prices WHERE db_id = 3 AND db_label IS NULL`)[0].db_n,31)
  assert.equal((yield* run(lite[6]))[0].n,23)
  assert.equal((yield* run(lite[7]))[0].n,'alt')
}))
const trace = plans => plans.map(([sql,args]) => [sql,...args.map(v => v ?? 'NULL')].join('|')).join('\n')
const mode = process.argv.includes('--miri')
  ? ['miri','--test','libs/sql/tests/statements.derp','-I','libs/sql','-I','libs/postgres','-I','libs/sqlite','-lpq','-lsqlite3']
  : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp',[...mode,'--filter','statement_fields'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8',
  env:{...process.env,DERP_RECORD_LITE:trace(lite),DERP_RECORD_PG:trace(pg)}
})
assert.match(output,/^PASS statement_fields$/m)
process.stdout.write(output)
