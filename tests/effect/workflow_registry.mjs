// Named dispatch uses distinct codecs and one durable attempt identity.
// Compare both real encoded exits and replay through the memory engine.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'node_modules','../package.json'))
const { Cause, Context, Effect, Exit, Layer, Option, Schedule, Schema, Scope } = await import(req.resolve('effect'))
const { Activity, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))

const worker = Context.Reference('worker',{defaultValue: () => 0})
const kind = Context.Reference('kind',{defaultValue: () => 0})
const flow = Workflow.make('registry-' + randomUUID(), {
  payload: { quantity: Schema.Int }, idempotencyKey: () => 'order',
  success: Schema.String, error: Schema.Int
}).annotate(worker,9)
const flows = new Map([[flow._tag,flow]])
const calls = [0,0,0]
const jobs = [
  Activity.make({ name: 'label', success: Schema.String, error: Schema.Int,
    execute: Effect.sync(() => { calls[0]++; return 'ready' }) }).annotate(kind,3),
  Activity.make({ name: 'reject', success: Schema.Int, error: Schema.Boolean,
    execute: Effect.suspend(() => { calls[1]++; return Effect.fail(true) }) }),
  Activity.make({ name: 'retry', success: Schema.Int, error: Schema.Boolean,
    interruptRetryPolicy: Schedule.recurs(1),
    execute: Effect.suspend(() => ++calls[2] === 1 ? Effect.interrupt : Effect.succeed(42)) })
]
const catalog = new Map(jobs.map(entry => [entry.name,entry]))
assert.equal(Context.get(catalog.get('label').annotations,kind),3)
assert.equal(Context.get(flows.get(flow._tag).annotations,worker),9)
assert.equal(catalog.get('reject').errorSchema,Schema.Boolean)
assert.equal(catalog.get('label').successSchema,Schema.String)
assert.equal(flow.successSchema,Schema.String)
assert.equal(flow.errorSchema,Schema.Int)
assert.throws(() => Schema.decodeUnknownSync(flow.payloadSchema)({ quantity: false }))
const payload = Schema.decodeUnknownSync(flow.payloadSchema)({ quantity:7 })
const { trace,id } = await Effect.runPromise(Effect.gen(function* () {
  const id = yield* flow.executionId(payload)
  const instance = WorkflowEngine.WorkflowInstance.initial(flow,id)
  const run = effect => effect.pipe(Effect.provideService(WorkflowEngine.WorkflowInstance,instance))
  const engine = yield* WorkflowEngine.WorkflowEngine
  const exits = []
  for (const name of ['label','reject','retry']) {
    const activity = catalog.get(name)
    const result = yield* run(engine.activityExecute(activity,1))
    assert.equal(result._tag,'Complete')
    const again = yield* run(engine.activityExecute(activity,1))
    assert.deepEqual(result.exit,again.exit)
    exits.push(JSON.stringify(Schema.encodeSync(Schema.toCodecJson(activity.exitSchemaPartial))(result.exit)))
  }
  assert.deepEqual(calls,[1,1,2])
  assert.equal(yield* run(catalog.get('label').executeEncoded),'ready')
  assert.equal(yield* Effect.flip(run(catalog.get('reject').executeEncoded)),true)
  yield* Scope.close(instance.scope,Exit.void)
  return { trace: exits.join('|'), id }
}).pipe(Effect.provide(WorkflowEngine.layerMemory),Effect.timeout(5000)))

const review = Workflow.make('review', {
  payload: { key: Schema.Int }, idempotencyKey: p => String(p.key),
  success: Schema.Int, error: Schema.String
})
const schema = Schema.toCodecJson(Workflow.Result({ success: Schema.Int, error: Schema.String }))
const encode = value => JSON.stringify(Schema.encodeSync(schema)(value))
const attempts = [0,0,0,0]
const program = review.toLayer(({ key }) => Effect.suspend(() => {
  if (++attempts[key] === 1 && key !== 2 || key === 1) {
    return Effect.flatMap(WorkflowEngine.WorkflowInstance,Workflow.suspend)
  }
  return key === 2 ? Effect.die('declined') : Effect.fail('declined')
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const wait = Effect.fnUntraced(function* (id, tag) {
  for (;;) {
    const status = yield* review.poll(id)
    if (Option.isSome(status) && status.value._tag === tag) return status.value
    yield* Effect.yieldNow
  }
})
const control = await Effect.runPromise(Effect.gen(function* () {
  const events = []
  const engine = yield* WorkflowEngine.WorkflowEngine
  for (const key of [0,1,2,3]) {
    const id = yield* review.execute({ key }, { discard:true })
    if (key !== 2) {
      yield* wait(id,'Suspended')
      if (key === 0) yield* review.resume(id)
      else yield* engine.interruptUnsafe(review,id)
    }
    const result = yield* wait(id,'Complete')
    assert(Exit.isFailure(result.exit))
    // The local fiber id is a process detail. The SQL journal has no
    // process-local owner after a hard interruption.
    if (key === 3) {
      // The reference re-enters user code even after an unsafe interrupt.
      // An immediate domain error during replay can win in the memory engine.
      // SQL revokes the old lease without rerunning that handler.
      assert.deepEqual(result.exit,Exit.fail('declined'))
      assert.equal(attempts[key],2)
    } else if (key === 1) {
      assert(Cause.hasInterruptsOnly(result.exit.cause))
      events.push(encode(new Workflow.Complete({ exit: Exit.interrupt() })))
    } else events.push(encode(result))
  }
  return events.join('|')
}).pipe(Effect.provide(program), Effect.timeout(5000)))

const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow','--sanitize']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','activity_registry'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_ACTIVITY_REGISTRY: trace, DERP_REGISTRY_ID: id, DERP_REGISTRY_NAME: flow._tag, DERP_REGISTRY_CONTROL: control }
})
assert.match(output,/^PASS activity_registry$/m)
process.stdout.write(output)
