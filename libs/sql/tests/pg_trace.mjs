// Run this differential in a private Unix-socket cluster. No external database.
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Cause, Clock, Context, Effect, Exit, Fiber, Latch, Layer, Redacted, References, Schedule, Tracer } = await import(req.resolve('effect'))
const { Statement } = await import(req.resolve('effect/sql'))
const { PgClient, PgConnection, PgPool } = await import(req.resolve('@effect/sql-pg'))
const scratch = resolve('target/derpl23/sql')
mkdirSync(scratch, { recursive: true })
const host = mkdtempSync(join(scratch, 'cluster-'))
const data = join(host, 'data')
const port = 5543
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PG')))
const pg = (name, ...args) => {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, ['-D', data, ...args], { env, stdio: ['ignore','ignore','inherit'] })
}

async function reference(propagate) {
  const spans = []
  // Pool attempts use the construction tracer. Compare the client spans
  // separately and check the cold checkout's link to its attempt.
  const attempts = []
  const base = await Effect.runPromise(Effect.tracer)
  const tracer = Tracer.make({ ...base, span(options) {
    const span = base.span(options)
    if (span.name === 'sql.connect') attempts.push(span)
    else spans.push(span)
    return span
  } })
  const borrows = []
  const config = { host, port, username: 'derp_owner', database: 'postgres', ssl: false, maxConnections: 1,
    spanAttributes: { 'db.namespace': 'ledger', tenant: 'blue' },
    onAcquire: Effect.map(Effect.currentSpan, span => { borrows.push(span.name) }) }
  await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const run = Effect.gen(function* () {
      const caller = yield* Effect.currentSpan
      const query = sql`SELECT ${41}::int AS n`
      assert.equal((yield* query)[0].n,41)
      assert.equal((yield* sql.queryTextValues('SELECT $1::int AS n',[42])).values[0][0],'42')
      const failed = yield* Effect.exit(sql.withTransaction(Effect.gen(function* () {
        assert.equal((yield* query)[0].n,41)
        yield* sql`SELECT 1 / ${0}::int AS n`
      })))
      assert(Exit.isFailure(failed))
      assert.equal(yield* Effect.currentSpan,caller)
      const cancelled = yield* Effect.exit(sql.withTransaction(sql`SELECT 7 AS n FROM pg_sleep(2)`).pipe(Effect.timeout(100)))
      assert(Exit.isFailure(cancelled))
      assert.equal(yield* Effect.currentSpan,caller)
      assert.equal((yield* query)[0].n,41)
    }).pipe(Effect.withSpan('caller'))
    yield* propagate ? run.pipe(Effect.provideService(Statement.SpanPropagationEnabled,true),
      Effect.provideService(Statement.SpanNameGenerator,() => 'lookup')) : run
  }).pipe(Effect.provide(PgClient.layer(config)),Effect.withTracer(tracer),Effect.timeout(8000)))
  assert.equal(attempts.length,1)
  assert.equal(attempts[0].parent._tag,'None')
  assert.equal(attempts[0].attributes.get('db.namespace'),'postgres')
  assert(Exit.isSuccess(attempts[0].status.exit))
  const name = propagate ? 'lookup' : 'caller'
  assert.deepEqual(borrows,[name,name,'sql.transaction','sql.transaction',name])
  const output = spans.slice(1).map(span => {
    const fields = span.attributes
    assert.equal(span.status._tag,'Ended')
    assert.equal(fields.get('db.system.name'),'postgresql')
    if (span.name === 'db.connect') {
      assert.equal(typeof fields.get('db.client.connection.connect_time_ms'),'number')
      assert.equal(span.links.length,1)
      assert.equal(span.links[0].span.spanId,attempts[0].spanId)
      assert.equal(span.links[0].span.traceId,attempts[0].traceId)
      assert(Exit.isSuccess(span.status.exit))
      return [span.name, spans.indexOf(span.parent.value), span.kind, '-', 'ok', '-', '-'].join('|')
    }
    assert.equal(fields.get('server.address'),host)
    assert.equal(fields.get('server.port'),port)
    assert.equal(fields.get('tenant'),'blue')
    assert.equal(fields.get('db.namespace'),'ledger')
    const exit = span.status.exit
    const status = Exit.isSuccess(exit) ? 'ok' : Cause.hasInterruptsOnly(exit.cause) ? 'cancelled' : 'failed'
    const method = fields.get('effect.sql.method') ?? fields.get('db.operation.name') ?? '-'
    const wait = fields.has('db.client.connection.wait_time_ms') ? 'wait' : '-'
    return [span.name, spans.indexOf(span.parent.value), span.kind, method, status, wait, fields.get('db.query.text') ?? '-'].join('|')
  })
  assert.equal(output.filter(line => line.includes('|cancelled|')).length,2)
  return output
}

