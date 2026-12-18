import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const { WorkflowInstance } = WorkflowEngine
const types = { success: Schema.Int, error: Schema.Int }
const make = name => Workflow.make(name, {
  payload: { id: Schema.Int, amount: Schema.Int }, idempotencyKey: p => String(p.id), ...types
})
const orders = make('orders')
const paused = make('paused').annotate(Workflow.SuspendOnFailure, true)
const escape = make('escape').annotate(Workflow.CaptureDefects, false)
const gate = DurableDeferred.make('release', types)
const encode = Schema.encodeSync(Schema.toCodecJson(Workflow.Result(types)))
const trace = []
const record = reply => {
  const wire = encode(reply)
  // Interruptor IDs are allocated by the host fiber runtime.
  for (const reason of wire.exit?.cause ?? []) if (reason._tag === 'Interrupt') reason.fiberId = null
  trace.push(wire)
}
let turns = 0, bodies = 0, childTurns = 0
const order = id => ({ id, amount: 40 })
const retain = code => Workflow.addFinalizer(exit => Effect.gen(function* () {
  const ctx = yield* WorkflowInstance
  assert.equal(ctx.activityState.count, 0)
  trace.push('close '+code)
  if (code === 31 || code === 41) {
    assert(!ctx.interrupted && Exit.isSuccess(exit) && exit.value === undefined)
    assert.equal(ctx.awaitedDeferreds.size, 0)
    assert.deepEqual([...ctx.completedDeferreds],['earlier'])
    assert(ctx.activityState.latch.isOpen())
  } else if (code === 32 || code === 42) {
    assert(ctx.interrupted && Exit.isFailure(exit))
    assert.deepEqual([...ctx.completedDeferreds],['latest'])
    assert.equal(Cause.hasInterruptsOnly(exit.cause), code === 32)
    const driver = yield* WorkflowEngine.WorkflowEngine
    assert.deepEqual(Option.getOrThrow(yield* driver.deferredResult(gate)),Exit.succeed(17))
  } else if (code === 81 || code === 82) {
    assert.equal(yield* Activity.CurrentAttempt,code-80)
  } else {
    if (code === 62) assert(Exit.isFailure(exit) && Cause.squash(exit.cause) === 7)
    else assert.deepEqual(exit,Exit.succeed(code === 67 ? 17 : 42))
    return yield* Effect.die(code)
  }
}))
const release = Activity.make({ name: 'release', ...types, execute: Effect.gen(function* () {
  const ctx = yield* WorkflowInstance
  assert(ctx.interrupted && !ctx.activityState.latch.isOpen())
  assert.equal(ctx.awaitedDeferreds.size,0)
  assert.equal(ctx.completedDeferreds.size,0)
  const brand = Object.keys(gate).find(key => key.startsWith('~effect/'))
  assert.equal(gate[brand],brand)
  trace.push(brand,DurableDeferred.TokenTypeId)
  const token = yield* DurableDeferred.token(gate)
  for (const value of [17,99]) yield* DurableDeferred.succeed(gate,{token,value})
  return 17
}) })
const undo = (value,cause) => Effect.gen(function* () {
  const ctx = yield* WorkflowInstance
  assert(ctx.interrupted && ctx.activityState.latch.isOpen())
  assert(Cause.hasInterruptsOnly(cause) || Cause.squash(cause) === 19)
  trace.push('undo '+value)
  for (let i=0;i<2;i++) assert.equal(yield* release,17)
})
const handler = ({id,amount}) => Effect.gen(function* () {
  const ctx = yield* WorkflowInstance
  assert(!ctx.interrupted && !ctx.activityState.latch.isOpen())
  assert.equal(ctx.activityState.count,0)
  assert.equal(ctx.awaitedDeferreds.size,0)
  if (id === 9) {
    if (++childTurns === 1) return yield* Effect.fail(77)
    yield* retain(66)
    return amount+2
  }
  const turn = ++turns
  if (id === 6) return yield* paused.execute(order(9))
  if (id === 8) return yield* Activity.retry(Effect.gen(function* () {
    const attempt = yield* Activity.CurrentAttempt
    yield* retain(80+attempt)
    if (attempt === 1) return yield* Effect.fail(7)
    return amount+2
  }),{times:1})
  if ([1,2,5].includes(id)) {
    if (id === 1) yield* retain(60)
    if (turn === 1) yield* retain(60+id)
    if (id === 2) return yield* Workflow.withCompensation(Effect.fail(7),undo)
    return amount+2
  }
  const reserve = Activity.make({ name:'reserve', ...types, execute:Effect.gen(function* () {
    const local = yield* WorkflowInstance
    assert(!local.interrupted && !local.activityState.latch.isOpen())
    assert.equal(++bodies,1)
    trace.push('reserve')
    if (id === 7) yield* retain(67)
    return 17
  }) })
  const step = yield* Effect.exit(reserve)
  assert.equal(ctx.activityState.count,0)
  assert(ctx.activityState.latch.isOpen())
  if (id === 7) {
    assert(Exit.isFailure(step) && Cause.squash(step.cause) === 67)
    if (turn === 1) return yield* Workflow.suspend(ctx)
    return yield* step
  }
  ctx.completedDeferreds.add(turn === 1 ? 'earlier' : 'latest')
  yield* retain(id*10+turn)
  assert.equal(yield* orders.withCompensation(step,undo),17)
  if (turn === 1) return yield* DurableDeferred.await(gate)
  if (id === 3) return yield* Activity.make({ name:'blocked',execute:Effect.sync(() => assert.fail('new work')) })
  return yield* Effect.fail(19)
})
const wait = Effect.fnUntraced(function* (workflow,key,tag) {
  for (;;) {
    const reply = yield* workflow.poll(key)
    if (reply.value?._tag === tag) return reply.value
    yield* Effect.yieldNow
  }
})
const layers = Layer.mergeAll(orders.toLayer(handler),paused.toLayer(handler),escape.toLayer(handler))
await Effect.runPromise(Effect.gen(function* () {
  const driver = yield* WorkflowEngine.WorkflowEngine
  for (let id=1;id<=8;id++) {
    turns = bodies = 0
    trace.push('case '+id)
    const root = id === 5 ? escape : orders
    const key = yield* root.executionId(order(id))
    assert(Option.isNone(yield* root.poll(key)))
    yield* root.execute(order(id),{discard:true})
    if (id === 5) {
      for (;;) {
        const observed = yield* Effect.exit(root.poll(key))
        if (Exit.isFailure(observed)) { assert(Cause.hasDies(observed.cause)); break }
        yield* Effect.yieldNow
      }
      trace.push('escaped')
      yield* root.resume(key)
    } else if ([3,4,6,7].includes(id)) {
      const first = yield* wait(root,key,'Suspended')
      assert(!first.failed)
      record(first)
      if (id === 3) yield* root.interrupt(key)
      if (id === 4) yield* driver.interruptUnsafe(root,key)
      if (id === 6) yield* paused.resume(yield* paused.executionId(order(9)))
      if (id === 7) yield* root.resume(key)
    }
    const done = yield* wait(root,key,'Complete')
    record(done)
    const count = turns
    yield* root.resume(key)
    assert.deepEqual(Option.getOrThrow(yield* root.poll(key)),done)
    assert.equal(turns,count)
  }
}).pipe(Effect.provide(layers.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))),Effect.timeout(8000)))

const output = execFileSync(process.env.DERP || 'bin/derp',['miri','--test','libs/workflow','--filter','workflow_finalizers'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)), encoding:'utf8', stdio:['ignore','pipe','inherit']
})
assert.match(output,/^PASS workflow_finalizers$/m)
const lines = output.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual(lines.map(line => line.startsWith('{') ? JSON.parse(line) : line),trace)
console.log('PASS workflow_finalizers against Effect 4.2.1 ('+trace.length+' matching events)')
