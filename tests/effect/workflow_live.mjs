import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Cause, Effect, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Activity, DurableClock, DurableDeferred, Workflow, WorkflowEngine, WorkflowProxy, WorkflowProxyServer } =
  await import(req.resolve('effect/workflow'))
const { HttpApi, HttpApiTest } = await import(req.resolve('effect/http-api'))
const { HttpServer } = await import(req.resolve('effect/http'))
const { RpcTest } = await import(req.resolve('effect/rpc'))
const types = { success: Schema.Int, error: Schema.Int }
const live = Workflow.make('Live', {
  payload: { id: Schema.Int }, idempotencyKey: p => String(p.id), ...types
}).annotate(Workflow.CaptureDefects, false)
const prefix = 'shop.'
const group = WorkflowProxy.toRpcGroup([live], { prefix })
const api = HttpApi.make('Orders').add(WorkflowProxy.toHttpApiGroup('shop', [live]))
const encode = Schema.encodeSync(Schema.toCodecJson(Schema.Exit(Schema.Unknown, Schema.Unknown, Schema.Unknown)))
const release = DurableDeferred.make('release', types)
let closes = 0, watches = 0, starts = 0, stops = 0, wins = 0, releases = 0, dies = 0, ticks = 0, resumes = 0
const slow = Activity.make({ name: 'slow', ...types, execute: Effect.gen(function* () {
  yield* Workflow.addFinalizer(() => Effect.sync(() => { closes++ }))
  starts++
  return yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { stops++ })))
}) })
const fast = Activity.make({ name: 'fast', ...types, execute: Effect.gen(function* () {
  while (starts < 2) yield* Effect.yieldNow
  wins++
  return 42
}) })
const die = Activity.make({ name: 'die', ...types, execute: Effect.suspend(() => {
  dies++
  return Effect.die(61)
}) })
const registry = live.toLayer(({ id }) => Effect.gen(function* () {
  if (id === 1) {
    yield* Workflow.addFinalizer(() => Effect.gen(function* () { assert((yield* WorkflowEngine.WorkflowInstance).interrupted); releases++ }))
    return yield* slow
  }
  if (id === 2) {
    for (let i = 0; i < 2; i++) {
      assert.equal(yield* Activity.raceAll('pay', [slow, fast]), 42)
      assert.equal(stops, 2)
      assert.equal(closes, 2)
    }
  }
  if (id === 3) {
    yield* Workflow.addFinalizer(() => Effect.die(73))
    return yield* die
  }
  if (id === 4) {
    yield* DurableClock.sleep({ name: 'timer', duration: 10, inMemoryThreshold: 0 })
    ticks++
  }
  if (id === 7) {
    const instance = yield* WorkflowEngine.WorkflowInstance
    instance.awaitedDeferreds.set(release.name, 1)
    const result = yield* (yield* WorkflowEngine.WorkflowEngine).deferredResult(release)
    if (Option.isSome(result)) return yield* result.value
    watches++
    return yield* Effect.never
  }
  if (id === 5 && resumes++ === 0) return yield* Workflow.suspend(yield* WorkflowEngine.WorkflowInstance)
  if (id === 6) return yield* Effect.fail(17)
  return id + 40
})).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const handlers = Layer.mergeAll(
  WorkflowProxyServer.layerRpcHandlers([live], { prefix }),
  WorkflowProxyServer.layerHttpApi(api, 'shop', [live]),
  HttpServer.layerServices
).pipe(Layer.provideMerge(registry))
const expected = []
const scenario = Effect.gen(function* () {
  const engine = yield* WorkflowEngine.WorkflowEngine
  const active = yield* live.execute({ id: 1 }, { discard: true })
  while (!starts) yield* Effect.yieldNow
  assert(Option.isNone(yield* live.poll(active)))
  yield* live.execute({ id: 4 }, { discard: true })
  while (!ticks) yield* Effect.yieldNow
  yield* engine.interruptUnsafe(live, active)
  while (Option.isNone(yield* live.poll(active))) yield* Effect.yieldNow
  const complete = Option.getOrThrow(yield* live.poll(active))
  assert(Cause.hasInterruptsOnly(complete.exit.cause))
  assert.equal(releases, 2)
  expected.push('interrupted')
  assert.equal(yield* live.execute({ id: 2 }), 42)
  assert.equal(wins, 1)
  assert.equal(starts, 2)
  expected.push('joined')
  for (let i = 0; i < 2; i++) {
    if (i) yield* live.resume(yield* live.executionId({ id: 3 }))
    const exit = yield* Effect.exit(live.execute({ id: 3 }))
    assert(Cause.hasDies(exit.cause))
    expected.push(encode(exit))
  }
  assert.equal(dies, 1)
  const waiting = yield* live.execute({ id: 7 }, { discard: true })
  while (!watches) yield* Effect.yieldNow
  const token = DurableDeferred.tokenFromExecutionId(release, { workflow: live, executionId: waiting })
  yield* DurableDeferred.succeed(release, { token, value: 79 })
  expected.push(yield* live.execute({ id: 7 }))
  assert.equal(watches, 1)
  const { shop } = yield* HttpApiTest.groups(api, ['shop'])
  const rpc = yield* RpcTest.makeClient(group, { disableFatalDefects: true })
  const payload = { id: 5 }
  const executionId = yield* shop.LiveDiscard({ payload })
  while (Option.isNone(yield* live.poll(executionId))) yield* Effect.yieldNow
  expected.push(executionId, (yield* shop.LiveResume({ payload: { executionId } })) ?? null, yield* shop.Live({ payload }))
  for (const call of [rpc['shop.LiveDiscard'](payload), rpc['shop.LiveResume']({ executionId }), rpc['shop.Live'](payload), rpc['shop.Live']({ id: 6 }), rpc['shop.Live']({ id: 3 })]) {
    const exit = yield* Effect.exit(call)
    expected.push(encode(Exit.isSuccess(exit) && exit.value === undefined ? Exit.succeed(null) : exit))
  }
})
await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(handlers), Effect.timeout(10000)))
const deps = ['workflow','workflow_proxy','sql','sqlite','postgres','persistence','http_api','http_server',
  'http_client','tls','compress','websocket'].flatMap(name => ['-I', 'libs/' + name])
const result = spawnSync(process.env.DERP || 'bin/derp', [
  'miri','--test','tests/effect/workflow_live.derp', ...deps,
  '-lpq','-lsqlite3','-lcurl','-lssl','-lcrypto','-lz','-ldeflate','--filter','workflow_live'
], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..',import.meta.url)) })
if (result.status !== 0) throw Error(result.stdout + result.stderr)
assert.match(result.stdout, /^PASS workflow_live$/m)
for (const line of result.stdout.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
const lines = result.stdout.trim().split('\n').filter(l => !/^(PASS |\d+ passed)/.test(l))
assert.deepEqual(lines.filter(Boolean).map((line, i) => {
  if (i < 2) return line
  const value = JSON.parse(line)
  if (i < 8) return value
  assert.equal(value._tag, 'Exit')
  assert.equal(value.requestId, '1')
  return value.exit
}), expected)
console.log('PASS workflow_live against Effect 4.2.1 (active interruption, clock, deferred wake, joined race, defect replay, HTTP and RPC)')
