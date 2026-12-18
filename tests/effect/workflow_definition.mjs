import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect, Exit, Layer, Option, Schedule, Schema, SchemaTransformation } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const Client = Context.Service('InvoiceClient')
const Worker = Context.Service('InvoiceWorker')
const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const shifted = (wire, writer, reader, factor, app = nonnegative) => wire.pipe(Schema.decodeTo(app,
  SchemaTransformation.transformEffect({
    encode: n => Effect.map(writer, offset => n + factor * offset),
    decode: n => Effect.map(reader, offset => n - factor * offset)
  })))
const invoice = Workflow.make('invoice-📦', {
  payload: {
    order: Schema.Int.pipe(Schema.decodeTo(Schema.Int.check(Schema.isGreaterThan(0)),
      SchemaTransformation.transform({ encode: n => n + 7, decode: n => n - 7 }))),
    amount: shifted(Schema.Int, Client, Worker, 1),
    shop: Schema.Int.pipe(Schema.withConstructorDefault(Effect.succeed(8)))
  },
  idempotencyKey: p => p.shop + ':' + p.order,
  success: shifted(Schema.NumberFromString, Worker, Client, 2),
  error: shifted(Schema.Int, Worker, Client, 10),
  suspendedRetrySchedule: Schedule.recurs(1)
})
const payload = Schema.toCodecJson(invoice.payloadSchema)
const result = Schema.toCodecJson(Workflow.Result({ success: invoice.successSchema, error: invoice.errorSchema }))
const plain = Schema.toCodecJson(Workflow.Result({ success: Schema.Int, error: Schema.Int }))
const seen = new Map()
const trace = []
let attempts = 0

// layerMemory keeps typed values. Cross the actual payload and result schemas
// explicitly at the same boundaries where a durable transport serializes them.
const handler = invoice.toLayer((input, id) => Effect.gen(function* () {
  const offset = yield* Worker
  assert.equal(offset, 10)
  const wire = yield* Schema.encodeEffect(payload)(input).pipe(Effect.provideService(Client, 7))
  const value = yield* Schema.decodeUnknownEffect(payload)(wire)
  assert.equal(yield* invoice.executionId(value), id)
  if (value.order === 3) {
    if (++attempts === 1) return yield* Workflow.suspend(yield* WorkflowEngine.WorkflowInstance)
    return yield* Effect.fail(17)
  }
  assert(!seen.has(id))
  seen.set(id, wire)
  if (value.order === 1) return value.amount * 3
  const fail = Cause.makeFailReason(17)
  return yield* Effect.failCause(Cause.fromReasons([fail, Cause.makeDieReason(9), fail, Cause.makeFailReason(11)]))
})).pipe(Layer.provide(Layer.succeed(Worker, 10)), Layer.provideMerge(WorkflowEngine.layerMemory))

