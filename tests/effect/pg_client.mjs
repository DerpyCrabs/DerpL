import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, symlinkSync, readdirSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('@effect/sql-pg/package.json').version, '4.2.1')
const { PgPool, PgClient, PgConnection, PgMigrator, PgTypes } = await import(req.resolve('@effect/sql-pg'))
const { Effect, Config, Redacted, Schedule, Result, Stream, Queue, Tracer, FileSystem, Path, Layer } = await import(req.resolve('effect'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { ChildProcessSpawner } = await import(req.resolve('effect/process/ChildProcessSpawner'))
const dir = mkdtempSync('/tmp/derp-pg-client-')
const data = join(dir, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))
env.DERP_PG_TEST_DIR = dir
const port = 5543
const user = 'derp_owner'
const password = randomBytes(24).toString('hex') + ':\\end'
const options = { host: dir, port, username: user, database: 'postgres',
  url: Redacted.make('postgres://unused/ignored?application_name=ignored'), password: Redacted.make(password),
  keepAlive: 1000, ssl: false, applicationName: 'pg-parity', connectTimeout: 3000,
  startupParameters: { TimeZone: 'UTC' }, startupOptions: '-c statement_timeout=9000' }
const pg = (name, args) => {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
}
const trace = []
const emit = value => trace.push('pg ' + value)
const run = effect => Effect.runPromise(effect.pipe(Effect.scoped, Effect.timeout(15000)))
const awaitIdle = Effect.fnUntraced(function* (pool, expected) {
  for (let i = 0; i < 100; i++) {
    if ((yield* pool.stats).idle === expected) return
    yield* Effect.sleep(10)
  }
  assert.fail('pool maintenance')
})
const schema = () => {
  const path = join(dir, '_schema.sql')
  const sql = readFileSync(path, 'utf8')
  assert.match(sql, /CREATE TABLE public.pg_target/)
  assert.match(sql, /INSERT INTO public.pg_history .*'install'/)
  assert.doesNotMatch(sql, /^(--|SET |SELECT pg_catalog\.)/m)
  rmSync(path)
}
async function diagnostics() {
  let interrupted = false
  let dialed = false
  await run(Effect.gen(function* () {
    const timeout = yield* Effect.flip(PgConnection.make({...options,connectTimeout: 50,
      password: Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))),
      stream() { dialed = true; throw new Error('unexpected dial') }
    }))
    assert.deepEqual([interrupted,dialed,timeout.reason._tag,timeout.reason.operation,timeout.reason.message,timeout.isRetryable],
      [true,false,'ConnectionError','connect','PgConnection: Connection timed out',true])
  }))
  for (const multiplex of [false,true]) {
    const config = {...options,maxConnections: 1,multiplex,acquireTimeout: 100}
    await run(Effect.gen(function* () {
      const sql = yield* PgClient.PgClient
      yield* sql`CREATE TEMP TABLE users(email text CONSTRAINT "  users_email_key  " UNIQUE)`
      const insert = sql`INSERT INTO users VALUES ('same')`
      yield* insert
      const duplicate = yield* Effect.flip(sql.withTransaction(insert))
      const blank = yield* Effect.flip(sql`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE='23505', CONSTRAINT='  '; END $$`)
      assert.equal((yield* sql`SELECT count(*)::int AS n FROM users`)[0].n,1)
      for (const [error,name] of [[duplicate,'users_email_key'],[blank,'unknown']]) {
        assert.deepEqual([error.reason._tag,error.reason.operation,error.reason.constraint,error.reason.cause.code],
          ['UniqueViolation','query',name,'23505'])
      }
      yield* sql`SET statement_timeout = '20ms'`
      const timed = yield* Effect.flip(sql`SELECT pg_sleep(1)`)
      assert.deepEqual([timed.reason._tag,timed.reason.operation,timed.reason.cause.code],['StatementTimeoutError','query','57014'])
      yield* sql`RESET statement_timeout`
      yield* Effect.scoped(Effect.gen(function* () {
        yield* sql.reserve
        const results = yield* Effect.all([Effect.flip(sql`SELECT 1`),Effect.flip(sql.withTransaction(sql`SELECT 1`))],{concurrency: 2})
        for (const error of results) {
          assert.deepEqual([error.reason._tag,error.reason.operation,error.reason.message,error.isRetryable],
            ['ConnectionError','acquireConnection','PgPool: Timed out waiting for a pooled connection',true])
        }
      }))
      assert.equal((yield* sql.poolStats).pending,0)
      yield* sql`SELECT 1`
    }).pipe(Effect.provide(PgClient.layer(config))))
  }
}

