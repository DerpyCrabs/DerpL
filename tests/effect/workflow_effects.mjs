import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Effect, Exit, Layer, Schema } = await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))
const { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const receipt = Schema.Struct({ Receipt: Schema.String })
const code = Schema.Struct({ Code: Schema.Int })
const rejected = Schema.Struct({ Rejected: Schema.Int })
const expired = Schema.Struct({ Expired: Schema.Boolean })
const types = { success: Schema.Union([receipt, code]), error: Schema.Union([rejected, expired]) }
const encode = Schema.encodeSync(Schema.toCodecJson(Workflow.Result(types)))
const wire = exit => JSON.stringify(encode(new Workflow.Complete({ exit })).exit)
const flow = Workflow.make('orders', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key, ...types
})
const shared = DurableDeferred.make('shared', types)
const spare = DurableDeferred.make('spare', types)
const reply = DurableDeferred.make('reply', { success: Schema.String, error: Schema.Int })
const finish = DurableDeferred.make('finish', { success: Schema.Int })
let prepared = 0
const prepare = Activity.make({
  name: 'prepare', success: Schema.Int, execute: Effect.sync(() => { prepared++; return 42 })
})
const approval = Activity.make({
  name: 'approval', success: Schema.String, error: Schema.Int, execute: DurableDeferred.await(reply)
})
const choose = DurableDeferred.raceAll({
  name: 'choose', ...types, effects: [
    DurableDeferred.raceAll({
      name: 'fallback', ...types, effects: [DurableDeferred.await(shared), DurableDeferred.await(spare)]
    }),
    DurableClock.sleep({ name: 'timeout', duration: 20, inMemoryThreshold: 0 }).pipe(Effect.as({ Code: 408 })),
    Effect.gen(function* () {
      assert.equal(yield* prepare, 42)
      return { Receipt: yield* approval }
    }).pipe(Effect.mapError(Rejected => ({ Rejected })))
  ]
})
const denied = Activity.raceAll('denied', [
  Activity.make({ name: 'reject', success: code, error: rejected, execute: Effect.fail({ Rejected: 7 }) }),
  Activity.make({ name: 'expire', success: receipt, error: expired, execute: Effect.fail({ Expired: true }) })
])
const mixed = DurableDeferred.raceAll({
  name: 'errors', success: Schema.Int, error: Schema.Int, effects: [
    Effect.failCause(Cause.fromReasons([Cause.makeFailReason(7), Cause.makeInterruptReason(5)])),
    Effect.die(9)
  ]
})
const winners = new Map()
const service = flow.toLayer(Effect.fnUntraced(function* ({ key }) {
  if (key === 'failed') {
    const first = yield* Effect.exit(denied)
    assert(Exit.isFailure(first))
    const raw = yield* Effect.exit(mixed)
    assert(Exit.isFailure(raw) && Cause.hasInterrupts(raw.cause))
    const saved = yield* Effect.exit(mixed)
    assert(Exit.isFailure(saved))
    assert.deepEqual(saved.cause.reasons.map(r => [r._tag, r.defect]), [['Die', 7], ['Die', 9]])
    winners.set(key, saved.cause.reasons.map(r => r.defect))
    return yield* denied
  }
  const instance = yield* WorkflowEngine.WorkflowInstance
  const winner = yield* choose
  for (const name of ['shared', 'spare', 'DurableClock/timeout']) {
    assert(!instance.awaitedDeferreds.has(name))
  }
  if (winners.has(key)) assert.deepEqual(winner, winners.get(key))
  winners.set(key, winner)
  yield* DurableDeferred.await(finish)
  return winner
}))
const scenario = Effect.gen(function* () {
  const values = []
  for (const key of ['early', 'late']) {
    const id = yield* flow.execute({ key }, { discard: true })
    const send = (gate, value) => DurableDeferred.succeed(gate, {
      token: DurableDeferred.tokenFromExecutionId(gate, { workflow: flow, executionId: id }), value
    })
    while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
    if (key === 'early') yield* send(reply, 'paid')
    else yield* TestClock.adjust(20)
    while (!winners.has(key) || (yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
    if (key === 'late') yield* send(reply, 'paid')
    yield* send(finish, 1)
    const result = yield* flow.execute({ key })
    assert.deepEqual(result, key === 'early' ? { Receipt: 'paid' } : { Code: 408 })
    values.push(wire(Exit.succeed(result)))
  }
  assert.equal(prepared, 2)
  const failure = yield* Effect.exit(flow.execute({ key: 'failed' }))
  assert(Exit.isFailure(failure))
  assert.deepEqual(failure.cause.reasons.map(r => r.error), [{ Rejected: 7 }, { Expired: true }])
  return [...values, wire(failure), ...winners.get('failed')].join('|')
})
const expected = await Effect.runPromise(scenario.pipe(
  Effect.provide(service.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))),
  Effect.provide(TestClock.layer()), Effect.timeout(5000)
))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_effects'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_WORKFLOW_EFFECTS: expected }
})
assert.match(output,/^PASS workflow_effects$/m)
process.stdout.write(output)