const program = Effect.gen(function* () {
  const first = { order: 1, amount: 9 }
  assert(Exit.isFailure(yield* Effect.exit(invoice.executionId({ ...first, order: 0 }))))
  trace.push(invoice.idempotencyKey(invoice.payloadSchema.make(first)))
  const id = yield* invoice.executionId(first)
  assert(Option.isNone(yield* invoice.poll(id)))
  assert.equal(yield* invoice.execute(first, { discard: true }), id)
  const later = { order: 1, amount: 66, shop: 8 }
  assert.equal(yield* invoice.executionId(later), id)
  for (const fields of [later, { order: 2, amount: 3 }]) {
    const key = yield* invoice.executionId(fields)
    const exit = yield* Effect.exit(invoice.execute(fields))
    const observed = Option.getOrThrow(yield* invoice.poll(key))
    assert.deepEqual(observed.exit, exit)
    const wire = yield* Schema.encodeEffect(result)(observed).pipe(Effect.provideService(Worker, 10))
    trace.push(key, seen.get(key), wire)
    const read = offset => Schema.decodeUnknownEffect(result)(wire).pipe(Effect.provideService(Client, offset))
    assert(Exit.isFailure(yield* Effect.exit(read(fields.order === 1 ? 100 : 12))))
    for (const offset of [7, 10]) trace.push(Schema.encodeSync(plain)(yield* read(offset)))
  }
  const third = { order: 3, amount: 3 }
  const parked = yield* invoice.execute(third, { discard: true })
  while ((yield* invoice.poll(parked)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  trace.push(Schema.encodeSync(plain)(Option.getOrThrow(yield* invoice.poll(parked))))
  const timed = yield* Effect.exit(invoice.execute(third))
  assert(Exit.isFailure(timed))
  assert.match(String(Cause.squash(timed.cause)), /suspendedRetrySchedule exhausted/)
  yield* invoice.resume(parked)
  yield* Effect.flip(invoice.execute(third))
  yield* captureFailure(invoice, parked)
})
const captureFailure = (flow, id) => Effect.gen(function* () {
  const reply = Option.getOrThrow(yield* flow.poll(id))
  const wire = yield* Schema.encodeEffect(result)(reply).pipe(Effect.provideService(Worker, 10))
  const read = yield* Schema.decodeUnknownEffect(result)(wire).pipe(Effect.provideService(Client, 7))
  trace.push(Schema.encodeSync(plain)(read))
})
await Effect.runPromise(program.pipe(Effect.provide(handler), Effect.timeout(5000)))
assert.equal(attempts, 2)
const paused = invoice.annotate(Workflow.SuspendOnFailure, true)
await Effect.runPromise(Effect.gen(function* () {
  const id = yield* paused.execute({ order: 4, amount: 3 }, { discard: true })
  while ((yield* paused.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  trace.push(Schema.encodeSync(plain)(Option.getOrThrow(yield* paused.poll(id))))
  yield* paused.interrupt(id)
  while ((yield* paused.poll(id)).value?._tag !== 'Complete') yield* Effect.yieldNow
  yield* captureFailure(paused, id)
}).pipe(Effect.provide(paused.toLayer(() => Effect.fail(17)).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))),
  Effect.timeout(5000)))

// Use distinct client services at both codec boundaries, including inside
// the parent. Layer acquisition must outlive suspension and every replay.
const Writer = Context.Service('ParentWriter')
const Add = Context.Service('ChildAdd')
const makeLayerFlow = name => Workflow.make(name, {
  payload: { id: Schema.Int, amount: shifted(Schema.Int, Client, Worker, 1) },
  idempotencyKey: p => String(p.id),
  success: shifted(Schema.Int, Worker, Client, 2),
  error: shifted(Schema.Int, Worker, Client, 10, Schema.Int)
})
const parent = makeLayerFlow('parent')
const child = makeLayerFlow('child')
const layerTrace = []
let opened = 0
let closed = 0
let calls = 0
const cross = (schema, input, offset) => Effect.gen(function* () {
  const codec = Schema.toCodecJson(schema)
  const wire = yield* Schema.encodeEffect(codec)(input)
  return yield* Schema.decodeUnknownEffect(codec)(wire)
}).pipe(Effect.provideService(Client, offset))
const services = Layer.mergeAll(
  Layer.succeed(Worker, 5), Layer.succeed(Writer, 7),
  Layer.effect(Add, Effect.acquireRelease(Effect.sync(() => { opened++; return 2 }),
    () => Effect.sync(() => { closed++ })))
)
const childLayer = child.toLayer((fields, id) => Effect.gen(function* () {
  const instance = yield* WorkflowEngine.WorkflowInstance
  assert.equal(instance.executionId, id)
  assert.equal(instance.workflow._tag, 'child')
  assert.equal(opened, 1)
  assert.equal(closed, 0)
  const order = yield* cross(child.payloadSchema, fields, 7)
  assert.equal(order.amount, 40)
  if (order.id === 4) return yield* Workflow.suspend(instance)
  if (order.id === 9) return 0
  calls++
  if (order.id === 1 && calls === 1) return yield* Workflow.suspend(instance)
  if (order.id === 2) return yield* Effect.fail(11)
  return order.amount + (yield* Add)
}))
const parentLayer = parent.toLayer(fields => Effect.gen(function* () {
  const input = yield* cross(parent.payloadSchema, fields, 3)
  assert.equal(input.amount, 38)
  const writer = yield* Writer
  const started = yield* child.execute(input, { discard: true })
  assert.equal(started, yield* child.executionId(input))
  if (input.id === 4) yield* child.interrupt(started)
  const result = yield* Effect.exit(child.execute({ ...input, amount: 80 }))
  if (Exit.isFailure(result)) {
    if (input.id === 4) {
      assert(Cause.hasDies(result.cause) && !Cause.hasInterrupts(result.cause))
      return yield* Effect.die(99)
    }
    return yield* Effect.fail(yield* cross(child.errorSchema, Cause.squash(result.cause), writer))
  }
  if (input.id === 1) yield* child.execute({ id: 9, amount: 38 }, { discard: true, detached: true })
  return yield* cross(child.successSchema, result.value, writer)
}))
const observe = (schema, input, offset) => cross(schema, input, offset).pipe(Effect.provideService(Worker, 5))
const registered = Layer.merge(parentLayer, childLayer).pipe(
  Layer.provide(services), Layer.provideMerge(WorkflowEngine.layerMemory))
await Effect.runPromise(Effect.gen(function* () {
  const input = { id: 1, amount: 40 }
  const id = yield* parent.execute(input, { discard: true })
  const sub = yield* child.executionId(input)
  layerTrace.push(id, sub)
  while ((yield* parent.poll(id)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  assert.equal((yield* child.poll(sub)).value?._tag, 'Suspended')
  yield* child.resume(sub)
  const value = yield* parent.execute(input)
  for (const offset of [3, 4]) layerTrace.push(yield* observe(parent.successSchema, value, offset))
  const error = yield* Effect.flip(parent.execute({ id: 2, amount: 40 }))
  const success = yield* parent.execute({ id: 3, amount: 40 })
  assert.equal(yield* parent.execute({ id: 3, amount: 60 }), success)
  layerTrace.push(yield* observe(parent.errorSchema, error, 3), yield* observe(parent.successSchema, success, 3))
  const interrupted = yield* Effect.exit(parent.execute({ id: 4, amount: 40 }))
  assert(Exit.isFailure(interrupted) && Cause.squash(interrupted.cause) === 99)
}).pipe(Effect.provide(registered), Effect.timeout(5000)))
assert.deepEqual([opened, closed, calls], [1, 1, 4])
assert.deepEqual(layerTrace.slice(2), [42, 40, 11, 42])

const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_definition'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8',
  env: { ...process.env, DERP_EFFECT_LAYERS: layerTrace.join(',') }
})
assert.match(output,/^PASS workflow_definition$/m)
assert.match(output,/^PASS workflow_definition_layers$/m)
const rows = output.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(rows.map(line => /^(?:[a-f0-9]{32}|[0-9]+:[0-9]+)$/.test(line) ? line : JSON.parse(line)),trace)
console.log('PASS workflow definition, projected identity, scoped registration, transformed child joins, durable replay and resume')
