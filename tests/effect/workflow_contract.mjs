import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect, Exit, Option, Schedule, Schema } = await import(req.resolve('effect'))
const { DurableClock, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))

const Offset = Context.Service('Ticket/Offset')
const Bonus = Context.Service('Ticket/Bonus')
const Region = Context.Service('Ticket/Region')
const Priority = Context.Service('Ticket/Priority')
const payload = Schema.Struct({
  ticketId: Schema.Int.check(Schema.isGreaterThan(0)), count: Schema.Int,
  flag: Schema.optionalKey(Schema.NullOr(Schema.Boolean)), delta: Schema.optionalKey(Schema.Int)
})
const types = { success: Schema.Int, error: Schema.Int }
const entries = new Map()
const typeId = '~effect/workflow/Workflow'
for (const name of ['manual','automatic']) {
  const suspendedRetrySchedule = name === 'manual' ? Schedule.recurs(0) : Schedule.spaced(30000)
  const base = Workflow.make(name, { payload, ...types, suspendedRetrySchedule, idempotencyKey: p => String(p.ticketId) })
  const one = base.annotate(Region,1)
  const flow = one.annotateMerge(Context.make(Region,9).pipe(Context.add(Priority,4)))
  assert.equal(base[typeId],typeId)
  assert(Option.isNone(Context.getOption(base.annotations,Region)))
  assert.equal(Context.get(one.annotations,Region),1)
  assert.equal(flow.suspendedRetrySchedule,suspendedRetrySchedule)
  assert.equal(flow.successSchema,Schema.Int)
  assert.equal(flow.errorSchema,Schema.Int)
  const validate = Schema.decodeUnknownSync(flow.payloadSchema)
  validate({ ticketId: 1, count: 40 })
  assert.throws(() => validate({ ticket_id: 1, count: 40 }))
  assert.throws(() => validate({ ticketId: 1, count: 40, flag: 3 }))
  assert.throws(() => Schema.decodeUnknownSync(flow.successSchema)(false))
  assert.throws(() => Schema.decodeUnknownSync(flow.errorSchema)(null))
  const fields = flow.payloadSchema.fields
  assert.throws(() => Schema.decodeUnknownSync(fields.ticketId)(false))
  assert.throws(() => Schema.decodeUnknownSync(fields.flag)(1))
  assert.throws(() => Schema.decodeUnknownSync(fields.delta)(null))
  assert.equal(Schema.decodeUnknownSync(fields.flag)(null),null)
  assert.equal(Schema.decodeUnknownSync(fields.flag)(true),true)
  entries.set(flow._tag,flow)
}

const manual = entries.get('manual')
const automatic = entries.get('automatic')
const first = { ticketId: 1, count: 40 }
const trace = []
const result = Schema.toCodecJson(Workflow.Result(types))
const encode = Schema.encodeSync(result)
function report(reply) {
  assert(Workflow.isResult(reply))
  assert(!Workflow.isResult(reply.exit))
  trace.push(reply['~effect/workflow/Workflow/Result'], encode(reply))
}
const wait = Effect.fnUntraced(function* (flow,id,tag) {
  for (;;) {
    const status = yield* flow.poll(id)
    if (status.value?._tag === tag) return status.value
    yield* Effect.yieldNow
  }
})
// Cross the wire explicitly. The memory engine itself passes typed values.
let count = 0
const handle = (input,id) => Effect.gen(function* () {
  const instance = yield* WorkflowEngine.WorkflowInstance
  const flow = instance.workflow
  assert.equal(instance.executionId,id)
  assert.equal(yield* flow.executionId(input),id)
  assert.equal(Context.get(flow.annotations,Region),9)
  assert.equal(Context.get(flow.annotations,Priority),4)
  assert.equal(flow.payloadSchema.fields.count,Schema.Int)
  const offset = yield* Offset
  const bonus = yield* Bonus
  assert.equal(bonus,6)
  assert.equal(input.count,40)
  const n = input.count - offset + bonus
  if (input.ticketId === 1) {
    assert.equal(offset,++count === 1 ? 3 : 5)
    if (count === 1) return yield* Workflow.suspend(instance)
  }
  if (input.ticketId === 3) return yield* Workflow.suspend(instance)
  if (input.ticketId === 2) {
    assert.equal(offset,2)
    yield* DurableClock.sleep({ name: 'wake', duration: 20, inMemoryThreshold: 0 })
    return yield* Effect.fail(n + 10 * offset)
  }
  return n + 2 * offset
})
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine
  for (const flow of entries.values()) {
    yield* engine.register(flow,handle).pipe(Effect.provideService(Bonus,6), Effect.provideService(Offset,2))
  }
  const id = yield* manual.executionId(first)
  trace.push(id)
  assert(Option.isNone(yield* manual.poll(id)))
  assert.equal(yield* manual.execute(first,{discard:true}).pipe(Effect.provideService(Offset,3)),id)
  report(yield* wait(manual,id,'Suspended'))
  const exhausted = yield* Effect.exit(manual.execute(first))
  assert(Exit.isFailure(exhausted))
  assert.match(String(Cause.squash(exhausted.cause)),/suspendedRetrySchedule exhausted/)
  trace.push(manual[typeId],manual._tag,...Object.keys(manual.payloadSchema.fields))
  yield* manual.resume(id).pipe(Effect.provideService(Offset,5))
  const completed = yield* wait(manual,id,'Complete')
  report(completed)
  assert.equal(yield* manual.execute({ ...first, count: 88 }),completed.exit.value)
  assert.equal(count,2)
  const third = yield* manual.execute({ ...first,ticketId:3 },{ discard:true })
  yield* wait(manual,third,'Suspended')
  yield* manual.interrupt(third)
  const stopped = yield* wait(manual,third,'Complete')
  assert(Exit.isFailure(stopped.exit) && Cause.hasInterruptsOnly(stopped.exit.cause))
  trace.push('interrupted')
  const second = { ...first,ticketId:2 }
  assert.equal(yield* Effect.flip(automatic.execute(second)),64)
  report(Option.getOrThrow(yield* automatic.poll(yield* automatic.executionId(second))))
  assert.equal(yield* automatic.execute({ ...first,ticketId:4 }).pipe(Effect.provideService(Offset,3)),49)
})).pipe(Effect.provide(WorkflowEngine.layerMemory),Effect.timeout(5000)))

const args = process.argv.includes('--miri') ? ['miri','--test'] : ['test']
const output = execFileSync(process.env.DERP || 'bin/derp',[...args,'libs/workflow','--filter','workflow_contract'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8'
})
assert.match(output,/^PASS workflow_contract$/m)
const rows = output.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(rows.map(line => line.startsWith('{') ? JSON.parse(line) : line),trace)
console.log('PASS workflow contract, ' + rows.length + ' matching events, typed fields, captured services, erased execution and recovery')
