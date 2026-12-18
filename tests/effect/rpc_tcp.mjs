import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Cause, Effect, Fiber, Layer, Queue, Schedule, Schema, Stream } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcClientError, RpcGroup, RpcMessage, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { Socket, SocketServer } = await import(req.resolve('effect/socket'))
const contract = {
  payload: { x: Schema.Number }, success: Schema.Struct({ n: Schema.Number }),
  error: Schema.Union([Schema.Literal('Zero'), Schema.Struct({ Limit: Schema.Number })])
}
const group = RpcGroup.make(Rpc.make('Add', contract), Rpc.make('Numbers', { ...contract, stream: true }))
const reason = Cause.fromReasons([
  Cause.makeFailReason({ Limit: 2 }), Cause.makeDieReason({ note: 'sample' }), Cause.makeInterruptReason(73)
])
let silent = 0
const handlers = group.toLayer({
  Add: ({ x }, context) => {
    assert.equal(context.headers.language, 'de')
    if (x === 0) { silent++; return Effect.fail('Zero') }
    return Effect.succeed({ n: x + 2 })
  },
  Numbers: ({ x }) => Stream.concat(
    Stream.make({ n: 1 }, { n: 2 }),
    x === 4 ? Stream.failCause(reason) : Stream.make({ n: 3 })
  )
})

function transport(tcp, json) {
  const queue = Effect.runSync(Queue.make())
  const incoming = (json ? RpcSerialization.ndJsonRpc() : RpcSerialization.ndjson).makeUnsafe()
  const outgoing = (json ? RpcSerialization.ndJsonRpc() : RpcSerialization.ndjson).makeUnsafe()
  const reads = []
  const writes = []
  const onData = bytes => {
    reads.push(...incoming.decode(bytes))
    // Each pull ends in the middle of a record at least once.
    for (let i = 0; i < bytes.length; i += 13) Queue.offerUnsafe(queue, [bytes.subarray(i, i + 13)])
  }
  tcp.on('data', onData)
  const socket = Socket.make({
    reader: Effect.succeed({ pull: Queue.take(queue) }),
    writer: Effect.succeed({ write: bytes => Effect.sync(() => {
      writes.push(...outgoing.decode(bytes))
      const b = Buffer.from(bytes)
      for (let i = 0; i < b.length; i += 17) tcp.write(b.subarray(i, i + 17))
    }) })
  })
  return { socket, reads, writes, detach: () => tcp.off('data', onData) }
}

async function referenceServer(tcp, json, inspect) {
  const { socket, reads, writes } = transport(tcp, json)
  const closed = once(tcp, 'end')
  const protocol = RpcServer.layerProtocolSocketServer.pipe(
    Layer.provide(json ? RpcSerialization.layerNdJsonRpc() : RpcSerialization.layerNdjson),
    Layer.provide(Layer.succeed(SocketServer.SocketServer, { run: handler => handler(socket) }))
  )
  const serving = Effect.runFork(RpcServer.make(group, { disableFatalDefects: true }).pipe(
    Effect.provide(handlers), Effect.provide(protocol), Effect.scoped
  ))
  try {
    await closed
    const requests = reads.filter(r => r._tag === 'Request')
    if (inspect) return inspect({ requests, reads, writes })
    assert.deepEqual(requests.map(r => r.tag), ['Add', 'Numbers', 'Numbers', 'Add', 'Add'])
    assert.equal(requests[0].traceId, 'trace')
    assert.equal(requests[0].spanId, 'span')
    assert.equal(requests[0].sampled, false)
    assert.equal(requests[3].discard, true)
    assert.equal(requests[4].isNotification, true)
    assert.deepEqual(reads.at(-1), RpcMessage.constEof)
    assert.equal(silent, json ? 4 : 2)
    assert.equal(writes.filter(RpcMessage.isTerminalResponse).length, 4)
    assert.deepEqual(writes.filter(m => m._tag === 'Chunk').map(m => m.values.length), [2, 1, 2])
    assert.equal(reads.filter(m => m._tag === 'Ack').length, 3)
  } finally { await Effect.runPromise(Fiber.interrupt(serving)) }
}

export { Effect, Fiber, Queue, Schedule, Layer, Stream, RpcClient, RpcClientError, RpcMessage, RpcSerialization, Socket, group, transport, referenceServer }
