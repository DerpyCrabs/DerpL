// Two single-session Effect stores and Miri share a private PostgreSQL socket.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Deferred, Effect, Fiber, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { Reactivity } = await import(req.resolve('effect/reactivity'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))

const dir = mkdtempSync('/tmp/derpl-queue-pg-')
const data = join(dir, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'dispatch', DERP_QUEUE_DISPATCH_PG: 'dbname=postgres' })
function pg(name, ...args) {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
}

const connection = { path: join(dir, '.s.PGSQL.5432'), database: 'postgres', username: env.PGUSER }
const factory = (sql, lockRefreshInterval = 60000) => Effect.gen(function* () {
  const store = yield* Queue.makeStorageSql({ pollInterval: 10, lockExpiration: 1000, lockRefreshInterval })
    .pipe(Effect.provideService(SqlClient.SqlClient, sql))
  return yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, store))
})
const jobs = (provider, name, schema = Schema.Int) => provider.make({ name, schema, maxAttempts: 2 })
const slow = decode => Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
  encode: Effect.succeed, decode
})))
const delivered = (item, meta) => Effect.succeed([meta.id, item, meta.attempts])
let run
const scenario = Effect.gen(function* () {
  const sql = yield* PgClient.makeClient(connection)
  const other = yield* PgClient.makeClient(connection)
  assert.notEqual((yield* sql`SELECT pg_backend_pid() AS pid`)[0].pid, (yield* other`SELECT pg_backend_pid() AS pid`)[0].pid)
  yield* Effect.void.pipe(Effect.provide(Queue.layerMigrationsSql()), Effect.provideService(SqlClient.SqlClient, sql))
  yield* sql`CREATE TABLE decoding(queue_name text PRIMARY KEY, token uuid NOT NULL)`
  yield* sql`CREATE TABLE refreshes(queue_name text, id text)`
  yield* sql.unsafe(`CREATE FUNCTION seen() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO refreshes VALUES (NEW.queue_name, NEW.id); RETURN NEW; END $$`)
  yield* sql.unsafe(`CREATE TRIGGER refresh AFTER UPDATE OF acquired_at ON effect_queue FOR EACH ROW
    WHEN (OLD.acquired_by=NEW.acquired_by) EXECUTE FUNCTION seen()`)
  const owner = yield* factory(sql)
  const peer = yield* factory(other)

  // Effect refreshes during a suspended decode. Interrupt the actual take,
  // then observe the refund and the next delivery from the other session.
  const active = yield* factory(sql, 100)
  const started = yield* Deferred.make()
  const waiting = yield* jobs(active, 'interrupt', slow(() => Effect.andThen(Deferred.succeed(started, undefined), Effect.never)))
  yield* waiting.offer(7, { id: 'job' })
  const suspended = yield* Effect.forkChild(waiting.take(() => Effect.die('unexpected dispatch')))
  yield* Deferred.await(started)
  yield* Effect.sleep(1250)
  assert.ok((yield* other`SELECT 1 FROM refreshes WHERE queue_name='interrupt'`).length >= 2)
  assert.equal((yield* other`SELECT 1 FROM effect_queue WHERE queue_name='interrupt' AND attempts=1
    AND acquired_by IS NOT NULL AND acquired_at>clock_timestamp()-interval '1 second'`).length, 1)
  yield* Fiber.interrupt(suspended)
  const [refund] = yield* other`SELECT attempts, acquired_by, acquired_at, state FROM effect_queue WHERE queue_name='interrupt'`
  assert.deepEqual([refund.attempts, refund.acquired_by, refund.acquired_at, refund.state], [0, null, null, 'pending'])
  assert.deepEqual(yield* (yield* jobs(peer, 'interrupt')).take(delivered), ['job', 7, 1])

  // No timestamp edits. Let the PostgreSQL poller acquire the expired row.
  const trace = []
  const rival = yield* jobs(peer, 'reference')
  const reference = yield* jobs(owner, 'reference', slow(n => Effect.gen(function* () {
    trace.push(yield* rival.take(delivered))
    return n
  })))
  yield* reference.offer(7, { id: 'job' })
  trace.push(yield* reference.take(delivered))
  assert.deepEqual(trace, [['job', 7, 2], ['job', 7, 1]])

  // Exercise both permanent rejection paths without cancellation first.
  const bad = yield* jobs(owner, 'dispatch', Schema.Boolean)
  yield* bad.offer(true, { id: 'syntax' })
  yield* sql`UPDATE effect_queue SET element='{' WHERE id='syntax'`
  yield* bad.offer(true, { id: 'type' })
  run = promisify(execFile)(process.env.DERP || 'bin/derp', [
    'miri', '--test', '-I', 'libs/persistence', '-I', 'libs/sql', '-I', 'libs/postgres',
    '-I', 'libs/sqlite', 'libs/persistence/tests/queue_dispatch_pg.derp', '--filter', 'queue_dispatch_pg'
  ], { env, timeout: 60000 })
  const child = Effect.promise(() => run)
  const ready = name => Effect.gen(function* () {
    while (!(yield* sql`SELECT 1 FROM decoding WHERE queue_name=${name}`).length) yield* Effect.sleep(10)
    return yield* jobs(peer, name)
  })
  const dispatch = yield* Effect.raceFirst(ready('dispatch'), child)
  assert.deepEqual(yield* dispatch.take(delivered), ['job', 7, 2])

  // Keep the new UUID live until after the cancelled owner tries to refund.
  const held = yield* Effect.raceFirst(ready('held'), child)
  const release = yield* Deferred.make()
  const second = yield* Effect.forkChild(held.take((item, meta) =>
    Effect.andThen(Deferred.await(release), delivered(item, meta))))
  const { stdout } = yield* child
  assert.match(stdout, /^PASS queue_dispatch_pg$/m)
  const [live] = yield* sql`SELECT state, attempts, acquired_by<>token AS replaced FROM effect_queue
    JOIN decoding USING(queue_name) WHERE queue_name='held'`
  assert.deepEqual([live.state, live.attempts, live.replaced], ['pending', 2, true])
  yield* Deferred.succeed(release, undefined)
  assert.deepEqual(yield* Fiber.join(second), ['job', 7, 2])

  const rows = yield* sql`SELECT queue_name, id, state, attempts, acquired_by, acquired_at
    FROM effect_queue ORDER BY queue_name, id`
  assert.deepEqual(rows.map(r => [r.queue_name, r.id, r.state, r.attempts, r.acquired_by, r.acquired_at]), [
    ['dispatch', 'cancel', 'completed', 1, null, null],
    ['dispatch', 'job', 'completed', 2, null, null],
    ['dispatch', 'reject', 'completed', 1, null, null],
    ['dispatch', 'slow', 'completed', 1, null, null],
    ['dispatch', 'syntax', 'failed', 1, null, null],
    ['dispatch', 'type', 'failed', 1, null, null],
    ['held', 'job', 'completed', 2, null, null],
    ['interrupt', 'job', 'completed', 1, null, null],
    ['reference', 'job', 'completed', 2, null, null]
  ])
  const native = yield* sql`SELECT id, state, attempts::int AS attempts, lease FROM derp_jobs ORDER BY id`
  assert.deepEqual(native.map(r => [r.id, r.state, r.attempts, r.lease]), [
    ['cancel', 2, 1, null], ['job', 2, 2, null], ['reject', 2, 1, null], ['slow', 2, 1, null]
  ])
  const renewed = yield* sql`SELECT id FROM refreshes WHERE queue_name='dispatch' ORDER BY id`
  assert.deepEqual(renewed.filter(r => r.id !== 'slow').map(r => r.id), ['cancel', 'reject'])
  assert.ok(renewed.filter(r => r.id === 'slow').length >= 3)
  process.stdout.write(stdout)
  console.log('PASS Effect 4.2.1 PostgreSQL decode renewal, takeover and cancellation')
})
try {
  pg('initdb', '-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=' + env.PGUSER,
    '--auth-local=trust', '--auth-host=reject')
  pg('pg_ctl', '-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start')
  await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.timeout(75000)))
} finally {
  if (run) {
    if (run.child.exitCode === null) run.child.kill()
    await run.catch(() => {})
  }
  if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
  rmSync(dir, { recursive: true, force: true })
}
