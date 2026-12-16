import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const isCoalesce = Statement.isCustom('coalesce')
const value = Statement.custom('coalesce')(null, 10, 4)
assert.ok(isCoalesce(value))
assert.ok(!isCoalesce(Statement.identifier('coalesce')))
assert.deepEqual([0.5, 1n, true, 'ok', new Uint8Array(0), null].map(Statement.primitiveKind),
  ['number', 'bigint', 'boolean', 'string', 'Uint8Array', 'null'])

const compiler = Statement.makeCompiler({
  dialect: 'sqlite',
  placeholder: (index, v) => {
    assert.ok(index > 0)
    return v === null || Number.isInteger(v) ? 'CAST(? AS BIGINT)' : '?'
  },
  onIdentifier: Statement.defaultEscape('"'),
  onCustom: (segment, placeholder, plain) => {
    assert.ok(isCoalesce(segment))
    const args = [segment.paramA, segment.paramB, segment.paramC]
    const [a, b, c] = args.map(placeholder)
    return ['COALESCE(' + a + ', ' + b + ') + ' + c + (plain ? ' + 1' : '') + ' AS n', args]
  },
  onInsert: (columns, placeholders, values) => [
    '(' + columns.join(',') + ') VALUES ' + placeholders + ' ON CONFLICT(id) DO UPDATE SET n = excluded.n', values.flat()
  ],
  onRecordUpdateSingle: (columns, values) => [columns.map(c => c + ' = ? + 1').join(','), values],
  onRecordUpdate: (placeholders, alias, columns, values) => [
    alias + columns + ' AS (VALUES ' + placeholders + ') /*bulk*/', values.flat()
  ]
})
const custom = Statement.make(Effect.die('compile only'), compiler, [])
const segment = Statement.fragment([value])
assert.ok(Statement.isFragment(segment))
const trace = await withSqlite(sql => Effect.gen(function* () {
  const values = []
  const run = (stmt, plain = false) => sql.unsafe(...stmt.compile(plain))
  const query = custom`SELECT ${segment}`
  values.push((yield* run(query))[0].n, (yield* run(query, true))[0].n)
  const raw = Statement.fragment([Statement.literal('SELECT CAST(? AS BIGINT) + ', [6]), Statement.parameter(8)])
  values.push((yield* run(custom`${raw} AS n`))[0].n)
  yield* sql`CREATE TABLE custom_prices(id INTEGER PRIMARY KEY,n INTEGER)`
  const rows = [{ id: 1, n: 1 }, { id: 2, n: 22 }]
  yield* run(custom`INSERT INTO custom_prices ${custom.insert(rows)}`)
  yield* run(custom`INSERT INTO custom_prices ${custom.insert({ id: 1, n: 16 })}`)
  yield* run(custom`UPDATE custom_prices SET ${custom.update({ id: 2, n: 9 }, ['id'])} WHERE id = ${2}`)
  const src = custom.updateValues(rows, 'src')
  values.push((yield* run(custom`WITH ${src} SELECT SUM(n) AS n FROM src`))[0].n)
  const gate = (stmt, build) => {
    const [query, params] = stmt.compile()
    return params[0] === 0 ? Effect.fail('rejected') :
      Effect.succeed(build.unsafe(query + ' WHERE n > 10 ORDER BY id LIMIT 1', params))
  }
  const lookup = id => sql`SELECT n + CAST(${id} AS BIGINT) AS n FROM custom_prices`
    .pipe(Effect.provideService(Statement.CurrentTransformer, gate))
  assert.equal(yield* Effect.flip(lookup(0)), 'rejected')
  values.push((yield* lookup(1))[0].n, (yield* lookup(7))[0].n)
  values.push((yield* sql`SELECT SUM(n) AS n FROM custom_prices`)[0].n)
  return values.join(',')
}))
assert.equal(trace, '14,15,14,23,17,23,26')
const mode = process.argv.includes('--miri') ? ['miri', '--test', 'libs/sql'] : ['test', 'libs/sql', '--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...mode, '--filter', 'statement_extensions'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_CUSTOM_SQL: trace }
})
assert.match(output, /^PASS statement_extensions$/m)
process.stdout.write(output)
