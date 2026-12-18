import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Deferred, Duration, Effect, Exit, Layer, Option, Schedule, Schema, SchemaTransformation, Scope } = await import(req.resolve('effect'))
const { Activity, DurableClock, DurableDeferred, DurableQueue, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { PersistedQueue } = await import(req.resolve('effect/persistence'))
const Client = Context.Service('QueueClient')
const Consumer = Context.Service('QueueConsumer')
const payload = Schema.Int.pipe(Schema.decodeTo(Schema.Struct({ amount: Schema.Int.check(Schema.isGreaterThan(0)) }),
  SchemaTransformation.transformEffect({
    encode: p => Effect.map(Client, offset => offset + p.amount),
    decode: n => Effect.map(Consumer, offset => ({ amount: n - offset }))
  })))
let replies = 0
const result = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int,
  SchemaTransformation.transformEffect({
    encode: n => n === 7 && ++replies === 1
      ? Effect.die('reply encoder unavailable')
      : Effect.map(Consumer, offset => n + offset),
    decode: n => Effect.map(Client, offset => n - offset)
  })))
const queue = DurableQueue.make({ name: 'dispatch', payload,
  idempotencyKey: p => 'parcel/' + p.amount, success: result, error: result })
const flow = Workflow.make('automatic', { payload: { amount: Schema.Int },
  idempotencyKey: ({ amount }) => amount === 40 ? 'order' : amount === 7 ? 'reject' : 'cancel',
  success: Schema.Int, error: Schema.Int })
const early = DurableClock.make({ name: 'warmup', duration: 0 })
const timer = DurableClock.make({ name: 'release', duration: 250 })
const codec = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int,
  SchemaTransformation.transform({ encode: n => n + 5, decode: n => n - 5 })))
let turns = 0, calls = 0, raw = 0, deliveries = 0
const trace = []
const label = Context.Service('price')
const initial = Activity.make({ name: 'quote', success: codec, error: codec,
  interruptRetryPolicy: Schedule.recurs(1).pipe(Schedule.while(m => Cause.hasInterrupts(m.input))),
  execute: Effect.suspend(() => {
    if (++calls <= 2) return ++raw === 1 ? Effect.interrupt : Effect.fail(7)
    return Effect.succeed(40)
  }) })
const tagged = initial.annotate(label, 1)
const quote = tagged.annotateMerge(Context.make(label, 2))
assert.equal(Context.getOption(initial.annotations, label)._tag, 'None')
assert.equal(Context.get(tagged.annotations, label), 1)
assert.equal(Context.get(quote.annotations, label), 2)
const wire = Schema.toCodecJson(Schema.Exit(Schema.String, Schema.String, Schema.Defect()))
const handler = flow.toLayer(input => Effect.gen(function* () {
  if (input.amount !== 40) return yield* DurableQueue.process(queue, input)
  yield* DurableDeferred.await(early.deferred)
  if (++turns === 1) {
    const key = queue.idempotencyKey(queue.payloadSchema.make(input))
    const id = yield* Activity.idempotencyKey(queue.deferred.name + '/' + key)
    trace.push(quote['~effect/workflow/Activity'], quote.name, queue['~effect/workflow/DurableQueue'],
      queue.deferred.name, key, queue.deferred.name + '/' + id, timer['~effect/workflow/DurableClock'], timer.deferred.name)
    assert.throws(() => queue.payloadSchema.make({ amount: 0 }))
    trace.push(Schema.encodeSync(wire)(yield* Effect.exit(quote.executeEncoded)))
  }
  const amount = yield* quote
  if (turns === 1) trace.push(Schema.encodeSync(Schema.toCodecJson(quote.exitSchemaPartial))(Exit.succeed(amount)))
  const total = yield* DurableQueue.process(queue, { amount })
  yield* DurableDeferred.await(timer.deferred)
  yield* DurableClock.sleep({ name: 'zero', duration: 0 })
  yield* DurableClock.sleep({ name: 'local', duration: 1, inMemoryThreshold: 1 })
  const answer = yield* Activity.make({ name: 'release', success: Schema.Int, execute:
    DurableClock.sleep({ name: 'inside', duration: 8 }).pipe(Effect.as(total)) })
    .pipe(Effect.provideService(DurableClock.InMemoryThreshold, Duration.zero))
  yield* DurableClock.sleep({ name: 'restored', duration: 1, inMemoryThreshold: 1 })
  return answer
}))
const services = Layer.mergeAll(WorkflowEngine.layerMemory,
  PersistedQueue.layer.pipe(Layer.provide(PersistedQueue.layerStoreMemory)),
  Layer.succeed(Client, 5), Layer.succeed(Consumer, 5))
