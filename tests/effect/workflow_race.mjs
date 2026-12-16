import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Cause, Deferred, Schema, Option } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const types = { success: Schema.Int, error: Schema.Int }
const flow = Workflow.make('race/v1', { payload: { key: Schema.String }, idempotencyKey: p => p.key, ...types })
const left = DurableDeferred.make('left', types)
const right = DurableDeferred.make('right', types)
const finish = DurableDeferred.make('finish', types)
const address = (self, key) => DurableDeferred.tokenFromPayload(self, { workflow: flow, payload: { key } })
const race = DurableDeferred.raceAll({ name: 'pick', ...types, effects: [DurableDeferred.await(left), DurableDeferred.await(right)] })
const wait = Effect.fnUntraced(function* (id, tag, ready) {
  for (;;) {
    const status = yield* flow.poll(id)
    if (Option.isSome(status) && status.value._tag === tag && ready()) return status.value
    yield* Effect.yieldNow
  }
})

const scenario = Effect.gen(function* () {
  const token = yield* address(left, 'cause')
  const parsed = DurableDeferred.TokenParsed.fromString(token)
  assert.equal(parsed.workflowName, flow._tag)
  assert.equal(parsed.executionId, yield* flow.executionId({ key: 'cause' }))
  assert.equal(parsed.deferredName, left.name)
  assert.equal(DurableDeferred.TokenParsed.encode(parsed), token)
  assert.equal(Schema.decodeSync(DurableDeferred.TokenParsed.FromString)(token).asToken, token)
  assert.throws(() => DurableDeferred.TokenParsed.fromString('e30'))
  const reason = Cause.fromReasons([Cause.fail(71), Cause.fail(72)].flatMap(c => c.reasons))
  yield* DurableDeferred.failCause(left, { token, cause: reason })
  yield* DurableDeferred.succeed(left, { token, value: 0 })
  const start = yield* Deferred.make()
  let cancelled = 0
  let calls = 0
  let resumed = 0
  const loser = Activity.make({ name: 'loser', ...types, execute: Effect.gen(function* () {
    calls++
    yield* Deferred.succeed(start, true)
    return yield* Effect.never
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => { cancelled++ }))) })
  const winner = Activity.make({ name: 'winner', ...types, execute: Effect.gen(function* () {
    calls++
    yield* Deferred.await(start)
    return 42
  }) })
  const failed = Activity.make({ name: 'failed', ...types, execute: Effect.fail(9) })
  const handler = flow.toLayer(Effect.fnUntraced(function* ({ key }) {
    if (key === 'activity') {
      const n = yield* Activity.raceAll('send', [loser, failed, winner])
      yield* DurableDeferred.await(finish)
      return n
    }
    if (key === 'cause') return yield* DurableDeferred.await(left)
    if (key === 'failed' || key === 'mixed') return yield* race
    const n = yield* race
    resumed++
    yield* DurableDeferred.await(finish)
    return n
  }))
  return yield* Effect.gen(function* () {
    const failure = yield* Effect.exit(flow.execute({ key: 'cause' }))
    assert(Exit.isFailure(failure))
    assert.deepEqual(failure.cause.reasons.map(r => r.error), [71, 72])
    for (const [gate, error] of [[left, 7], [right, 8]]) {
      yield* DurableDeferred.fail(gate, { token: yield* address(gate, 'failed'), error })
    }
    const failed = yield* Effect.exit(flow.execute({ key: 'failed' }))
    assert(Exit.isFailure(failed))
    const reasons = failed.cause.reasons.map(r => r.error)
    assert.deepEqual(reasons, [7, 8])
    yield* DurableDeferred.fail(left, { token: yield* address(left, 'mixed'), error: 13 })
    const mixed = yield* Effect.exit(flow.execute({ key: 'mixed' }))
    assert(Exit.isFailure(mixed))
    assert.deepEqual(mixed.cause.reasons.map(r => r.error), [13])
    const submit = key => flow.execute({ key }, { discard: true })
    const succeed = (gate, key, value) => Effect.flatMap(address(gate, key), token => DurableDeferred.succeed(gate, { token, value }))
    const id = yield* submit('deferred')
    yield* wait(id, 'Suspended', () => true)
    yield* succeed(right, 'deferred', 17)
    yield* wait(id, 'Suspended', () => resumed === 1)
    yield* succeed(left, 'deferred', 99)
    yield* succeed(finish, 'deferred', 1)
    const result = yield* flow.execute({ key: 'deferred' })
    assert.equal(result, 17)
    const active = yield* submit('activity')
    yield* wait(active, 'Suspended', () => cancelled === 1)
    yield* succeed(finish, 'activity', 1)
    const done = yield* flow.execute({ key: 'activity' })
    assert.deepEqual([done, calls, cancelled], [42, 2, 1])
    return {
      DERP_RACE_TOKEN: token,
      DERP_RACE_TRACE: [...failure.cause.reasons.map(r => r.error), ...reasons, mixed.cause.reasons[0].error, result, done, calls, cancelled].join(',')
    }
  }).pipe(Effect.provide(handler))
})
const env = await Effect.runPromise(scenario.pipe(Effect.provide(WorkflowEngine.layerMemory), Effect.timeout(5000)))
const output = execFileSync(process.env.DERP || 'bin/derp', ['test', 'libs/workflow', '--sanitize', '--filter', 'workflow_race'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', env: { ...process.env, ...env }
})
assert.match(output, /^PASS workflow_race$/m)
process.stdout.write(output)
