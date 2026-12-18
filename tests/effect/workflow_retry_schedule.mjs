import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Clock, Duration, Effect, Exit, Option, Random, Schedule, Schema } = await import(req.resolve('effect'))
const { TestClock } = await import(req.resolve('effect/testing'))
const { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))

const trace = []
const record = (...fields) => trace.push(fields.join(' '))
const types = { success: Schema.Int, error: Schema.Int }
const definition = name => Workflow.make(name, {
  payload: { key: Schema.String }, idempotencyKey: p => p.key, ...types
}).annotate(Workflow.SuspendOnFailure, true)
const order = { key: 'order' }
const wait = Effect.fnUntraced(function* (flow, id, tag, ready = () => true) {
  for (let i = 0; i < 10000; i++) {
    const status = yield* flow.poll(id)
    if (Option.isSome(status) && status.value._tag === tag && ready()) return status.value
    yield* Effect.yieldNow
  }
  throw Error('missing ' + tag + ' after ' + trace.join(', '))
})

const flow = definition('scheduled')
const approval = DurableDeferred.make('approval', types)
const prepare = Activity.make({ name: 'prepare', ...types, execute: Effect.gen(function* () {
  const n = yield* Activity.CurrentAttempt
  record('prepare', n)
  return n
}) })
const charge = Activity.make({ name: 'charge', ...types, execute: Effect.gen(function* () {
  const n = yield* Activity.CurrentAttempt
  record('charge', n)
  assert.equal(yield* prepare, n)
  if (n === 2) yield* DurableDeferred.await(approval)
  return yield* Effect.fail(40 + n)
}) })
const schedule = Schedule.fromStepWithMetadata(Effect.succeed(Effect.fnUntraced(function* (meta) {
  const a = (yield* Random.next) * 2 ** 32
  const b = (yield* Random.next) * 2 ** 32
  record('policy', meta.attempt, meta.input, meta.start, meta.now, meta.elapsed, meta.elapsedSincePrevious, a, b)
  if (meta.attempt === 3) return yield* Cause.done()
  return [meta.attempt, Duration.millis(10 * meta.attempt)]
})))
const body = Effect.gen(function* () {
  const meta = yield* Schedule.CurrentMetadata
  record('body', yield* Activity.CurrentAttempt, Duration.toMillis(meta.duration))
  return yield* charge
})
let repaired = false
const service = flow.toLayer(() => Effect.gen(function* () {
  record('turn', yield* Clock.currentTimeMillis)
  const retry = Activity.retry(body, { name: 'send/📦', schedule })
  if (!repaired) return yield* retry
  const result = yield* Effect.exit(retry)
  assert(Exit.isFailure(result))
  assert.equal(Cause.squash(result.cause), 43)
  assert.equal(yield* Activity.CurrentAttempt, 1)
  return 77
}).pipe(Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero)))

const timed = Effect.gen(function* () {
  const id = yield* flow.execute(order, { discard: true })
  const suspended = time => wait(flow, id, 'Suspended', () => trace.includes('turn ' + time))
  yield* suspended(0)
  yield* TestClock.adjust(4)
  yield* flow.resume(id)
  yield* suspended(4)
  yield* TestClock.adjust(6)
  yield* suspended(10)
  yield* TestClock.adjust(3)
  const token = gate => DurableDeferred.tokenFromExecutionId(gate, { workflow: flow, executionId: id })
  yield* DurableDeferred.succeed(approval, { token: token(approval), value: 1 })
  yield* suspended(13)
  yield* TestClock.adjust(20)
  const failed = yield* suspended(33)
  assert.equal(failed.failed, true)
  record('paused', Cause.squash(failed.cause))
  const late = DurableDeferred.make('late', types)
  yield* DurableDeferred.succeed(late, { token: token(late), value: 1 })
  yield* TestClock.adjust(5)
  assert.equal((yield* suspended(33)).failed, true)
  repaired = true
  yield* flow.resume(id)
  const done = yield* wait(flow, id, 'Complete')
  assert(Exit.isSuccess(done.exit))
  record('complete', done.exit.value)
}).pipe(Effect.provide(service))

const immediate = definition('immediate')
const send = Activity.make({ name: 'send', ...types, execute: Effect.gen(function* () {
  record('immediate', yield* Activity.CurrentAttempt)
  return yield* Effect.fail(9)
}) })
const boundaries = Effect.gen(function* () {
  const id = yield* immediate.execute(order, { discard: true })
  assert.equal((yield* wait(immediate, id, 'Suspended')).failed, true)
  yield* immediate.interrupt(id)
  const done = yield* wait(immediate, id, 'Complete')
  assert(Exit.isFailure(done.exit) && Cause.hasFails(done.exit.cause))
  record('stopped', Cause.squash(done.exit.cause))
  const result = yield* immediate.execute({ key: 'defect' })
  assert.equal(result, 1)
}).pipe(Effect.provide(immediate.toLayer(handle)))

const mixed = Cause.fromReasons([Cause.makeFailReason(11), Cause.makeDieReason(12)])
function handle({ key }) {
  if (key === 'order') return Activity.retry(send, { times: 1 })
  return Effect.gen(function* () {
    const bad = Activity.retry(Effect.failCause(mixed), { name: 'defect', schedule })
    const exit = yield* Effect.exit(bad)
    assert(Exit.isFailure(exit))
    for (const reason of exit.cause.reasons) {
      assert.equal(reason._tag, 'Die')
      record('die', reason.defect)
    }
    return 1
  })
}

const interrupted = definition('interrupted')
let calls = 0
const deliver = Activity.make({ name: 'send', ...types,
  interruptRetryPolicy: Schedule.recurs(1).pipe(Schedule.while(meta => Cause.hasInterrupts(meta.input))),
  execute: Effect.gen(function* () {
    const n = yield* Activity.CurrentAttempt
    record('send', n)
    if (++calls % 2 === 1) return yield* Effect.interrupt
    if (n === 1) return yield* Effect.fail(7)
    return 42
  })
})
const recover = Effect.gen(function* () {
  assert.equal(yield* interrupted.execute(order), 42)
}).pipe(Effect.provide(interrupted.toLayer(() => Activity.retry(deliver, { times: 1 }))))

await Effect.runPromise(Effect.andThen(Effect.andThen(timed, boundaries), recover).pipe(
  Effect.provide(WorkflowEngine.layerMemory), Effect.provide(TestClock.layer()), Effect.timeout(5000)
))
assert.deepEqual(trace.filter(line => line.startsWith('turn ')), [0, 4, 10, 13, 33, 38].map(t => 'turn ' + t))
assert.deepEqual(trace.filter(line => line.startsWith('prepare ')), ['prepare 1', 'prepare 2', 'prepare 3'])
const args = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow'] : ['test', 'libs/workflow']
const run = spawnSync(process.env.DERP || 'bin/derp', [...args, '--filter', 'workflow_retry_schedule'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
if (run.error) throw run.error
assert.equal(run.status, 0, run.stdout + run.stderr)
assert.match(run.stdout, /^PASS workflow_retry_schedule$/m)
const output = run.stdout.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(output, trace)
console.log('PASS workflow_retry_schedule (' + trace.length + ' matching events)')
