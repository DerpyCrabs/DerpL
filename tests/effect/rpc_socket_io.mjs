import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Clock, Deferred, Duration, Effect: E, Fiber, Queue, Schema, Stream } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcClientError, RpcGroup, RpcSchema, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { Socket } = await import(req.resolve('effect/socket'))
const { TestClock } = await import(req.resolve('effect/testing'))
const group = RpcGroup.make(Rpc.make('Ping', { success: Schema.String }),
  Rpc.make('Events', { success: RpcSchema.Stream(Schema.String, Schema.Never) }))
const encode = Schema.encodeSync(Schema.toCodecJson(RpcClientError.RpcClientError))

function reference(failed) {
  return E.runPromise(E.scoped(E.gen(function* () {
    const clock = yield* Clock.Clock
    const frames = yield* Queue.unbounded()
    const sent = yield* Deferred.make()
    const reason = new Socket.SocketWriteError({ cause: new Error('write EPIPE') })
    const ticks = []
    const offer = msg => Queue.offer(frames, JSON.stringify(msg) + '\n')
    const write = E.fnUntraced(function* (data) {
      if (Socket.isCloseEvent(data)) return
      const msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data))
      if (msg._tag === failed) return yield* E.fail(new Socket.SocketError({ reason }))
      if (msg._tag === 'Request') {
        yield* Deferred.succeed(sent, msg.id)
        if (failed === 'Ack') yield* offer({ _tag: 'Chunk', requestId: msg.id, values: ['event'] })
      } else if (msg._tag === 'Ping') {
        ticks.push(clock.currentTimeMillisUnsafe())
        yield* offer({ _tag: 'Pong' })
      }
    })
    const socket = Socket.make({
      reader: E.succeed({ pull: E.map(Queue.take(frames), frame => [frame]), upgrade: Socket.SocketUpgradeError.unsupported }),
      writer: E.succeed({ write, writeAll: chunks => E.forEach(chunks, write, { discard: true }) })
    })
    const protocol = yield* RpcClient.makeProtocolSocket().pipe(
      E.provideService(Socket.Socket, socket), E.provide(RpcSerialization.layerNdjson),
      E.provideService(Clock.Clock, { ...clock, sleep: d => clock.sleep(Duration.sum(d, Duration.millis(1))) }))
    const client = yield* RpcClient.make(group).pipe(E.provideService(RpcClient.Protocol, protocol))
    if (failed) {
      const error = yield* E.flip(failed === 'Request' ? client.Ping() : Stream.runDrain(client.Events()))
      assert.ok(error instanceof RpcClientError.RpcClientError)
      assert.equal(error.reason, reason)
      return encode(error)
    }
    const response = yield* E.forkChild(client.Ping())
    const requestId = yield* Deferred.await(sent)
    yield* TestClock.adjust('12 seconds')
    yield* offer({ _tag: 'Exit', requestId, exit: { _tag: 'Success', value: 'slow result' } })
    assert.deepEqual(ticks, [5001, 10002])
    return yield* Fiber.join(response)
  })).pipe(E.provide(TestClock.layer()), E.timeout('5 seconds')))
}

const expected = [await reference('Request'), await reference('Ack')]
const slow = await reference()
assert.equal(slow, 'slow result')
const args = ['miri', '--test', '-I', 'libs/http_api', '-I', 'libs/http_client', '-I', 'libs/http_server',
  'libs/http_api/tests/rpc_socket_io.derp']
const ticks = []
const timers = []
// Delay only our child across each real default deadline. Measure from
// the request and from sending Pong, both later than the previous tick.
function lateTick() {
  timers.push(setTimeout(() => child.kill('SIGSTOP'), 4700))
  timers.push(setTimeout(() => child.kill('SIGCONT'), 5010))
}
const server = createServer(socket => {
  const write = msg => socket.write(JSON.stringify(msg) + '\n')
  let start
  createInterface({ input: socket }).on('line', line => {
    const msg = JSON.parse(line)
    if (msg._tag === 'Request') {
      assert.equal(msg.tag, 'Ping')
      assert.equal(start, undefined)
      start = performance.now()
      lateTick()
      timers.push(setTimeout(() => write({ _tag: 'Exit', requestId: msg.id,
        exit: { _tag: 'Success', value: slow } }), 12000))
    } else {
      assert.equal(msg._tag, 'Ping')
      ticks.push(performance.now() - start)
      write({ _tag: 'Pong' })
      if (ticks.length === 1) lateTick()
    }
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const child = spawn(process.env.DERP ?? 'bin/derp', [...args, '--filter', 'rpc_socket_'], {
  env: { ...process.env, DERP_RPC_LATE_TICKS: String(server.address().port) }, timeout: 120000
})
let output = ''
child.stdout.on('data', chunk => { output += chunk })
child.stderr.pipe(process.stderr)
try {
  assert.deepEqual(await once(child, 'close'), [0, null], output)
  assert.match(output, /^PASS rpc_socket_write_errors$/m)
  assert.match(output, /^PASS rpc_socket_late_ticks$/m)
  assert.match(output, /^slow result$/m)
  const errors = output.split('\n').filter(line => line.startsWith('{"_tag":"RpcClientError"')).map(JSON.parse)
  // Linux also provides a numeric errno. Compare the rest of the reason
  // with Effect's schema encoding of the original Error("write EPIPE").
  for (const error of errors) {
    assert.equal(error.reason.cause.cause, 32)
    delete error.reason.cause.cause
  }
  assert.deepEqual(errors, [...expected, ...expected, ...expected])
  assert.equal(ticks.length, 2)
  assert.ok(ticks[0] >= 5001 && ticks[1] - ticks[0] >= 5001, JSON.stringify(ticks))
} finally {
  for (const timer of timers) clearTimeout(timer)
  server.close()
}
console.log('PASS Request and Ack write failures on TCP and a 12s unary call with late default ticks', ticks)
