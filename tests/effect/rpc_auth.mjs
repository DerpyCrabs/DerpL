// effect/test/rpc/RpcClient.test.ts:1731
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Layer, Queue, Schema, Stream } = await import(req.resolve('effect'))
const { HttpEffect, HttpClient, HttpClientRequest, HttpClientResponse } = await import(req.resolve('effect/http'))
const { Rpc, RpcGroup, RpcMiddleware, RpcClient, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))

class Unauthorized extends Schema.TaggedError()('Unauthorized', {}) {}
class Auth extends RpcMiddleware.Service()('RpcClientTest/Auth', { error: Unauthorized }) {}
const group = RpcGroup.make(
  Rpc.make('Get', { success: Schema.String }),
  Rpc.make('Events', { success: Schema.String, stream: true }),
  Rpc.make('EventsQueue', { success: Schema.String, stream: true })
).middleware(Auth)
const handlers = group.toLayer({
  Get: () => Effect.fail(new Unauthorized()),
  Events: () => Stream.concat(Stream.make('a'), Stream.fail(new Unauthorized())),
  EventsQueue: Effect.fnUntraced(function* () {
    const queue = yield* Queue.unbounded()
    yield* Queue.offer(queue, 'a')
    yield* Queue.fail(queue, new Unauthorized())
    return queue
  })
})
const json = RpcSerialization.layerJson
const reference = Layer.mergeAll(handlers, Layer.succeed(Auth, effect => effect), json)

function check(origin, local) {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const handler = local
      ? HttpEffect.toWebHandler(yield* RpcServer.toHttpEffect(group).pipe(Effect.provide(reference)))
      : request => fetch(request)
    const frames = []
    const http = HttpClient.make(request => Effect.gen(function* () {
      const web = yield* Effect.orDie(HttpClientRequest.toWeb(request))
      const response = yield* Effect.promise(() => handler(web))
      assert.equal(response.status, 200)
      frames.push(yield* Effect.promise(() => response.clone().json()))
      return HttpClientResponse.fromWeb(request, response)
    }))
    const protocol = RpcClient.layerProtocolHttp({ url: origin + '/rpc' }).pipe(
      Layer.provideMerge(json), Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, http)))
    let id = 0
    const client = yield* RpcClient.make(group, { generateRequestId: () => String(++id) }).pipe(Effect.provide(protocol))
    assert.ok((yield* Effect.flip(client.Get())) instanceof Unauthorized)
    for (const events of [client.Events(), client.EventsQueue()]) {
      const seen = []
      const failure = yield* Stream.runForEach(events, value => Effect.sync(() => seen.push(value))).pipe(Effect.flip)
      assert.deepEqual(seen, ['a'])
      assert.ok(failure instanceof Unauthorized)
    }
    assert.equal(frames.length, 3)
    return frames
  })).pipe(Effect.timeout('10 seconds')))
}

const expected = await check('http://localhost', true)
let actual, failure
const peer = createServer(async (request, response) => {
  try {
    let origin = ''
    for await (const chunk of request) origin += chunk
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    actual = await check(origin, false)
    response.end('ok')
  } catch (error) {
    failure = error
    response.writeHead(500).end()
  }
})
peer.listen(0, '127.0.0.1')
await once(peer, 'listening')
try {
  const args = process.argv.includes('--miri')
    ? ['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/upstream_rpc_auth.derp']
    : ['test','libs/http_api']
  const child = spawn(process.env.DERP || 'bin/derp', [...args,'--filter','upstream_rpc_handler_middleware_errors'], {
    cwd: new URL('../..',import.meta.url), stdio: ['ignore','pipe','inherit'],
    env: { ...process.env, DERP_RPC_AUTH_PEER: 'http://127.0.0.1:' + peer.address().port }
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  const [code] = await once(child, 'close')
  if (failure) throw failure
  assert.equal(code, 0, output)
  assert.match(output, /^PASS upstream_rpc_handler_middleware_errors$/m)
  assert.deepEqual(actual, expected)
  console.log('PASS HTTP middleware-only Unauthorized for Get, Events and EventsQueue')
} finally {
  peer.close()
}
