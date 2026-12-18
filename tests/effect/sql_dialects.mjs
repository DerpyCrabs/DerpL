import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))

// Only SQLite ships in Statement.ts. Configure the other four through the
// actual makeCompiler callbacks, without acquiring any database connections.
const trace = []
const record = ([sql, params]) => trace.push([sql, ...params.map(x => x ?? 'NULL')].join('|'))
const rename = key => key.replace(/[^.]+$/, name => 'db_' + name)
const make = compiler => Statement.make(Effect.die('compile only'), compiler, [])
const alternative = Statement.custom('alternative')
function options(dialect) {
  const escape = dialect === 'mssql'
    ? name => name.split('.').map(part => '[' + part.replaceAll(']', ']]') + ']').join('.')
    : Statement.defaultEscape(['mysql', 'clickhouse'].includes(dialect) ? '`' : '"')
  return {
    dialect,
    placeholder(index, value) {
      if (dialect === 'pg') return '$' + index
      if (dialect === 'mssql') return '@p' + index
      if (dialect === 'clickhouse') {
        const type = value == null ? 'Nullable(String)' : { number: 'Int64', string: 'String', boolean: 'Bool' }[typeof value]
        return '{p' + index + ':' + type + '}'
      }
      return '?'
    },
    onIdentifier: (name, plain) => escape(plain ? name : rename(name)),
    onCustom(segment, bind, plain) {
      assert(Statement.isCustom('alternative')(segment))
      const value = plain ? segment.paramB : segment.paramA
      return [bind(value), [value]]
    },
    onInsert(columns, placeholders, values, returning) {
      return ['(' + columns.join(',') + ') VALUES ' + placeholders + ' RETURNING ' + returning[0],
        [...values.flat(), ...returning[1]]]
    },
    onRecordUpdate(placeholders, alias, columns, values, returning) {
      const binds = values.flat()
      let i = 0
      if (dialect === 'pg') placeholders = placeholders.replaceAll(/\$\d+/g, m => m + (binds[i++] == null ? '' : '::bigint'))
      return ['(values ' + placeholders + ') AS ' + alias + columns + ' RETURNING ' + returning[0],
        [...binds, ...returning[1]]]
    }
  }
}

function plans(dialect) {
  const config = options(dialect)
  const sql = make(Statement.makeCompiler(config))
  const stock = make(dialect === 'sqlite' ? Statement.makeCompilerSqlite(rename)
    : Statement.makeCompiler({ ...config, onInsert: undefined }))
  const choice = stock.onDialect({
    sqlite: () => 'lite', pg: () => 'pg', mysql: () => 'mysql', mssql: () => 'mssql', clickhouse: () => 'ch'
  })
  const fallback = stock.onDialectOrElse({ pg: () => '', mssql: () => ' TOP 2', orElse: () => ' DISTINCT' })
  const select = n => stock`/*${stock.literal(choice)}*/ SELECT${stock.literal(fallback)} ${n},${stock('x.y`]"')} FROM ${stock('s.items')} WHERE n IN ${stock.in([3,4])} AND a NOT IN ${stock.in([])}`
  record(select(8).compile())
  record(select(11).compile(true))
  const change = n => sql.update({ id: 1, n }, ['id'])
  record(sql`UPDATE t SET ${change(22).returning('*')}`.compile())
  const output = sql`${sql('inserted.n')} + ${alternative(12,13)}`
  const patch = n => sql`UPDATE t SET ${change(n).returning(output)} WHERE id = ${1}`
  record(patch(23).compile())
  record(patch(24).compile(true))
  record(stock`INSERT INTO t ${stock.insert({ id: 1, n: 26 }).returning(stock('id'))}`.compile())
  record(stock`SELECT ${"a'bc"}, ${true}, ${null}`.compile())
  for (const values of [false, true]) {
    const build = n => {
      const selected = sql.onDialectOrElse({ mysql: () => 19, orElse: () => n })
      const rows = [{ id: 2, 'n,x': selected }, { id: 3 }]
      const helper = values ? sql.updateValues(rows, 'src.a`]"') : sql.insert(rows)
      const child = sql`${helper.returning(sql`${sql('n,x')} + ${7}`)}`
      return sql`WITH seed AS (SELECT ${1}) ${child}`
    }
    record(build(9).compile())
    record(build(10).compile(true))
  }
}

for (const dialect of ['sqlite','pg','mysql','mssql','clickhouse']) plans(dialect)
record([Statement.defaultEscape('"')('one.a"b'), []])
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', 'libs/sql/tests/dialects.derp', '-I', 'libs/sql', '-I', 'libs/postgres',
  '-I', 'libs/sqlite', '-lpq', '-lsqlite3', '--filter', 'statement_dialects'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
if (run.error) throw run.error
assert.equal(run.status, 0, run.stdout + run.stderr)
assert.match(run.stdout, /^PASS statement_dialects$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output, trace)
console.log('PASS statement_dialects (' + trace.length + ' matching SQL and bind traces)')
