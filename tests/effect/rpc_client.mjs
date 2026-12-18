// Drive the same two Effect socket protocols as rpc_messages with several
// DerpL calls in flight. Inspect the wire after the Effect server has run.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { Effect, Fiber, Queue, Schedule, Stream, Layer, RpcClient, RpcClientError, RpcSerialization, Socket, group, referenceServer, RpcMessage } from './rpc_tcp.mjs'

function check({ requests, reads, writes }) {
  assert.deepEqual(requests.map(r => [r.tag, r.payload.x]), [
    ['Numbers', 3], ['Numbers', 3], ['Add', 7], ['Numbers', 3], ['Add', 0], ['Add', 12]
  ])
  const [held, abandoned, sum, interrupted, failure, last] = requests
  assert.equal(new Set(requests.map(r => r.id)).size, requests.length)
  assert.deepEqual(reads.filter(r => r._tag === 'Interrupt').map(r => r.requestId), [abandoned.id, interrupted.id])
  assert.deepEqual(reads.filter(r => r._tag === 'Ack').map(r => r.requestId), [held.id, held.id])
  assert.ok(reads.indexOf(last) < reads.findIndex(r => r._tag === 'Ack'))
  assert.deepEqual(reads.at(-1), RpcMessage.constEof)
  const exits = writes.filter(RpcMessage.isTerminalResponse)
  assert.deepEqual(exits.find(r => r.requestId === sum.id).exit.value, { n: 9 })
  assert.deepEqual(exits.find(r => r.requestId === last.id).exit.value, { n: 14 })
  assert.equal(exits.find(r => r.requestId === failure.id).exit.cause[0].error, 'Zero')
  assert.equal(exits.at(-1).requestId, held.id)
  assert.deepEqual(writes.filter(r => r.requestId === held.id).map(r => r._tag), ['Chunk', 'Chunk', 'Exit'])
  assert.equal(writes.filter(r => r.requestId === abandoned.id && r._tag === 'Chunk').length, 1)
}

async function checkFailureRouting() {
  const events = []
  const hooks = Layer.succeed(RpcClient.ConnectionHooks, {
    onConnect: Effect.sync(() => events.push('open')),
    onDisconnect: Effect.sync(() => events.push('close'))
  })
  const silent = Socket.make({
    reader: Effect.succeed({ pull: Effect.never }),
    writer: Effect.succeed({ write: () => Effect.void })
  })
  const protocol = RpcClient.layerProtocolSocket({
    pingInterval: 10, pingTimeout: 10,
    onPingTimeout: Effect.sync(() => events.push('timeout'))
  }).pipe(Layer.provide(hooks), Layer.provide(RpcSerialization.layerNdjson),
    Layer.provide(Layer.succeed(Socket.Socket, silent)))
  const failed = yieldCalls => Effect.runPromise(Effect.gen(function* () {
    const client = yield* RpcClient.make(group)
    return yield* Effect.all([1, 2].map(x => Effect.exit(client.Add({ x }))), { concurrency: 2 })
  }).pipe(Effect.scoped, Effect.provide(yieldCalls), Effect.timeout(3000)))
  const results = await failed(protocol)
  assert.deepEqual(events.slice(0, 3), ['open', 'timeout', 'close'])
  for (const result of results) assert.equal(result.cause.reasons[0].error.reason._tag, 'SocketReadError')

  const ids = []
  const from = (text, requestIds) => ({
    _tag: 'ClientProtocolError', requestIds,
    error: new RpcClientError.RpcClientError({ reason: new RpcClientError.RpcClientDefect({ message: text, cause: text }) })
  })
  const target = Layer.effect(RpcClient.Protocol, RpcClient.Protocol.make(write => Effect.succeed({
    supportsAck: false, supportsTransferables: false, codecFor: RpcSerialization.ndjson.codecFor,
    send: (client, msg) => Effect.gen(function* () {
      if (msg._tag !== 'Request') return
      ids[msg.payload.x - 1] = msg.id
      if (ids[0] === undefined || ids[1] === undefined) return
      const first = from('selected', [ids[0], ids[0], 'unknown'])
      assert.equal(RpcMessage.isTerminalResponse(first), true)
      yield* write(client, first)
      yield* write(client, from('rest'))
    })
  })))
  assert.deepEqual((await failed(target)).map(exit => exit.cause.reasons[0].error.reason.message), ['selected', 'rest'])
}

