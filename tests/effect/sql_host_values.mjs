import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const fragment = name => Statement.fragment([Statement.literal(name)])
const numbers = new Map([[fragment('twenty-one'),21],[fragment('three'),3],[fragment('four'),4]])
const [operand, ...members] = numbers.keys()
const args = Statement.custom('scaled')({apply:n=>n*2},operand,7)
const array = Statement.arrayHelper(members)
assert.equal(array.value,members)
const compiler = Statement.makeCompiler({
  dialect:'sqlite',
  placeholder(index,value) {
    assert(numbers.has(value))
    return '$'+index+'/*'+numbers.get(value)+'*/'
  },
  onIdentifier: name=>name,
  onCustom(value,marker,plain) {
    assert.equal(value.paramB,operand)
    return [marker(value.paramB),[value.paramA.apply(numbers.get(value.paramB)) + (plain ? value.paramC : 0)]]
  }
})
const sql = Statement.make(Effect.die('compile only'),compiler,[])
const stmt = sql`SELECT ${args} AS n WHERE 3 IN ${array} AND 9 NOT IN ${sql.in([])}`
const expected = []
const db = new DatabaseSync(':memory:')
try {
  for(const plain of [false,true]) {
    const [text,values] = stmt.compile(plain)
    assert.equal(values[1],members[0])
    assert.equal(values[2],members[1])
    const binds = values.map(value=>numbers.get(value) ?? value)
    const row = db.prepare(text).get(Object.fromEntries(binds.map((v,i)=>['$'+(i+1),v])))
    expected.push([text,...binds,row.n].join('|'))
  }
} finally { db.close() }
const child = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/sql','--filter','sql_host_values'],{encoding:'utf8'})
assert.equal(child.status,0,child.stdout+child.stderr)
assert.match(child.stdout,/^PASS sql_host_values$/m)
assert.deepEqual(child.stdout.split(/\r?\n/).filter(s=>s.startsWith('SELECT ')),expected)
console.log('PASS',expected)
