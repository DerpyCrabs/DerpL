import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer } = await import(req.resolve('effect'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiSchema, HttpApiBuilder, OpenApi } = await import(req.resolve('effect/http-api'))
const { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } = await import(req.resolve('effect/http'))
const { Socket } = await import(req.resolve('effect/socket'))
const protocol = 'echo/1'
assert.throws(() => HttpApiSchema.Upgrade({ protocol: 'WebSocket' }), /WebSocket/)
const upgrade = HttpApiSchema.Upgrade({ protocol, headers: { 'x-id': Schema.String } })
assert(HttpApiSchema.isUpgrade(upgrade))
const endpoint = HttpApiEndpoint.get('echo', '/upgrade/:id', {
  params: { id: Schema.Int }, success: [upgrade, HttpApiSchema.NoContent], error: HttpApiSchema.Empty(404)
})
const api = HttpApi.make('app').add(HttpApiGroup.make('chat').add(endpoint))
const doc = OpenApi.fromApi(api)
const handlers = HttpApiBuilder.group(api, 'chat', group => group.handle('echo', ({ params, upgrade }) =>
  Effect.gen(function* () {
    if (params.id === 0) return
    if (params.id === 1) return yield* Effect.fail(undefined)
    if (params.id === 2) return HttpServerResponse.empty({ status: 500 })
    const socket = yield* upgrade({ headers: { 'x-id': 'session' } })
    const reader = yield* socket.reader
    const writer = yield* socket.writer
    const data = []
    while (data.length < 3) {
      for (const chunk of yield* reader.pull) data.push(...chunk)
    }
    assert.equal(Buffer.from(data).toString(), 'abc')
    yield* writer.write(Uint8Array.from(data))
  })))
const app = HttpRouter.toHttpEffect(HttpApiBuilder.layer(api).pipe(Layer.provide([handlers, HttpServer.layerServices])))
async function run(request) {
  return Effect.runPromise(Effect.scoped(Effect.flatMap(app, handle =>
    Effect.provideService(handle, HttpServerRequest.HttpServerRequest, request))))
}
const noOffer = await run(HttpServerRequest.fromWeb(new Request('http://localhost/upgrade/3')))
assert.equal(noOffer.status, 426)
assert.equal(noOffer.headers.upgrade, protocol)
assert.equal(noOffer.headers.connection, 'Upgrade')

const server = createServer()
const sessions = []
const statuses = []
let failure
server.on('upgrade', (incoming, peer, head) => {
  sessions.push((async () => {
    assert.equal(incoming.headers.upgrade, protocol)
    assert.equal(head.length, 0)
    if (['/upgrade/4', '/upgrade/5', '/upgrade/6'].includes(incoming.url)) {
      const field = incoming.url.endsWith('5') ? 'wrong' : protocol
      const connection = incoming.url.endsWith('6') ? 'keep-alive' : 'Upgrade'
      peer.end('HTTP/1.1 101 Switching Protocols\r\nConnection: ' + connection + '\r\nUpgrade: ' + field + '\r\n\r\n')
      return
    }
    const request = HttpServerRequest.fromWeb(new Request('http://localhost' + incoming.url, { headers: incoming.headers }))
    let switched = false
    // Supply the raw HTTP/1.1 handoff to Effect. Coalesce the first two
    // protocol bytes with the response head to exercise read-ahead.
    request.upgradeWith = ({ headers }) => Effect.sync(() => {
      assert.equal(headers['x-id'], 'session')
      switched = true
      peer.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: Echo/1\r\nX-Id: ' + headers['x-id'] + '\r\n\r\ngo')
      const iter = peer[Symbol.asyncIterator]()
      return Socket.make({
        reader: Effect.succeed({ pull: Effect.promise(async () => {
          const result = await iter.next()
          assert.equal(result.done, false)
          return [result.value]
        }) }),
        writer: Effect.succeed({ write: bytes => Effect.sync(() => { peer.write(bytes) }) })
      })
    })
    const response = await run(request)
    statuses.push(switched ? 101 : response.status)
    if (!switched) peer.write('HTTP/1.1 ' + response.status + ' Reply\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    peer.end()
  })().catch(error => { failure ??= error; peer.destroy() }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const cmd = process.argv.includes('--miri') ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...cmd, '--filter', 'upgrade_roundtrip'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 60000,
    env: { ...process.env, DERP_SWITCH: 'http://127.0.0.1:' + server.address().port }
  })
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', data => { output += data })
  const [status] = await once(child, 'close')
  await Promise.all(sessions)
  assert.ifError(failure)
  assert.equal(status, 0, output)
  assert.match(output, /^PASS upgrade_roundtrip$/m)
  assert.deepEqual(statuses, [204, 404, 500, 101, 204])
  assert.equal(sessions.length, 8)
  assert.deepEqual(JSON.parse(output.split('\n').find(line => line.startsWith('{"openapi"'))).paths, doc.paths)
  console.log('PASS HTTP Upgrade OpenAPI, required offer, declined, typed error, 101 and duplex bytes')
} finally {
  server.close()
}