await Effect.runPromise(Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine
  const input = { amount: 40 }
  const executionId = yield* flow.executionId(input)
  yield* engine.scheduleClock(flow, { executionId, clock: early })
  yield* engine.scheduleClock(flow, { executionId, clock: DurableClock.make({ name: 'warmup', duration: 60000 }) })
  assert(Option.isNone(yield* flow.poll(executionId)))
  yield* Effect.sleep(5)
  for (const amount of [40, 7]) {
    const id = yield* flow.execute({ amount }, { discard: true })
    while ((yield* flow.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  }
  const gate = yield* Deferred.make()
  const blocked = yield* Deferred.make()
  const deliver = p => Effect.gen(function* () {
    const span = yield* Effect.currentSpan
    const parent = Option.getOrThrow(span.parent)
    assert.equal(span.name, 'DurableQueue/dispatch/worker')
    assert.equal(parent._tag, 'ExternalSpan')
    assert.equal(parent.traceId, span.traceId)
    assert.equal(parent.sampled, span.sampled)
    if (++deliveries === 2) yield* Deferred.succeed(gate, undefined)
    if (p.amount === 99 && deliveries === 4) {
      yield* Deferred.succeed(blocked, undefined)
      return yield* Effect.never
    }
    yield* Deferred.await(gate)
    if (p.amount === 7) return yield* Effect.fail(7)
    return p.amount + 2
  })
  const scope = yield* Scope.make()
  yield* Layer.buildWithScope(DurableQueue.worker(queue, deliver, { concurrency: 2 }), scope)
  const failed = yield* Effect.exit(flow.execute({ amount: 7 }))
  assert.equal(Option.getOrThrow(Exit.findErrorOption(failed)), 7)
  assert.equal(replies, 2)
  trace.push(yield* Schema.encodeEffect(Schema.toCodecJson(queue.deferred.exitSchema))(failed))
  while (turns !== 2 || (yield* flow.poll(executionId)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  yield* engine.scheduleClock(flow, { executionId, clock: timer })
  yield* engine.scheduleClock(flow, { executionId, clock: DurableClock.make({ name: 'release', duration: 60000 }) })
  const value = yield* flow.execute(input)
  yield* Scope.close(scope, Exit.void)
  // Use one consumer so a peer being closed cannot take the refund.
  const single = yield* Scope.make()
  yield* Layer.buildWithScope(DurableQueue.worker(queue, deliver), single)
  const cancel = { amount: 99 }
  const cancelled = yield* flow.execute(cancel, { discard: true })
  yield* Deferred.await(blocked)
  while ((yield* flow.poll(cancelled)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  yield* Scope.close(single, Exit.void)
  assert.equal((yield* flow.poll(cancelled)).value?._tag, 'Suspended')
  yield* Effect.forkScoped(DurableQueue.makeWorker(queue, deliver))
  assert.equal(yield* flow.execute(cancel), 101)
  trace.push([value, turns, calls, raw, deliveries].join(','))
}).pipe(Effect.scoped, Effect.provide(handler.pipe(Layer.provideMerge(services))), Effect.timeout(6000)))
assert.equal(trace.at(-1), '42,4,3,2,5')
const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_automatic'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8', stdio: ['ignore','pipe','inherit']
})
assert.match(output,/^PASS workflow_automatic$/m)
const lines = output.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(lines.map(line => line.startsWith('{') ? JSON.parse(line) : line), trace)
console.log('PASS automatic workflow replay through queue, external clock and suspended activity')
