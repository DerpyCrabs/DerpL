import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))

const expected = []
for (const insert of [true,false]) {
  const slots = [() => 40, () => 41, () => 'tail']
  const cell = head => Statement.fragment([head, Statement.literal('tail'), Statement.custom('never')()])
  const array = cell(Statement.custom('array')(slots))
  const nested = cell(Statement.custom('nested')(Statement.fragment([
    Statement.literal('ignored'), Statement.custom('slot')(slots)
  ])))
  const output = Statement.custom('output')(slots[2])
  const calls = []
  const compiler = Statement.makeCompiler({
    dialect: 'sqlite',
    onIdentifier: (name,plain) => '"' + (plain ? '' : 'db_') + name + '"',
    placeholder(index,value) {
      if (typeof value === 'function') {
        assert.equal(index,insert ? 1 : 2)
        calls.push(value)
        return '?'
      }
      if (Statement.isFragment(value)) {
        assert.equal(value,index === 2 ? array : nested)
        assert.equal(value.segments[2].kind,'never')
        return '$' + index + '/*' + value.segments[1].value + '*/'
      }
      return '$' + index
    },
    onCustom(segment,marker,plain) {
      switch (segment.kind) {
        case 'array': {
          const values = plain ? segment.paramA.slice(0,2).reverse() : segment.paramA.slice(0,2)
          return ['(' + values.map(marker).join(',') + ')',values]
        }
        case 'nested': return compiler.compile(segment.paramA,plain)
        case 'slot': return ['', [segment.paramA[Number(!plain)],999]]
        case 'output': return [marker(null),[segment.paramA]]
        default: assert.fail(segment.kind)
      }
    },
    onInsert(columns,markers,[[a,b]],returning) {
      assert.equal(returning[1][0],slots[2])
      return ['(' + columns.join(',') + ') VALUES ' + markers + ' RETURNING ' + returning[0],[b,a,b]]
    }
  })
  const sql = Statement.make(Effect.die('compile only'),compiler,[])
  const row = { n: array, m: nested }
  const query = insert
    ? sql`WITH seed AS (SELECT ${'tail'}) INSERT INTO t ${sql.insert(row).returning(sql`${output}`)}`
    : sql`WITH seed AS (SELECT ${'tail'}) UPDATE t SET ${sql.update(row).returning(sql`${output}`)}`
  const capture = ([text,binds]) => expected.push('composed ' + [text,...binds].join('|'))
  const plans = [false,true].map(plain => query.compile(plain))
  for (const [i,plan] of plans.entries()) {
    assert.equal(query.compile(Boolean(i)),plan)
    const [text,values] = plan
    const a = slots[i], b = slots[1-i]
    assert.deepEqual(values,insert ? ['tail',b,a,b] : ['tail',a,b,slots[2]])
    const frozen = [text,values.map(v => typeof v === 'function' ? v() : v)]
    capture(frozen)
    plans[i] = frozen
  }
  assert.deepEqual(calls,[slots[0],slots[1],slots[1],slots[0]])
  capture(sql.unsafe(...plans[0]).compile(true))
}
const output = execFileSync(process.env.DERP || 'bin/derp',
  ['miri','--test','libs/sql','--filter','sql_host_composition'],{encoding:'utf8'})
assert.match(output,/^PASS sql_host_composition$/m)
assert.deepEqual(output.split(/\r?\n/).filter(s=>s.startsWith('composed ')),expected)
console.log('PASS sql_host_composition',expected)
