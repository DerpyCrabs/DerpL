// Run both decoders against a real Effect SQL queue on a private socket.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Effect, Fiber, Layer, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { DurableQueue, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))

const dir = mkdtempSync('/tmp/derpl-dispatch-')
const data = join(dir, 'data')
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PG')))
Object.assign(env, { PGHOST: dir, PGPORT: '5432', PGUSER: 'dispatch', DERP_WORKFLOW_DISPATCH_PG: 'dbname=postgres' })
function pg(name, ...args) {
  const local = resolve('target/pg/usr/bin', name)
  execFileSync(existsSync(local) ? local : name, args, { env, stdio: ['ignore', 'ignore', 'inherit'] })
}

const config = { pollInterval: 5, lockExpiration: 1000, lockRefreshInterval: 60000 }
const jobs = payload => DurableQueue.make({ name: 'dispatch', payload, idempotencyKey: String, success: Schema.Int })
const queue = jobs(Schema.Int)
const flow = Workflow.make('Dispatch', {
  payload: { n: Schema.Int }, idempotencyKey: ({ n }) => String(n), success: Schema.Int
})
const service = flow.toLayer(({ n }) => DurableQueue.process(queue, n))
const deps = Layer.merge(WorkflowEngine.layerMemory, Queue.layer.pipe(Layer.provide(Queue.layerStoreSql(config))))
const calls = []
let run
const scenario = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const completed = n => Effect.gen(function* () {
    while ((yield* sql`SELECT sequence FROM effect_queue WHERE state='completed'`).length < n) yield* Effect.sleep(5)
  })
  // Stop the peer before offering another job. This keeps the order
  // independent of poll intervals, thread scheduling and machine speed.
  const compete = (n, ready) => Effect.scoped(Effect.gen(function* () {
    while (!(yield* ready).length) {
      yield* Effect.sleep(5)
    }
    const store = yield* Queue.makeStorageSql(config)
    const factory = yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, store))
    yield* Effect.forkScoped(DurableQueue.makeWorker(queue, value => Effect.sync(() => {
      calls.push(['peer', value])
      return value + 2
    })).pipe(Effect.provideService(Queue.PersistedQueueFactory, factory)))
    yield* completed(n)
  }))

  const takeover = n => compete(n, sql`SELECT sequence FROM effect_queue WHERE acquired_at='2000-01-01' AND attempts=1`)

  // The reference still enters the stale handler. Observe the actual
  // deferred result and the completed row independently of that call.
  const slow = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
    encode: Effect.succeed,
    decode: value => Effect.gen(function* () {
      yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01' WHERE attempts=1 AND acquired_by IS NOT NULL`
      yield* completed(1)
      return value
    })
  })))
  yield* flow.execute({ n: 40 }, { discard: true })
  const first = yield* Effect.forkChild(DurableQueue.makeWorker(jobs(slow), value => Effect.sync(() => {
    calls.push(['stale', value])
    return -1
  })))
  yield* takeover(1)
  while (calls.length < 2) yield* Effect.sleep(5)
  yield* Fiber.interrupt(first)
  assert.deepEqual(calls, [['peer', 40], ['stale', 40]])
  assert.equal(yield* flow.execute({ n: 40 }), 42)

  yield* flow.execute({ n: 41 }, { discard: true })
  run = promisify(execFile)(process.env.DERP || 'bin/derp', [
    'miri', '--test', '-I', 'libs/workflow', '-I', 'libs/persistence', '-I', 'libs/sql',
    '-I', 'libs/postgres', '-I', 'libs/sqlite', 'libs/workflow/tests/stored_dispatch.derp', '--filter', 'stored_dispatch'
  ], { env, timeout: 60000 })
  const child = Effect.promise(() => run)
  yield* Effect.raceFirst(takeover(2), child)
  assert.equal(yield* flow.execute({ n: 41 }), 43)
  yield* sql`CREATE TABLE refreshes(token uuid, at timestamp)`
  yield* sql.unsafe(`CREATE FUNCTION observe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO refreshes VALUES (NEW.acquired_by, NEW.acquired_at); RETURN NEW; END $$`)
  yield* sql.unsafe(`CREATE TRIGGER refresh AFTER UPDATE OF acquired_at ON effect_queue FOR EACH ROW
    WHEN (OLD.acquired_by=NEW.acquired_by) EXECUTE FUNCTION observe()`)
  yield* flow.execute({ n: 42 }, { discard: true })
  // Start the competing Effect worker after DerpL holds the refunded job.
  yield* Effect.raceFirst(compete(3, sql`SELECT 1 FROM refreshes`), child)
  const { stdout } = yield* child
  assert.match(stdout, /Decoder returned after deadline/)
  assert.match(stdout, /Workflow lease renewed during decode/)
  assert.equal((yield* sql`SELECT DISTINCT token FROM refreshes`).length, 1)
  assert.match(stdout, /^PASS stored_dispatch$/m)
  assert.match(stdout, /Effect peer completed during DerpL decode/)
  assert.deepEqual(calls, [['peer', 40], ['stale', 40], ['peer', 41]])
  const rows = yield* sql`SELECT id, element, state, attempts, acquired_by FROM effect_queue ORDER BY sequence`
  assert.deepEqual(rows.map(r => [JSON.parse(r.element).payload, r.state, r.attempts, r.acquired_by]), [
    [40, 'completed', 2, null], [41, 'completed', 2, null], [42, 'completed', 1, null]
  ])
  const replies = yield* sql`SELECT name, payload FROM derp_deferreds`
  assert.deepEqual(replies.map(r => [r.name, JSON.parse(r.payload)]), [
    ['DurableQueue/dispatch/' + rows[2].id, { _tag: 'Success', value: 44 }]
  ])
  console.log('Effect 4.2.1 PostgreSQL: peer then stale handler, DerpL: peer only, refund then live reply 44')
  process.stdout.write(stdout)
})
try {
  pg('initdb', '-D', data, '--no-sync', '--locale=C', '--encoding=UTF8', '--username=' + env.PGUSER,
    '--auth-local=trust', '--auth-host=reject')
  pg('pg_ctl', '-D', data, '-l', join(dir, 'log'), '-o', `-h '' -k ${dir} -p 5432`, '-w', 'start')
  await Effect.runPromise(scenario.pipe(Effect.provide(service.pipe(Layer.provideMerge(deps))),
    Effect.provide(PgClient.layer({ path: join(dir, '.s.PGSQL.5432'), database: 'postgres', username: env.PGUSER })),
    Effect.scoped, Effect.timeout(70000)))
} finally {
  if (run) {
    if (run.child.exitCode === null) run.child.kill()
    await run.catch(() => {})
  }
  if (existsSync(join(data, 'postmaster.pid'))) pg('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
  rmSync(dir, { recursive: true, force: true })
}
