import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema, Queue, Schedule, Layer } = await import(req.resolve('effect'))
const { Rpc, RpcSerialization:R, RpcClient, RpcGroup } = await import(req.resolve('effect/rpc'))
const { Socket } = await import(req.resolve('effect/socket'))
const trace = []
await E.runPromise(E.scoped(E.gen(function* () {
  const incoming = yield* Queue.make()
  const gate = yield* Queue.make()
  const socket = Socket.make({
    reader:E.succeed({pull:Queue.take(incoming)}),
    writer:E.succeed({write:() => E.gen(function* () {
      const update = {_tag:'Request',tag:'Update',id:'7',payload:1,headers:[]}
      yield* Queue.offer(incoming,[R.ndjson.makeUnsafe().encode(update)])
      assert.deepEqual(yield* Queue.take(gate),update)
      trace.push('pressure/read/write')
    })})
  })
  const protocol = yield* RpcClient.makeProtocolSocket().pipe(
    E.provideService(Socket.Socket,socket), E.provideService(R.RpcSerialization,R.ndjson))
  yield* E.forkScoped(protocol.run(7,msg => Queue.offer(gate,msg)),{startImmediately:true})
  yield* protocol.send(7,{_tag:'Request',tag:'Run',id:'1',payload:1,isNotification:true,headers:[]})
})).pipe(E.timeout('5 seconds')))

const peer = createServer()
const seen = [], connections = new Set()
function frame(body,code=129) {
  const data = Buffer.from(body)
  assert.ok(data.length < 126)
  return Buffer.concat([Buffer.of(code,data.length),data])
}
peer.on('upgrade',(req,tcp,head) => {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  tcp.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n')
  connections.add(tcp)
  tcp.on('close',() => connections.delete(tcp)).on('error',() => tcp.destroy())
  let input = head
  tcp.on('data',data => {
    input = Buffer.concat([input,data])
    if (input.length < 6) return
    if ((input[0]&15) === 8) return tcp.end(frame('',136))
    const offset = (input[1]&127) === 126 ? 4 : 2
    const length = offset === 4 ? input.readUInt16BE(2) : input[1]&127
    if (input.length < offset+4+length) return
    const payload = input.subarray(offset+4,offset+4+length)
    for (let i=0;i<length;i++) payload[i] ^= input[offset+i%4]
    input = input.subarray(offset+4+length)
    const msg = JSON.parse(payload.toString())
    assert.equal(msg.tag,'Run')
    seen.push(msg.payload)
    if (msg.payload === 1) return tcp.end(frame('{"_tag":'))
    const record = JSON.stringify({_tag:'Exit',requestId:msg.id,exit:{_tag:'Success',value:42}})+'\n'
    tcp.write(Buffer.concat([frame(record.slice(0,6),1),frame(record.slice(6,16),128),frame(record.slice(16))]))
  })
})
peer.listen(0,'127.0.0.1')
await once(peer,'listening')
try {
  const port = peer.address().port
  const group = RpcGroup.make(Rpc.make('Run',{payload:Schema.Int,success:Schema.Int}))
  const connected = await E.runPromise(Queue.make())
  const protocol = RpcClient.layerProtocolSocket({retryPolicy:Schedule.recurs(1)}).pipe(
    Layer.provide(R.layerNdjson),
    Layer.provide(Layer.succeed(RpcClient.ConnectionHooks,{onConnect:Queue.offer(connected,true),onDisconnect:E.void})),
    Layer.provide(Socket.layerWebSocket('ws://127.0.0.1:'+port+'/rpc')),
    Layer.provide(Socket.layerWebSocketConstructorGlobal))
  await E.runPromise(E.gen(function* () {
    const client = yield* RpcClient.make(group)
    yield* Queue.take(connected)
    const failure = yield* E.exit(client.Run(1))
    assert.equal(failure._tag,'Failure')
    trace.push('web/lost')
    yield* Queue.take(connected)
    trace.push('web/'+(yield* client.Run(2)))
  }).pipe(E.scoped,E.provide(protocol),E.timeout('6 seconds')))
  assert.deepEqual(seen,[1,2])
  const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
  const cli = spawn(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/rpc_duplex.derp','--filter','rpc_duplex_'],
    {cwd:new URL('../..',import.meta.url),timeout:90000,env:{...process.env,DERP_RPC_RECONNECT:String(port)}})
  let output = ''
  for (const stream of [cli.stdout,cli.stderr]) stream.on('data',bytes => output+=bytes)
  const [code] = await once(cli,'close')
  assert.equal(code,0,output)
  const lines = output.split('\n')
  for (const name of ['reconnect','pressure','encode_route','defect_route']) assert.ok(lines.includes('PASS rpc_duplex_'+name),output)
  assert.deepEqual(lines.filter(line => /^(web|pressure)\//.test(line)).sort(),trace.sort())
  assert.deepEqual(seen,[1,2,1,2])
  console.log('PASS RPC reconnect, blocked write, socket routing after encoder and connection failures',trace)
} finally {
  for (const socket of connections) socket.destroy()
  peer.close()
}
