import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Duration, Effect, Exit, Random, Schedule, Schema } = await import(req.resolve('effect'))
const { Activity, DurableClock, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const trace = []
const record = (...values) => trace.push(values.join(' '))
const types = { success: Schema.Int, error: Schema.Int }
const flow = Workflow.make('policy-driver', { payload: { id: Schema.Int, amount: Schema.Int },
  idempotencyKey: p => String(p.id), ...types }).annotate(Workflow.SuspendOnFailure, true)
const Config = Context.Service('policy-driver/config')
const threshold = Effect.map(DurableClock.InMemoryThreshold, Duration.toMillis)
const timers = Effect.gen(function* () {
  record('outer', yield* threshold)
  yield* DurableClock.sleep({ name: 'zero', duration: 0 })
  const value = yield* Activity.make({
    name: 'inside', ...types, execute: Effect.gen(function* () {
      record('inside', yield* threshold)
      yield* DurableClock.sleep({ name: 'boundary', duration: 1, inMemoryThreshold: 1 })
      yield* DurableClock.sleep({ name: 'tick', duration: 5 })
      return 40
    })
  }).pipe(Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero))
  record('after', yield* threshold)
  yield* DurableClock.sleep({ name: 'next', duration: 2 })
  return value + 2
})
const handler = ({ id }) => Effect.gen(function* () {
  if (id === 1) return yield* timers
  record('turn', id)
  const schedule = Schedule.fromStepWithMetadata(Effect.gen(function* () {
    const base = yield* Config
    record('open', base, (yield* Random.next) * 2 ** 32)
    let pulls = 0
    return Effect.fnUntraced(function* (meta) {
      assert.equal(yield* Config, base)
      assert.equal(++pulls, meta.attempt)
      record('step', pulls, meta.input, (yield* Random.next) * 2 ** 32)
      if (id === 3) return yield* Effect.fail(81)
      if (id === 4) return yield* Cause.done()
      return ['different output', Duration.millis(id === 2 && pulls === 1 ? base : 0)]
    })
  }))
  const job = Activity.make({name: 'job', ...types, execute: Effect.gen(function* () {
    const attempt = yield* Activity.CurrentAttempt
    record('job', attempt)
    if (attempt === 3) return 42
    return yield* Effect.fail(40 + attempt)
  }) })
  const body = Effect.gen(function* () {
    const meta = yield* Schedule.CurrentMetadata
    record('body', yield* Activity.CurrentAttempt, meta.attempt, meta.input ?? 0, meta.output ?? 0, Duration.toMillis(meta.duration))
    return yield* job
  })
  const result = yield* Effect.exit(Activity.retry(body, {
    name: 'dispatch', schedule, times: id === 5 ? 1 : 3,
    while: error => { record('while', error); return id !== 6 },
    until: error => { record('until', error); return id === 7 }
  }).pipe(Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero)))
  assert.equal(yield* Activity.CurrentAttempt, 1)
  assert.equal((yield* Schedule.CurrentMetadata).attempt, 0)
  return Exit.isSuccess(result) ? result.value : Cause.squash(result.cause)
})
await Effect.runPromise(Effect.gen(function* () {
  for (let id = 1; id <= 7; id++) record('done', yield* flow.execute({ id, amount: 40 }))
}).pipe(Effect.provide(flow.toLayer(handler)), Effect.provideService(Config, 5),
  Effect.provide(WorkflowEngine.layerMemory), Effect.timeout(10000)))
assert.deepEqual(trace.filter(line => line.startsWith('done ')), [42,42,81,41,42,41,41].map(n => 'done '+n))
const result = spawnSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_policy'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
if (result.status !== 0) throw Error(result.stdout+result.stderr)
assert.match(result.stdout,/^PASS workflow_policy$/m)
const output = result.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output,trace)
console.log('PASS workflow_policy against Effect 4.2.1 ('+trace.length+' trace entries)')
