// SQL spans from the installed Effect SqlClient and real SQLite execution.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules', '../package.json'))
const { Effect, Exit, Stream, Tracer } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))

const fields = [['db.system.name','sqlite'], ['server.address','db'], ['server.port',5432], ['db.namespace','sales']]
let trace = ''
for (let n = 0; n <= fields.length; n++) {
  const part = fields.slice(0,n)
  trace += Statement.spanName(part) + ':' + (Statement.spanTarget(part) ?? '') + '/'
}

await withSqlite(sql => Effect.gen(function* () {
  const base = yield* Effect.tracer
  for (const enabled of [false,true]) {
    const spans = []
    const tracer = Tracer.make({ ...base, span(options) {
      const span = base.span(options)
      spans.push(span)
      return span
    } })
    const run = Effect.gen(function* () {
      const query = sql`SELECT CAST(${41} AS BIGINT) AS n`
      assert.equal((yield* query)[0].n,41)
      assert.equal((yield* Stream.runCollect(query.stream))[0].n,41)
      yield* sql.batch([sql`SELECT 1`, sql`SELECT 2`])
      yield* sql.batch([])
      assert(Exit.isFailure(yield* Effect.exit(sql`SELECT * FROM derp_no_such_table_for_span`)))
    })
    yield* (enabled ? run.pipe(
      Effect.provideService(Statement.SpanNameGenerator, () => 'stable'),
      Effect.provideService(Statement.SpanPropagationEnabled,true)
    ) : run).pipe(Effect.withTracer(tracer))
    assert.equal(spans.length,4)
    for (const span of spans) {
      const attrs = span.attributes
      assert.equal(span.kind,'client')
      assert.equal(span.status._tag,'Ended')
      assert(!attrs.get('db.query.text').includes('41'))
      assert.equal(attrs.has('db.client.connection.wait_time_ms'),enabled)
      if (span.name.startsWith('BATCH')) {
        assert.equal(attrs.get('db.operation.batch.size'),2)
        assert.equal(attrs.get('db.query.text'),'SELECT 1; SELECT 2')
      }
      trace += span.name + ':' + attrs.get('effect.sql.method') + (Exit.isFailure(span.status.exit) ? '!' : '/')
    }
  }
}), ':memory:', [['db.namespace','sales']])

const args = process.argv.includes('--miri') ? ['miri','--test','libs/sql'] : ['test','libs/sql','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','statement_tracing'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_STATEMENT_SPANS: trace }
})
assert.match(output,/^PASS statement_tracing$/m)
process.stdout.write(output)