async function providerParent(traced) {
  const spans = []
  const tracer = Tracer.make({ span(options) {
    const span = new Tracer.NativeSpan(options)
    spans.push(span)
    return span
  } })
  const config = { host, port, username: 'derp_owner', database: 'postgres', ssl: false }
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const password = Effect.scoped(PgConnection.make(config)).pipe(Effect.orDie,
      Effect.as(Redacted.make('pw')), Effect.withSpan('resolve password'), Effect.withTracerEnabled(true))
    const pool = yield* PgPool.make({ ...config, password, maxConnections: 1 }).pipe(Effect.withTracerEnabled(traced))
    yield* pool.get
  })).pipe(Effect.withTracer(tracer), Effect.timeout(5000)))
  const attempts = spans.filter(s => s.name === 'sql.connect')
  const provider = spans.find(s => s.name === 'resolve password')
  assert.equal(attempts.length, traced ? 2 : 1)
  if (traced) assert.equal(attempts[0].parent._tag, 'None')
  assert.equal(attempts.at(-1).parent.value.spanId, provider.spanId)
  assert.equal(provider.parent.value?.spanId, traced ? attempts[0].spanId : undefined)
  return spans.map(s => s.name).join('|')
}

async function hookParents(propagate) {
  const Prefix = Context.Service('test/Prefix')
  const RequestId = Context.Reference('test/RequestId', { defaultValue: () => 'none' })
  const output = []
  const spans = []
  const tracer = Tracer.make({ span(options) {
    const span = new Tracer.NativeSpan(options)
    spans.push(span)
    return span
  } })
  const onAcquire = Effect.gen(function* () {
    output.push([yield* Prefix, yield* RequestId].join('|'))
  }).pipe(Effect.withSpan('acquire hook'))
  const config = { host, port, username: 'derp_owner', database: 'postgres', ssl: false, maxConnections: 1, onAcquire }
  await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    for (const [label, run] of [['statement',sql`SELECT 1`], ['batch',sql.batch([sql`SELECT 1`])],
      ['transaction',sql.withTransaction(Effect.andThen(sql`SELECT 1`, sql`SELECT 2`))]]) {
      yield* run.pipe(Effect.provideService(RequestId, label), Effect.withSpan('caller'))
    }
  }).pipe(Effect.provide(PgClient.layer(config).pipe(Layer.provide(Layer.succeed(Prefix, 'pool')))),
    Effect.provideService(Statement.SpanPropagationEnabled,propagate), Effect.withTracer(tracer), Effect.timeout(5000)))
  assert.deepEqual(output,['pool|statement','pool|batch','pool|transaction'])
  for (const hook of spans.filter(span => span.name === 'acquire hook')) {
    const parent = spans.find(s => s.spanId === hook.parent.value.spanId)
    if (parent.name === 'sql.transaction') output.push('hook|transaction')
    else output.push(['hook',parent.name === 'caller' ? 'caller' : 'statement',
      parent.attributes.has('db.client.connection.wait_time_ms') ? 'wait' : '-'].join('|'))
  }
  assert.equal(output.length,6)
  assert.equal(output[3],output[4])
  return output
}

const poolConfig = {host, port, username: 'derp_owner', database: 'postgres', ssl: false, maxConnections: 1}
function recorder(spans) {
  return Tracer.make({span(options) {
    const span = new Tracer.NativeSpan(options)
    spans.push(span)
    return span
  }})
}