// Replay the same peer script against Effect's actual client and the
// scoped DerpL reader. Concurrent calls and controls can arrive in either order.
function lifecyclePeer() {
  const traces = [[], []]
  const ids = new Map()
  const exit = (x, value) => ({ _tag: 'Exit', requestId: ids.get(x), exit: { _tag: 'Success', value } })
  function accept(index, msg, send, close) {
    const trace = traces[index]
    if (msg._tag === 'Request') {
      const x = msg.payload.x
      assert.equal(ids.has(x), false)
      ids.set(x, msg.id)
      trace.push(msg.tag + x)
      if (index === 0 && trace.length === 2) return close()
      if (index === 1 && trace.length === 2) {
        send({ _tag: 'Chunk', requestId: ids.get(4), values: [{ n: 1 }, { n: 2 }] })
      }
      if (x === 5) send(exit(5, { n: 7 }))
    } else {
      const x = msg._tag === 'Interrupt' ? 3 : 4
      assert.equal(msg.requestId, ids.get(x))
      trace.push(msg._tag + x)
      if (trace.length === 4) {
        send(exit(3, { n: 100 }))
        send(exit(4, null))
      }
    }
  }
  return { accept, report: () => traces.map(t => [...t].sort()) }
}

async function checkLifecycle() {
  const peer = lifecyclePeer()
  const hooks = []
  const codec = RpcSerialization.ndjson.makeUnsafe()
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const input = yield* Queue.make()
    const connected = yield* Queue.make()
    const resume = yield* Queue.make()
    let attempt = 0
    const socket = Socket.make({
      reader: Effect.gen(function* () {
        attempt++
        if (attempt === 1) return yield* Effect.fail(new Socket.SocketError({
          reason: new Socket.SocketOpenError({ kind: 'Unknown', cause: 'offline' })
        }))
        if (attempt === 3) yield* Queue.take(resume)
        return { pull: Effect.flatten(Queue.take(input)) }
      }),
      writer: Effect.succeed({ write: bytes => Effect.sync(() => {
        for (const msg of codec.decode(bytes)) {
          peer.accept(attempt - 2, msg,
            reply => Queue.offerUnsafe(input, Effect.succeed([codec.encode(reply)])),
            () => Queue.offerUnsafe(input, Effect.fail(new Socket.SocketError({
              reason: new Socket.SocketReadError({ cause: 'dropped' })
            }))))
        }
      }) })
    })
    const protocol = yield* RpcClient.makeProtocolSocket({
      retryTransientErrors: true, retryPolicy: Schedule.recurs(2),
      onTransientError: e => Effect.sync(() => hooks.push(e.reason._tag))
    }).pipe(
      Effect.provideService(RpcClient.ConnectionHooks, {
        onConnect: Effect.sync(() => { hooks.push('open'); Queue.offerUnsafe(connected, attempt) }),
        onDisconnect: Effect.sync(() => hooks.push('close'))
      }),
      Effect.provideService(Socket.Socket, socket),
      Effect.provideService(RpcSerialization.RpcSerialization, RpcSerialization.ndjson)
    )
    const client = yield* RpcClient.make(group).pipe(Effect.provideService(RpcClient.Protocol, protocol))
    assert.equal(yield* Queue.take(connected), 2)
    const failed = yield* Effect.all([1, 2].map(x => Effect.exit(client.Add({ x }))), { concurrency: 2 })
    failed.push(yield* Effect.exit(client.Add({ x: 99 })))
    for (const e of failed) assert.equal(e.cause.reasons[0].error.reason._tag, 'SocketReadError')
    yield* Queue.offer(resume, true)
    assert.equal(yield* Queue.take(connected), 3)
    const pending = yield* Effect.forkScoped(client.Add({ x: 3 }))
    const values = []
    yield* Stream.runForEach(client.Numbers({ x: 4 }), v => {
      values.push(v.n)
      return Fiber.interrupt(pending)
    })
    assert.deepEqual(values, [1, 2])
    assert.equal((yield* Fiber.await(pending))._tag, 'Failure')
    assert.deepEqual(yield* client.Add({ x: 5 }), { n: 7 })
  })).pipe(Effect.timeout(5000)))
  assert.deepEqual(hooks, ['close', 'SocketOpenError', 'open', 'close', 'open', 'close'])
  assert.deepEqual(peer.report(), [['Add1', 'Add2'], ['Ack4', 'Add3', 'Add5', 'Interrupt3', 'Numbers4']])
  return peer.report()
}

