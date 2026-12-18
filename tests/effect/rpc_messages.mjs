// Real Effect RPC socket protocols on both sides. The adapter only moves
// bytes between node:net and Effect Socket and records each NDJSON frame.
import { testArgs } from './backend.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, connect } from 'node:net'
import { fileURLToPath } from 'node:url'

import { Effect, Layer, Stream, RpcClient, RpcMessage, RpcSerialization, Socket, group, transport, referenceServer } from './rpc_tcp.mjs'

async function referenceClient(tcp, json) {
  const { socket, reads, writes, detach } = transport(tcp, json)
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(json ? RpcSerialization.layerNdJsonRpc() : RpcSerialization.layerNdjson),
    Layer.provide(Layer.succeed(Socket.Socket, socket))
  )
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* RpcClient.make(group)
    assert.deepEqual(yield* client.Add({ x: 7 }), { n: 9 })
    assert.deepEqual(Array.from(yield* Stream.runCollect(client.Numbers({ x: 3 }))), [{ n: 1 }, { n: 2 }, { n: 3 }])
    const partial = []
    const result = yield* Effect.exit(Stream.runForEach(client.Numbers({ x: 4 }), v => Effect.sync(() => partial.push(v.n))))
    assert.deepEqual(partial, [1, 2])
    assert.equal(result._tag, 'Failure')
    assert.deepEqual(result.cause.reasons.map(r => r._tag), ['Fail', 'Die', 'Interrupt'])
    assert.deepEqual(result.cause.reasons[0].error, { Limit: 2 })
    assert.deepEqual(result.cause.reasons[1].defect, { note: 'sample' })
    assert.equal(result.cause.reasons[2].fiberId, 73)
    yield* client.Add({ x: 0 }, { discard: true })
  }).pipe(Effect.scoped, Effect.provide(protocol), Effect.timeout(5000)))
  assert.deepEqual(reads.filter(m => m._tag === 'Chunk').map(m => m.values.length), [2, 1, 2])
  assert.equal(writes.filter(m => m._tag === 'Ack').length, 3)
  detach()
}

// Keep two independent streams outstanding, deliberately withholding one
// Ack. The ids 7 and "7" must not unlock each other. Ping is a barrier.
async function multiplex(tcp, json) {
  const codec = (json ? RpcSerialization.ndJsonRpc() : RpcSerialization.ndjson).makeUnsafe()
  const input = []
  const send = msg => tcp.write(codec.encode(msg))
  const request = (id, x) => send({ _tag: 'Request', tag: 'Numbers', id: RpcMessage.RequestId(id), payload: { x }, headers: [] })
  const next = async () => {
    while (input.length === 0) {
      const [bytes] = await once(tcp, 'data')
      input.push(...codec.decode(bytes))
    }
    return input.shift()
  }
  const chunk = (id, ...vs) => ({ _tag: 'Chunk', requestId: id, values: vs.map(n => ({ n })) })
  const interrupted = id => ({ _tag: 'Exit', requestId: id, exit: {
    _tag: 'Failure', cause: [{ _tag: 'Interrupt', fiberId: null }]
  } })
  if (json) {
    const call = (id, x) => ({ jsonrpc: '2.0', method: 'Add', params: { x }, id })
    tcp.write(JSON.stringify([call(7, 3), call(undefined, 4), call('7', 5)]) + '\n')
    let line = ''
    while (!line.endsWith('\n')) line += (await once(tcp, 'data'))[0]
    assert.deepEqual(JSON.parse(line), [
      { jsonrpc: '2.0', id: 7, result: { n: 5 } },
      { jsonrpc: '2.0', id: '7', result: { n: 7 } }
    ])
  }
  for (const flags of [{}, { discard: true }]) {
    send({ _tag: 'Request', tag: 'Numbers', id: 21, payload: { x: 77 }, headers: [], ...flags })
    assert.deepEqual(await next(), { _tag: 'Exit', requestId: 21, exit: {
      _tag: 'Failure', cause: [{ _tag: 'Fail', error: { Limit: 77 } }]
    } })
  }
  send({ _tag: 'Request', tag: 'Numbers', id: 22, payload: { x: 77 }, headers: [], isNotification: true })
  request(7, 3)
  request('7', 3)
  request(9, 99)
  send(RpcMessage.constPing)
  assert.deepEqual(await next(), chunk(7, 1, 2))
  assert.deepEqual(await next(), chunk('7', 1, 2))
  assert.deepEqual(await next(), RpcMessage.constPong)
  send({ _tag: 'Ack', requestId: '7' })
  assert.deepEqual(await next(), chunk('7', 3))
  send({ _tag: 'Interrupt', requestId: 7 })
  send({ _tag: 'Interrupt', requestId: 9 })
  assert.deepEqual(await next(), interrupted(7))
  assert.deepEqual(await next(), interrupted(9))
  send(RpcMessage.constEof)
  send({ _tag: 'Ack', requestId: '7' })
  assert.deepEqual(await next(), { _tag: 'Exit', requestId: '7', exit: { _tag: 'Success', value: null } })
}

const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const child = spawn(process.env.DERP || 'bin/derp', testArgs('libs/http_api', '--filter', 'rpc_messages'), {
  cwd: fileURLToPath(new URL('../..', import.meta.url)),
  env: { ...process.env, DERP_RPC_EFFECT_PORT: String(server.address().port) }
})
let output = ''
const sockets = []
const jobs = []
let failure
server.on('connection', tcp => {
  sockets.push(tcp)
  jobs.push((async () => {
    const json = jobs.length >= 2
    if (jobs.length % 2 === 0) return referenceServer(tcp, json)
    const [bytes] = await once(tcp, 'data')
    const peer = connect(Number(bytes.toString()), '127.0.0.1')
    sockets.push(peer)
    await once(peer, 'connect')
    await referenceClient(peer, json)
    await multiplex(peer, json)
    peer.end()
    tcp.end()
  })().catch(e => {
    failure ??= e
    for (const s of sockets) s.destroy()
  }))
})
for (const pipe of [child.stdout, child.stderr]) {
  pipe.on('data', data => { output += data; process.stdout.write(data) })
}
const timer = setTimeout(() => {
  child.kill()
  for (const s of sockets) s.destroy()
  throw new Error('RPC comparison timed out')
}, 60000)
try {
  const [status] = await once(child, 'close')
  assert.ifError(failure)
  assert.equal(status, 0)
  await Promise.all(jobs)
  assert.ifError(failure)
  assert.equal(jobs.length, 4)
  assert.match(output, /^PASS rpc_messages$/m)
  console.log('PASS Effect RPC over TCP (NDJSON and JSON-RPC) in both directions, Ack, Interrupt, Eof, discard and multiplexing')
} finally {
  clearTimeout(timer)
  for (const s of sockets) s.destroy()
  server.close()
}
