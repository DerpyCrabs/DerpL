// One Miri process between live Effect producers and consumers on both drivers.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Deferred, Duration, Effect, Exit, Fiber, Schedule, Schema } = await import(req.resolve('effect'))
const { KeyValueStore, Persistable, PersistedQueue: Queue, Persistence } = await import(req.resolve('effect/persistence'))
const { SqlClient, Migrator } = await import(req.resolve('effect/sql'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')

const Key = Persistable.Class()('Receipt', { primaryKey: ({ id }) => id, success: Schema.Int, error: Schema.Int })
const key = id => new Key({ id })
const stores = before => Effect.gen(function* () {
  for (const [storeId, rawLayer, typedLayer] of [
    ['a.b:%_', Persistence.layerBackingSql, Persistence.layerSql],
    ['shard-"2', Persistence.layerBackingSqlMultiTable, Persistence.layerSqlMultiTable],
    ['A:%_', Persistence.layerBackingKvs, Persistence.layerKvs]
  ]) {
    const run = Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const raw = yield* (yield* Persistence.BackingPersistence).make(storeId)
        if (before) yield* raw.set('raw', { n: 5 }, undefined)
        else assert.deepEqual(yield* raw.get('raw'), { n: 6 })
      }).pipe(Effect.provide(rawLayer))
      yield* Effect.gen(function* () {
        const store = yield* (yield* Persistence.Persistence).make({ storeId })
        if (before) yield* store.setMany([[key('ok'), Exit.succeed(17)], [key('error'), Exit.fail(9)]])
        else {
          const values = yield* store.getMany(['ok', 'error', 'expired', 'rolled', 'ok'].map(key))
          assert.deepEqual(values, [Exit.fail(9), Exit.succeed(17), undefined, undefined, Exit.fail(9)])
        }
      }).pipe(Effect.provide(typedLayer))
    })
    yield* storeId === 'A:%_' ? run.pipe(Effect.provide(KeyValueStore.layerSql())) : run
  }
})

const config = { pollInterval: 10, lockExpiration: 1000, lockRefreshInterval: 60000 }
const jobs = (factory, name) => factory.make({ name, schema: Schema.Int, maxAttempts: 3, retrySchedule: Schedule.spaced(1) })
const take = q => q.take((item, meta) => Effect.succeed([meta.id, item, meta.attempts])).pipe(Effect.timeout(4000))
const token = '00000000-0000-4000-8000-000000000002'
const fresh = 'new-"jobs'
const history = pg => pg ? ['create_table', 'upgrade_schema', 'widen_sequence'] : ['create_table', 'upgrade_schema']

