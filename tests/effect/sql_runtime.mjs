// Exercise the published statement constructor, compilation caches, SQLite
// dispatch and tracing in one batch against the corresponding Miri entry.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Stream, Tracer } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const expected = []
const record = ([sql, params]) => expected.push([sql,...params.map(x => x ?? 'NULL')].join('|'))
const double = Statement.defaultEscape('"')
const backtick = Statement.defaultEscape('`')
const ordinal = n => '$' + n
const offline = Effect.die('unexpected dispatch')
for (const dialect of ['sqlite','pg','mysql','mssql','clickhouse']) {
  const compiler = Statement.makeCompiler({
    dialect,
    placeholder(n) {
      if (dialect === 'pg') return ordinal(n)
      if (dialect === 'mssql') return '@p' + n
      if (dialect === 'clickhouse') return '{p' + n + ':Int64}'
      return '?'
    },
    onIdentifier: dialect === 'mssql' ? name => '[' + name.split('.').join('].[') + ']'
      : ['mysql','clickhouse'].includes(dialect) ? backtick : double
  })
  const sql = Statement.make(offline, compiler, [])
  const choice = sql.onDialect({ sqlite: () => 1, pg: () => 2, mysql: () => 3, mssql: () => 4, clickhouse: () => 5 })
  const fallback = sql.onDialectOrElse({ mssql: () => 0, orElse: () => 6 })
  const child = sql`${sql.in([choice])} AND n NOT IN ${sql.in([])}`
  const cond = sql.and([sql`n IN ${child}`,sql.or([sql`v = ${fallback}`,'1=0'])])
  const stmt = sql`${sql.csv('SELECT',[sql`${sql('x.y')}`,sql`${10}`])} WHERE ${cond}${sql.join(';',true,' /*{}*/')([])}`
  record(stmt.compile())
  assert.deepEqual(stmt.compile(true),stmt.compile())
}
const sql = Statement.make(offline,Statement.makeCompiler({
  dialect: 'sqlite',placeholder: ordinal,onIdentifier: double
}),[])
record(sql`INSERT INTO t ${sql.insert({ n: sql`${9} + 1` }).returning(sql`${sql('n')} + ${9}`)}`.compile())

const empty = Statement.fragment([])
record(sql`${sql.insert({ x: sql`${empty}${9} + 1`, y: sql`${sql.csv([])}${41}` })}`.compile())
const pg = Statement.make(offline,Statement.makeCompiler({ dialect: 'pg',placeholder: ordinal,onIdentifier: double }),[])
const suffix = pg`${pg.unsafe('x IN ')}${pg.in([])}`
record(suffix.compile())
record(pg`SELECT 1 -- ${suffix}`.compile())

// Compare source boundaries independently of rendered SQL. In particular,
// a pg empty array may consume text from multiple preceding literals.
function describe(stmt) {
  const values = stmt.segments.map(s => {
    assert.equal(s[Statement.SegmentTypeId], Statement.SegmentTypeId)
    assert.equal(Statement.isFragment(s),false)
    switch (s._tag) {
      case 'Literal': return 'L[' + s.value + ']'
      case 'Identifier': return 'I[' + s.value + ']'
      case 'Parameter': return 'P'
      case 'ArrayHelper': return 'A' + s.value.length
      case 'Custom': return 'C[' + s.kind + ']'
      case 'RecordInsertHelper': return 'R[' + (s.returningIdentifier ?? '') + ']'
      case 'RecordUpdateHelperSingle': return 'U[' + (s.returningIdentifier ?? '') + ']'
      case 'RecordUpdateHelper': return 'V[' + s.alias + ']'
      default: assert.fail(s._tag)
    }
  })
  assert(Statement.isFragment(stmt))
  assert.equal(stmt[Statement.FragmentTypeId],Statement.FragmentTypeId)
  expected.push('segments|' + values.join('|'))
  record(stmt.compile())
}
const ctor = Statement.make(offline,Statement.makeCompiler({
  dialect: 'sqlite',placeholder: ordinal,onIdentifier: double,
  onCustom: (s,bind,plain) => {
    const n = plain ? s.paramB : s.paramA
    return [bind(n),[n]]
  },
  onRecordUpdate: (markers,alias,columns,rows) => [alias + columns + ' AS (VALUES ' + markers + ')',rows.flat()]
}),[])
const plus = Statement.custom('offset')
const atomic = [
  Statement.literal('/*one*/'),Statement.identifier('a.b"c'),Statement.parameter(17),
  Statement.arrayHelper([3,null]),plus(5,9,null),ctor.insert({n:8}).returning('n'),
  ctor.update({n:17}).returning('n'),ctor.updateValues([{n:3},{n:4}],'src')
]
const combined = Statement.fragment(atomic)
assert(Statement.isFragment(combined))
describe(ctor`${combined}`)
const sub = (left,right) => Statement.fragment(combined.segments.slice(left,right))
describe(ctor`${sub(5,8)}${sub(5,6)}`)
const sum = ctor`SELECT ${sub(2,3)} + ${sub(4,5)} + ${sub(2,3)} AS n`
describe(sum)
record(sum.compile(true))
const checkDb = new DatabaseSync(':memory:')
try {
  const [text,params] = sum.compile()
  const row = checkDb.prepare(text).get(Object.fromEntries(params.map((v,i) => [ordinal(i+1),v])))
  expected.push('sum|' + row.n)
} finally { checkDb.close() }
const word = ctor.literal('x')
for (const part of [
  empty, ctor.literal(''), Statement.csv([]), ctor.csv('SELECT',[]),
  Statement.csv(['a',word]), ctor.csv('',[word]), ctor.csv('SELECT',[word,ctor`${2}`]),
  Statement.join('')([empty,word]), ctor.join(',',true,'none')([]),
  ctor.join(' + ')([word]), Statement.join(' + ')([word,word]),
  Statement.and([]), ctor.and([word]), ctor.and([word,'y',ctor.or(['z',word])]),
  Statement.or([]), ctor.or([word]), ctor.or([word,'y']),
  ctor.in('x',[]), ctor.in('x.y',[3,4]), ctor.unsafe('n = $1',[12])
]) describe(ctor`${part}`)
describe(ctor`{raw}${ctor.literal('a')}${ctor.literal('b')}${empty}${ctor.literal('')}`)
const rewrite = pg`a ${pg.literal('NO')}${pg.literal('T ')}${pg.literal('')}${pg.unsafe('I')}${pg.literal('N ')}${pg.in([])}`
describe(rewrite)
describe(pg`-- ${rewrite}`)
describe(pg`${Statement.fragment(rewrite.segments.slice(0,6))}`)
describe(pg`b IN ${Statement.fragment(rewrite.segments.slice(6))}`)
for (const prefix of ['x NOT\u00a0IN\ufeff','x IN\u0085','x In\v','x_IN ','-- x IN ','x IN ']) {
  describe(pg`${pg.literal(prefix)}${pg.in([])}`)
}
const cell = ctor`${ctor.insert({
  a: ctor`${empty}${sub(2,3)}`, b: ctor`${ctor.csv([])}${9}`,
  c: ctor`${ctor.join('',false)([empty,ctor`${9}`])}`, d: ctor`${sub(4,5)}`
})}`
describe(cell)

