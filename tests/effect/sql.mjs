// Exercise Effect's real compiler, transaction bookkeeping, request resolvers
// and migrator. The driver below only adapts node:sqlite statement execution.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { testArgs } from './backend.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Option, Schema, Stream } = await import(req.resolve('effect'))
const { SqlClient, SqlError, Statement, Migrator, SqlResolver, SqlSchema } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))

export async function withSqlite(scenario, filename = ':memory:', spanAttributes = [], timeoutMs = 8000) {
  const db = new DatabaseSync(filename)
  const run = (sql, params, transformRows) => Effect.try({
    try() {
      const rows = db.prepare(sql).all(...params)
      return transformRows ? transformRows(rows) : rows
    },
    catch: cause => {
      // node:sqlite calls the extended SQLite error code errcode.
      if (typeof cause.errcode === 'number') cause.errno = cause.errcode
      return new SqlError.SqlError({ reason: SqlError.classifySqliteError(cause, { operation: sql }) })
    }
  })
  const values = (sql, params) => Effect.map(run(sql, params), rows => rows.map(Object.values))
  const connection = {
    executeStream: (...args) => Stream.fromIterableEffect(run(...args)),
    execute: run, executeUnprepared: run, executeRaw: run,
    executeValues: values, executeValuesUnprepared: values
  }
  const main = Effect.gen(function* () {
    const sql = yield* SqlClient.make({
      driver: 'node:sqlite', acquirer: Effect.succeed(connection), compiler: Statement.makeCompilerSqlite(),
      spanAttributes, beginTransaction: 'BEGIN IMMEDIATE', releaseSavepoint: id => 'RELEASE SAVEPOINT ' + id
    })
    return yield* scenario(sql).pipe(Effect.provideService(SqlClient.SqlClient, sql))
  })
  try {
    return await Effect.runPromise(main.pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(timeoutMs)))
  } finally {
    db.close()
  }
}