async function overlap() {
  const output = []
  const base = await Effect.runPromise(Clock.Clock)
  for (const mode of ['use','timed','reserve','no propagation','no timing']) {
    const spans = []
    let nanos = 1000000000n
    const clock = Object.assign(Object.create(base), {currentTimeNanosUnsafe: () => nanos})
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const pool = yield* PgPool.make({...poolConfig, acquireTimeout: mode === 'timed' ? 1000 : undefined,
        stream() {
          nanos += 40000000n
          return connect(join(host,'.s.PGSQL.' + port))
        }
      }).pipe(Effect.withSpan('pool startup'))
      const run = mode === 'reserve' ? pool.reserve : pool.use(() => Effect.void)
      yield* Effect.scoped(run).pipe(Effect.withSpan('first statement'))
      yield* Effect.scoped(pool.get).pipe(Effect.withSpan('second statement'))
    })).pipe(Effect.provideService(Clock.Clock,clock),Effect.withTracer(recorder(spans)),
      Effect.provideService(References.TracerTimingEnabled,mode !== 'no timing'),
      Effect.provideService(Statement.SpanPropagationEnabled,mode !== 'no propagation'),Effect.timeout(5000)))
    const attempts = spans.filter(s => s.name === 'sql.connect')
    assert.equal(attempts.length,1)
    assert.equal(attempts[0].parent._tag,'None')
    const first = spans.find(s => s.name === 'first statement')
    const connects = spans.filter(s => s.name === 'db.connect')
    assert.equal(connects.length,mode.startsWith('no ') ? 0 : 1)
    for (const span of connects) {
      assert.equal(span.parent.value.spanId,first.spanId)
      assert.equal(span.status.startTime,first.status.startTime)
      assert.equal(span.attributes.get('db.client.connection.connect_time_ms'),40)
      assert.equal(span.links[0].span.spanId,attempts[0].spanId)
    }
    output.push('db.connect|' + (connects[0]?.attributes.get('db.client.connection.connect_time_ms') ?? '-'))
  }
  return output
}

async function replacementTraces() {
  const spans = []
  const attempts = () => spans.filter(s => s.name === 'sql.connect').length
  const untraced = (pool, body) => pool.use(body).pipe(Effect.withTracerEnabled(false))
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ttl = yield* PgPool.make({...poolConfig, connectionTTL: 0})
    const pid = conn => Effect.succeed(conn.processId)
    assert.notEqual(yield* untraced(ttl,pid),yield* untraced(ttl,pid))
    const cold = attempts()
    assert.equal(cold,0)
    const pool = yield* PgPool.make(poolConfig)
    const held = yield* Latch.make()
    const retire = yield* Latch.make()
    const owner = yield* Effect.forkChild(untraced(pool, c => Effect.andThen(held.open,Effect.andThen(retire.await,pool.invalidate(c)))))
    yield* held.await
    const waiters = yield* Effect.forkChild(Effect.all([untraced(pool,pid),pool.use(pid)],{concurrency: 2}))
    while ((yield* pool.stats).pending < 2) yield* Effect.yieldNow
    yield* retire.open
    yield* Fiber.join(owner)
    const pids = yield* Fiber.join(waiters)
    assert.equal(pids[0],pids[1])
    const mixed = attempts()
    assert.equal(mixed,1)
    const warm = yield* PgPool.make({...poolConfig,minConnections: 2,maxConnections: 2})
    while ((yield* warm.stats).idle < 2) yield* Effect.sleep(1)
    const opened = attempts()
    const busy = yield* Latch.make()
    const done = yield* Latch.make()
    const user = yield* Effect.forkChild(untraced(warm,() => Effect.andThen(busy.open,done.await)))
    yield* busy.await
    yield* warm.invalidate(yield* Effect.scoped(warm.get))
    while ((yield* warm.stats).idle < 1) yield* Effect.sleep(1)
    const refill = attempts() - opened
    yield* done.open
    yield* Fiber.join(user)
    assert.equal(refill,1)
    return `sql.connect|ttl:${cold}|mixed:${mixed}|refill:${refill}`
  })).pipe(Effect.withTracer(recorder(spans)),Effect.timeout(5000)))
}

