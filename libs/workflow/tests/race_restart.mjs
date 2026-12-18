// Retire the runner after both race checkpoints, before the run has a reply.
// Redeliver just the losing activity to an owner that never registers its body.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { withPostgres } from './postgres.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
for (const name of ['effect', '@effect/sql-pg']) assert.equal(req(name + '/package.json').version, '4.2.1')
const { Cause, Deferred, Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { ClusterWorkflowEngine, MessageStorage, ShardingConfig, SingleRunner, Snowflake, SqlMessageStorage } =
  await import(req.resolve('effect/cluster'))
const { Digest } = await import(req.resolve('effect/crypto'))
const { SqlClient } = await import(req.resolve('effect/sql'))
const { PgClient } = await import(req.resolve('@effect/sql-pg'))

const types = { success: Schema.Int, error: Schema.Int }
const flow = Workflow.make('RaceRestart', { payload: {}, idempotencyKey: () => 'order', ...types })
const trace = []
const parked = DurableDeferred.make('parked', types)
const other = DurableDeferred.make('other', types)
const interrupt = exit => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)

await withPostgres(async (env, connection) => {
  const run = program => Effect.runPromise(program.pipe(
    Effect.provide(Digest.layerWebCrypto), Effect.provide(PgClient.layer(connection)), Effect.timeout(15000)))
  const runner = (first, program) => {
    const ready = Deferred.makeUnsafe()
    const finish = Deferred.makeUnsafe()
    let turns = 0
    const slowDone = Deferred.makeUnsafe()
    const slow = Activity.make({ name: 'slow', ...types, execute: Effect.gen(function* () {
      trace.push('slow')
      const activity = yield* WorkflowEngine.WorkflowInstance
      activity.completedDeferreds.add('private')
      return yield* DurableDeferred.await(parked)
    }).pipe(Effect.ensuring(Deferred.succeed(slowDone, undefined))) })
    const fast = Activity.make({ name: 'fast', ...types, execute: Effect.gen(function* () {
      yield* Deferred.await(slowDone)
      assert(!(yield* WorkflowEngine.WorkflowInstance).completedDeferreds.has('private'))
      trace.push('fast')
      return 41
    }) })
    const handler = flow.toLayer((_, id) => Effect.gen(function* () {
      const instance = yield* WorkflowEngine.WorkflowInstance
      const state = instance.activityState
      const turn = ++turns
      assert.equal(state.latch.isOpen(), false)
      assert.equal(instance.completedDeferreds.size, 0)
      assert.equal(instance.awaitedDeferreds.size, 0)
      trace.push('enter')
      yield* Workflow.provideScope(Effect.addFinalizer(exit => Effect.sync(() => {
        assert(turn === 1 ? Exit.isSuccess(exit) : interrupt(exit))
        trace.push(first ? 'abandon' : turn === 1 ? 'superseded' : 'close')
      })))
      const value = yield* Activity.raceAll('pay', [slow, fast])
      assert(state.latch.isOpen() && state.count === 0)
      assert.equal(instance.completedDeferreds.has('raceAll/Activity/pay'), first)
      assert(!instance.completedDeferreds.has('private'))
      trace.push(value)
      const total = yield* DurableDeferred.raceAll({ name: 'total', ...types, effects: [
        DurableDeferred.await(other), Effect.sync(() => { trace.push('add'); return value + 1 })
      ] })
      assert.equal(instance.completedDeferreds.has('raceAll/total'), first)
      assert.equal(instance.awaitedDeferreds.size, 0)
      trace.push(total)
      yield* Workflow.addFinalizer(exit => Effect.gen(function* () {
        if (Exit.isSuccess(exit)) return
        assert(interrupt(exit) && instance.interrupted)
        assert(Option.isNone(yield* flow.poll(id)))
        trace.push('undo')
      }))
      yield* Deferred.succeed(ready, undefined)
      yield* Deferred.await(finish)
      if (turn === 1) return yield* Workflow.suspend(instance)
      return yield* Activity.make({ name: 'fresh', ...types,
        execute: Effect.sync(() => { trace.push('unexpected'); return 0 }) })
    }))
    const cluster = SingleRunner.layer({ shardingConfig: {
      shardsPerGroup: 1, entityMessagePollInterval: 20, entityReplyPollInterval: 10, entityTerminationTimeout: 100
    } })
    return run(program(ready, finish).pipe(
      Effect.provide(handler.pipe(Layer.provideMerge(ClusterWorkflowEngine.layer), Layer.provide(cluster)))))
  }

  const id = await runner(true, ready => Effect.gen(function* () {
    const id = yield* flow.execute({}, { discard: true })
    yield* Deferred.await(ready)
    assert(Option.isNone(yield* flow.poll(id)))
    return id
  }))
  assert.deepEqual(trace, ['enter', 'slow', 'fast', 41, 'add', 42, 'abandon'])

  // Simulate loss of the suspended reply while the runner is offline.
  const slowId = await run(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const store = yield* MessageStorage.MessageStorage
    const rows = yield* sql`SELECT request_id, tag, payload FROM cluster_messages WHERE entity_id=${id}`
    assert.deepEqual(rows.filter(r => r.tag === 'deferred').map(r => JSON.parse(r.payload).name).sort(),
      ['raceAll/Activity/pay', 'raceAll/total'])
    const slow = rows.find(r => r.tag === 'activity' && JSON.parse(r.payload).name === 'slow')
    assert.equal(JSON.parse(slow.payload).attempt, 1)
    yield* store.clearReplies(Snowflake.Snowflake(slow.request_id))
    const pending = yield* sql`SELECT processed FROM cluster_messages WHERE id=${slow.request_id}`
    assert.equal(pending[0].processed, false)
    return slow.request_id
  }).pipe(Effect.provide(SqlMessageStorage.layerStorage({})), Effect.provide(ShardingConfig.layerDefaults)))

  await runner(false, (ready, finish) => Effect.gen(function* () {
    assert.equal(yield* flow.execute({}, { discard: true }), id)
    yield* Deferred.await(ready)
    const sql = yield* SqlClient.SqlClient
    for (;;) {
      const reply = yield* sql`SELECT payload FROM cluster_replies WHERE request_id=${slowId}`
      if (reply.length) {
        assert.equal(JSON.parse(reply[0].payload).value._tag, 'Suspended')
        break
      }
      yield* Effect.sleep(10)
    }
    yield* Deferred.succeed(finish, undefined)
    while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.sleep(10)
    yield* flow.interrupt(id)
    for (;;) {
      const result = yield* flow.poll(id)
      if (Option.isSome(result) && result.value._tag === 'Complete') {
        assert(interrupt(result.value.exit))
        break
      }
      yield* Effect.sleep(10)
    }
  }))
  assert.deepEqual(trace, ['enter', 'slow', 'fast', 41, 'add', 42, 'abandon', 'enter', 41, 42, 'enter', 41, 42, 'undo', 'close', 'superseded'])
  console.log('Effect 4.2.1 PostgreSQL', id, trace.join(','))
  const output = execFileSync('bin/derp', ['miri', '--test', '-I', 'libs/workflow', '-I', 'libs/persistence',
    '-I', 'libs/sql', '-I', 'libs/postgres', '-I', 'libs/sqlite',
    'libs/workflow/tests/race_restart.derp', '--filter', 'workflow_race_restart'],
  { env, encoding: 'utf8', timeout: 90000 })
  assert.match(output, /^PASS workflow_race_restart$/m)
  assert.deepEqual(output.trim().split('\n').filter(line => !/^(PASS |[0-9]+ passed)/.test(line)), [id, ...trace.map(String)])
  process.stdout.write(output)
})
