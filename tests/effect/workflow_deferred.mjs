import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect, Exit, Layer, Option, Schema, SchemaTransformation, Scope } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine } = await import(req.resolve('effect/workflow'))
const Writer = Context.Service('DeferredWriter')
const Reader = Context.Service('DeferredReader')
const field = factor => Schema.Int.pipe(Schema.decodeTo(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  SchemaTransformation.transformEffect({
    encode: n => Effect.map(Writer, offset => n + offset * factor),
    decode: n => Effect.map(Reader, offset => n - offset * factor)
  })
))
const types = { success: field(1), error: field(10) }
const flow = Workflow.make('receipt', {
  payload: { n: Schema.Int }, idempotencyKey: p => String(p.n), success: Schema.Int, error: Schema.Int
})
const reply = DurableDeferred.make('reply/📦', types)
const held = DurableDeferred.make('held', types)
const trace = []
const wire = Schema.encodeSync(Schema.toCodecJson(Schema.Exit(Schema.Int, Schema.Int, Schema.Int)))
const capture = exit => trace.push(wire(exit))
const mixed = Cause.fromReasons([Cause.makeFailReason(5), Cause.makeInterruptReason(7),
  Cause.makeDieReason(13), Cause.makeFailReason(5)])
const payload = { n: 1 }
const id = await Effect.runPromise(flow.executionId(payload))
const saved = new Map()
const engine = WorkflowEngine.makeUnsafe({
  deferredDone: opts => Effect.sync(() => {
    assert.equal(opts.workflowName, flow._tag)
    assert.equal(opts.executionId, id)
    if (!saved.has(opts.deferredName)) saved.set(opts.deferredName, opts.exit)
  }),
  deferredResult: gate => Effect.sync(() => Option.fromNullishOr(saved.get(gate.name)))
})
const state = WorkflowEngine.WorkflowInstance.initial(flow, id)
const run = Effect.gen(function* () {
  const attempt = yield* reply.withActivityAttempt.pipe(Effect.provideService(Activity.CurrentAttempt, 2))
  assert.equal(attempt.successSchema, reply.successSchema)
  assert.equal(attempt.errorSchema, reply.errorSchema)
  assert.equal(attempt.name, reply.name + '/2')
  const token = yield* DurableDeferred.tokenFromPayload(attempt, { workflow: flow, payload })
  assert.equal(token, yield* DurableDeferred.token(attempt))
  assert.equal(token, DurableDeferred.tokenFromExecutionId(attempt, { workflow: flow, executionId: id }))
  const parsed = DurableDeferred.TokenParsed.fromString(token)
  assert.equal(parsed.asToken, token)
  assert.equal(DurableDeferred.TokenParsed.encode(parsed), token)
  trace.push(token)
  assert(Option.isNone(yield* engine.deferredResult(attempt)))
  assert(Exit.isFailure(yield* Effect.exit(DurableDeferred.succeed(attempt, { token, value: -1 }))))
  assert.equal(saved.size, 0)
  yield* DurableDeferred.succeed(attempt, { token, value: 42 })
  yield* DurableDeferred.fail(attempt, { token, error: 8 })
  capture(saved.get(attempt.name))
  capture(Option.getOrThrow(yield* engine.deferredResult(attempt)))
  assert(Exit.isFailure(yield* Effect.exit(engine.deferredResult(attempt).pipe(Effect.provideService(Reader, 100)))))
  capture(yield* Effect.exit(DurableDeferred.await(attempt).pipe(Effect.provideService(Reader, 10))))
  yield* DurableDeferred.failCause(reply, { token: yield* DurableDeferred.token(reply), cause: mixed })
  capture(saved.get(reply.name))
  capture(yield* Effect.exit(DurableDeferred.await(reply)))
  const into = action => Effect.exit(DurableDeferred.into(action, held))
  capture(yield* into(Effect.failCause(mixed)))
  capture(yield* into(Effect.succeed(12)))
  capture(saved.get(held.name))
  capture(yield* Effect.exit(DurableDeferred.await(held)))
  const paid = DurableDeferred.make('paid', types)
  capture(yield* Effect.exit(DurableDeferred.into(Effect.succeed(40), paid)))
  capture(yield* Effect.exit(DurableDeferred.await(paid)))
  const race = DurableDeferred.raceAll({ name: 'cached', ...types, effects: [Effect.succeed(20)] })
  capture(yield* Effect.exit(race))
  capture(yield* Effect.exit(race))
  const denied = DurableDeferred.raceAll({ name: 'failed', ...types, effects: [Effect.fail(9)] })
  capture(yield* Effect.exit(denied))
  capture(yield* Effect.exit(denied))
})
await Effect.runPromise(run.pipe(Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
  Effect.provideService(WorkflowEngine.WorkflowInstance, state), Effect.provideService(Writer, 10),
  Effect.provideService(Reader, 4), Effect.ensuring(Scope.close(state.scope, Exit.void))))

// Use the real memory engine to exercise suspension, wake and terminal failure.
const handler = flow.toLayer(() => DurableDeferred.into(DurableDeferred.await(reply), held).pipe(
  Effect.provideService(Writer, 10), Effect.provideService(Reader, 4)))
await Effect.runPromise(Effect.gen(function* () {
  const job = { n: 2 }
  const executionId = yield* flow.execute(job, { discard: true })
  while ((yield* flow.poll(executionId)).value?._tag !== 'Suspended') yield* Effect.yieldNow
  const token = yield* DurableDeferred.tokenFromPayload(reply, { workflow: flow, payload: job })
  yield* DurableDeferred.done(reply, { token, exit: Exit.fail(8) })
  capture(yield* Effect.exit(flow.execute(job)))
}).pipe(Effect.provide(handler.pipe(Layer.provideMerge(WorkflowEngine.layerMemory))),
  Effect.provideService(Writer, 10), Effect.timeout(5000)))

const args = process.argv.includes('--miri') ? ['miri','--test','libs/workflow'] : ['test','libs/workflow']
const output = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','workflow_deferred_codec'], {
  cwd: fileURLToPath(new URL('../..',import.meta.url)), encoding: 'utf8'
})
assert.match(output,/^PASS workflow_deferred_codec$/m)
const lines = output.trim().split('\n').filter(line => !/^(PASS |\d+ passed)/.test(line))
assert.deepEqual([lines[0], ...lines.slice(1).map(line => JSON.parse(line))], trace)
console.log('PASS workflow deferred tokens, transformed exits, replay and automatic completion')