const db = new DatabaseSync(':memory:')
const read = arrays => (text,params,transform) => Effect.sync(() => {
  const stmt = db.prepare(text)
  stmt.setReturnArrays(arrays)
  const rows = stmt.all(Object.fromEntries(params.map((v,i) => [ordinal(i+1),v])))
  return transform ? transform(rows) : rows
})
const driver = {
  execute: read(false), executeUnprepared: read(false), executeRaw: read(false),
  executeValues: read(true), executeValuesUnprepared: read(true),
  executeStream: (...args) => Stream.fromIterableEffect(read(false)(...args))
}
const offset = Statement.custom('offset')
let renders = 0
const compiler = Statement.makeCompiler({
  dialect: 'sqlite',placeholder: ordinal,
  onIdentifier: (name,plain) => double(plain ? name : 'db_' + name),
  onCustom(segment,bind,plain) {
    renders++
    const value = plain ? segment.paramB : segment.paramA
    return [bind(value),[value]]
  }
})
const chunks = ['SELECT ',' + ',' + length(',') AS ',', 7 AS db_m WHERE ',' IS NULL AND 2 IN ','']
const query = n => Statement.statement(Effect.succeed(driver),compiler,chunks,
  [n,offset(5,9),"a'{}",sql('n'),null,sql.in([1,2])],[],
  Statement.defaultTransforms(key => key.replace(/^db_/,'')).array)
const q = query(11)
expected.push(q.segments.map(s => s._tag).join('|'))
record(q.compile())
record(q.compile(true))
assert.strictEqual(q.compile(),compiler.compile(q))
assert.strictEqual(q.compile(true),compiler.withoutTransform.compile(q))
assert.equal(renders,2)
record(query(13).compile(true))
const spans = []
try {
  await Effect.runPromise(Effect.gen(function* () {
    const base = yield* Effect.tracer
    const tracer = Tracer.make({ ...base,span(options) {
      const span = base.span(options)
      spans.push(span)
      return span
    } })
    yield* Effect.gen(function* () {
      const named = (yield* q)[0]
      const rawRows = []
      const result = [named.n,(yield* q.unprepared)[0].n,(yield* q.values)[0][0],(yield* q.valuesUnprepared)[0][0]]
      rawRows.push((yield* q.raw)[0],(yield* q.withoutTransform)[0])
      assert.equal(named.m,7)
      for (const row of rawRows) { assert.equal(row.db_m,7); result.push(row.n) }
      result.push((yield* Stream.runCollect(q.stream))[0].n)
      expected.push(result.join('|'))
    }).pipe(Effect.withTracer(tracer))
  }))
  assert.equal(renders,3)
  assert.equal(spans.length,7)
  for (const span of spans) expected.push(span.attributes.get('effect.sql.method'))
} finally {
  db.close()
}
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','libs/sql/tests/runtime.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','statement_runtime'
], { cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8' })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS statement_runtime$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS statement_runtime (' + expected.length + ' matching SQL, segment, bind, result and method traces)')
