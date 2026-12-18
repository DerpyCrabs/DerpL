import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context,Effect,Option,Queue,Schema,SchemaTransformation,Stream } = await import(req.resolve('effect'))
const { SqlClient,SqlSchema,SqlResolver,Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const Delta = Context.Service('test/sql/callbacks/delta')
const expected = []
const record = value => expected.push(String(value))
const tagged = effect => Effect.match(effect,{ onFailure: e => e._tag,onSuccess: a => a })
await withSqlite(sql => Effect.gen(function* () {
  const positive = Schema.Int.check(Schema.isGreaterThan(0))
  const Request = Schema.Int.pipe(Schema.decodeTo(positive,SchemaTransformation.transformEffect({
    encode: id => Effect.map(Delta,d => id+100*d),decode: Effect.succeed
  })))
  const Row = Schema.Struct({ id: Schema.Int,n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) })
  const Result = Row.pipe(Schema.decodeTo(Schema.Int,SchemaTransformation.transformEffect({
    decode: row => Effect.map(Delta,d => row.n+d),encode: n => Effect.succeed({ id: 1,n })
  })))
  yield* sql`CREATE TABLE audit(n INTEGER)`
  const opts = { Request,Result,execute: n => Effect.flatMap(Delta,d =>
    sql`SELECT ${n}%100 AS id,${n}+${d} AS n WHERE ${n}%100<>9 UNION ALL SELECT 3,-1 WHERE ${n}%100=3`) }
  record(yield* SqlSchema.findOne(opts)(3))
  record(Option.getOrElse(yield* SqlSchema.findOneOption(opts)(9),() => 'none'))
  record((yield* SqlSchema.findAll(opts)(1))[0])
  record((yield* SqlSchema.findNonEmpty(opts)(1))[0])
  record(yield* tagged(SqlSchema.findAll(opts)(3)))
  record(yield* tagged(SqlSchema.findNonEmpty(opts)(9)))
  const write = SqlSchema.void({ Request,execute: n => Effect.flatMap(Delta,d =>
    sql`INSERT INTO audit VALUES(${n}+${d}) RETURNING n`) })
  assert.equal(yield* tagged(write(-1)),'SchemaError')
  yield* write(2)
  const entries = [[-1,5],[1,2],[1,3],[9,4],[2,6]]
  const run = (resolver,input = entries) => Effect.forEach(input,([id,delta]) =>
    tagged(SqlResolver.request(id,resolver).pipe(Effect.provideService(Delta,delta))),{ concurrency: 'unbounded' })
  const execute = filter => ns => Effect.flatMap(Delta,d => {
    assert.equal(d,5)
    return sql`SELECT value%100 AS id,value+${d}+${ns.length} AS n FROM json_each(${JSON.stringify(ns)})
      WHERE ${filter ? 1 : 0}=0 OR value%100<>9 ORDER BY key`
  })
  for (const filter of [false,true]) {
    const rows = yield* run(SqlResolver.ordered({ Request,Result,execute: execute(filter) }))
    record(rows.join('/'))
  }
  const key = (_,raw) => raw.id
  record((yield* run(SqlResolver.findById({ Id: Request,Result,ResultId: key,execute: execute(true) }))).join('/'))
  record((yield* run(SqlResolver.grouped({ Request,Result,RequestGroupKey: id => id,ResultGroupKey: key,
    execute: execute(true) }))).join('/'))
  let calls = 0
  const insert = SqlResolver.void({ Request,execute: ns => Effect.flatMap(Delta,d => {
    calls++
    return sql`INSERT INTO audit SELECT value+${d} FROM json_each(${JSON.stringify(ns)}) RETURNING n`
  }) })
  assert.deepEqual(yield* run(insert),['SchemaError',undefined,undefined,undefined,undefined])
  assert.deepEqual(yield* run(insert,entries.slice(0,1)),['SchemaError'])
  assert.equal(calls,1)
  record((yield* sql`SELECT sum(n) AS n FROM audit`)[0].n)

  const stream = sql`SELECT n FROM ledger WHERE note=${'book'} ORDER BY rowid`.stream
  yield* sql`CREATE TABLE ledger(n INTEGER,note TEXT)`
  yield* sql`INSERT INTO ledger VALUES(1,'book'),(2,'book'),(99,'other')`
  record(Option.getOrThrow(yield* Stream.runHead(stream)).n)
  yield* sql`UPDATE ledger SET n=3 WHERE rowid=1`
  assert.equal(yield* Effect.flip(Stream.runForEach(stream,() => Effect.fail('stop'))),'stop')
  for (const row of yield* Stream.runCollect(stream)) record(row.n)
  const balance = Effect.gen(function* () {
    const [{ n }] = yield* sql`SELECT n FROM ledger WHERE rowid=1`
    if (n < 0) return yield* Effect.fail('failed')
    return n + (yield* Delta)
  })
  const update = n => Reactivity.mutation(sql`UPDATE ledger SET n=${n} WHERE rowid=1`,{ ledger: ['1'] })
  const mail = yield* sql.reactiveMailbox(['ledger'],balance).pipe(Effect.provideService(Delta,10))
  for (const n of [4,-1]) {
    record(yield* Queue.take(mail))
    yield* sql.withTransaction(update(n))
  }
  record(yield* Effect.flip(Queue.take(mail)))
  yield* update(6)
  yield* Stream.runForEachWhile(sql.reactive(['ledger'],balance),n => Effect.gen(function* () {
    record(n)
    if (n === 27) return false
    yield* update(7)
    return true
  })).pipe(Effect.provideService(Delta,20))
  const custom = yield* SqlClient.make({
    driver: 'custom',compiler: Statement.makeCompilerSqlite(),spanAttributes: [],acquirer: sql.reserve,
    reactiveQueue: (keys,query) => Effect.gen(function* () {
      assert.deepEqual(keys,['custom'])
      const queue = yield* Queue.make()
      for (let i=0;i<2;i++) yield* Queue.offer(queue,yield* query)
      yield* Queue.end(queue)
      return queue
    })
  })
  const direct = yield* custom.reactiveMailbox(['custom'],balance).pipe(Effect.provideService(Delta,30))
  record(yield* Queue.take(direct))
  const values = yield* Stream.runCollect(custom.reactive(['custom'],balance)).pipe(Effect.provideService(Delta,40))
  values.forEach(record)
  const bus = yield* Reactivity.Reactivity
  const tracked = (query, delta) => query.pipe(Effect.provideService(Delta, delta))
  const abort = yield* Effect.flip(sql.withTransaction(Effect.scoped(Effect.gen(function* () {
    const outer = yield* sql.transactionService
    yield* sql`UPDATE ledger SET n=8 WHERE rowid=1`
    const watch = yield* tracked(sql.reactiveMailbox(['ledger'],balance),50)
    record(yield* Queue.take(watch))
    assert.equal(yield* sql.transactionService,outer)
    yield* sql`UPDATE ledger SET n=9 WHERE rowid=1`
    bus.invalidateUnsafe(['ledger'])
    record(yield* Queue.take(watch))
    record(Option.getOrThrow(yield* tracked(Stream.runHead(sql.reactive(['ledger'],balance)),60)))
    const nested = yield* Effect.flip(sql.withTransaction(Effect.gen(function* () {
      yield* sql`UPDATE ledger SET n=10 WHERE rowid=1`
      const twice = yield* tracked(Stream.runCollect(custom.reactive(['custom'],balance)),70)
      twice.forEach(record)
      return yield* Effect.fail('savepoint')
    })))
    assert.equal(nested,'savepoint')
    assert.equal(yield* sql.transactionService,outer)
    record(yield* tracked(balance,0))
    return yield* Effect.fail('rollback')
  }))))
  assert.equal(abort,'rollback')
  record(yield* tracked(balance,0))
}).pipe(Effect.provideService(Delta,5)))

const run = spawnSync(process.env.DERP || 'bin/derp',[
  'miri','--test','libs/sql/tests/callbacks.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_callback_services'
],{ cwd: fileURLToPath(new URL('../..',import.meta.url)),encoding: 'utf8',timeout: 30000 })
if (run.error) throw run.error
assert.equal(run.status,0,run.stdout + run.stderr)
assert.match(run.stdout,/^PASS sql_callback_services$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,expected)
console.log('PASS sql_callback_services (' + output.length + ' matching SQL results)')
