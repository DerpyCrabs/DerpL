// Reuse one definition and one idempotency key across two independent
// memory scopes. Wake via a durable clock, then an external callback.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, Activity, DurableClock, DurableDeferred } = await import(req.resolve('effect/workflow'))
const flow = Workflow.make('Memory', {
  payload: { amount: Schema.Int }, idempotencyKey: () => 'order', success: Schema.Int, error: Schema.Int
})
const gate = DurableDeferred.make('release', { success: Schema.Int, error: Schema.Int })
const trace = []
for (const amount of [40,50]) {
  let attempts = 0
  let armed = false
  const registered = flow.toLayer(Effect.fnUntraced(function* ({ amount }) {
    const n = yield* Activity.make({
      name: 'reserve', success: Schema.Int, execute: Effect.sync(() => { attempts++; return amount })
    })
    yield* DurableClock.sleep({ name: 'due', duration: 10, inMemoryThreshold: 0 })
    armed = true
    return n + (yield* DurableDeferred.await(gate))
  }))
  const value = await Effect.runPromise(Effect.gen(function* () {
    const executionId = yield* flow.execute({ amount }, { discard: true })
    const token = DurableDeferred.tokenFromExecutionId(gate, { workflow: flow, executionId })
    for (;;) {
      const current = yield* flow.poll(executionId)
      if (armed && Option.isSome(current) && current.value._tag === 'Suspended') break
      yield* Effect.yieldNow
    }
    yield* DurableDeferred.succeed(gate, { token, value: 2 })
    for (;;) {
      const current = yield* flow.poll(executionId)
      if (Option.isSome(current) && current.value._tag === 'Complete') {
        assert(Exit.isSuccess(current.value.exit))
        assert.equal(yield* flow.execute({ amount }), current.value.exit.value)
        return current.value.exit.value
      }
      yield* Effect.yieldNow
    }
  }).pipe(Effect.provide(registered.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))), Effect.timeout(5000)))
  assert.equal(attempts, 1)
  trace.push(value)
}
assert.deepEqual(trace, [42,52])
const runner = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...runner,'--filter','workflow_memory'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_MEMORY: trace.join(',') }
})
assert.match(output, /^PASS workflow_memory$/m)
process.stdout.write(output)
