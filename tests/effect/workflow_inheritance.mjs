import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Cause, Exit, Layer, Option, Schema } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, WorkflowProxy, WorkflowProxyServer } = await import(req.resolve('effect/workflow'))
const { RpcTest } = await import(req.resolve('effect/rpc'))
const types = { success: Schema.Int, error: Schema.Int }
const define = name => Workflow.make(name, {
  ...types, payload: { n: Schema.Int }, idempotencyKey: p => String(p.n)
})
const batch = define('Batch')
const repair = define('Repair').annotate(Workflow.SuspendOnFailure, true)
const decline = define('Decline')
const group = WorkflowProxy.toRpcGroup([batch])
const encode = Schema.encodeSync(Schema.toCodecJson(Workflow.Result(types)))
const observed = []
let attempts = 0
const registry = Layer.mergeAll(
  batch.toLayer(p => p.n === 1 ? repair.execute(p) : decline.execute(p)),
  repair.toLayer(Effect.fnUntraced(function* () {
    if (++attempts === 1) return yield* Effect.fail(12)
    yield* Workflow.addFinalizer(exit => {
      assert(Exit.isSuccess(exit))
      return Effect.failCause(Cause.fromReasons([43,9,43].map(n => Cause.makeDieReason(n))))
    })
    return 7
  })),
  decline.toLayer(Effect.fnUntraced(function* () {
    for (const n of [9,43]) yield* Workflow.addFinalizer(exit => {
      assert(Exit.isFailure(exit) && Cause.squash(exit.cause) === 12)
      observed.push(n)
      return Effect.die(n)
    })
    return yield* Effect.fail(12)
  }))
).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const handlers = WorkflowProxyServer.layerRpcHandlers([batch]).pipe(Layer.provideMerge(registry))
const scenario = Effect.gen(function* () {
  const full = yield* RpcTest.makeClient(group, { disableFatalDefects: true })
  const fatal = yield* RpcTest.makeClient(group)
  const id = yield* full.BatchDiscard({ n: 1 })
  const child = yield* repair.executionId({ n: 1 })
  let paused
  while (!paused) {
    const state = yield* batch.poll(id)
    if (Option.isSome(state) && state.value._tag === 'Suspended') paused = state.value
    yield* Effect.yieldNow
  }
  assert.equal(paused.failed, undefined)
  assert.equal(Cause.squash(paused.cause), 12)
  assert.equal(Option.getOrThrow(yield* repair.poll(child)).failed, true)
  yield* repair.resume(child)
  const values = [encode(paused)]
  for (const n of [1,2]) {
    const exit = yield* Effect.exit(full.Batch({ n }))
    assert(Exit.isFailure(exit))
    const result = encode(Option.getOrThrow(yield* batch.poll(yield* batch.executionId({ n }))))
    assert.deepEqual(result, encode(new Workflow.Complete({ exit })))
    const fault = yield* Effect.exit(fatal.Batch({ n }))
    assert(Exit.isFailure(fault) && Cause.hasDies(fault.cause))
    values.push(result, Cause.squash(fault.cause))
  }
  assert.deepEqual(observed, [43,9])
  assert.equal(attempts, 2)
  return values
})
const expected = await Effect.runPromise(scenario.pipe(Effect.scoped, Effect.provide(handlers), Effect.timeout(5000)))
const deps = ['workflow','workflow_proxy','sql','sqlite','postgres','persistence','http_api','http_server',
  'http_client','tls','compress','websocket'].flatMap(name => ['-I', 'libs/' + name])
const output = execFileSync(process.env.DERP || 'bin/derp', [
  'miri','--test','tests/effect/workflow_inheritance.derp', ...deps,
  '-lpq','-lsqlite3','-lcurl','-lssl','-lcrypto','-lz','-ldeflate','--filter','workflow_inheritance'
], { encoding: 'utf8', cwd: fileURLToPath(new URL('../..',import.meta.url)) })
assert.match(output,/^PASS workflow_inheritance$/m)
const replies = output.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
for (const backend of process.env.DERP_TEST_PG ? ['SQLite','PostgreSQL'] : ['SQLite']) {
  assert.deepEqual(replies.shift(), expected[0])
  for (const i of [1,3]) {
    const full = replies.shift()
    const fatal = replies.shift()
    assert.equal(full._tag, 'Exit')
    assert.deepEqual(full.exit, expected[i].exit)
    assert.equal(fatal._tag, 'Defect')
    assert.deepEqual(fatal.defect, expected[i+1])
  }
  console.log('PASS',backend,'inherited pause, restart, child exits and workflow RPC')
}
assert.equal(replies.length,0)
process.stdout.write(output)
