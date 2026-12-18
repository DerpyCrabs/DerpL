import { once } from 'node:events'
import { createServer, connect } from 'node:net'
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect: E, Schema: S, Context, Layer, Exit, Queue, Scope, Fiber, Schedule, Cause } = await import(req.resolve('effect'))
const { Rpc, RpcSerialization, RpcClient, RpcGroup, RpcMessage } = await import(req.resolve('effect/rpc'))
const service = E.runSync(E.scoped(E.map(Layer.build(RpcSerialization.layerSchemaBinary()),
  context => Context.get(context, RpcSerialization.RpcSerialization))))
const positional = E.runSync(E.scoped(E.map(Layer.build(RpcSerialization.layerSchemaBinary({ fingerprintPayloads: true })),
  context => Context.get(context, RpcSerialization.RpcSerialization))))
const watch = Rpc.make('Watch', { payload: S.Int, success: S.String, stream: true, error: S.String })
const read = Rpc.make('Read', { payload: S.Int, success: S.Int, error: S.String })
const a = '-1.25', b = -1.25
const held = ['x'.repeat(5000), 'a'], abandoned = ['b', 'c']
const controls = []
// Hold both bounded queues at capacity. Only the consumed stream returns
// credit. Closing the other scope wakes its blocked offer without an Ack.
await E.runPromise(E.scoped(E.gen(function* () {
  const ids = [a, b]
  const { client, write } = yield* RpcClient.makeNoSerialization(RpcGroup.make(watch), {
    generateRequestId: () => RpcMessage.RequestId(ids.shift()),
    onFromClient: ({ message }) => E.sync(() => {
      if (message._tag !== 'Request') controls.push([message._tag, message.requestId])
    })
  })
  const scope = yield* Scope.make()
  const options = { asQueue: true, streamBufferSize: 1 }
  const queue = yield* client.Watch(1, options)
  yield* client.Watch(2, options).pipe(E.provideService(Scope.Scope, scope))
  const deliver = (requestId, values) => write({ _tag: 'Chunk', clientId: 0, requestId, values })
    .pipe(E.forkScoped({ startImmediately: true }))
  const first = yield* deliver(a, held)
  const second = yield* deliver(b, abandoned)
  assert.deepEqual(controls, [])
  assert.deepEqual([yield* Queue.take(queue), yield* Queue.take(queue)], held)
  yield* Fiber.join(first)
  yield* Scope.close(scope, Exit.void)
  yield* Fiber.join(second)
  yield* write({ _tag: 'Chunk', clientId: 0, requestId: a, values: ['next'] })
  assert.equal(yield* Queue.take(queue), 'next')
  yield* write({ _tag: 'Exit', clientId: 0, requestId: a, exit: Exit.void })
})).pipe(E.timeout('4 seconds')))
assert.deepEqual(controls, [['Ack', a], ['Interrupt', b], ['Ack', a]])

const format = id => id === a ? positional : service
const encode = (schema, value, id) => S.encodeSync(format(id).codecFor(schema))(value)
const chunk = (requestId, values) => ({ _tag: 'Chunk', requestId, values: encode(S.NonEmptyArray(S.String), values, requestId) })
const exit = (requestId, rpc = watch, value = Exit.void) =>
  ({ _tag: 'Exit', requestId, exit: encode(Rpc.exitSchema(rpc), value, requestId) })
const input = service.makeUnsafe().encode([
  chunk(a, held), chunk(b, abandoned), { _tag: 'Ping' }, exit('7', read, Exit.succeed(42)),
  chunk(b, ['late']), exit(b), chunk(a, ['next']), exit(a),
  exit('cancel'), chunk('early', ['held']), exit('early'),
  { _tag: 'Chunk', requestId: 'bad', values: Uint8Array.of(0) },
  { _tag: 'Defect', defect: encode(S.Defect(), 'broken') },
  chunk('excess', ['one']), chunk(12.5, ['live']), chunk('excess', ['two']), exit('7')
])
const paths = ['http_api', 'http_client', 'http_server'].flatMap(lib => ['-I', 'libs/' + lib])
const { stdout, status, error } = spawnSync(process.env.DERP || 'bin/derp', [
  'miri', '--test', ...paths, 'libs/http_api/tests/binary_socket.derp', '--filter', 'rpc_binary_routing'
], { cwd: new URL('../..', import.meta.url), input, timeout: 90000, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, DERP_RPC_BINARY_ROUTING: '1' } })
assert.ifError(error)
assert.equal(status, 0, stdout.toString().slice(-3000))
const end = stdout.indexOf('PASS rpc_binary_routing')
assert.ok(end > 0, stdout.toString().slice(-300))
const messages = service.makeUnsafe().decode(stdout.subarray(0, end))
const decode = m => S.decodeUnknownSync(format(m.id).codecFor(S.Int))(m.payload)
assert.deepEqual(messages.map(m => m._tag === 'Request'
  ? [m.tag, m.id, decode(m), m.isNotification ? 'notice' : m.discard ? 'discard' : 'call']
  : [m._tag, m.requestId]), [
  ['Watch', a, 1, 'call'], ['Watch', b, 2, 'call'], ['Read', '7', 0, 'notice'], ['Read', '7', 3, 'call'],
  ['Pong', undefined], ...controls, ['Watch', 'cancel', 4, 'call'], ['Interrupt', 'cancel'],
  ['Watch', 'early', 5, 'call'], ['Watch', 'bad', 6, 'call'], ['Watch', 'lost', 7, 'call'],
  ['Interrupt', 'bad'], ['Read', '7', 8, 'call'], ['Watch', 'abandon', 9, 'call'], ['Interrupt', 'abandon'],
  ['Read', '7', 10, 'discard'], ['Watch', 'dispose', 11, 'call'], ['Watch', 'excess', 12, 'call'],
  ['Watch', 12.5, 13, 'call'], ['Interrupt', 'excess'], ['Ack', 12.5], ['Interrupt', 12.5], ['Interrupt', 'dispose']
])
console.log('PASS Effect 4.2.1 SchemaBinary interleaved calls, stream credit, scope cleanup and defects')

