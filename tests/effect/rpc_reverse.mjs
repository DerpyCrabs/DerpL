// Server-originated Request is a FromServerEncoded message. The socket
// broadcasts it, while RpcClient.make leaves its pending calls untouched.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Queue, Fiber, Schema } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcServer, RpcGroup, RpcMessage, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { Socket, SocketServer } = await import(req.resolve('effect/socket'))
const codec = RpcSerialization.ndjson
const push = (id, payload, flags = {}) => ({
  _tag: 'Request', tag: 'Update', id, payload, headers: [['origin', 'peer']],
  traceId: 'trace', spanId: 'span', sampled: false, ...flags
})
const exit = (requestId, value) => ({ _tag: 'Exit', requestId, exit: { _tag: 'Success', value } })
const trace = []

await E.runPromise(E.scoped(E.gen(function* () {
  const incoming = yield* Queue.make()
  const outgoing = yield* Queue.make()
  const received = yield* Queue.make()
  const socket = Socket.make({
    reader: E.succeed({ pull: Queue.take(incoming) }),
    writer: E.succeed({ write: bytes => Queue.offer(outgoing, bytes) })
  })
  const protocol = yield* RpcClient.makeProtocolSocket().pipe(
    E.provideService(Socket.Socket, socket),
    E.provideService(RpcSerialization.RpcSerialization, codec)
  )
  const group = RpcGroup.make(Rpc.make('Get', { payload: Schema.Number, success: Schema.Number }))
  const typed = yield* RpcClient.make(group, { generateRequestId: () => '5' }).pipe(
    E.provideService(RpcClient.Protocol, protocol)
  )
  const call = yield* E.forkScoped(typed.Get(1))
  const [request] = codec.makeUnsafe().decode(yield* Queue.take(outgoing))
  assert.equal(request.id, '5')
  const listen = id => E.forkScoped(protocol.run(id, message => Queue.offer(received, [id, message])),
    { startImmediately: true })
  yield* listen(71)
  const second = yield* listen(72)
  const encoder = codec.makeUnsafe()
  for (const [i, flags] of [{ isNotification: true }, {}, { discard: true }].entries()) {
    if (i === 2) yield* Fiber.interrupt(second)
    const message = push(request.id, i, flags)
    assert.equal(RpcMessage.isTerminalResponse(message), false)
    yield* Queue.offer(incoming, [encoder.encode(message)])
    for (const id of i === 2 ? [71] : [71, 72]) {
      const pair = yield* Queue.take(received)
      assert.deepEqual(pair, [id, message])
      const mode = message.isNotification ? 'notify' : message.discard ? 'discard' : 'call'
      trace.push(`reverse/${id}/${JSON.stringify(message.id)}/${mode}/${message.payload}`)
    }
  }
  yield* Queue.offer(incoming, [encoder.encode(exit(request.id, 42))])
  assert.equal(yield* Fiber.join(call), 42)
  assert.equal(yield* Queue.size(outgoing), 0)
  assert.equal(yield* Queue.size(received), 0)
})).pipe(E.timeout('5 seconds')))

// The Effect socket server addresses a single transport connection. The
// DerpL client sees a colliding request before, during and after a held chunk.
async function serve(tcp) {
  const input = E.runSync(Queue.make())
  const incoming = codec.makeUnsafe()
  const reads = []
  const closed = once(tcp, 'end')
  tcp.on('data', bytes => {
    reads.push(...incoming.decode(bytes))
    Queue.offerUnsafe(input, [bytes])
  })
  const socket = Socket.make({
    reader: E.succeed({ pull: Queue.take(input) }),
    writer: E.succeed({ write: bytes => E.sync(() => {
      const b = Buffer.from(bytes)
      for (let i = 0; i < b.length; i += 13) tcp.write(b.subarray(i, i + 13))
    }) })
  })
  const serving = E.runFork(E.scoped(E.gen(function* () {
    const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
      E.provideService(SocketServer.SocketServer, { run: handler => handler(socket) }),
      E.provideService(RpcSerialization.RpcSerialization, codec)
    )
    yield* protocol.run((id, request) => E.gen(function* () {
      const send = message => protocol.send(id, message)
      if (request._tag === 'Request') {
        yield* send(push(request.id, 7))
        yield* send({ _tag: 'Chunk', requestId: request.id, values: [5, 6] })
        yield* send(push(73, 8, { isNotification: true }))
      } else if (request._tag === 'Ack') {
        yield* send(push(request.requestId, 9, { discard: true }))
        yield* send(exit(request.requestId, null))
      }
    }))
  })))
  try {
    await closed
    assert.deepEqual(reads.map(m => m._tag), ['Request', 'Ack', 'Eof'])
    assert.equal(reads[0].tag, 'Watch')
    assert.equal(reads[1].requestId, reads[0].id)
  } finally { await E.runPromise(Fiber.interrupt(serving)) }
}

const connections = []
let failure
const server = createServer(tcp => connections.push(serve(tcp).catch(e => { failure ??= e })))
let posts = 0
const http = createHttpServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const [request] = codec.makeUnsafe().decode(body)
  posts++
  const encoder = codec.makeUnsafe()
  res.writeHead(200, { 'content-type': 'application/ndjson' })
  res.write(encoder.encode(push(request.id, 7)))
  res.write(encoder.encode(exit(request.id, 42)))
  res.end(encoder.encode(push(request.id, 8, { isNotification: true })))
})
for (const listener of [server, http]) {
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
}
try {
  const child = spawn(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/http_api', '--filter', 'rpc_reverse_'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 60000,
    env: { ...process.env, DERP_RPC_REVERSE_PORT: String(server.address().port),
      DERP_RPC_REVERSE_HTTP: `http://127.0.0.1:${http.address().port}` }
  })
  let output = ''
  child.stdout.on('data', bytes => { output += bytes; process.stdout.write(bytes) })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child, 'close')
  assert.equal(code, 0)
  await Promise.all(connections)
  assert.ifError(failure)
  assert.equal(connections.length, 1)
  assert.equal(posts, 1)
  assert.deepEqual(output.split('\n').filter(line => line.startsWith('reverse/')), trace)
  for (const name of ['listeners', 'ownership', 'tcp', 'single', 'http']) {
    assert.ok(output.includes('PASS rpc_reverse_' + name))
  }
  console.log('PASS Effect server requests, listener ownership, interleaved stream and HTTP replies')
} finally {
  server.close()
  http.close()
}
