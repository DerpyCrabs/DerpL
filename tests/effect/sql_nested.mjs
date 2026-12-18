import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req(resolve(modules, 'effect/package.json')).version, '4.2.1')
const { Effect, Schema, Stream } = await import(req.resolve('effect'))
const { Statement, SqlSchema, SqlResolver } = await import(req.resolve('effect/sql'))

const quote = Statement.defaultEscape('"')
const compiler = Statement.makeCompiler({
  dialect: 'sqlite',
  placeholder: () => '?',
  onIdentifier: (name, plain) => quote(plain ? name : 'db_' + name),
  onCustom(segment, bind, plain) {
    const value = plain ? segment.paramB : segment.paramA
    return [bind(value), [value]]
  }
})
const reference = await withSqlite(sql => Effect.gen(function* () {
  const mapped = Statement.make(sql.reserve, compiler, [],
    Statement.defaultTransforms(key => key.replace(/^db_/, '')).array)
  const offset = Statement.custom('offset')(2, 8, null)
  const build = n => {
    const child = sql`SELECT ${n} + length(${"a'$1"}) + ${offset} AS ${sql('n$1')}`
    return mapped`SELECT ${5} + (${child}) + (${child}) AS ${mapped('n')}`
  }
  const query = build(3)
  function numbered(plain) {
    const [text, binds] = query.compile(plain)
    const value = plain ? 8 : 2
    assert.deepEqual(binds, [5, 3, "a'$1", value, 3, "a'$1", value])
    let index = 0
    return text.replaceAll('?', () => '$' + ++index)
  }
  const trace = [numbered(false), numbered(true), (yield* query)[0].n, (yield* query.withoutTransform)[0].n]
  const gate = cutoff => Effect.provideService(Statement.CurrentTransformer, (stmt, make) =>
    Effect.succeed(make`SELECT * FROM (${stmt}) WHERE ${make('n')} > ${cutoff}`))
  trace.push((yield* query.pipe(gate(20)))[0].n)
  yield* sql.withTransaction(Effect.gen(function* () {
    assert.deepEqual(yield* query.pipe(gate(30)), [])
    trace.push((yield* query.withoutTransform.pipe(gate(30)))[0].n)
  }))
  const Result = Schema.Struct({ n: Schema.Int })
  const nonempty = SqlSchema.findNonEmpty({ Request: Schema.Int, Result, execute: n => build(n).unprepared })
  trace.push((yield* nonempty(4).pipe(gate(20)))[0].n * 2)
  assert.equal((yield* Stream.runCollect(query.stream).pipe(gate(20)))[0].n, 23)
  const first = SqlSchema.findOne({ Request: Schema.Int, Result, execute: n => sql`SELECT ${n} AS n UNION ALL SELECT 'invalid'` })
  trace.push((yield* first(9)).n)

  const pg = Statement.make(Effect.die('compile only'), Statement.makeCompiler({
    dialect: 'pg', placeholder: i => 'CAST($' + i + ' AS BIGINT)', onIdentifier: quote
  }), [])
  const child = pg`SELECT ${1} + ${6} AS n`
  assert.deepEqual(child.compile()[1], [1, 6])
  trace.push(pg`SELECT ${6} + (${child}) AS n`.compile()[0])

  yield* sql`CREATE TABLE totals_by_name(db_n INTEGER,n INTEGER)`
  const recordMarker = (index, slot) => {
    if (Statement.isFragment(slot)) {
      assert.equal(slot.segments[0].kind, 'offset')
      assert.equal(slot.segments[0].paramB, 8)
      return '$' + index + '/*offset*/'
    }
    if (slot === 37) assert.equal(index, 1)
    if (slot === 2 || slot === 8) assert.ok(index <= 1)
    return '$' + index
  }
  const records = Statement.make(Effect.die('compile only'), Statement.makeCompiler({
    dialect: 'sqlite', placeholder: recordMarker,
    onIdentifier: (name, plain) => quote(plain ? name : 'db_' + name),
    onCustom(segment, bind, plain) {
      const value = plain ? segment.paramB : segment.paramA
      return [bind(value), [value]]
    },
    onInsert(columns, placeholders, values, returning) {
      const index = placeholders.match(/\$(\d+)/)[1]
      return ['(' + columns.join(',') + ') VALUES ' + placeholders + ' /*' + index + '*/ RETURNING ' + returning[0],
        [...values.flat(), ...returning[1]]]
    }
  }), [])
  const row = { n: Statement.fragment([offset]) }
  const insert = records`INSERT INTO totals_by_name ${records.insert(row).returning(records`${records('n')} + ${1} AS n`)}`
  assert.ok(insert.compile()[0].includes('/*1*/'))
  const parent = records`WITH src AS (SELECT ${4}) ${insert}`
  const plans = [parent.compile(), parent.compile(true)]
  trace.push(...plans.map(([text]) => text))
  const assignment = Statement.fragment([Statement.custom('offset')(37, 8, null)])
  const update = records`UPDATE totals_by_name SET ${records.update({ n: assignment })}`.compile()
  assert.deepEqual(update[1], [37])
  trace.push(update[0])
  for (const [text, binds] of plans) {
    trace.push((yield* sql.unsafe(text.replaceAll(/\$\d+/g, '?'), binds))[0].n)
  }

  const read = { Request: Schema.Int, Result, execute: n => sql`SELECT ${n} AS n` }
  const increment = Effect.provideService(Statement.CurrentTransformer, (stmt, make) =>
    Effect.succeed(make`SELECT n + 1 AS n FROM (${stmt})`))
  yield* Effect.gen(function* () {
    trace.push((yield* SqlSchema.findOne(read)(6)).n, (yield* SqlSchema.findAll(read)(6))[0].n)
    const resolver = SqlResolver.ordered({ Request: Schema.Int, Result,
      execute: inputs => sql`SELECT value AS n FROM json_each(${JSON.stringify(inputs)}) ORDER BY key` })
    const rows = yield* Effect.forEach([6, 8], SqlResolver.request(resolver), { concurrency: 'unbounded' })
    trace.push(...rows.map(row => row.n))
    trace.push((yield* SqlSchema.findOne(read)(6).pipe(Effect.provideService(Statement.CurrentTransformer, undefined))).n)
    trace.push((yield* SqlSchema.findOne(read)(6)).n)
  }).pipe(increment)
  yield* sql`CREATE TABLE totals(n INTEGER)`
  const write = SqlSchema.void({ Request: Schema.Int, execute: n => sql`INSERT INTO totals ${sql.insert({ n })}` })
  const reject = Effect.provideService(Statement.CurrentTransformer, () => Effect.fail('rejected'))
  assert.equal(yield* Effect.flip(write(6).pipe(reject)), 'rejected')
  yield* write(5)
  trace.push((yield* sql`SELECT sum(n) AS n FROM totals`)[0].n)
  return trace.join('|')
}))
assert.ok(reference.endsWith('|3|9|7|7|7|9|6|7|5'))
const output = execFileSync(process.env.DERP || 'bin/derp', ['miri','--test','libs/sql','--filter','statement_nested'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_NESTED_SQL: reference }
})
assert.match(output, /^PASS statement_nested$/m)
process.stdout.write(output)