const reference = await checkLifecycle()
await checkFailureRouting()

const server = createServer()
const sockets = []
const jobs = []
let failure
server.on('connection', tcp => {
  sockets.push(tcp)
  jobs.push(referenceServer(tcp, jobs.length === 1, check).catch(e => {
    failure ??= e
    for (const socket of sockets) socket.destroy()
  }))
})
const peer = lifecyclePeer()
let connections = 0
const live = createServer(tcp => {
  const index = connections++
  const incoming = RpcSerialization.ndjson.makeUnsafe()
  sockets.push(tcp)
  tcp.on('error', e => { failure ??= e })
  tcp.on('data', bytes => {
    try {
      for (const msg of incoming.decode(bytes)) {
        peer.accept(index, msg, reply => tcp.write(incoming.encode(reply)),
          () => tcp.end('{"_tag":"Exit","requestId":'))
      }
    } catch (e) { failure ??= e; tcp.destroy() }
  })
})
const plainRequests = []
const plain = createServer(tcp => {
  sockets.push(tcp)
  let buffer = ''
  tcp.on('error', e => { failure ??= e })
  tcp.on('data', bytes => {
    buffer += bytes
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n')
      const msg = JSON.parse(buffer.slice(0,end))
      buffer = buffer.slice(end+1)
      plainRequests.push(msg)
      const reply = result => tcp.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,...result})+'\n')
      if (plainRequests.length === 2) setTimeout(()=>reply({result:null}),80)
      if (plainRequests.length === 3) reply({error:{code:-32601,message:'Method not found'}})
    }
  })
})
plain.listen(0, '127.0.0.1')
await once(plain, 'listening')
live.listen(0, '127.0.0.1')
await once(live, 'listening')
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const miri = process.argv.includes('--miri')
const child = spawn(process.env.DERP || 'bin/derp', [
  ...(miri ? ['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_transport.derp','--schedule-seed','47'] : ['test', 'libs/http_api', '--sanitize']),
  '--filter', 'rpc_multiplex_client'
], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_RPC_PLAIN_PORT: String(plain.address().port), DERP_RPC_LIVE_PORT: String(live.address().port), DERP_RPC_CLIENT_PORT: String(server.address().port) },
  timeout: 90000
})
let output = ''
for (const pipe of [child.stdout, child.stderr]) {
  pipe.on('data', data => { output += data; process.stdout.write(data) })
}
try {
  const [status] = await once(child, 'close')
  assert.ifError(failure)
  assert.equal(status, 0)
  await Promise.all(jobs)
  assert.ifError(failure)
  assert.equal(jobs.length, 2)
  assert.equal(connections, 2)
  assert.equal(plainRequests.length,3)
  assert.deepEqual(plainRequests[0],{jsonrpc:'2.0',method:'Notify',params:{value:'hi'}})
  for (const msg of plainRequests.slice(1)) {
    assert.ok(msg.id != null)
    assert.deepEqual(msg,{jsonrpc:'2.0',method:'Ping',id:msg.id})
  }
  assert.notEqual(plainRequests[1].id,plainRequests[2].id)
  assert.deepEqual(peer.report(), reference)
  assert.match(output, /^PASS rpc_multiplex_client_background$/m)
  console.log('PASS scoped socket retry, failed callers, fresh parser, cancellation and stream credit')
  assert.match(output, /^PASS rpc_multiplex_client$/m)
  console.log('PASS multiplexed DerpL client against Effect NDJSON and JSON-RPC, deferred Ack and isolated interrupts')
} finally {
  for (const socket of sockets) socket.destroy()
  plain.close()
  live.close()
  server.close()
}
