import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Clock, Effect, Exit, Stream, Tracer } = await import(req.resolve('effect'))
const { SqlClient, Statement } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const db = new DatabaseSync(':memory:')
const output = []
const spans = []
let now = 0n
const epoch = () => 1710000000000000000n + (now <= 35000000n ? now : 70000000n - now)
const clock = Object.assign(Object.create(Effect.runSync(Clock.Clock)), {
  currentTimeNanosUnsafe: epoch,
  currentTimeNanos: Effect.sync(epoch)
})
const read = (sql, params, transform) => Effect.sync(() => {
  const values = Object.fromEntries(params.map((v, i) => ['$' + (i + 1), v]))
  const rows = db.prepare(sql).all(values)
  return transform ? transform(rows) : rows
})
const connection = {
  execute: read, executeStream: (...args) => Stream.fromIterableEffect(read(...args))
}
const escaped = Statement.defaultEscape('"')
const make = prefix => SqlClient.make({
  driver: 'sqlite3', spanAttributes: [['db.namespace', 'sample']],
  compiler: Statement.makeCompiler({
    dialect: 'sqlite', placeholder: n => '$' + n,
    onIdentifier: name => escaped(prefix + name)
  }),
  transformRows: prefix ? Statement.defaultTransforms(key => key.replace(/^db_/, '')).array : undefined,
  acquirer: Effect.sync(() => { now += 9000000n; return connection }),
  borrower: run => Effect.suspend(() => { now += 7000000n; return run(connection) })
})
const shift = delta => (query, sql, fiber, span) => Effect.suspend(() => {
  if (!query.compile()[0].includes('db_n')) return Effect.succeed(query)
  span.attribute('db.namespace', 'temporary')
  if (delta < 0) return Effect.fail('aborted')
  span.attribute('increment', delta)
  return Effect.succeed(sql`SELECT db_n + ${delta} AS db_n FROM (${query})`)
})
const program = Effect.gen(function* () {
  const sql = yield* make('')
  const renamed = yield* make('db_')
  yield* sql`CREATE TABLE audit(n INTEGER)`
  const base = yield* Effect.tracer
  const tracer = Tracer.make({ ...base, span(options) {
    const span = base.span(options)
    spans.push(span)
    return span
  } })
  const size = renamed`SELECT sum(n) AS ${renamed('n')} FROM audit`
  const send = (n, label) => sql.batch([sql`INSERT INTO audit VALUES(${n})`, size, sql`SELECT ${label} AS label`])
  yield* Effect.gen(function* () {
    assert.deepEqual(yield* sql.batch([]), [])
    for (const [n, text, count] of [[4, 'first', 6], [5, "O'Neil", 11]]) {
      const [put, rows, echo] = yield* send(n, text)
      assert.equal(put.length, 0)
      assert.equal(rows[0].n, count)
      assert.equal(echo[0].label, text)
      output.push(echo[0].label)
    }
    const rejected = yield* Effect.exit(send(100, 'bad').pipe(Effect.provideService(Statement.CurrentTransformer, shift(-1))))
    assert(Exit.isFailure(rejected))
    assert.equal((yield* sql.batch([size]))[0][0].n, 11)
    assert.equal((yield* size)[0].n, 11)
    const stream = size.stream
    const denied = yield* Effect.exit(Stream.runCollect(stream).pipe(
      Effect.provideService(Statement.CurrentTransformer, shift(-1))))
    assert(Exit.isFailure(denied))
    assert.equal((yield* Stream.runCollect(stream))[0].n, 11)
    assert.equal((yield* Stream.runCollect(stream))[0].n, 11)
    assert.equal((yield* Stream.runCollect(size.stream))[0].n, 11)
  }).pipe(Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.provideService(Statement.SpanNameGenerator, () => 'stable'),
    Effect.provideService(Statement.CurrentTransformer, shift(2)),
    Effect.provideService(Clock.Clock, clock), Effect.withTracer(tracer))
})
try {
  await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(Reactivity.layer)))
} finally { db.close() }
assert.equal(now, 62000000n)
assert.equal(spans.length, 9)
for (const [index, span] of spans.entries()) {
  const wait = span.attributes.get('db.client.connection.wait_time_ms')
  assert.equal(wait, [7, 7, undefined, 7, 7, undefined, -9, -9, -9][index])
  output.push(span.name, span.attributes.get('db.namespace'))
  assert.equal(Exit.isFailure(span.status.exit), index === 2 || index === 5)
  if (index !== 2 && index !== 5) output.push(span.attributes.get('db.query.text'))
}
for (const value of [false, 81.25, ['one', '', 'two'], 0]) {
  const attrs = [['server.address', 'host'], ['server.port', value]]
  assert.equal(Statement.spanName(attrs), Statement.spanTarget(attrs))
  output.push(Statement.spanTarget(attrs))
}
const invalid = spawnSync(process.env.DERP || 'bin/derp', [
  'check', '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite', 'libs/sql/tests/invalid/batch_result.derp'
], { encoding: 'utf8' })
assert.equal(invalid.status, 1)
assert.match(invalid.stdout + invalid.stderr, /DL2008.*static_assert[\s\S]*instantiation stage__/)
const run = spawnSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', 'libs/sql/tests/plan_batch.derp', '-I', 'libs/sql', '-I', 'libs/postgres',
  '-I', 'libs/sqlite', '-lpq', '-lsqlite3', '--filter', 'sql_plan_batch'
], { encoding: 'utf8' })
if (run.error) throw run.error
assert.equal(run.status, 0, run.stdout + run.stderr)
assert.match(run.stdout, /^PASS sql_plan_batch$/m)
const actual = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(actual, output)
console.log('PASS sql_plan_batch (' + output.length + ' matching outputs and spans)')
