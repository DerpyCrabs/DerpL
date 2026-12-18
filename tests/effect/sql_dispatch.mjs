import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Context, Equal, Hash, Deferred, Effect, Exit, Fiber, RequestResolver, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { SqlClient, SqlResolver } = await import(req.resolve('effect/sql'))
const firstRequest = SqlResolver.SqlRequest({ ids:[1,2], page:3 })
const reordered = SqlResolver.SqlRequest({ page:firstRequest.payload.page, ids:[1,2] })
assert(Equal.equals(firstRequest, reordered) && Equal.equals(reordered, firstRequest))
assert.equal(Hash.hash(firstRequest),Hash.hash(reordered))
assert.equal(Hash.hash(firstRequest),Hash.hash(firstRequest.payload))
assert(!Equal.equals(firstRequest,SqlResolver.SqlRequest({ids:[2,1],page:3})))
assert.equal(SqlResolver.SqlRequest(12).payload,12)
const concurrent = (items, run) => Effect.forEach(items, run, { concurrency: 'unbounded' })
const start = effect => Effect.forkChild(effect, { startImmediately: true })
const trace = await withSqlite(sql => Effect.gen(function* () {
  const Base = Context.Service('Base')
  const Offset = Context.Service('Offset')
  const Request = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    encode: id => Effect.map(Offset, offset => id + offset),
    decode: Effect.succeed
  })))
  const Row = Schema.Struct({ n: Schema.Int, leader: Schema.Int })
  const Result = Row.pipe(Schema.decodeTo(Row, SchemaTransformation.transformEffect({
    decode: row => Effect.map(Offset, offset => {
      assert.equal(row.leader, offset / 9 * 10)
      return row
    }),
    encode: Effect.succeed
  })))
  const groups = []
  const ordered = SqlResolver.ordered({ Request, Result, execute: ids => Effect.gen(function* () {
    const base = yield* Base
    groups.push(ids.join(','))
    return yield* sql`SELECT value + ${base} AS n, first_value(value) OVER (ORDER BY key) AS leader
      FROM json_each(${JSON.stringify(ids)}) ORDER BY key`
  }) })
  const idle = yield* Effect.context()
  const answers = yield* sql.withTransaction(Effect.gen(function* () {
    let stale
    yield* sql.withTransaction(Effect.gen(function* () { stale = yield* Effect.context() }))
    return yield* sql.withTransaction(Effect.gen(function* () {
      const current = yield* Effect.context()
      return yield* concurrent([1,2,3,4,5,6], id => {
        const ctx = [stale, current, idle][id % 3]
        return Effect.exit(SqlResolver.request(id, ordered).pipe(
          Effect.provideService(Offset, id * 9), Effect.provideService(Base, id % 3 * 100),
          Effect.updateContext(() => ctx)))
      })
    }))
  }))
  assert.deepEqual(groups.sort(), ['10,40','20,50','30,60'])
  assert.deepEqual(answers.map(x => Exit.isSuccess(x) ? x.value.n : x.cause.reasons[0].error._tag),
    [110,220,'SqlError',140,250,'SqlError'])
  const evidence = [answers.reduce((sum, x) => sum + (Exit.isSuccess(x) ? x.value.n : 0), 0)]
  // Distinct transaction services, one SQL client. The second service
  // changes the batching key even though no SQL runs on its connection.
  const auxiliary = SqlClient.makeWithTransaction({
    transactionService:SqlClient.TransactionConnection(10002), spanAttributes:[],
    acquireConnection:() => Effect.succeed([undefined,{}]),
    begin:() => Effect.void,commit:() => Effect.void,rollback:() => Effect.void,
    savepoint:() => Effect.void,rollbackSavepoint:() => Effect.void
  })
  const pairs = []
  const byContext = SqlResolver.ordered({Request:Schema.Int,Result:Schema.Int,execute: ids => Effect.gen(function* () {
    pairs.push(ids.join(','))
    const rows = yield* sql`SELECT value * 10 + 100 AS n FROM json_each(${JSON.stringify(ids)}) ORDER BY key`
    return rows.map(row => row.n)
  })})
  yield* sql.withTransaction(Effect.gen(function* () {
    const target = yield* Effect.context()
    yield* auxiliary(Effect.gen(function* () {
      const parent = yield* Effect.context()
      yield* auxiliary(Effect.gen(function* () {
        const inner = yield* Effect.context()
        const got = yield* concurrent([1,2,3,4,5,6], id => SqlResolver.request(id,byContext).pipe(
          Effect.updateContext(() => [target,parent,inner][id % 3])))
        assert.deepEqual(got,[110,120,130,140,150,160])
      }))
    }))
  }))
  assert.deepEqual(pairs.sort(),['1,4','2,5','3,6'])
  evidence.push(pairs.length)
  yield* sql`CREATE TEMP TABLE labels(id INTEGER,label TEXT)`
  yield* sql`INSERT INTO labels VALUES(1,'red'),(1,'blue')`
  const Id = Schema.Int.check(Schema.isGreaterThan(0))
  const Label = Schema.Struct({ text: Schema.String })
  for (const byId of [true,false]) {
    const widths = []
    const execute = ids => {
      widths.push(ids.length)
      return sql`SELECT id,label AS text FROM labels WHERE id IN ${sql.in(ids)} ORDER BY label`
    }
    const resolver = byId
      ? SqlResolver.findById({ Id, Result: Label, ResultId: (_,raw) => raw.id, execute })
      : SqlResolver.grouped({ Request: Id, Result: Label, RequestGroupKey: id => id,
        ResultGroupKey: (_,raw) => raw.id, execute })
    const found = yield* concurrent([1,-1,9,1], id => Effect.match(SqlResolver.request(id, resolver), {
      onSuccess: row => (byId ? [row] : row).map(item => item.text),
      onFailure: error => error._tag
    }))
    const expected = byId ? ['blue'] : ['blue','red']
    assert.deepEqual(found,[expected,'SchemaError','NoSuchElementError',expected])
    assert.deepEqual(widths,[byId ? 2 : 3])
    evidence.push(widths[0], found[0].length + found[3].length)
  }
  yield* sql`CREATE TEMP TABLE audit(id INTEGER)`
  const total = Effect.map(sql`SELECT sum(id) AS n FROM audit`, ([row]) => row.n)
  function* write(all) {
    const gate = yield* Deferred.make()
    const insert = SqlResolver.void({ Request: Id, execute: ids => Effect.gen(function* () {
      assert.deepEqual(ids,[7])
      yield* sql.afterCommit(sql`INSERT INTO audit VALUES(1)`)
      return yield* sql`INSERT INTO audit SELECT value FROM json_each(${JSON.stringify(ids)})`
    }) }).pipe(RequestResolver.setDelayEffect(Deferred.await(gate)))
    const first = yield* start(SqlResolver.request(5,insert))
    const last = yield* start(SqlResolver.request(7,insert))
    yield* Fiber.interrupt(first)
    if (all) yield* Fiber.interrupt(last)
    yield* Deferred.succeed(gate,undefined)
    if (!all) yield* Fiber.join(last)
  }
  yield* sql.withTransaction(sql.withTransaction(Effect.gen(function* () {
    yield* write(false)
    yield* write(true)
    assert.equal(yield* total,7)
  })))
  evidence.push(yield* total)
  yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
    yield* write(false)
    return yield* Effect.fail('rollback')
  })))
  assert.equal(yield* total,8)
  const auxiliaryClient = { transactionService:SqlClient.TransactionConnection(10002) }
  const route = () => Effect.gen(function* () {
    const windows = []
    const resolver = SqlResolver.ordered({Request:Schema.Int,Result:Schema.Int,
      execute: ids => Effect.gen(function* () {
        const owner = yield* SqlClient.SqlClient
        const base = owner === sql ? 100 : 200
        windows.push(ids.join(','))
        assert.equal(base,ids[0]*100)
        return ids.map(id => id + base)
      })
    })
    const got = yield* concurrent([1,2], id => SqlResolver.request(id,resolver).pipe(
      Effect.provideService(SqlClient.SqlClient,id === 1 ? sql : auxiliaryClient)))
    assert.deepEqual(got, windows.length === 1 ? [101,102] : [101,202])
    evidence.push(windows.length)
  })
  yield* route()
  yield* sql.withTransaction(Effect.gen(function* () {
    yield* route()
    yield* auxiliary(route())
  }))
  return evidence.join('/')
}))
assert.equal(trace,'720/3/2/2/3/4/8/1/1/2')
const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql/tests/dispatch.derp','-I','libs/sql','-I','libs/sqlite','-I','libs/postgres','-lsqlite3','-lpq'] : ['test','libs/sql','--sanitize']
execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','sql_dispatch'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit',
  env: { ...process.env, DERP_EFFECT_SQL_DISPATCH: trace }
})
console.log('PASS SQL transaction windows, shared groups, cancellation and commit hooks', trace)