export function checkedPackage(name, tests, reference = {}) {
  const run = (expected, ...options) => {
    const output = execFileSync(process.env.DERP || 'bin/derp', testArgs('libs/' + name, ...options), {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, ...reference }
    })
    for (const test of expected) assert.match(output, new RegExp('^PASS ' + test + '$', 'm'))
    process.stdout.write(output)
  }
  if (process.argv.includes('--miri')) {
    for (const test of tests) run([test], '--filter', test)
  } else {
    run(tests)
  }
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const reference = await withSqlite(sql => Effect.gen(function* () {
    yield* sql`CREATE TEMP TABLE users(id INTEGER PRIMARY KEY, label TEXT, score BIGINT)`
    yield* sql`INSERT INTO users VALUES (${1}, ${"a'bc"}, ${null})`
    const User = Schema.Struct({ id: Schema.Int, label: Schema.String, score: Schema.NullOr(Schema.Int) })
    const byId = { Request: Schema.Int, Result: User, execute: id => sql`SELECT label,id,score FROM users WHERE id=${id}` }
    assert.deepEqual(yield* SqlSchema.findOne(byId)(1), { label: "a'bc", id: 1, score: null })
    assert(Option.isNone(yield* SqlSchema.findOneOption(byId)(5)))
    assert.equal((yield* Effect.flip(SqlSchema.findNonEmpty(byId)(5)))._tag, 'NoSuchElementError')
    assert.deepEqual((yield* SqlSchema.findAll(byId)(1)).map(x => x.id), [1])
    const invalid = { ...byId, execute: () => sql`SELECT 'text' AS id, 'name' AS label, NULL AS score` }
    assert.equal((yield* Effect.flip(SqlSchema.findAll(invalid)(0)))._tag, 'SchemaError')
    const hooks = []
    yield* sql`CREATE TEMP TABLE event_log(value INTEGER)`
    const hook = n => sql.afterCommit(sql.withTransaction(Effect.gen(function* () {
      yield* sql`INSERT INTO event_log VALUES (${n})`
      hooks.push(n)
    })))
    yield* hook(1)
    assert.deepEqual(hooks, [1])
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* hook(1)
      yield* sql`INSERT INTO users VALUES (2,'two',3)`
      const dropped = yield* Effect.exit(sql.withTransaction(Effect.gen(function* () {
        yield* hook(100)
        yield* sql`INSERT INTO users VALUES (3,'three',4)`
        return yield* Effect.fail('rollback')
      })))
      assert(Exit.isFailure(dropped))
      yield* sql.withTransaction(hook(2))
      assert.deepEqual(hooks, [1])
    }))
    assert.deepEqual(hooks, [1, 1, 2])
    const log = (yield* sql`SELECT value FROM event_log ORDER BY rowid`).map(r => r.value)
    assert.equal((yield* sql`SELECT count(*) AS n FROM users`)[0].n, 2)
    const [, count] = yield* sql.withTransaction(sql.batch([
      sql`INSERT INTO users VALUES(4,'four',NULL)`, sql`SELECT count(*) AS n FROM users`
    ]))
    assert.equal(count[0].n, 3)
    const failed = yield* Effect.exit(sql.withTransaction(sql.batch([
      sql`INSERT INTO users VALUES(5,'five',4)`, sql`INSERT INTO users VALUES(5,'bad',5)`
    ])))
    assert(Exit.isFailure(failed))
    assert.deepEqual(yield* SqlSchema.findAll(byId)(5), [])
    const inputs = []
    const matched = SqlResolver.findById({
      Id: Schema.Int, Result: User, ResultId: user => user.id,
      execute: ids => {
        inputs.push([...ids])
        return sql`SELECT * FROM users WHERE id IN ${sql.in(ids)}`
      }
    })
    const invalidId = Number(2n ** 64n - 1n)
    const keys = [4, 2, 9, 2, invalidId]
    const results = yield* Effect.forEach(keys, id => Effect.match(SqlResolver.request(id, matched), {
      onSuccess: user => user.id, onFailure: err => err._tag
    }), { concurrency: 'unbounded' })
    assert.deepEqual(results, [4, 2, 'NoSuchElementError', 2, 'SchemaError'])
    assert.equal(inputs.length, 1)
    assert.deepEqual(inputs[0].sort(), [2, 4, 9])
    const skipped = yield* Effect.flip(SqlResolver.request(invalidId, matched))
    assert.equal(skipped._tag, 'SchemaError')
    assert.equal(inputs.length, 1)
    const groups = SqlResolver.grouped({
      Request: Schema.String, Result: User, RequestGroupKey: x => x, ResultGroupKey: () => 'all',
      execute: () => sql`SELECT * FROM users`
    })
    assert.equal((yield* SqlResolver.request('all', groups)).length, 3)
    assert.equal((yield* Effect.flip(SqlResolver.request('none', groups)))._tag, 'NoSuchElementError')
    const ordered = SqlResolver.ordered({ Request: Schema.Int, Result: User, execute: () => sql`SELECT * FROM users` })
    const mismatch = yield* Effect.flip(SqlResolver.request(1, ordered))
    assert.equal(mismatch._tag, 'ResultLengthMismatch')
    assert.deepEqual([mismatch.expected, mismatch.actual], [1, 3])
    const short = SqlResolver.ordered({ Request: Schema.Int, Result: User, execute: () => Effect.succeed([{}]) })
    const wrong = yield* Effect.forEach([2, 4], id => Effect.flip(SqlResolver.request(id, short)), { concurrency: 'unbounded' })
    assert.deepEqual(wrong.map(e => e._tag), ['ResultLengthMismatch', 'ResultLengthMismatch'])
    assert.equal((yield* Effect.flip(SqlResolver.request(4, short)))._tag, 'SchemaError')
    const echo = SqlResolver.ordered({
      Request: Schema.Int, Result: Schema.Int, execute: entries => Effect.succeed(entries)
    })
    const order = yield* Effect.forEach(keys, id => Effect.match(SqlResolver.request(id, echo), {
      onSuccess: value => value, onFailure: e => e._tag
    }), { concurrency: 'unbounded' })
    assert.deepEqual(order, [4, 2, 9, 2, 'SchemaError'])
    const many = { ...byId, execute: id => sql`SELECT * FROM users WHERE id>=${id} ORDER BY id` }
    assert.equal((yield* SqlSchema.findOne(many)(1)).id, 1)
    assert.equal((yield* SqlSchema.findOneOption(many)(1)).value.id, 1)
    assert.equal((yield* Effect.flip(SqlSchema.findOne(many)(9)))._tag, 'NoSuchElementError')
    const Write = Schema.Struct({ id: Schema.Int, label: Schema.String, score: Schema.NullOr(Schema.Int) })
    let called = 0
    const insert = SqlSchema.void({
      Request: Write, execute: row => { called++; return sql`INSERT INTO users ${sql.insert(row)}` }
    })
    yield* insert({ id: 8, label: "safe'quote", score: null })
    const invalidRow = { id: invalidId, label: 'bad', score: null }
    assert.equal((yield* Effect.flip(insert(invalidRow)))._tag, 'SchemaError')
    assert.equal(called, 1)
    const writes = SqlResolver.void({
      Request: Write, execute: rows => sql`INSERT INTO users ${sql.insert(rows)}`
    })
    const inserted = yield* Effect.forEach([
      { id: 9, label: 'nine', score: 5 }, invalidRow, { id: 10, label: 'ten', score: null }
    ], row => Effect.match(SqlResolver.request(row, writes), {
      onSuccess: () => true, onFailure: e => e._tag
    }), { concurrency: 'unbounded' })
    assert.deepEqual(inserted, [true, 'SchemaError', true])
    assert.equal((yield* sql`SELECT count(*) AS n FROM users`)[0].n, 6)
    const migrate = plan => Migrator.make({})({ loader: Migrator.fromRecord(plan) })
    const first = { '1_tables': sql`CREATE TEMP TABLE extra(id INTEGER PRIMARY KEY)` }
    const next = { ...first, '3_values': sql`INSERT INTO extra VALUES(1)` }
    assert.deepEqual(yield* migrate(first), [[1, 'tables']])
    assert(Exit.isFailure(yield* Effect.exit(migrate({ ...next, '4_fail': sql`INSERT INTO extra VALUES (1)` }))))
    assert.deepEqual(yield* migrate(next), [[3, 'values']])
    assert.deepEqual(yield* migrate(next), [])
    return { DERP_EFFECT_SQL_IDS: results.join(','), DERP_EFFECT_SQL_HOOKS: log.join(',') }
  }))
  checkedPackage('sql', ['sqlite_queries', 'commit_hooks_and_failure', 'strict_decoding_and_reuse'], reference)
}