try {
  const pwfile = join(dir, 'initial')
  writeFileSync(pwfile, password + '\n', { mode: 0o600 })
  pg('initdb', ['-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=' + user,
    '--auth-local=scram-sha-256', '--auth-host=reject', '--pwfile=' + pwfile])
  rmSync(pwfile)
  pg('pg_ctl', ['-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p ${port}`, '-w', 'start'])
  symlinkSync(join(dir, '.s.PGSQL.' + port), join(dir, 'custom.sock'))
  await diagnostics()
  await run(Effect.gen(function* () {
    const pool = yield* PgPool.make({ ...options, maxConnections: 1, multiplex: true, multiplexConcurrency: 2, preparedStatementCacheSize: 2, acquireTimeout: 200 })
    assert.equal(pool[PgPool.TypeId], '~@effect/sql-pg/PgPool')
    const first = yield* Effect.scoped(Effect.gen(function* () {
      const conn = yield* pool.get
      const next = yield* pool.use(other => Effect.gen(function* () {
        emit((yield* pool.stats).used)
        return other.processId
      }))
      assert.equal(conn.processId, next)
      yield* pool.get
      const failure = yield* Effect.flip(pool.reserve)
      assert.equal(failure.reason.operation, 'acquireConnection')
      emit('timeout')
      return conn.processId
    }))
    const replies = yield* Effect.forEach([1, 2], n => pool.use(c => Effect.gen(function* () {
      assert.equal(c.processId, first)
      const reply = yield* c.queryTextValues('SELECT $1::int FROM pg_sleep(0.02)', [n])
      assert.equal(reply.values[0][0], String(n))
      return Number(reply.values[0][0])
    })), { concurrency: 2 })
    emit(replies[0] + replies[1])
    yield* pool.use(c => Effect.gen(function* () {
      const inspect = "SELECT count(*) FROM pg_prepared_statements WHERE statement LIKE 'SELECT $1::int FROM pg_sleep%'"
      for (const expected of [1, 0]) {
        const count = yield* c.queryTextValues(inspect)
        assert.equal(count.values[0][0], String(expected))
        emit(count.values[0][0])
        if (expected) yield* c.queryTextValues('SELECT 12')
      }
    }))
    yield* Effect.scoped(Effect.flatMap(pool.reserve, c => pool.invalidate(c)))
    const second = yield* pool.use(c => Effect.succeed(c.processId))
    assert.notEqual(first, second)
    emit('replaced')
    assert.equal(yield* Effect.flip(pool.use(() => Effect.fail('body'))), 'body')
    emit((yield* pool.stats).idle)
    const ttl = yield* PgPool.make({ ...options, minConnections: 1, maxConnections: 1, connectionTTL: 0 })
    yield* awaitIdle(ttl, 1)
    emit('warm')
    const pid = ttl.use(c => Effect.succeed(c.processId))
    assert.notEqual(yield* pid, yield* pid)
    emit('ttl')
    yield* Effect.scoped(Effect.flatMap(ttl.reserve, c => ttl.invalidate(c)))
    yield* awaitIdle(ttl, 1)
    emit('refill')
    const idle = yield* PgPool.make({ ...options, idleTimeout: 1 })
    yield* idle.use(() => Effect.void)
    yield* awaitIdle(idle, 0)
    emit((yield* idle.stats).idle)
    const bad = yield* PgPool.make({ ...options, stream: () => { emit('connect'); return connect(join(dir, 'missing')) },
      connectRetrySchedule: Schedule.recurs(1) })
    yield* Effect.flip(bad.get)
  }))
  const types = PgTypes.makeRegistry()
  types.register(23, { decode: bytes => Result.succeed(Buffer.from(bytes).readInt32BE() + 10),
    encode: n => PgTypes.encode(n, 23) })
  const config = { ...options, maxConnections: 2, transformQueryNames: n => 'db_' + n,
    transformResultNames: n => n.replace(/^db_/, ''), types, preparedStatementCacheSize: 2,
    spanAttributes: { 'db.system.name': 'custom' }, onAcquire: Effect.gen(function* () {
      emit('acquire')
      yield* Effect.addFinalizer(() => Effect.sync(() => emit('release')))
    }) }
  await run(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    assert.equal(sql, yield* SqlClient.SqlClient)
    assert.equal(sql[PgClient.TypeId], '~@effect/sql-pg/PgClient')
    assert.equal(sql.config.maxConnections, 2)
    assert.equal(sql.config.spanAttributes['db.system.name'], 'custom')
    emit((yield* sql.poolStats).idle)
    emit((yield* sql`SELECT ${7}::int4 AS ${sql('n')}`)[0].n)
    const base = yield* Effect.tracer
    const spans = []
    const tracer = Tracer.make({ ...base, span(options) {
      const span = base.span(options)
      spans.push(span)
      return span
    } })
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* sql`CREATE TEMP TABLE pending(n int) ON COMMIT DROP`
      yield* sql`INSERT INTO pending VALUES(7)`
      const raw = yield* sql.queryTextValues('SELECT n AS db_n,$1::numeric AS amount,NULL::text AS amount FROM pending', ['1.50'])
      assert.equal(raw.command, 'SELECT')
      assert.equal(raw.rowCount, 1)
      assert.ok(raw.oid == null)
      assert.deepEqual(raw.fields.map(f => f.name), ['db_n', 'amount', 'amount'])
      assert.deepEqual(raw.values, [['7', '1.50', null]])
      emit(raw.fields[0].dataTypeId)
      emit(raw.fields[1].dataTypeId)
      emit(raw.values[0][0])
    })).pipe(Effect.withTracer(tracer))
    const span = spans.find(s => s.attributes.get('effect.sql.method') === 'executeTextValues')
    assert.equal(span.attributes.get('db.system.name'), 'custom')
    assert.equal(span.attributes.get('server.port'), port)
    assert.match(span.attributes.get('db.query.text'), /FROM pending/)
    emit('trace')
    const error = yield* Effect.flip(sql.withTransaction(sql`SELECT 1 / 0`))
    assert.ok(error.reason)
    emit('rollback')
    emit((yield* sql.queryTextValues('SELECT count(*) FROM pg_prepared_statements')).values[0][0])
    const settings = yield* sql.queryTextValues("SELECT current_setting('application_name'),current_setting('TimeZone'),current_setting('statement_timeout')")
    assert.deepEqual(settings.values[0], ['pg-parity', 'UTC', '9s'])
    const query = sql`SELECT (${sql.json({ obj: { n: 41 } })} -> 'db_obj' ->> 'db_n')::int8 AS ${sql('n')}`
    emit((yield* query)[0].n)
    yield* Effect.flip(sql.notify('0'.repeat(62) + 'я', 'x'))
    yield* Effect.scoped(Effect.gen(function* () {
      const queue = yield* sql.listen('odd"name')
      emit((yield* sql.poolStats).used)
      yield* sql.notify('odd"name', 'delivered')
      const row = yield* Queue.take(queue)
      assert.ok(row.processId > 0 && row.channel === 'odd"name')
      emit(row.payload)
    }))
    const stopped = yield* Effect.flip(Effect.scoped(Effect.andThen(sql.listen('on_error'), Effect.fail('body'))))
    assert.equal(stopped, 'body')
    emit((yield* sql.queryTextValues('SELECT count(*) FROM pg_listening_channels()')).values[0][0])
    emit((yield* sql.poolStats).idle)
  }).pipe(Effect.provide(PgClient.layerConfig(Config.succeed(config)))))
  const single = { path: join(dir, 'custom.sock'), database: 'postgres', username: user, password: options.password }
  await run(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    assert.deepEqual(yield* sql.poolStats, { idle: 0, used: 1, acquiring: 0, pending: 0, min: 1, max: 1 })
    yield* sql`SELECT 1`
    const query = sql`SELECT (${sql.json({ n: 42 })} ->> 'n')::int4 AS ${sql('n')}`
    emit((yield* query)[0].n)
    const records = yield* sql.withTransaction(Stream.runCollect(Stream.take(query.stream, 1)))
    emit(records[0].n)
    yield* Effect.scoped(Effect.gen(function* () {
      const listener = yield* sql.listen('single')
      yield* sql.notify('single', 'separate')
      emit((yield* Queue.take(listener)).payload)
    }))
    emit((yield* sql.queryTextValues('SELECT count(*) FROM pg_prepared_statements')).values[0][0])
  }).pipe(Effect.provide(PgClient.layerFrom(PgClient.makeClient({ ...single, types, prepare: false, acquireForStream: true,
    transformJson: false, transformQueryNames: config.transformQueryNames, transformResultNames: config.transformResultNames })))))
  await run(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* Effect.flip(sql.queryTextValues("SELECT repeat('x', 1024)"))
    emit('limit')
  }).pipe(Effect.provide(PgClient.layer({ ...single, maxMessageSize: 1024 }))))
  await run(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    emit((yield* sql.queryTextValues('SELECT 53')).values[0][0])
  }).pipe(Effect.provide(PgClient.layer({ ...single, path: undefined,
    url: Redacted.make('postgresql://localhost/postgres?sslmode=prefer'),
    stream: () => connect(join(dir, '.s.PGSQL.' + port)) }))))
  writeFileSync(join(dir, '001_install.mjs'),
    `import { Effect } from '${pathToFileURL(req.resolve('effect'))}'
     import { SqlClient } from '${pathToFileURL(req.resolve('effect/sql'))}'
     export default Effect.flatMap(SqlClient.SqlClient, sql => sql.unsafe('CREATE TABLE pg_target(n int)'))`)
  writeFileSync(join(dir, '002_ignore.test.mjs'), 'throw Error("unreachable")')
  const provider = Effect.sync(() => { emit('credentials'); return Redacted.make(password) })
  const runtime = Layer.mergeAll(PgClient.layer({ host: dir, port, username: user, database: 'postgres',
    password: provider, maxConnections: 1 }), Path.layer,
    FileSystem.layerNoop({
      readDirectory: path => Effect.sync(() => readdirSync(path)),
      makeDirectory: path => Effect.sync(() => mkdirSync(path, { recursive: true })),
      writeFileString: (path, text) => Effect.sync(() => writeFileSync(path, text))
    }), Layer.succeed(ChildProcessSpawner, {
      string: cmd => Effect.sync(() => execFileSync(cmd.command, cmd.args, { env: cmd.options.env, encoding: 'utf8' }))
    }))
  const migration = { loader: PgMigrator.fromFileSystem(dir), table: 'pg_history', schemaDirectory: dir }
  await run(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const records = yield* PgMigrator.run(migration)
    assert.deepEqual(records, [[1, 'install']])
    emit(records[0][0])
    schema()
    yield* Effect.provide(Effect.void, PgMigrator.layer(migration))
    emit((yield* sql`SELECT count(*) AS n FROM pg_history`)[0].n)
    yield* sql`DROP TABLE pg_history, pg_target`
  }).pipe(Effect.provide(runtime)))
  // PQconnectStartParams and PQftype are outside the Miri libpq bridge.
  env.DERP_PG_TEST_SECRET = password
  const child = spawnSync(process.env.DERP || 'bin/derp', ['test', 'libs/sql/tests/pg_services.derp', '-I', 'libs/sql',
    '-I', 'libs/postgres', '-I', 'libs/sqlite', '-I', 'libs/tls', '-lpq', '-lssl', '-lcrypto', '-lsqlite3', '--filter', 'effect_pg_services'],
  { env, encoding: 'utf8', timeout: 90000 })
  delete env.DERP_PG_TEST_SECRET
  assert.equal(child.status, 0, child.stdout + child.stderr)
  assert.match(child.stdout, /^PASS effect_pg_services$/m)
  for (const line of child.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
  assert.deepEqual(child.stdout.split(/\r?\n/).filter(s => s.startsWith('pg ')), trace)
  schema()
  console.log('PASS PgClient PgPool PgMigrator', trace.length, 'observations')
} finally {
  if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])
  rmSync(dir, { recursive: true, force: true })
}
