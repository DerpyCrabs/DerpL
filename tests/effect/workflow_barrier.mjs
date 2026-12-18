// Observe the actual registration count and suspend latch while an activity
// is parked, then check replay against the SQL journal.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Deferred, Layer, Schema } = await import(req.resolve('effect'))
const { Workflow, Activity, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('batch/v1', {
  payload: { key: Schema.String }, idempotencyKey: p => p.key,
  success: Schema.Int, error: Schema.Int
})
const width = process.argv.includes('--miri') ? 4 : 65
const scenario = Effect.gen(function* () {
  const started = yield* Deferred.make()
  const release = yield* Deferred.make()
  const calls = [0, 0, 0]
  let turn
  const op = (name, execute) => Activity.make({ name, success: Schema.String, error: Schema.Int, execute })
  const paused = op('paused', Effect.gen(function* () {
    if (++calls[0] > 1) return '4'
    yield* Deferred.await(started)
    return yield* Workflow.suspend(yield* WorkflowEngine.WorkflowInstance)
  }))
  const slow = op('slow', Effect.gen(function* () {
    calls[1]++
    yield* Deferred.succeed(started, undefined)
    yield* Deferred.await(release)
    return '2'
  }))
  const third = op('third', Effect.gen(function* () {
    calls[2]++
    return yield* Effect.fail(9)
  }))
  const service = flow.toLayer(Effect.fnUntraced(function* ({ key }) {
    if (key !== 'barrier') {
      let entered = 0
      let interrupted = 0
      const gate = yield* Deferred.make()
      const jobs = Array.from({ length: width }, (_, index) =>
        op(String(index), Effect.gen(function* () {
          if (++entered === width) yield* Deferred.succeed(gate, undefined)
          if (key === 'race' && index !== width - 1) {
            return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted++ })))
          }
          yield* Deferred.await(gate)
          return String(index)
        })))
      if (key === 'race') {
        const winner = yield* Activity.raceAll('wide', jobs)
        assert.equal(interrupted, width - 1)
        return Number(winner)
      }
      const values = yield* Effect.all(jobs, { concurrency: 'unbounded' })
      assert.deepEqual(values, jobs.map((_, i) => String(i)))
      return Number(values.at(-1))
    }
    turn = yield* WorkflowEngine.WorkflowInstance
    const values = yield* Effect.all([paused, slow, Effect.match(third, { onFailure: e => e, onSuccess: () => 0 })],
      { concurrency: 'unbounded' })
    assert.deepEqual(values, ['4', '2', 9])
    return Number(values[0] + values[1])
  }))
  return yield* Effect.gen(function* () {
    for (const key of ['all', 'race']) assert.equal(yield* flow.execute({ key }), width - 1)
    const id = yield* flow.execute({ key: 'barrier' }, { discard: true })
    yield* Deferred.await(started)
    while (!calls[0] || !calls[2] || turn.activityState.count !== 1) yield* Effect.yieldNow
    assert(!turn.activityState.latch.isOpen())
    assert.notEqual((yield* flow.poll(id)).value?._tag, 'Suspended')
    yield* Deferred.succeed(release, undefined)
    while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
    assert.equal(turn.activityState.count, 0)
    assert(turn.activityState.latch.isOpen())
    yield* flow.resume(id)
    while ((yield* flow.poll(id)).value?._tag !== 'Complete') yield* Effect.yieldNow
    const exit = (yield* flow.poll(id)).value.exit
    assert(Exit.isSuccess(exit))
    assert.deepEqual([...calls, exit.value], [2, 1, 1, 42])
    return [...calls, exit.value].join('/')
  }).pipe(Effect.provide(service.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
})
const trace = await Effect.runPromise(scenario.pipe(Effect.timeout(5000)))
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','activity_barrier'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_ACTIVITY_WIDTH: String(width), DERP_ACTIVITY_BARRIER: trace }
})
assert.match(output,/^PASS activity_barrier$/m)
process.stdout.write(output)