// Both clients use the same TCP peer and wire script. Numeric 5 is held
// behind stream credit while text "5" makes progress on the same connection.
const { Socket } = await import(req.resolve('effect/socket'))
const wire = []
const peer = createServer(tcp => {
  const events = []
  tcp.on('error', e => events.push(['error',e.code]))
  wire.push(events)
  const parser = service.makeUnsafe()
  const send = frames => tcp.write(parser.encode(frames))
  tcp.on('data', bytes => {
    for (const msg of parser.decode(bytes)) {
      if (msg._tag === 'Request') {
        const n = S.decodeUnknownSync(service.codecFor(S.Int))(msg.payload)
        events.push([msg.tag,msg.id,n])
        switch (n) {
          case 1: send([chunk(5,['held','blocked'])]); break
          case 2: case 3: send([exit('5',read,Exit.succeed(n+40))]); break
          case 4: send([chunk(5,['fresh','second'])]); break
          case 5: send([chunk(5,['buffered','blocked'])]); break
          case 6: tcp.end(); break
        }
      } else {
        events.push([msg._tag,msg.requestId])
        if (msg._tag === 'Interrupt') send([chunk(5,['late']),exit(5)])
        if (msg._tag === 'Ack') send([exit(5)])
      }
    }
  })
})
peer.listen(0,'127.0.0.1')
await once(peer,'listening')
try {
  const port = peer.address().port
  const tcp = connect(port,'127.0.0.1')
  await once(tcp,'connect')
  try {
    await E.runPromise(E.scoped(E.gen(function* () {
      const incoming = yield* Queue.make()
      tcp.on('data', bytes => Queue.offerUnsafe(incoming, [bytes]))
      tcp.on('end', () => Queue.offerUnsafe(incoming, null))
      const socket = Socket.make({
        reader:E.succeed({pull:Queue.take(incoming).pipe(E.flatMap(bytes => bytes === null
          ? E.fail(new Socket.SocketError({reason:new Socket.SocketCloseError({code:1000})}))
          : E.succeed(bytes)))}),
        writer:E.succeed({write:bytes => E.sync(() => { tcp.write(bytes) })})
      })
      const protocol = yield* RpcClient.makeProtocolSocket({retryPolicy:Schedule.recurs(0)}).pipe(
        E.provideService(Socket.Socket,socket), E.provideService(RpcSerialization.RpcSerialization,service))
      const ids = [5,'5','5',5,5,'5']
      const client = yield* RpcClient.make(RpcGroup.make(watch,read), {
        generateRequestId:() => RpcMessage.RequestId(ids.shift())
      }).pipe(E.provideService(RpcClient.Protocol,protocol))
      const options = {asQueue:true,streamBufferSize:1}
      const scope = yield* Scope.make()
      yield* client.Watch(1,options).pipe(E.provideService(Scope.Scope,scope))
      assert.equal(yield* client.Read(2),42)
      yield* Scope.close(scope,Exit.void)
      // Reading this reply fences the late frames before reusing the numeric ID.
      assert.equal(yield* client.Read(3),43)
      const fresh = yield* client.Watch(4,options)
      assert.deepEqual([yield* Queue.take(fresh),yield* Queue.take(fresh)],['fresh','second'])
      assert.ok(Cause.isDone(yield* E.flip(Queue.take(fresh))))
      const last = yield* client.Watch(5,options)
      assert.equal((yield* E.flip(client.Read(6))).reason._tag,'SocketCloseError')
      assert.equal(yield* Queue.take(last),'buffered')
      assert.equal(yield* Queue.take(last),'blocked')
      assert.equal((yield* E.flip(Queue.take(last))).reason._tag,'SocketCloseError')
    })).pipe(E.timeout('5 seconds')))
  } finally { tcp.destroy() }
  assert.deepEqual(wire[0],[['Watch',5,1],['Read','5',2],['Interrupt',5],['Read','5',3],
    ['Watch',5,4],['Ack',5],['Watch',5,5],['Read','5',6]])
  const child = spawn(process.env.DERP || 'bin/derp', [
    'miri','--test',...paths,'libs/http_api/tests/binary_socket.derp','--filter','rpc_binary_lifetime'
  ], { cwd:new URL('../..',import.meta.url),timeout:30000,env:{...process.env,DERP_RPC_BINARY_PORT:String(port)} })
  let output = ''
  for (const stream of [child.stdout,child.stderr]) stream.on('data',bytes => output+=bytes)
  const [code] = await once(child,'close')
  assert.equal(code,0,output)
  assert.match(output,/PASS rpc_binary_lifetime/)
  assert.deepEqual(wire,[wire[0],wire[0]])
  console.log('PASS SchemaBinary TCP cancellation, late frames, numeric ID reuse and disconnect',wire[0])
} finally { peer.close() }
