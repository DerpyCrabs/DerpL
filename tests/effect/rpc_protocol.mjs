import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
const { Effect: E, Queue, Fiber, Deferred, Context, Schema, Option } = await import(req.resolve('effect'))
const { RpcClient, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))
const Origin = Context.Service('Origin')
const trace = []
const flags = { supportsAck: true, supportsTransferables: true, codecFor: RpcSerialization.ndjson.codecFor }
await E.runPromise(E.scoped(E.gen(function* () {
  const disconnects = yield* Queue.make()
  const peers = new Set([1, 2])
  const close = id => E.suspend(() => peers.delete(id) ? Queue.offer(disconnects, id) : E.void)
  let clientWrite, serverWrite
  const server = yield* RpcServer.Protocol.make(write => {
    serverWrite = write
    return E.succeed({
      ...flags, disconnects, supportsNotifications: true, supportsSpanPropagation: true,
      initialMessage: E.succeed(Option.some(77)), clientIds: E.sync(() => new Set(peers)),
      send: (id, message) => clientWrite(id, message),
      end: id => E.suspend(() => { trace.push('protocol/end/' + id); return close(id) })
    })
  })
  const requests = []
  const client = yield* RpcClient.Protocol.make(write => {
    clientWrite = write
    return E.succeed({
      ...flags,
      send: (id, message, buffers) => E.suspend(() => {
        if (message._tag === 'Request') { requests.push([id, message]); return E.void }
        assert.equal(new TextDecoder().decode(buffers[0]), 'abc')
        return serverWrite(id, message)
      })
    })
  })
  assert.equal(Option.getOrThrow(yield* server.initialMessage), 77)
  assert.equal((yield* server.clientIds).size, 2)
  for (const id of peers) {
    yield* client.send(id, { _tag: 'Request', tag: 'Sum', id: '5', payload: 20 * id, headers: [] })
  }
  for (const [id, request] of requests) {
    yield* server.send(id, { _tag: 'Exit', requestId: request.id, exit: { _tag: 'Success', value: request.payload + id } })
      .pipe(E.provideService(Origin, id + 10))
  }
  for (const id of [2, 1]) {
    const ready = yield* Deferred.make()
    const listener = yield* E.forkScoped(client.run(id, packet => E.gen(function* () {
      trace.push(`protocol/exit/${id}/${packet.requestId}/${packet.exit.value}/${yield* Origin}`)
      yield* Deferred.succeed(ready, undefined)
    })))
    yield* Deferred.await(ready)
    yield* Fiber.interrupt(listener)
  }
  yield* client.send(2, { _tag: 'Interrupt', requestId: '5' }, [new TextEncoder().encode('abc').buffer])
    .pipe(E.provideService(Origin, 19))
  const ready = yield* Deferred.make()
  const handler = yield* E.forkScoped(server.run((id, message) => E.gen(function* () {
    trace.push(`protocol/${message._tag}/${id}/${message.requestId}/${yield* Origin}`)
    yield* Deferred.succeed(ready, undefined)
  })))
  yield* Deferred.await(ready)
  yield* Fiber.interrupt(handler)
  yield* server.end(1)
  yield* close(1)
  yield* close(2)
  assert.equal((yield* server.clientIds).size, 0)
  for (let i = 0; i < 2; i++) trace.push('protocol/disconnect/' + (yield* Queue.take(server.disconnects)))
  const encoded = Schema.encodeSync(client.codecFor(Schema.Number))(42)
  trace.push(`protocol/codec/${encoded}/${Schema.decodeUnknownSync(server.codecFor(Schema.Number))(encoded)}`)
})).pipe(E.timeout('3 seconds')))
const args = process.argv.includes('--miri') ? ['miri','--test','-I','libs/http_api','-I','libs/http_client',
    '-I','libs/http_server','libs/http_api/tests/rpc_protocol.derp'] :
  ['test','libs/http_api','--sanitize','--target-dir','target/rpc-protocol-asan']
const stdout = execFileSync(process.env.DERP || 'bin/derp', [...args,'--filter','rpc_protocol_'], {
  cwd: fileURLToPath(new URL('../..', import.meta.url)), encoding: 'utf8', timeout: 60000
})
assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('protocol/')), trace)
assert.match(stdout, /PASS rpc_protocol_routes/)
assert.match(stdout, /PASS rpc_protocol_codec/)
assert.match(stdout, /PASS rpc_protocol_retry/)
assert.match(stdout, /PASS rpc_protocol_send/)
assert.match(stdout, /PASS rpc_protocol_pending/)
assert.match(stdout, /PASS rpc_protocol_closing/)
assert.match(stdout, /PASS rpc_protocol_cleanup/)
assert.match(stdout, /PASS rpc_protocol_blocked_chunk/)
console.log('PASS RPC client and server protocols, routing, transfers, disconnects and codecs')
