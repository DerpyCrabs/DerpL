import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Context, Effect, Exit, Layer, Option, Schedule, Schema } = await import(req.resolve('effect'))
const { Activity, DurableDeferred, Workflow, WorkflowEngine, WorkflowProxy, WorkflowProxyServer } =
  await import(req.resolve('effect/workflow'))
const { HttpApi, HttpApiTest } = await import(req.resolve('effect/http-api'))
const { HttpServer } = await import(req.resolve('effect/http'))
const { RpcTest } = await import(req.resolve('effect/rpc'))
const region = Context.Reference('region', { defaultValue: () => 0 })
const priority = Context.Reference('priority', { defaultValue: () => 0 })
const service = Context.Service('Price')
const types = { success: Schema.Int, error: Schema.Int }
const base = Workflow.make('PriceOrder', {
  payload: { id: Schema.Int, n: Schema.Int }, idempotencyKey: p => String(p.id), ...types
})
function annotate(original, value, rank) {
  const tagged = original.annotate(region, 1)
  const updated = tagged.annotateMerge(Context.add(Context.make(region, value), priority, rank))
  assert.equal(Context.get(original.annotations, region), 0)
  assert.equal(Context.get(tagged.annotations, region), 1)
  assert.equal(Context.get(updated.annotations, region), value)
  assert.equal(Context.get(updated.annotations, priority), rank)
  return updated
}
const flow = annotate(base, 7, 2)
const prefix = 'sales.'
const group = WorkflowProxy.toRpcGroup([flow], { prefix })
const httpGroup = WorkflowProxy.toHttpApiGroup('sales', [flow])
const api = HttpApi.make('order').add(httpGroup)
const routes = []
for (const [name, endpoint] of Object.entries(httpGroup.endpoints)) {
  const rpc = group.requests.get(prefix + name)
  assert.equal(endpoint.method, 'POST')
  for (const entry of [endpoint, rpc]) {
    assert.equal(Context.get(entry.annotations, region), 7)
    assert.equal(Context.get(entry.annotations, priority), 2)
  }
  assert.throws(() => Schema.decodeUnknownSync(rpc.payloadSchema)({}))
  if (name === 'PriceOrder') {
    assert.equal(Schema.decodeUnknownSync(rpc.successSchema)(42), 42)
    assert.throws(() => Schema.decodeUnknownSync(rpc.successSchema)(false))
    assert.equal(Schema.decodeUnknownSync(rpc.errorSchema)(17), 17)
  }
  routes.push(name, endpoint.path, rpc.key)
}
const instance = WorkflowEngine.WorkflowInstance
const answer = DurableDeferred.make('answer', types)
const held = DurableDeferred.make('held', types)
const approval = DurableDeferred.make('approval', types)
const stored = DurableDeferred.make('stored', types)
const raw = []
const jsonExit = Schema.encodeSync(Schema.toCodecJson(Schema.Exit(Schema.Unknown, Schema.Unknown, Schema.Unknown)))
let calls = 0
let turns = 0
const quote = annotate(Activity.make({
  name: 'Quote', success: Schema.NumberFromString, error: Schema.NumberFromString,
  interruptRetryPolicy: Schedule.recurs(1).pipe(Schedule.while(meta => Cause.hasInterrupts(meta.input))),
  execute: Effect.gen(function* () {
    const price = yield* service
    assert.equal((yield* instance).activityState.count, 0)
    assert.equal(yield* Activity.CurrentAttempt, 1)
    const n = calls++
    if (n === 0) return yield* Effect.interrupt
    if (n === 2 || n === 3) {
      return yield* Effect.failCause(Cause.fromReasons([7, 8].map(e => Cause.makeFailReason(e))))
    }
    return price + n
  })
}), 9, 3)
const registry = flow.toLayer(order => Effect.gen(function* () {
  const ctx = yield* instance
  const state = ctx.activityState
  assert.equal(state.count, 0)
  assert.equal(state.latch.isOpen(), false)
  assert.equal(ctx.awaitedDeferreds.size, 0)
  assert.equal(ctx.completedDeferreds.size, 0)
  if (order.id === 1) {
    for (const effect of [quote.execute, quote.execute, quote.executeEncoded, quote, quote]) {
      raw.push(jsonExit(yield* Effect.exit(effect)))
    }
    assert.equal(calls, 5)
    assert(state.latch.isOpen())
    const nested = Workflow.wrapActivityResult(Effect.gen(function* () {
      assert.equal(state.count, 1)
      assert(!state.latch.isOpen())
      return yield* Workflow.wrapActivityResult(Effect.suspend(() => {
        assert.equal(state.count, 2)
        return Effect.fail('stop')
      }), () => false)
    }), () => false)
    assert.equal(yield* Effect.flip(nested), 'stop')
    assert.equal(state.count, 0)
    assert(state.latch.isOpen())
    ctx.completedDeferreds.add('manual').add('manual')
    const engine = yield* WorkflowEngine.WorkflowEngine
    assert(Option.isSome(yield* engine.deferredResult(answer)))
    assert.equal(ctx.awaitedDeferreds.size, 0)
    for (let i = 0; i < 2; i++) assert.equal(yield* DurableDeferred.await(answer), 42)
    for (const n of [31, 32]) {
      const result = yield* DurableDeferred.into(Effect.gen(function* () {
        const local = yield* instance
        assert.equal(state.count, 1)
        assert.equal(local.activityState.count, 0)
        assert(!local.activityState.latch.isOpen())
        assert(local.completedDeferreds.has('manual'))
        assert.equal(local.awaitedDeferreds.get('answer'), 2)
        yield* DurableDeferred.await(answer)
        assert.equal(ctx.awaitedDeferreds.get('answer'), 3)
        return n
      }), held)
      assert.equal(result, n)
      assert.equal(ctx.awaitedDeferreds.get('answer'), 2)
      assert.equal(state.count, 0)
      assert(state.latch.isOpen())
    }
    assert(!ctx.completedDeferreds.has('held'))
    assert.equal(yield* DurableDeferred.await(held), 31)
  }
  if (order.id === 2) {
    turns++
    const engine = yield* WorkflowEngine.WorkflowEngine
    assert(Option.isNone(yield* engine.deferredResult(stored)))
    const result = yield* DurableDeferred.into(DurableDeferred.await(approval), stored)
    assert(!ctx.awaitedDeferreds.has('approval'))
    return result
  }
  if (order.id === 3) return yield* Effect.fail(17)
  return order.n + (yield* service)
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory), Layer.provide(Layer.succeed(service, 40)))
const handlers = Layer.mergeAll(
  WorkflowProxyServer.layerRpcHandlers([flow], { prefix }),
  WorkflowProxyServer.layerHttpApi(api, 'sales', [flow]),
  HttpServer.layerServices
).pipe(Layer.provideMerge(registry))
const results = []
const scenario = Effect.gen(function* () {
  const rpc = yield* RpcTest.makeClient(group, { disableFatalDefects: true })
  const { sales } = yield* HttpApiTest.groups(api, ['sales'])
  const first = { id: 1, n: 2 }
  const second = { id: 2, n: 3 }
  const token = yield* DurableDeferred.tokenFromPayload(answer, { workflow: flow, payload: first })
  yield* DurableDeferred.succeed(answer, { token, value: 42 })
  const id = yield* rpc['sales.PriceOrderDiscard'](first)
  results.push(jsonExit(Exit.succeed(id)))
  results.push(jsonExit(yield* Effect.exit(sales.PriceOrder({ payload: { id: 1, n: 99 } }))))
  const executionId = yield* sales.PriceOrderDiscard({ payload: second })
  results.push(jsonExit(Exit.succeed(executionId)))
  while (Option.isNone(yield* flow.poll(executionId))) yield* Effect.yieldNow
  assert.equal(Option.getOrThrow(yield* flow.poll(executionId))._tag, 'Suspended')
  yield* DurableDeferred.succeed(approval, {
    token: DurableDeferred.tokenFromExecutionId(approval, { workflow: flow, executionId }), value: 73
  })
  results.push(jsonExit(yield* Effect.exit(rpc['sales.PriceOrder'](second))))
  for (const resume of [rpc['sales.PriceOrderResume']({ executionId }), sales.PriceOrderResume({ payload: { executionId } })]) {
    const done = yield* resume
    assert.equal(done, undefined)
    results.push(jsonExit(Exit.succeed(null)))
  }
  results.push(jsonExit(yield* Effect.exit(rpc['sales.PriceOrder']({ id: 3, n: 0 }))))
  assert.equal(turns, 2)
})
await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(handlers), Effect.timeout(5000)))
const deps = ['workflow','workflow_proxy','sql','sqlite','postgres','persistence','http_api','http_server',
  'http_client','tls','compress','websocket'].flatMap(name => ['-I', 'libs/' + name])
const result = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','tests/effect/workflow_bindings.derp', ...deps,
  '-lpq','-lsqlite3','-lcurl','-lssl','-lcrypto','-lz','-ldeflate','--filter','workflow_bindings'
], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..',import.meta.url)) })
if (result.status !== 0) throw Error(result.stdout + result.stderr)
assert.match(result.stdout, /^PASS workflow_bindings$/m)
for (const line of result.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
const lines = result.stdout.trim().split('\n').filter(l => !/^(PASS |\d+ passed)/.test(l))
assert.deepEqual(lines.splice(0, routes.length), routes)
assert.deepEqual(lines.map(l => JSON.parse(l)), [...raw, ...results])
console.log('PASS workflow_bindings against Effect 4.2.1 (3 routes, 5 activity exits, 7 handler exits)')