async function attemptPaths() {
  const attempts = []
  const handoffs = []
  const base = await Effect.runPromise(Effect.tracer)
  const tracer = Tracer.make({ ...base, span(options) {
    const span = base.span(options)
    if (span.name === 'sql.connect') attempts.push(span)
    if (span.name === 'db.connect') handoffs.push(span)
    return span
  } })
  const config = { path: join(host, '.s.PGSQL.' + port), username: 'derp_owner', ssl: false, maxConnections: 1 }
  const run = (database, minConnections, body) => Effect.runPromise(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    return yield* body(sql)
  }).pipe(Effect.provide(PgClient.layer({ ...config, database, minConnections, connectRetrySchedule: Schedule.recurs(1) })),
    Effect.provideService(Statement.SpanPropagationEnabled,true), Effect.withTracer(tracer), Effect.timeout(5000)))
  await run('missing_database',0,sql => Effect.gen(function* () {
    const result = yield* Effect.exit(sql.queryTextValues('SELECT 1'))
    assert(Exit.isFailure(result))
  }))
  assert.equal(attempts.length,1)
  const rejected = attempts[0]
  assert(Exit.isFailure(rejected.status.exit))
  const type = rejected.attributes.get('error.type')
  const code = rejected.attributes.get('db.response.status_code')
  assert.deepEqual([type,code],['refused','3D000'])
  await run('postgres',1,sql => Effect.gen(function* () {
    while ((yield* sql.poolStats).idle === 0) yield* Effect.sleep(1)
    assert.equal(attempts.length,2)
    assert(Exit.isSuccess(attempts[1].status.exit))
    yield* sql.queryTextValues('SELECT 1')
  }))
  assert.equal(attempts.length,2)
  assert.equal(handoffs.length,0)
  for (const span of attempts) {
    assert.equal(span.parent._tag,'None')
    assert(!span.attributes.has('server.address') && !span.attributes.has('server.port'))
  }
  let calls = 0
  await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    yield* sql.queryTextValues('SELECT 1')
  }).pipe(Effect.provide(PgClient.layer({ username: 'derp_owner', database: 'postgres', ssl: false,
    maxConnections: 1, connectRetrySchedule: Schedule.recurs(1),
    stream: () => connect(++calls === 1 ? join(host,'missing') : config.path) })),
    Effect.provideService(Statement.SpanPropagationEnabled,true), Effect.withTracer(tracer), Effect.timeout(5000)))
  assert.equal(attempts.length,4)
  assert.equal(attempts[2].attributes.get('error.type'),'refused')
  assert(!attempts[2].attributes.has('db.response.status_code'))
  assert(Exit.isSuccess(attempts[3].status.exit))
  assert.equal(handoffs.length,1)
  assert.equal(handoffs[0].links[0].span.spanId,attempts[3].spanId)
  return [['sql.connect',type,code].join('|'),'sql.connect|warm|reused','sql.connect|retry|linked']
}

try {
  pg('initdb','--no-sync','--locale=C','--encoding=UTF8','--username=derp_owner','--auth-local=trust','--auth-host=reject')
  pg('pg_ctl','-l',join(host,'log'),'-o',`-h '' -k ${host} -p ${port}`,'-w','start')
  const expected = [...await reference(false),...await reference(true),...await attemptPaths(),await providerParent(true),await providerParent(false),
    ...await hookParents(false),...await hookParents(true),...await overlap(),await replacementTraces()]
  // PgResolved.open_wire calls PQconnectStartParams, outside the Miri bridge.
  const child = spawnSync(process.env.DERP || 'bin/derp',['test','libs/sql/tests/pg_trace.derp',
    '-I','libs/sql','-I','libs/postgres','-I','libs/sqlite','-I','libs/tls','-lpq','-lssl','-lcrypto','-lsqlite3',
    '--filter','pg_statement_trace'],{ env: { ...env, DERP_SQL_TRACE_DIR: host },encoding:'utf8',timeout:90000 })
  if (child.error) throw child.error
  assert.equal(child.status,0,child.stdout + child.stderr)
  for (const line of child.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
  assert.match(child.stdout,/^PASS pg_statement_trace$/m)
  assert.deepEqual(child.stdout.split(/\r?\n/).filter(line => line.includes('|')),expected)
  console.log('PASS pg_statement_trace',expected.length,'matching SQL spans')
} finally {
  if (existsSync(join(data,'postmaster.pid'))) pg('pg_ctl','-m','immediate','-w','stop')
  rmSync(host,{ recursive: true,force: true })
}
