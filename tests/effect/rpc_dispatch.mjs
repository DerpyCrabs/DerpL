import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect as E, Layer, Stream, RpcClient, RpcMessage, RpcSerialization, Socket, group, transport, referenceServer } from './rpc_tcp.mjs'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Deferred, Fiber } = await import(req.resolve('effect'))
assert.equal(req('effect/package.json').version, '4.2.1')

// A decoded interrupt carries the sender. The socket codec only sends the id.
await E.runPromise(E.scoped(E.gen(function* () {
  const started = yield* Deferred.make()
  const interrupted = yield* Deferred.make()
  const { client } = yield* RpcClient.makeNoSerialization(group, {
    generateRequestId: () => RpcMessage.RequestId('5'),
    onFromClient: ({ message }) => {
      if (message._tag === 'Request') return Deferred.succeed(started, message)
      if (message._tag === 'Interrupt') return Deferred.succeed(interrupted, message)
      return E.void
    }
  })
  const worker = yield* E.forkScoped(client.Add({ x: 7 }))
  assert.ok((yield* Deferred.await(started)).traceId)
  const sender = yield* E.fiberId
  yield* Fiber.interrupt(worker)
  assert.deepEqual(yield* Deferred.await(interrupted), { _tag: 'Interrupt', requestId: '5', interruptors: [sender] })
})).pipe(E.timeout('4 seconds')))

async function referenceClient(tcp) {
  const { socket, reads, writes, detach } = transport(tcp, false)
  const layer = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(RpcSerialization.layerNdjson), Layer.provide(Layer.succeed(Socket.Socket, socket)))
  const ids = ['a"b', 2.5]
  await E.runPromise(E.gen(function* () {
    const client = yield* RpcClient.make(group, { generateRequestId: () => RpcMessage.RequestId(ids.shift()) })
    assert.deepEqual(yield* client.Add({ x: 7 }), { n: 9 })
    const values = []
    const result = yield* E.exit(Stream.runForEach(client.Numbers({ x: 4 }), v => E.sync(() => values.push(v.n))))
    assert.deepEqual(values, [1, 2])
    assert.equal(result._tag, 'Failure')
    assert.deepEqual(result.cause.reasons.map(r => r._tag), ['Fail', 'Die', 'Interrupt', 'Interrupt'])
    assert.equal(result.cause.reasons[0].error.Limit, 2)
    assert.deepEqual(result.cause.reasons[1].defect, { note: 'sample' })
    assert.equal(result.cause.reasons[2].fiberId, 73)
    assert.equal(result.cause.reasons[3].fiberId, undefined)
  }).pipe(E.scoped, E.provide(layer), E.timeout('5 seconds')))
  detach()
  assert.deepEqual(reads.filter(RpcMessage.isTerminalResponse).map(r => r.requestId), ['a"b', 2.5])
  assert.equal(writes.find(r => r._tag === 'Ack').requestId, 2.5)

  // Identical-looking ids coexist. Alternate numeric spellings must find
  // the original job, while the quoted string has independent credit.
  const codec = RpcSerialization.ndjson.makeUnsafe()
  const pending = []
  const next = async () => {
    while (!pending.length) pending.push(...codec.decode((await once(tcp, 'data'))[0]))
    return pending.shift()
  }
  const template = writes.find(r => r.tag === 'Numbers')
  for (const id of [-1.25, '-1.25']) tcp.write(codec.encode({ ...template, id, payload: { x: 2 } }))
  for (const requestId of [-1.25, '-1.25']) {
    assert.deepEqual(await next(), { _tag: 'Chunk', requestId, values: [{ n: 1 }, { n: 2 }] })
  }
  tcp.write('{"_tag":"Interrupt","requestId":-125e-2}\n')
  assert.deepEqual(await next(), { _tag: 'Exit', requestId: -1.25, exit: {
    _tag: 'Failure', cause: [{ _tag: 'Interrupt', fiberId: null }] } })
  tcp.write(codec.encode({ _tag: 'Ack', requestId: '-1.25' }))
  assert.deepEqual(await next(), { _tag: 'Exit', requestId: '-1.25', exit: { _tag: 'Success', value: null } })
  tcp.end(codec.encode(RpcMessage.constEof))
}

function inspect({ requests, reads, writes }) {
  assert.deepEqual(requests.map(r => r.id), ['a"b', -1.25, '-1.25'])
  for (const r of requests) {
    assert.match(r.traceId, /^[0-9a-f]{32}$/)
    assert.match(r.spanId, /^[0-9a-f]{16}$/)
    assert.equal(r.sampled, true)
  }
  assert.equal(new Set(requests.map(r => r.traceId)).size, 1)
  assert.equal(new Set(requests.map(r => r.spanId)).size, 3)
  assert.deepEqual(reads.filter(r => r._tag === 'Ack').map(r => r.requestId), [-1.25, -1.25, '-1.25'])
  assert.deepEqual(writes.filter(RpcMessage.isTerminalResponse).map(r => r.requestId), ['a"b', -1.25, '-1.25'])
}

const jobs = [], peers = []
let failure
const server = createServer(tcp => {
  peers.push(tcp)
  jobs.push((jobs.length ? referenceClient(tcp) : referenceServer(tcp, false, inspect)).catch(error => {
    failure ??= error
    tcp.destroy()
  }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const child = spawn(process.env.DERP || 'bin/derp', ['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_transport.derp','--filter','rpc_dispatch_'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), timeout: 60000,
    env: { ...process.env, DERP_RPC_DISPATCH_PORT: String(server.address().port) }
  })
  let output = ''
  child.stdout.on('data', bytes => { output += bytes; process.stdout.write(bytes) })
  child.stderr.pipe(process.stderr)
  const [code] = await once(child, 'close')
  assert.ifError(failure)
  assert.equal(code, 0)
  await Promise.all(jobs)
  assert.ifError(failure)
  assert.equal(jobs.length, 2)
  for (const name of ['tcp', 'interruptors', 'identity']) assert.ok(output.includes('PASS rpc_dispatch_' + name))
  console.log('PASS Effect 4.2.1 RPC ids, trace context, ordered exits and interruptions')
} finally {
  for (const tcp of peers) tcp.destroy()
  server.close()
}
