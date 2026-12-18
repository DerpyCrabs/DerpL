import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Deferred, Effect, Layer, Schema } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const types = { success: Schema.Int, error: Schema.Int }
const flow = name => Workflow.make(name, {
  payload: { key: Schema.String }, idempotencyKey: p => p.key, ...types
})
const root = flow('order')
const child = flow('quote')
const backup = flow('backup')
const approval = DurableDeferred.make('approval', types)
const other = DurableDeferred.make('other', types)
const finish = DurableDeferred.make('finish', types)
const order = { key: 'order' }
const send = (workflow, executionId, gate, value) => DurableDeferred.succeed(gate, {
  token: DurableDeferred.tokenFromExecutionId(gate, { workflow, executionId }), value
})
const parked = Effect.fnUntraced(function* (workflow, id) {
  while ((yield* workflow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
})

const scenario = Effect.gen(function* () {
  const started = yield* Deferred.make()
  const running = yield* Deferred.make()
  let prepared = 0
  let stopped = 0
  let resumed = false
  let winners = 0
  const prepare = Activity.make({ name: 'prepare', success: Schema.Int,
    execute: Effect.sync(() => { prepared++; return 40 }) })
  const choose = DurableDeferred.raceAll({ name: 'choose', ...types, effects: [
    Effect.gen(function* () {
      const quote = yield* child.execute(order)
      yield* Deferred.await(started)
      yield* Deferred.await(running)
      return quote
    }),
    DurableDeferred.await(other)
  ] })
  const slow = Activity.make({ name: 'slow', ...types, execute: Effect.gen(function* () {
    yield* Deferred.succeed(running, undefined)
    return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { stopped++ })))
  }) })
  const losers = DurableDeferred.raceAll({ name: 'losers', ...types, effects: [backup.execute(order), slow] })
  const pick = DurableDeferred.raceAll({ name: 'pick', ...types, effects: [
    choose, Effect.suspend(() => resumed ? losers : DurableDeferred.await(other))
  ] })
  const service = Layer.mergeAll(
    child.toLayer(Effect.fnUntraced(function* () {
      return (yield* prepare) + (yield* DurableDeferred.await(approval))
    })),
    backup.toLayer(Effect.fnUntraced(function* () {
      yield* Deferred.succeed(started, undefined)
      return yield* DurableDeferred.await(finish)
    })),
    root.toLayer(Effect.fnUntraced(function* () {
      const instance = yield* WorkflowEngine.WorkflowInstance
      const value = yield* pick
      assert.equal(yield* choose, value)
      assert(!instance.awaitedDeferreds.has('other'))
      assert.equal(stopped, 1)
      winners++
      yield* DurableDeferred.await(finish)
      return value
    }))
  )
  return yield* Effect.gen(function* () {
    const id = yield* root.execute(order, { discard: true })
    const childId = yield* child.executionId(order)
    yield* parked(root, id)
    yield* parked(child, childId)
    assert.equal(prepared, 1)
    resumed = true
    yield* send(child, childId, approval, 2)
    while (!winners) yield* Effect.yieldNow
    yield* parked(root, id)
    const backupId = yield* backup.executionId(order)
    yield* parked(backup, backupId)
    yield* send(backup, backupId, finish, 7)
    const recovered = yield* backup.execute(order)
    yield* send(root, id, finish, 1)
    const value = yield* root.execute(order)
    assert(winners >= 2)
    assert.deepEqual([value, prepared, stopped, recovered], [42, 1, 1, 7])
    return [value, prepared, stopped, recovered].join('/')
  }).pipe(Effect.provide(service.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
})
const trace = await Effect.runPromise(scenario.pipe(Effect.timeout(5000)))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_nested'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_WORKFLOW_NESTED: trace }
})
assert.match(output,/^PASS workflow_nested$/m)
process.stdout.write(output)
