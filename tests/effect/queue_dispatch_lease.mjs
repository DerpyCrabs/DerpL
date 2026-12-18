import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { withSqlite } from './sql.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { PersistedQueue: Queue } = await import(req.resolve('effect/persistence'))
const config = { pollInterval: 5, lockExpiration: 1000, lockRefreshInterval: 60000 }
const factory = (options = config) => Effect.gen(function* () {
  const store = yield* Queue.makeStorageSql(options)
  return yield* Queue.makeFactory.pipe(Effect.provideService(Queue.PersistedQueueStore, store))
})
const dir = mkdtempSync(join(tmpdir(), 'queue-dispatch-'))
const file = join(dir, 'jobs.sqlite')
let run
try {
  await withSqlite(sql => Effect.gen(function* () {
    yield* Effect.void.pipe(Effect.provide(Queue.layerMigrationsSql()))
    yield* sql`CREATE TABLE refreshes(name TEXT)`
    yield* sql.unsafe(`CREATE TRIGGER refresh AFTER UPDATE OF acquired_at ON effect_queue
      WHEN OLD.acquired_by=NEW.acquired_by AND NEW.id='live'
      BEGIN INSERT INTO refreshes VALUES (NEW.queue_name); END`)
    // Effect adds a claim to the refresh set before handing it to the decoder.
    yield* Effect.scoped(Effect.gen(function* () {
      const active = yield* factory({ ...config, lockRefreshInterval: 10 })
      const waiting = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
        encode: n => Effect.succeed(n),
        decode: n => Effect.gen(function* () {
          while (!(yield* sql`SELECT 1 FROM refreshes WHERE name='active'`).length) yield* Effect.sleep(5)
          return n
        }).pipe(Effect.timeout(3000))
      })))
      const live = yield* active.make({ name: 'active', schema: waiting })
      yield* live.offer(9, { id: 'live' })
      assert.equal(yield* live.take((n, meta) => Effect.succeed(n * 10 + meta.attempts)), 91)
    }))
    yield* sql`PRAGMA busy_timeout=1000`
    const peer = yield* factory()
    const take = name => Effect.gen(function* () {
      const q = yield* peer.make({ name, schema: Schema.Int, maxAttempts: 2 })
      const delivered = yield* q.take((n, meta) => Effect.succeed([meta.id, n, meta.attempts]))
      assert.deepEqual(delivered, ['job', 7, 2])
      return delivered[2]
    })
    // The second store finishes inside the first store's schema decoder.
    // 4.2.1 fences settlement, but still invokes the first handler.
    const trace = []
    const schema = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transformEffect({
      encode: n => Effect.succeed(n),
      decode: n => Effect.gen(function* () {
        yield* sql`UPDATE effect_queue SET acquired_at='2000-01-01' WHERE queue_name='reference' AND acquired_by IS NOT NULL`
        trace.push(yield* take('reference'))
        return n
      })
    })))
    const owner = yield* factory()
    const q = yield* owner.make({ name: 'reference', schema, maxAttempts: 2 })
    yield* q.offer(7, { id: 'job' })
    yield* q.take((n, meta) => Effect.sync(() => trace.push(meta.attempts)))
    assert.deepEqual(trace, [2, 1])

    // Wait for the DerpL decoder to backdate its claim before starting the
    // real Effect peer. Race the wait with early compiler or test failures.
    run = promisify(execFile)(process.env.DERP || 'bin/derp', [
      'miri', '--test', '-I', 'libs/persistence', '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
      'libs/persistence/tests/queue_dispatch.derp', '--filter', 'queue_dispatch_'
    ], { env: { ...process.env, DERP_QUEUE_DISPATCH_DB: file }, timeout: 60000 })
    const child = Effect.promise(() => run)
    const ready = Effect.gen(function* () {
      while (!(yield* sql`SELECT 1 FROM effect_queue WHERE queue_name='shared' AND acquired_at='2000-01-01'`).length) {
        yield* Effect.sleep(10)
      }
    })
    yield* Effect.raceFirst(ready, child)
    yield* take('shared')
    const { stdout } = yield* child
    assert.match(stdout, /^PASS queue_dispatch_native$/m)
    assert.match(stdout, /^PASS queue_dispatch_shared$/m)
    assert.match(stdout, /shared peer completed during decode/)
    assert.match(stdout, /native peer completed during decode/)
    // With a 60-second interval the fast DerpL handler can only have
    // refreshed the live row synchronously, before dispatch.
    assert.equal((yield* sql`SELECT 1 FROM refreshes WHERE name='shared'`).length, 1)
    const rows = yield* sql`SELECT state, attempts, acquired_by FROM effect_queue WHERE id='job' ORDER BY sequence`
    assert.deepEqual(rows.map(r => [r.state, r.attempts, r.acquired_by]), [
      ['completed', 2, null], ['completed', 2, null]
    ])
    process.stdout.write(stdout)
  }), file, [], 70000)
} finally {
  if (run) {
    if (run.child.exitCode === null) run.child.kill()
    await run.catch(() => {})
  }
  rmSync(dir, { recursive: true, force: true })
}
