import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Queue, Layer, Fiber, Schedule, Context } = await import(req.resolve('effect'))
const { RpcClient, RpcServer, RpcMessage, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { Socket, SocketServer } = await import(req.resolve('effect/socket'))
const request = (id, tag, payload, flags = {}) => ({ _tag: 'Request', id, tag, payload, headers: [], ...flags })
const success = (requestId, value) => ({ _tag: 'Exit', requestId, exit: { _tag: 'Success', value } })
const chunk = (requestId, ...values) => ({ _tag: 'Chunk', requestId, values })
const signal = (_tag, requestId) => ({ _tag, requestId })

function connect(tcp) {
  const input = E.runSync(Queue.make())
  tcp.setNoDelay(true)
  tcp.on('data', bytes => {
    for (let i = 0; i < bytes.length; i += 17) Queue.offerUnsafe(input, [bytes.subarray(i, i + 17)])
  })
  return Socket.make({
    reader: E.succeed({ pull: Queue.take(input) }),
    writer: E.succeed({ write: bytes => E.sync(() => {
      const buf = Buffer.from(bytes)
      for (let i = 0; i < buf.length; i += 13) tcp.write(buf.subarray(i, i + 13))
    }) })
  })
}

// Install the actual Effect protocol around the socket and deliberately
// collide a reverse request with the current call. A rejected second
// service conversion must cancel the stream without acknowledging it.
async function referenceServer(tcp, strict) {
  const socket = connect(tcp)
  const closed = once(tcp, 'end')
  const codec = strict ? RpcSerialization.ndJsonRpc({ strict: true }) : RpcSerialization.ndjson
  const received = []
  const pending = new Map()
  const serving = E.runFork(E.scoped(E.gen(function* () {
    const listener = { run: handler => handler(socket) }
    const protocol = strict
      ? Context.get(yield* Layer.build(RpcServer.layerProtocolSocketServer.pipe(
          Layer.provide(Layer.succeed(SocketServer.SocketServer, listener)),
          Layer.provide(Layer.succeed(RpcSerialization.RpcSerialization, codec)))), RpcServer.Protocol)
      : yield* RpcServer.makeProtocolSocketServer.pipe(
          E.provideService(SocketServer.SocketServer, listener),
          E.provideService(RpcSerialization.RpcSerialization, codec))
    assert.equal(protocol.supportsNotifications, true)
    assert.equal(protocol.supportsAck, !strict)
    yield* protocol.run((peer, m) => E.gen(function* () {
      received.push(m)
      const send = msg => protocol.send(peer, msg)
      if (m._tag === 'Ack') {
        const batch = received.some(r => r.tag === 'Batch' && r.id === m.requestId)
        return yield* send(batch ? success(m.requestId, null) : chunk(m.requestId, { n: 21 }, { n: 0 }))
      }
      if (m._tag === 'Interrupt') return yield* send(success(m.requestId, null))
      if (m.isNotification) return
      if (m.discard) return yield* send(success(m.id, null))
      if (m.payload === 20 || m.payload === 21) {
        pending.set(m.payload, m.id)
        if (pending.size === 2) {
          const reject = (message, requestIds) => send({
            _tag: 'ClientProtocolError', requestIds,
            error: { _tag: 'RpcClientError', reason: { _tag: 'RpcClientDefect', message, cause: null } }
          })
          yield* reject('selected', [pending.get(20), '0' + pending.get(21)])
          yield* send(success(pending.get(20), 0))
          yield* reject('remaining')
        }
        return
      }
      if (m.payload === 22) return yield* E.sync(() => tcp.write('{broken}\n'))
      if (m.tag === 'v.Read') {
        return yield* send(m.payload.x === 7 ? success(m.id, { n: 17 }) : {
          _tag: 'Exit', requestId: m.id, exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { code: 55 } }] }
        })
      }
      if (m.tag === 'v.Items') return yield* send(chunk(m.id, { n: 10 }, { n: 11 }))
      if (m.tag === 'Batch') return yield* send(chunk(m.id, 24, 25))
      if (m.tag === 'Items') return yield* send(chunk(m.id, 8))
      yield* send(request(m.id, 'Update', m.payload, { isNotification: true }))
      yield* send(success(m.id, m.payload + 10))
    }))
  })))
  try {
    await closed
    const requests = received.filter(m => m._tag === 'Request')
    assert.deepEqual(requests.filter(m => ![20,21,22].includes(m.payload)).map(m => m.payload), strict ? [1, 2, 3, 4, 5] : [1, 2, 3, { x: 7 }, { x: 8 }, { x: 9 }, 24, 8, 4, 5])
    assert.equal(requests[1].isNotification, true)
    assert.equal(strict ? requests[2].isNotification : requests[2].discard, true)
    const control = received.filter(m => m._tag !== 'Request')
    if (strict) assert.deepEqual(control, [])
    else {
      assert.deepEqual(requests.slice(7, 10).map(m => m.payload).sort(), [20,21,22])
      for (const m of requests.slice(3, 6)) assert.deepEqual(m.headers, [['team', 'blue']])
      assert.deepEqual(requests[6].headers, [])
      assert.deepEqual(control, [
        signal('Ack', requests[5].id), signal('Interrupt', requests[5].id),
        signal('Ack', requests[6].id), signal('Interrupt', requests[10].id)
      ])
    }
  } finally { await E.runPromise(Fiber.interrupt(serving)) }
}

