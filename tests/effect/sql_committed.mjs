import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
assert.equal(req('effect/package.json').version,'4.2.1')
const { Context, Effect, Logger, References } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const expected = []
const db = new DatabaseSync(':memory:')
const execute = (text,params) => Effect.sync(() => db.prepare(text).all(...params))
const tenant = Context.Service('afterCommit/tenant')
const logger = Logger.make(({message,logLevel,cause})=>{
  assert.equal(cause.reasons[0].defect,42)
  expected.push(logLevel.toUpperCase(),...message)
})
const program = Effect.gen(function* () {
  const sql = yield* SqlClient.make({driver:'node:sqlite',compiler:Statement.makeCompilerSqlite(),
    spanAttributes:[], acquirer:Effect.succeed({execute,executeUnprepared:execute})})
  yield* sql`CREATE TABLE events(n INTEGER)`
  const register = sql.afterCommit(Effect.gen(function* () {
    assert.equal(db.isTransaction,false)
    const id = yield* tenant
    if (id===2) return yield* Effect.die(42)
    yield* sql`INSERT INTO events VALUES(${id})`
    expected.push(id===1?'first':'third')
  }))
  yield* register
  expected.push('before')
  yield* sql.withTransaction(Effect.gen(function* () {
    yield* register
    for(const id of [2,3]) yield* sql.withTransaction(register.pipe(Effect.provideService(tenant,id)))
    yield* Effect.exit(sql.withTransaction(Effect.andThen(register,Effect.fail('duplicate'))))
    expected.push('leaving')
  }))
  assert.equal((yield* sql`SELECT sum(n) AS n FROM events`)[0].n,5)
  expected.push('done')
})
try {
  await Effect.runPromise(program.pipe(Effect.provideService(tenant,1),Effect.provide(Reactivity.layer),
    Effect.provideService(Logger.CurrentLoggers,new Set([logger])),
    Effect.provideService(References.UnhandledLogLevel,'Warn')))
} finally { db.close() }
const run = spawnSync(process.env.DERP ?? 'bin/derp',[
  'miri','--test','libs/sql/tests/committed.derp','-I','libs/sql','-I','libs/postgres',
  '-I','libs/sqlite','-lpq','-lsqlite3','--filter','sql_committed'
],{encoding:'utf8',timeout:60000})
assert.equal(run.status,0,run.stdout+run.stderr)
assert.match(run.stdout,/^PASS sql_committed$/m)
assert.deepEqual(run.stdout.split(/\r?\n/).filter(s=>s && !s.startsWith('PASS ') && !s.includes(' passed,')),expected)
console.log('PASS sql_committed',expected.length,'scoped callback and logging events')
