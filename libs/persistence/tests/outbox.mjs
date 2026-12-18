// Run from the repository root with target/effect-reference/node_modules.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { withSqlite } from '../../../tests/effect/sql.mjs'

const req = createRequire(resolve(process.argv[2], '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Deferred, Effect, Fiber, Schema } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))

function run(driver, dir, scenario) {
  if (driver === 'sqlite') return withSqlite(scenario, join(dir, 'jobs.sqlite'))
  return Effect.runPromise(Effect.flatMap(SqlClient.SqlClient, scenario).pipe(
    Effect.scoped, Effect.provide(PgClient.layer({
      path: join(dir, '.s.PGSQL.5432'), database: 'postgres', username: 'outbox'
    })), Effect.timeout(15000)))
}

const jobs = Effect.gen(function* () {
  const store = yield* Queue.makeStorageSql({ pollInterval: 10, lockExpiration: 1000, lockRefreshInterval: 60000 })
  const factory = yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, store))
  return yield* factory.make({ name: 'invoice', schema: Schema.Int })
})

const publish = sql => Effect.gen(function* () {
  yield* Effect.void.pipe(Effect.provide(Queue.layerMigrationsSql()))
  const q = yield* jobs
  yield* sql`CREATE TABLE orders(id INTEGER PRIMARY KEY)`
  const send = value => sql.withTransaction(Effect.gen(function* () {
    const context = yield* sql.transactionService
    yield* sql.afterCommit(Effect.andThen(Effect.sync(() => {
      console.log(value === 7 ? 'committed' : 'unexpected rollback hook')
    }), Effect.never))
    yield* sql.withTransaction(Effect.gen(function* () {
      yield* q.offer(value, { id: 'event' })
      yield* sql`INSERT INTO orders VALUES (1)`
    }))
    assert.equal(yield* sql.transactionService, context)
    assert.equal((yield* sql`SELECT id FROM orders`).length, 1)
    assert.equal((yield* sql`SELECT element FROM effect_queue`)[0].element, String(value))
    if (value !== 7) return yield* Effect.fail('rollback')
  }))
  assert.equal(yield* Effect.flip(send(3)), 'rollback')
  assert.equal((yield* sql`SELECT id FROM orders`).length, 0)
  assert.equal((yield* sql`SELECT id FROM effect_queue`).length, 0)
  yield* send(7)
})

const recover = (driver, dir) => sql => Effect.gen(function* () {
  const q = yield* jobs
  const trace = [(yield* sql`SELECT id FROM orders`).length]
  yield* q.offer(99, { id: 'event' })
  const acquired = yield* Deferred.make()
  const release = yield* Deferred.make()
  const first = yield* Effect.forkChild(q.take((value, meta) => Effect.gen(function* () {
    trace.push(value * 10 + meta.attempts)
    yield* Deferred.succeed(acquired, undefined)
    yield* Deferred.await(release)
  })))
  yield* Deferred.await(acquired)
  // Deterministic expiry without waiting for a real lease timeout.
  const owner = sql => sql`SELECT acquired_by FROM effect_queue WHERE id='event'`.pipe(
    Effect.map(([row]) => row.acquired_by))
  const old = yield* owner(sql)
  yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01' WHERE id='event'`
  yield* Effect.promise(() => run(driver, dir, peer => Effect.gen(function* () {
    const other = yield* jobs
    yield* other.take((value, meta) => Effect.gen(function* () {
      trace.push(value * 10 + meta.attempts)
      const live = yield* owner(peer)
      assert.ok(live && live !== old)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      assert.equal(yield* owner(peer), live)
    }))
  })))
  yield* q.offer(99, { id: 'event' })
  const rows = yield* sql`SELECT state,attempts,element,acquired_by FROM effect_queue`
  assert.deepEqual(rows.map(r => [r.state, r.attempts, r.element, r.acquired_by]), [['completed', 2, '7', null]])
  assert.deepEqual(trace, [1, 71, 72])
  return trace.join(',')
})

const miri = ['miri', '--test', '-I', 'libs/persistence', '-I', 'libs/sql',
  '-I', 'libs/postgres', '-I', 'libs/sqlite', 'libs/persistence/tests/outbox.derp', '--filter', 'outbox_commit']

async function crash(command, args, env) {
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 60000 })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    output += chunk
    if (/^committed$/m.test(output)) child.kill('SIGKILL')
  })
  const [code, signal] = await once(child, 'close')
  assert.match(output, /^committed$/m, `${command} exited ${code ?? signal}: ${output}`)
  assert.equal(signal, 'SIGKILL')
}

async function compare() {
  const dir = mkdtempSync('/tmp/derpl-outbox-')
  const data = join(dir, 'data')
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PG|DERP_OUTBOX_)/.test(k)))
  Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'outbox', DERP_OUTBOX_FILE: join(dir, 'jobs.sqlite') })
  const pg = (name, args) => {
    const path = resolve('target/pg/usr/bin', name)
    execFileSync(existsSync(path) ? path : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
  }
  try {
    pg('initdb', ['-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=outbox',
      '--auth-local=trust', '--auth-host=reject'])
    pg('pg_ctl', ['-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start'])
    const traces = []
    for (const driver of ['sqlite', 'postgres']) {
      await crash(process.execPath, [process.argv[1], process.argv[2], driver, dir], env)
      traces.push(await run(driver, dir, recover(driver, dir)))
      await crash('bin/derp', miri, { ...env, DERP_OUTBOX_PRODUCER: driver })
    }
    const output = execFileSync('bin/derp', miri, { env, encoding: 'utf8', timeout: 60000 })
    assert.match(output, /^PASS outbox_commit$/m)
    assert.deepEqual(output.split('\n').filter(line => /^\d+,/.test(line)), traces)
    process.stdout.write(output)
    console.log('PASS Effect 4.2.1 and native outbox on SQLite and PostgreSQL')
  } finally {
    if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', ['-D', data, '-m', 'immediate', '-w', 'stop'])
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[3] === 'sqlite' || process.argv[3] === 'postgres') await run(process.argv[3], process.argv[4], publish)
else await compare()
