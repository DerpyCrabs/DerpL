import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Stream, Layer, Context } = await import(req.resolve('effect'))
const { Headers } = await import(req.resolve('effect/http'))
const { Rpc, RpcClient, RpcGroup, RpcMiddleware, RpcTest, RpcMessage } = await import(req.resolve('effect/rpc'))

for (const _tag of ['Exit', 'Defect', 'ClientProtocolError', 'Pong', 'Chunk', 'ClientEnd']) {
  assert.equal(RpcMessage.isTerminalResponse({ _tag }), ['Exit', 'Defect', 'ClientProtocolError'].includes(_tag))
}

const Stamp = RpcMiddleware.Service()('Stamp', { error: Schema.Number, requiredForClient: true })
const Base = Context.Service('Base')
const group = RpcGroup.make(
  Rpc.make('Lookup', { payload: { n: Schema.Number }, success: Schema.String, error: Schema.Number }).middleware(Stamp),
  Rpc.make('Scan', { payload: { fail: Schema.Boolean }, stream: true, success: Schema.String, error: Schema.Number })
)
const stamped = RpcMiddleware.layerClient(Stamp, ({ request, next }) => {
  if (request.payload.n === 7) return Effect.fail(-1)
  return next({ ...request, payload: { n: request.payload.n + 1 }, headers: Headers.set(request.headers, 'x-stamp', 'local') })
})
const admitted = []
const server = Layer.succeed(Stamp, (run, { headers, payload }) => {
  assert.equal(headers['x-stamp'], 'local')
  assert.equal(headers['x-client'], 'one')
  admitted.push(payload.n)
  return payload.n === 1 ? Effect.fail(13) : run.pipe(Effect.provideService(Base, 5))
})
const handlers = group.toLayer({
  Lookup: ({ n }) => Effect.gen(function* () {
    if (n === 4) return yield* Effect.fail(17)
    return String(n + (yield* Base))
  }),
  Scan: ({ fail }) => fail ? Stream.concat(Stream.make('1', '2'), Stream.fail(19)) : Stream.make('1', '2', '3')
})
await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const client = yield* RpcTest.makeClient(group)
  assert.equal(yield* client.Lookup({ n: 2 }), '8')
  for (const [n, error] of [[0, 13], [3, 17], [7, -1]]) {
    assert.equal(yield* Effect.flip(client.Lookup({ n })), error)
  }
  assert.deepEqual(admitted, [3, 1, 4])
  assert.deepEqual(Array.from(yield* Stream.runCollect(client.Scan({ fail: false }))), ['1','2','3'])
  const first = Stream.take(client.Scan({ fail: false }), 1)
  assert.deepEqual(Array.from(yield* Stream.runCollect(first)), ['1'])
  const values = []
  const failure = Stream.runForEach(client.Scan({ fail: true }), item => Effect.sync(() => values.push(item)))
  assert.equal(yield* Effect.flip(failure), 19)
  assert.deepEqual(values, ['1', '2'])
})).pipe(RpcClient.withHeaders({ 'x-client': 'one' }), Effect.provide([stamped, server, handlers]), Effect.timeout('5 seconds')))

const ClientStamp = RpcMiddleware.Service()('Stamp')
assert.equal(Stamp[RpcMiddleware.TypeId], '~effect/rpc/RpcMiddleware')
const echo = RpcGroup.make(Rpc.make('Echo', { payload: { n: Schema.Number }, success: Schema.String }).middleware(Stamp).middleware(Stamp))
const identity = Layer.succeed(Stamp, run => run)
const echoHandlers = echo.toLayer({ Echo: ({ n }) => Effect.succeed(String(n)) })
for (const offset of [0,3,7,0]) {
  const layers = [identity,echoHandlers]
  if (offset) layers.push(RpcMiddleware.layerClient(ClientStamp, ({request,next}) =>
    next({...request,payload:{n: request.payload.n + offset}})))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const client = yield* RpcTest.makeClient(echo)
    assert.equal(yield* client.Echo({n:2}), String(offset + 2))
  })).pipe(Effect.provide(layers),Effect.timeout('5 seconds')))
}

const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] :
  ['test','libs/http_api','--sanitize','--target-dir','target/rpc-local-asan']
const stdout = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','rpc_local_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8'
})
for (const name of ['request', 'stream', 'terminal', 'layers']) assert.ok(stdout.includes('PASS rpc_local_' + name), stdout)
console.log('PASS in-process RPC, both middleware stacks, typed exits, stream prefix and terminal classification')
