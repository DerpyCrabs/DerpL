// Retire an activation after its activity reply is durable. Rebuild all
// runner state from PostgreSQL, then join the same run twice during replay.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { withPostgres } from './postgres.mjs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Activity, Workflow } = await import(req.resolve('effect/workflow'))
const { ClusterWorkflowEngine, SingleRunner } = await import(req.resolve('effect/cluster'))
const { Digest } = await import(req.resolve('effect/crypto'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))

const flow = Workflow.make('Restart', {
  payload: { amount: Schema.Int }, idempotencyKey: () => 'order', success: Schema.Int
})
const original = { amount: 40 }
const trace = []
const parallel = Workflow.make('ParallelDispatch', {
  payload: { key: Schema.String }, idempotencyKey: ({ key }) => key, success: Schema.Int
})
const entered = Deferred.makeUnsafe()
const release = Deferred.makeUnsafe()
const dispatch = parallel.toLayer(({ key }) => Effect.gen(function* () {
  if (key === 'other') return 41
  yield* Deferred.succeed(entered, undefined)
  return (yield* Deferred.await(release)) + 1
}))
const runner = (connection, first, program) => {
  const ready = Deferred.makeUnsafe()
  const finish = Deferred.makeUnsafe()
  const handler = flow.toLayer(({ amount }, id) => Effect.gen(function* () {
    assert.equal(amount, original.amount)
    trace.push('enter')
    const value = yield* Activity.make({ name: 'reserve', success: Schema.Int,
      execute: Effect.sync(() => { trace.push('reserve'); return amount + 1 }) })
    trace.push(value)
    yield* Workflow.addFinalizer(() => Effect.gen(function* () {
      assert(Option.isNone(yield* flow.poll(id)))
      trace.push('finalize')
    }))
    yield* Deferred.succeed(ready, undefined)
    yield* Deferred.await(finish)
    return value + 1
  }).pipe(Effect.onExit(exit => Effect.sync(() => {
    assert(first ? Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) : Exit.isSuccess(exit))
    trace.push('release')
  }))))
  const cluster = SingleRunner.layer({ shardingConfig: {
    shardsPerGroup: 1, entityMessagePollInterval: Duration.millis(20),
    entityReplyPollInterval: Duration.millis(10), entityTerminationTimeout: Duration.millis(100)
  } })
  return Effect.runPromise(program(ready, finish).pipe(
    Effect.provide(Layer.merge(handler, dispatch).pipe(Layer.provideMerge(ClusterWorkflowEngine.layer), Layer.provide(cluster))),
    Effect.provide(Digest.layerWebCrypto),
    Effect.provide(PgClient.layer(connection)),
    Effect.timeout(15000)))
}

await withPostgres(async (env, connection) => {
  const id = await runner(connection, true, ready => Effect.gen(function* () {
    const id = yield* flow.execute(original, { discard: true })
    yield* Deferred.await(ready)
    assert.equal(yield* flow.execute({ amount: 91 }, { discard: true }), id)
    const sql = yield* SqlClient.SqlClient
    const saved = yield* sql`SELECT tag, processed FROM cluster_messages WHERE entity_id=${id} ORDER BY tag`
    assert.deepEqual(saved.map(r => [r.tag, r.processed]), [['activity', true], ['run', false]])
    assert(Option.isNone(yield* flow.poll(id)))
    return id
  }))
  assert.deepEqual(trace, ['enter', 'reserve', 41, 'release'])
  const shared = await runner(connection, false, (ready, finish) => Effect.gen(function* () {
    const input = { amount: 77 }
    const calls = yield* Effect.forkChild(Effect.all([flow.execute(input), flow.execute(input)], { concurrency: 2 }))
    yield* Deferred.await(ready)
    assert.equal(yield* flow.execute(input, { discard: true }), id)
    assert.equal(calls.pollUnsafe(), undefined)
    assert(Option.isNone(yield* flow.poll(id)))
    yield* Deferred.succeed(finish, undefined)
    trace.push(...yield* Fiber.join(calls))
    const result = Option.getOrThrow(yield* flow.poll(id))
    assert.equal(result._tag, 'Complete')
    assert(Exit.isSuccess(result.exit))
    trace.push(result.exit.value)
    assert.equal(yield* flow.execute({ amount: -1 }), result.exit.value)
    const waiting = yield* Effect.forkChild(parallel.execute({ key: 'waiting' }))
    yield* Deferred.await(entered)
    const other = yield* parallel.execute({ key: 'other' })
    assert.equal(waiting.pollUnsafe(), undefined)
    yield* Deferred.succeed(release, other)
    return [other, yield* Fiber.join(waiting)]
  }))
  assert.deepEqual(trace, ['enter', 'reserve', 41, 'release', 'enter', 41, 'release', 'finalize', 42, 42, 42])
  assert.deepEqual(shared, [41, 42])
  console.log('Effect 4.2.1 PostgreSQL', id, trace.join(','), shared.join('/'))
  const output = execFileSync('bin/derp', ['miri', '--test', '-I', 'libs/workflow', '-I', 'libs/persistence',
    '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
    'libs/workflow/tests/sql_restart.derp'],
  { env, encoding: 'utf8', timeout: 90000 })
  assert.match(output, /^PASS workflow_sql_restart$/m)
  assert.match(output, /^PASS workflow_sql_timer_order$/m)
  assert(output.split('\n').includes(id) && output.split('\n').includes(trace.join(',')), output)
  assert.match(output, /^PASS workflow_sql_dispatch$/m)
  assert.match(output, /^PASS workflow_sql_dispatch_group$/m)
  assert.match(output, /^PASS workflow_sql_dispatch_retire$/m)
  assert.match(output, /^retired\/41\/42$/m)
  assert(output.split('\n').includes('parallel/' + shared.join('/')), output)
  assert.match(output, /^dispatch\/42\/41$/m)
  process.stdout.write(output)
  const handoff = execFileSync('bin/derp', ['miri', '--test', '-I', 'libs/workflow', '-I', 'libs/persistence',
    '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
    'libs/workflow/tests/workers.derp', '--filter', 'active_lease'],
  { env, encoding: 'utf8', timeout: 90000 })
  assert.match(handoff, /^PASS active_lease$/m)
  process.stdout.write(handoff)
})