function seed(sql, pg) {
  return Effect.gen(function* () {
    yield* stores(true)
    const loader = yield* Queue.migrationsSql({ tableName: 'legacy' })
    assert.deepEqual(loader.map(row => row[1]), history(pg))
    yield* Migrator.make({})({ table: 'legacy_migrations', loader: Effect.succeed(loader.slice(0, 1)) })
    yield* sql`INSERT INTO legacy(id,queue_name,element,completed,attempts,acquired_at,acquired_by,created_at,updated_at)
      VALUES ('prior','old','12',FALSE,1,'2000-01-01',${token},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
    yield* Effect.void.pipe(Effect.provide(Queue.layerMigrationsSql()))
    const store = yield* Queue.makeStorageSql(config)
    const factory = yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, store))
    const trace = []
    for (const name of ['reference', 'in']) {
      const q = yield* jobs(factory, name)
      yield* q.offer(1, { id: 'broken' })
      yield* sql`UPDATE effect_queue SET element='{' WHERE queue_name=${name} AND id='broken'`
      yield* (yield* factory.make({ name, schema: Schema.Boolean })).offer(true, { id: 'wrong' })
      yield* q.offer(7, { id: 'job' })
      yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01',acquired_by=${token},attempts=1
        WHERE queue_name=${name} AND id='job'`
      if (name === 'in') continue
      const record = effect => q.take((value, meta) => {
        trace.push(value * 10 + meta.attempts)
        return effect
      })
      const started = yield* Deferred.make()
      const active = yield* Effect.forkChild(record(Effect.andThen(Deferred.succeed(started, undefined), Effect.never)))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(active)
      assert.equal(yield* Effect.flip(record(Effect.fail(503))), 503)
      yield* record(Effect.void)
      yield* q.offer(8, { id: 'job', deduplicate: 'untilExecuted' })
      yield* record(Effect.void)
      yield* q.offer(5, { id: 'next' })
      assert.equal(yield* Effect.flip(record(Effect.fail(503))), 503)
      if (pg) {
        yield* q.offer(9, { id: 'takeover' })
        yield* sql`UPDATE effect_queue SET attempts=1,acquired_at='2000-01-01',acquired_by=${token} WHERE id='takeover'`
        yield* record(Effect.void)
      }
      yield* sql`DELETE FROM effect_queue WHERE queue_name='reference'`
    }
    const reuse = yield* jobs(factory, 'reuse')
    yield* reuse.offer(3, { id: 'retained' })
    yield* take(reuse)
    const [retained] = yield* sql`SELECT sequence FROM effect_queue WHERE id='retained'`
    for (const [name, value] of [['stale', 4], ['exhausted', 6], ['retry', 5]]) {
      yield* (yield* jobs(factory, name)).offer(value, { id: name })
    }
    yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01',acquired_by=${token},attempts=1 WHERE id='exhausted'`
    yield* sql`CREATE TABLE refreshes(n INTEGER)`
    if (pg) {
      yield* sql.unsafe("CREATE FUNCTION seen() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO refreshes VALUES (1); RETURN NEW; END $$")
      yield* sql.unsafe("CREATE TRIGGER refresh AFTER UPDATE OF acquired_at ON effect_queue FOR EACH ROW WHEN (OLD.acquired_by=NEW.acquired_by AND NEW.id='job') EXECUTE FUNCTION seen()")
      yield* sql`CREATE ROLE queue_worker LOGIN`
      yield* sql`GRANT SELECT, INSERT, UPDATE, DELETE ON effect_queue TO queue_worker`
      yield* sql`GRANT INSERT ON refreshes TO queue_worker`
      yield* sql`GRANT USAGE ON SEQUENCE effect_queue_sequence_seq TO queue_worker`
    } else {
      yield* sql.unsafe("CREATE TRIGGER refresh AFTER UPDATE OF acquired_at ON effect_queue WHEN OLD.acquired_by=NEW.acquired_by AND NEW.id='job' BEGIN INSERT INTO refreshes VALUES (1); END")
    }
    return { trace, seq: Number(retained.sequence) }
  }).pipe(Effect.scoped)
}

function verify(sql, pg, reference) {
  return Effect.gen(function* () {
    yield* stores(false)
    for (const name of ['legacy', fresh]) {
      const rows = yield* sql`SELECT name FROM ${sql(name + '_migrations')} ORDER BY migration_id`
      assert.deepEqual(rows.map(row => row.name), history(pg))
    }
    assert.ok((yield* sql`SELECT n FROM refreshes`).length > 0)
    const [replacement] = yield* sql`SELECT sequence,element,last_failure FROM effect_queue WHERE id='retained'`
    assert.ok(Number(replacement.sequence) > reference.seq)
    assert.deepEqual([replacement.element, replacement.last_failure], ['8', null])
    assert.equal((yield* sql`SELECT id FROM effect_queue WHERE id='rolled'`).length, 0)
    const [delay] = pg
      ? yield* sql`SELECT visible_at >= created_at + INTERVAL '1 second' AS valid FROM effect_queue WHERE id='delayed'`
      : yield* sql`SELECT visible_at >= datetime(created_at,'+1 second') AS valid FROM effect_queue WHERE id='delayed'`
    assert.ok(delay.valid)
    const [retry] = pg
      ? yield* sql`SELECT visible_at >= updated_at + INTERVAL '1 second' AS valid FROM effect_queue WHERE id='retry'`
      : yield* sql`SELECT visible_at >= datetime(updated_at,'+1 second') AS valid FROM effect_queue WHERE id='retry'`
    assert.ok(retry.valid)
    yield* Effect.gen(function* () {
      const factory = yield* Queue.makeFactory
      const out = yield* jobs(factory, 'out')
      assert.deepEqual(yield* take(out), ['reply', 27, 1])
      assert.deepEqual(yield* take(out), ['delayed', 45, 1])
      assert.deepEqual(yield* take(yield* jobs(factory, 'retry')), ['retry', 5, 2])
      const [exhausted] = yield* sql`SELECT state, attempts, acquired_at, acquired_by, last_failure FROM effect_queue WHERE id='exhausted'`
      assert.deepEqual({ ...exhausted }, { state: 'failed', attempts: 1, acquired_at: null, acquired_by: null,
        last_failure: 'Lock expired after final attempt' })
    }).pipe(Effect.provide(Queue.layerStorageSql(config)))
    const upgraded = yield* Queue.makeStoreSql({ ...config, tableName: 'legacy' })
    const reader = yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, upgraded))
    assert.deepEqual(yield* take(yield* jobs(reader, 'old')), ['prior', 12, 2])
    if (pg) {
      const [serial] = yield* sql`SELECT pg_get_serial_sequence(${'"new-""jobs"'}, 'sequence') AS relation`
      yield* sql`SELECT setval(${serial.relation}::regclass, 2147483648)`
    }
    yield* Effect.gen(function* () {
      const factory = yield* Queue.makeFactory
      const q = yield* jobs(factory, 'fresh')
      assert.deepEqual(yield* take(q), ['fresh', 31, 1])
      yield* q.offer(32, { id: 'wide' })
      assert.deepEqual(yield* take(q), ['wide', 32, 1])
      const store = yield* Queue.PersistedQueueStore
      yield* store.cleanup({ timeToLive: Duration.zero, failedTimeToLive: Duration.zero })
      assert.equal((yield* sql`SELECT id FROM ${sql(fresh)}`).length, 0)
    }).pipe(Effect.provide(Queue.layerStoreSql({ ...config, tableName: fresh })))
  }).pipe(Effect.scoped)
}

