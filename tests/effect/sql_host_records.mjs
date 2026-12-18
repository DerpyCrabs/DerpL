import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const slots = [() => 40, () => 41]
const db = new DatabaseSync(':memory:')
const expected = []
try {
  db.exec('CREATE TABLE t(n INTEGER,db_n INTEGER)')
  for (const mode of ['insert','update','bulk']) {
    let renders = 0
    const head = Statement.custom('opaque')(mode === 'update' ? 1 : 0,slots,null)
    const never = Statement.custom('never')(null,null,null)
    const value = Statement.fragment([ head,Statement.literal('tail'),never])
    const compiler = Statement.makeCompiler({
      dialect:'sqlite',
      placeholder(index,cell) {
        if (typeof cell === 'number') { assert.equal(index,cell); return '?' }
        assert.equal(cell,value)
        assert.equal(cell.segments[2].kind,'never')
        return '$'+index+'/*'+cell.segments[1].value+'*/'
      },
      onCustom(segment,marker,plain) {
        assert.equal(segment.kind,'opaque')
        renders++
        return [marker(segment.paramA),[segment.paramB[Number(plain)],999]]
      },
      onIdentifier(name,plain) { return '"'+(plain ? '' : 'db_')+name+'"' },
      onInsert(columns,markers,rows,returning) {
        return ['('+columns.join(',')+') VALUES '+markers+' RETURNING '+returning[0],rows.flat()]
      },
      onRecordUpdate(markers,alias,columns,rows) {
        return [alias+columns+' AS (VALUES '+markers+')',rows.flat()]
      }
    })
    const sql = Statement.make(Effect.die('compile only'),compiler,[])
    const query = mode === 'insert' ? sql`INSERT INTO t ${sql.insert({n:value}).returning(sql`${sql('n')}`)}`
      : mode === 'update' ? sql`UPDATE t SET ${sql.update({n:value}).returning(sql`${sql('n')}`)}`
      : sql`WITH ${sql.updateValues([{n:value}],'src')} SELECT ${sql('n')} FROM src`
    for (let i=0;i<4;i++) {
      const [text,binds] = query.compile(i%2 === 1)
      assert.equal(renders,Math.min(2,i+1))
      assert.equal(binds.length,1)
      assert.equal(binds[0],slots[i%2])
      if (i<2) {
        const row = db.prepare(text).get({$1:binds[0]()})
        expected.push('host '+text+'|'+Object.values(row)[0])
      }
    }
  }
} finally { db.close() }
const child = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql','--filter','sql_host_records'],{encoding:'utf8'})
assert.equal(child.status,0,child.stdout+child.stderr)
assert.match(child.stdout,/^PASS sql_host_records$/m)
assert.deepEqual(child.stdout.split(/\r?\n/).filter(s=>s.startsWith('host ')),expected)
console.log('PASS',expected)
