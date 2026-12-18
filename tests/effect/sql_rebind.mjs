import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const make = compiler => Statement.make(Effect.die('compile only'),compiler,[])
const trace = []
const record = ([text,params]) => trace.push([text,...params].join('|'))
const rename = key => key.replace(/[^.]+$/,name => 'db_' + name)
const stock = make(Statement.makeCompilerSqlite(rename))
const quote = Statement.defaultEscape('"')
const replace = (label,name,first,ret) => [label+' '+name+' ?,?,?,?',[...ret[1],first,'fixed',first]]
const sql = make(Statement.makeCompiler({
  dialect:'sqlite',
  placeholder: () => '?',
  onIdentifier: (name,plain) => quote(plain ? name : rename(name)),
  onInsert: (cols,markers,rows,ret) => replace('put',cols[0],rows[0][0],ret),
  onRecordUpdateSingle: (cols,row,ret) => replace('single',cols[0],row[0],ret),
  onRecordUpdate: (markers,alias,cols,rows,ret) => replace('many',cols.slice(1).split(',')[0],rows[0][0],ret)
}))
for (const build of [v => sql.insert(v),v => sql.update(v),v => sql.updateValues([v],'tag')]) {
  const part = n => build({id:n,n:'original'}).returning(sql`${71}`)
  const outer = n => sql`${1}:${part(n)}:${52}`
  record(sql`${part(8)}`.compile())
  record(sql`${part(9)}`.compile(true))
  record(outer(10).compile())
  record(stock`${outer(11)}`.compile())
  record(sql`${stock`${outer(12)}`}`.compile())
}
const skip = Statement.custom('skip')
record(stock`a${skip(55)}b${stock('x.z')}`.compile())
for (const dialect of ['pg', 'mssql']) {
  const options = {
    dialect,
    placeholder: i => (dialect === 'pg' ? '$' : '@p') + i,
    onIdentifier: (name, plain) => {
      const col = plain ? name : rename(name)
      return dialect === 'pg' ? quote(col) : '[' + col + ']'
    },
    onCustom: ({paramA: a, paramB: b}, marker) => [marker(a) + '+' + marker(b), [b, a]]
  }
  const ordinary = make(Statement.makeCompiler(options))
  const change = make(Statement.makeCompiler({
    ...options,
    onRecordUpdateSingle: (cols, values, ret) =>
      ['set(' + cols.join(',') + ')' + (ret ? ':' + ret[0] : ''), [...values, ...(ret?.[1] ?? [])].reverse()]
  }))
  const pair = change`${Statement.custom('pair')(5,9,null)}`
  const trailer = change`${change('id')}+${pair}`
  const outer = row => change`${1}/${row}/${11}`
  const omitted = n => outer(change.update({id:1,n}, ['id']).returning(trailer))
  record(omitted(17).compile())
  record(omitted(18).compile(true))
  record(outer(change.update({id:21,n:22}).returning(trailer)).compile())
  for (const ret of [trailer, '*']) {
    const item = n => outer(change.update({id:pair,n}).returning(ret))
    record(item(25).compile())
    record(ordinary`${item(26)}`.compile())
    record(change`${ordinary`${item(27)}`}`.compile())
  }
}
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', 'libs/sql/tests/dialects.derp', '-I', 'libs/sql', '-I', 'libs/postgres',
  '-I', 'libs/sqlite', '-lpq', '-lsqlite3', '--filter', 'statement_rebind'
], { cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8' })
if (run.error) throw run.error
assert.equal(run.status, 0, run.stdout + run.stderr)
assert.match(run.stdout, /^PASS statement_rebind$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output, trace)
console.log('PASS statement_rebind (' + trace.length + ' matching SQL and bind traces)')