const dir = mkdtempSync('/tmp/derpl-effect-sql-')
const file = join(dir, 'shared.sqlite')
const data = join(dir, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'queue_owner', DERP_QUEUE_EXCHANGE: file })
const pgTool = (name, args) => {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
}

try {
  pgTool('initdb', ['-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=queue_owner',
    '--auth-local=trust', '--auth-host=reject'])
  pgTool('pg_ctl', ['-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start'])
  const sqlite = await withSqlite(sql => seed(sql, false), file)
  await Effect.runPromise(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const postgres = yield* seed(sql, true)
    const factory = yield* Queue.makeFactory
    const q = yield* jobs(factory, 'held')
    yield* q.offer(9, { id: 'held' })
    const started = yield* Deferred.make()
    const active = yield* Effect.forkChild(q.take((item, meta) => {
      assert.deepEqual([item, meta.attempts], [9, 1])
      return Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
    }))
    yield* Deferred.await(started)
    yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01' WHERE id='held'`
    // The Effect owner remains scoped while Miri takes over the same row.
    const output = execFileSync('bin/derp', ['miri', '--test', '-I', 'libs/persistence', '-I', 'libs/sql',
      '-I', 'libs/postgres', '-I', 'libs/sqlite', 'libs/persistence/tests/effect_sql.derp', '--filter', 'effect_sql_exchange'],
    { env, encoding: 'utf8', timeout: 90000 })
    assert.match(output, /^PASS effect_sql_exchange$/m)
    assert.match(output, /^PASS effect_sql_exchange_concurrent_offers$/m)
    for (const reference of [sqlite, postgres]) assert.ok(output.split('\n').includes(reference.trace.join(',')), output)
    yield* Fiber.interrupt(active)
    const [row] = yield* sql`SELECT state,attempts,acquired_by FROM effect_queue WHERE id='held'`
    assert.deepEqual([row.state, row.attempts, row.acquired_by], ['completed', 2, null])
    yield* verify(sql, true, postgres)
    process.stdout.write(output)
  }).pipe(Effect.provide(Queue.layerStorageSql(config)), Effect.provide(PgClient.layer({
    path: join(dir, '.s.PGSQL.5432'), database: 'postgres', username: 'queue_owner'
  })), Effect.timeout(120000)))
  await withSqlite(sql => verify(sql, false, sqlite), file)
  console.log('PASS Effect 4.2.1 SQLite and PostgreSQL queue and store exchange')
} finally {
  if (existsSync(join(data, 'postmaster.pid'))) pgTool('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])
  rmSync(dir, { recursive: true, force: true })
}