let markHeld, release
const held = new Promise(resolve => { markHeld = resolve })
const closeSecond = new Promise(resolve => { release = resolve })
async function referenceClient(tcp, second, strict) {
  const socket = connect(tcp)
  const closed = once(tcp, 'end')
  const codec = strict ? RpcSerialization.ndJsonRpc({ strict: true }) : RpcSerialization.ndjson
  const layer = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Layer.succeed(RpcSerialization.RpcSerialization, codec)), Layer.provide(Layer.succeed(Socket.Socket, socket)))
  await E.runPromise(E.gen(function* () {
    const protocol = yield* RpcClient.Protocol
    assert.equal(protocol.supportsAck, true)
    const incoming = yield* Queue.make()
    const send = message => protocol.send(7, message)
    const read = Queue.take(incoming)
    yield* E.forkScoped(protocol.run(7, m => Queue.offer(incoming, m)), { startImmediately: true })
    if (strict) {
      yield* send(request('drop', 'Run', 3, { discard: true }))
      assert.deepEqual(yield* read, success('drop', undefined))
      yield* send(request('strict', 'Run', 4))
      assert.deepEqual(yield* read, success('strict', 14))
      tcp.end()
      return yield* E.promise(() => closed)
    }
    if (second) {
      yield* send(request('1', 'Items', 9))
      assert.deepEqual(yield* read, chunk('1', 9, 10))
      markHeld()
      yield* E.promise(() => closeSecond)
      tcp.end()
      return yield* E.promise(() => closed)
    }
    yield* send(RpcMessage.constPing)
    yield* send(request('1', 'Run', 1))
    assert.deepEqual(yield* read, request('1', 'Update', 9, { isNotification: true }))
    yield* send(request('two', 'Items', 2))
    assert.deepEqual(yield* read, chunk('two', 2, 3))
    yield* send(request('3', 'Run', 3, { isNotification: true }))
    yield* send(request('4', 'Run', 4, { discard: true }))
    assert.deepEqual(yield* read, success('4', null))
    yield* E.promise(() => held)
    yield* send(signal('Interrupt', '1'))
    const aborted = yield* read
    assert.equal(aborted.requestId, '1')
    assert.equal(aborted.exit.cause[0]._tag, 'Interrupt')
    yield* send(signal('Ack', 'two'))
    assert.deepEqual(yield* read, success('two', null))
    release()
    yield* send(request(5.25, 'Run', 5))
    assert.deepEqual((yield* read).exit.cause, [{ _tag: 'Fail', error: 55 }])
    yield* send(request('6', 'Run', 6))
    yield* send(RpcMessage.constEof)
    assert.deepEqual(yield* read, success('6', 16))
    yield* E.promise(() => closed)
  }).pipe(E.scoped, E.provide(layer), E.timeout('10 seconds')))
}

const hooks = []
await E.runPromise(E.scoped(E.gen(function* () {
  const connected = yield* Queue.make()
  let attempt = 0
  const socket = Socket.make({
    reader: E.suspend(() => ++attempt === 1 ? E.fail(new Socket.SocketError({
      reason: new Socket.SocketOpenError({ kind: 'Unknown', cause: 'offline' })
    })) : E.succeed({ pull: E.never })),
    writer: E.succeed({ write: () => E.void })
  })
  yield* RpcClient.makeProtocolSocket({
    retryTransientErrors: true, retryPolicy: Schedule.recurs(1),
    onTransientError: e => E.sync(() => hooks.push('hook/' + e.reason._tag))
  }).pipe(
    E.provideService(RpcClient.ConnectionHooks, {
      onConnect: E.sync(() => { hooks.push('hook/open'); Queue.offerUnsafe(connected, true) }),
      onDisconnect: E.sync(() => hooks.push('hook/close'))
    }),
    E.provideService(Socket.Socket, socket),
    E.provideService(RpcSerialization.RpcSerialization, RpcSerialization.ndjson))
  yield* Queue.take(connected)
})).pipe(E.timeout('5 seconds')))
assert.deepEqual(hooks, ['hook/close','hook/SocketOpenError','hook/open','hook/close'])

const sockets = [], jobs = []
let failure
const server = createServer(tcp => {
  const index = sockets.push(tcp) - 1
  jobs.push((index < 2 ? referenceServer(tcp, index === 1) : referenceClient(tcp, index === 3, index === 4)).catch(e => {
    failure ??= e
    tcp.destroy()
  }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_connected.derp','--filter','rpc_connected_socket'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 60000,
    env: { ...process.env, DERP_RPC_CONNECTED_PORT: String(server.address().port) }
  })
  let output = ''
  child.stdout.on('data', bytes => { output += bytes; process.stdout.write(bytes) })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child, 'close')
  await Promise.all(jobs)
  assert.ifError(failure)
  assert.equal(code, 0)
  assert.equal(jobs.length, 5)
  assert.match(output, /PASS rpc_connected_socket/)
  const lines = output.split(/\r?\n/)
  assert.deepEqual(lines.filter(s => s.startsWith('hook/')), [...hooks, ...hooks])
  assert.deepEqual(lines.filter(s => s.startsWith('received/')), ['received/1','received/2','received/1','received/1','received/2','received/1'])
  assert.deepEqual(lines.filter(s => s.startsWith('served/')).sort(), [
    'served/abort','served/closed0','served/closed0','served/closed1','served/discard',
    'served/disposed','served/disposed','served/lost','served/notice','served/notice','served/second'
  ])
  console.log('PASS Effect 4.2.1 connected RPC services, reverse notifications, cancellation, strict discard and EOF')
} finally {
  for (const socket of sockets) socket.destroy()
  server.close()
}
