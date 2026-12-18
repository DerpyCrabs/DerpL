import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createServer, connect } from 'node:net'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema, Stream, Layer }=await import(req.resolve('effect'))
const { Rpc, RpcSerialization:R, RpcClient, RpcGroup }=await import(req.resolve('effect/rpc'))
const { Socket }=await import(req.resolve('effect/socket'))
const contract={payload:{x:Schema.Number},success:Schema.Struct({n:Schema.Number}),
  error:Schema.Union([Schema.Literal('Zero'),Schema.Struct({Limit:Schema.Number})])}
const group=RpcGroup.make(Rpc.make('Add',contract),Rpc.make('Numbers',{...contract,stream:true}))
async function compare(url,layer) {
  const protocol=RpcClient.layerProtocolSocket().pipe(
    Layer.provide(layer),Layer.provide(Socket.layerWebSocket(url)),Layer.provide(Socket.layerWebSocketConstructorGlobal))
  await E.runPromise(E.gen(function*(){
    const client=yield* RpcClient.make(group)
    assert.deepEqual(yield* client.Add({x:7}),{n:9})
    const parts=yield* Stream.runCollect(client.Numbers({x:3}))
    assert.deepEqual([...parts],[{n:1},{n:2},{n:3}])
    const values=[]
    const result=yield* E.exit(Stream.runForEach(client.Numbers({x:4}),part=>E.sync(()=>values.push(part.n))))
    assert.deepEqual(values,[1,2])
    assert.equal(result._tag,'Failure')
    assert.deepEqual(result.cause.reasons.map(r=>r._tag),['Fail','Die','Interrupt'])
    assert.equal(result.cause.reasons[2].fiberId,73)
  }).pipe(E.scoped,E.provide(protocol),E.timeout('6 seconds')))
}

async function multiplex(base) {
  const socket=new WebSocket(base+'/json')
  const seen=[]
  try {
    await once(socket,'open')
    const request=(id,x)=>({_tag:'Request',tag:'Add',id,payload:{x},headers:[]})
    const reply=new Promise((resolve,reject)=>{
      socket.addEventListener('message',e=>{
        seen.push(JSON.parse(e.data))
        if(seen.length===2) resolve()
      })
      socket.addEventListener('close',()=>reject(new Error('early close')))
    })
    socket.send(JSON.stringify([request('a',88),request('b',3)]))
    await reply
    assert.deepEqual(seen.map(x=>[x.requestId,x.exit.value.n]),[['b',5],['a',90]])
    socket.send(JSON.stringify({_tag:'Eof'}))
    const [closed]=await once(socket,'close')
    assert.equal(closed.code,1000)
  } finally {socket.close()}
}

async function overLimit(base, chunks) {
  const socket = new WebSocket(base + '/limited')
  const replies = []
  socket.addEventListener('message', event => replies.push(event.data))
  try {
    await once(socket, 'open')
    const closed = once(socket, 'close')
    for (const chunk of chunks) socket.send(chunk)
    const [event] = await closed
    assert.equal(event.code, 1009)
    assert.equal(event.reason, String(new R.MaxBufferSizeExceeded({maxBufferSize:4})))
    assert.deepEqual(replies, [])
  } finally { socket.close() }
}

async function fragments(port) {
  // One fragmented text message, a ping between continuations and two
  // records split at a non-JSON boundary across complete WebSocket messages.
  const tcp=connect(port,'127.0.0.1')
  let buffer=Buffer.alloc(0)
  async function fill(length) {
    while (buffer.length<length) {
      const [bytes]=await once(tcp,'data')
      buffer=Buffer.concat([buffer,bytes])
    }
  }
  function frame(code,body) {
    const bytes=Buffer.from(body)
    assert.ok(bytes.length<126)
    const mask=Buffer.of(1,2,3,4)
    for(let i=0;i<bytes.length;i++) bytes[i]^=mask[i%4]
    return Buffer.concat([Buffer.of(code,128+bytes.length),mask,bytes])
  }
  async function next() {
    await fill(2)
    const length=buffer[1]
    assert.ok(length<126)
    await fill(2+length)
    const result=[buffer[0],buffer.subarray(2,2+length)]
    buffer=buffer.subarray(2+length)
    return result
  }
  try {
    await once(tcp,'connect')
    tcp.write('GET /lines HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
    while(!buffer.includes('\r\n\r\n')) await fill(buffer.length+1)
    assert.match(buffer.toString(),/^HTTP\/1.1 101 /)
    buffer=buffer.subarray(buffer.indexOf('\r\n\r\n')+4)
    const call='{"_tag":"Request","tag":"Add","id":"99","headers":[],"payload":{"x":3}}\n'
    tcp.write(Buffer.concat([frame(1,call.slice(0,20)),frame(137,'live'),frame(128,call.slice(20,40)),
      frame(129,call.slice(40)+'{"_tag":"Ping"}\n')]))
    assert.deepEqual(await next(),[138,Buffer.from('live')])
    const [tag,bytes]=await next()
    assert.equal(tag,129)
    assert.equal(JSON.parse(bytes).exit.value.n,5)
    assert.equal(JSON.parse((await next())[1])._tag,'Pong')
    tcp.write(frame(136,Buffer.of(3,232)))
    assert.equal((await next())[0],136)
  } finally {tcp.destroy()}
}

let failure, count=0, output=''
const peer=createServer(async tcp=>{
  try {
    const [data]=await once(tcp,'data')
    const base='ws://127.0.0.1:'+Number(data.toString())
    for(const [path,layer] of [['/json',R.layerJson],['/lines',R.layerNdjson],['/rpc',R.layerJsonRpc()],['/rpc-lines',R.layerNdJsonRpc()]]){
      await compare(base+path,layer)
      count++
    }
    await multiplex(base)
    await fragments(Number(data.toString()))
    await overLimit(base, ['12', '34', '5', '{"_tag":"Ping"}\n'])
    await overLimit(base, ['12345'])
    tcp.end(Buffer.of(1))
  } catch(e) {failure=e;tcp.destroy()}
})
peer.listen(0,'127.0.0.1')
await once(peer,'listening')
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const child=spawn(process.env.DERP||'bin/derp',[...args,'--filter','rpc_websocket'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),timeout:120000,
  env:{...process.env,DERP_RPC_WS_PORT:String(peer.address().port)}})
for(const pipe of [child.stdout,child.stderr]) pipe.on('data',d=>{output+=d})
try {
  const [code]=await once(child,'close')
  if(failure) throw failure
  assert.equal(code,0,output)
  assert.match(output,/^PASS rpc_websocket$/m)
  assert.equal(count,4)
  console.log('PASS WebSocket upgrade, four RPC codecs, streams, failures, multiplexed messages and close')
} finally { peer.close() }
