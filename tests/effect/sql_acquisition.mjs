// Exercise SqlClient's borrower and both scoped acquirers with one SQLite
// connection. Compare actual releases and rows, including failures.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Effect, Stream } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const expected = []
const db = new DatabaseSync(':memory:')
const read = arrays => (text,params,transform) => Effect.try({
  try() {
    const stmt = db.prepare(text)
    stmt.setReturnArrays(arrays)
    const rows = stmt.all(Object.fromEntries(params.map((v,i) => ['$' + (i+1),v])))
    return transform ? transform(rows) : rows
  },
  catch: error => error
})
const connection = {
  execute: read(false), executeUnprepared: read(false), executeRaw: read(false),
  executeValues: read(true), executeValuesUnprepared: read(true),
  executeStream: (...args) => Stream.fromIterableEffect(read(false)(...args))
}
const release = () => Effect.sync(() => { expected.push('release') })
const scope = label => Effect.acquireRelease(Effect.sync(() => {
  expected.push(label)
  return connection
}),release)
let reject = true
const borrower = run => Effect.suspend(() => {
  if (reject) {
    reject = false
    expected.push('reject')
    return Effect.fail('unavailable')
  }
  expected.push('borrow')
  return Effect.ensuring(run(connection),release())
})
const escape = Statement.defaultEscape('"')
const compiler = Statement.makeCompiler({
  dialect: 'sqlite',placeholder: n => '$' + n,
  onIdentifier: (name,plain) => escape(plain ? name : 'db_' + name),
  onCustom(segment,bind,plain) {
    if (Statement.isCustom('compound')(segment)) {
      assert.deepEqual(segment.paramA,{signed:true,factor:{multiplier:17,shift:null}})
      assert.equal(segment.paramC,'Subtract')
      const value = segment.paramA.factor.multiplier - segment.paramB.multiplier + (plain ? segment.paramB.shift : 0)
      return [bind(value),[value]]
    }
    assert(Statement.isCustom('adjust')(segment))
    assert.equal(segment.paramA,'units')
    const value = segment.paramB + (plain && segment.paramC ? 1 : 0)
    return [bind(value),[value]]
  }
})
function cell(x) {
  if (x === null) return 'NULL'
  if (x instanceof Uint8Array) return 'b' + Buffer.from(x).toString('hex')
  return typeof x === 'string' ? 's' + x : String(x)
}
function dump(rows) {
  for (const row of rows) expected.push(Array.isArray(row) ? row.map(cell).join('|')
    : Object.entries(row).map(([k,v]) => k + '=' + cell(v)).join('|'))
}
const main = Effect.gen(function* () {
  const sql = yield* SqlClient.make({
    driver: 'sqlite3', acquirer: scope('stream'), transactionAcquirer: scope('lease'), borrower,
    compiler, spanAttributes: [], transformRows: Statement.defaultTransforms(key => key.replace(/^db_/,'')).array,
    releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id
  })
  expected.push(sql.driver)
  assert.deepEqual(yield* sql.batch([]),[])
  const create = sql`CREATE TABLE t(n INTEGER)`
  assert.equal(yield* Effect.flip(create),'unavailable')
  yield* create
  yield* Effect.scoped(Effect.flatMap(sql.reserve,c => c.execute('INSERT INTO t VALUES(40)',[])))
  const query = sql`SELECT n FROM t UNION ALL SELECT 99`
  const first = Stream.runCollect(Stream.take(query.stream,1))
  yield* sql.withTransaction(Effect.gen(function* () {
    const outer = yield* sql.transactionService
    yield* sql`UPDATE t SET n=n+1`
    yield* Effect.flip(sql.withTransaction(Effect.andThen(sql`UPDATE t SET n=100`,Effect.fail('rollback'))))
    assert.equal(yield* sql.transactionService,outer)
    assert.equal((yield* first)[0].n,41)
  }))
  yield* Effect.flip(sql.withTransaction(Effect.andThen(sql`UPDATE t SET n=0`,Effect.fail('rollback'))))
  assert.equal((yield* first)[0].n,41)
  yield* Effect.flip(Stream.runForEach(query.stream,() => Effect.fail('stop')))
  const [a,b] = yield* sql.batch([sql`SELECT n FROM t`,sql`SELECT n+1 AS n FROM t`])
  assert.equal(a[0].n + b[0].n,83)
  const offset = sql`${Statement.custom('adjust')('units',1,true)}`
  const compound = sql`${Statement.custom('compound')({signed:true,factor:{multiplier:17,shift:null}},
    {multiplier:4,shift:5},'Subtract')}`
  const mixed = sql`SELECT n+${offset}+${compound} AS ${sql('total')},'hello' AS db_label,NULL AS z,x'00ff' AS data,1.25 AS r FROM t UNION ALL SELECT 'text',-7,x'',NULL,''`
  for (const run of [mixed,mixed.unprepared,mixed.values,mixed.valuesUnprepared,mixed.withoutTransform]) dump(yield* run)
  dump(yield* sql`SELECT 12 AS x,17 AS x`.values)
  assert.deepEqual(yield* sql`UPDATE t SET n=n`.raw,[])
  assert.match((yield* Effect.flip(sql`SELECT 'owned' UNION ALL SELECT abs(-9223372036854775808)`.values)).message,/overflow/)
  return yield* mixed.raw
})
let raw
try {
  raw = await Effect.runPromise(main.pipe(Effect.scoped,Effect.provide(Reactivity.layer)))
} finally { db.close() }
dump(raw)
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','libs/sql/tests/acquisition.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_acquisition'
], { cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8' })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_acquisition$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS sql_acquisition (' + expected.length + ' matching acquisition, release and result traces)')
