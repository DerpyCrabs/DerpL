import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { openSync, closeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { Effect:E,Stream,Sink,Stdio,Deferred,Option }=await import(req.resolve('effect'))
const { RpcSerialization:R,RpcServer }=await import(req.resolve('effect/rpc'))
const request=(id,x)=>({_tag:'Request',id,tag:'Add',payload:{x},headers:[]})
const input=[JSON.stringify(request('1',2))+'\n','bad\n',JSON.stringify(request('2',88))+'\r\n']
const messages=[]
const sent=[]
await E.runPromise(E.scoped(E.gen(function* () {
  const ready=yield* Deferred.make()
  const protocol=yield* RpcServer.makeProtocolStdio()
  assert.deepEqual(Array.from(yield* protocol.clientIds),[0])
  assert.ok(Option.isNone(yield* protocol.initialMessage))
  assert.equal(protocol.supportsTransferables,false)
  yield* E.forkChild(protocol.run((id,data)=>E.gen(function* () {
    assert.equal(id,0)
    messages.push(data._tag)
    if(data._tag==='Eof') { yield* Deferred.succeed(ready,undefined);return }
    yield* protocol.send(id,{_tag:'Exit',requestId:data.id,exit:{_tag:'Success',value:{n:data.payload.x+2}}})
  })))
  yield* Deferred.await(ready)
  while (sent.length<3) yield* E.yieldNow
})).pipe(E.provide(R.layerNdjson),E.provide(Stdio.layerTest({
  stdin:Stream.fromIterable(input.map(s=>new TextEncoder().encode(s))),
  stdout:()=>Sink.forEach(chunk=>E.sync(()=>sent.push(JSON.parse(typeof chunk==='string'?chunk:new TextDecoder().decode(chunk)))))
})),E.timeout('3 seconds')))
assert.deepEqual(messages,['Request','Request','Eof'])
const args=process.argv.includes('--miri')?['miri','--test','-I','libs/http_api','-I','libs/http_client','-I','libs/http_server','libs/http_api/tests/rpc_transport.derp','--filter','rpc_stdio']:
    ['test','libs/http_api','--sanitize','--filter','rpc_stdio']
const options=mode=>({
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',
  env:{...process.env,DERP_RPC_STDIO:mode},timeout:120000
})
const run=(mode,bytes)=>{
  const output=execFileSync(process.env.DERP||'bin/derp',args,{
    ...options(mode),input:bytes})
  assert.match(output,/^PASS rpc_stdio$/m)
  return output.split('\n').filter(line=>/^[{[]/.test(line)).map(line=>JSON.parse(line))
}
const reply=run('drain',input.join(''))
const successful=responses=>responses.filter(msg=>msg._tag==='Exit')
assert.deepEqual(successful(reply),successful(sent))
assert.equal(reply.filter(msg=>msg._tag==='Defect').length,1)
assert.equal(sent.filter(msg=>msg._tag==='Defect').length,1)
for (const mode of ['empty','idle']) assert.deepEqual(run(mode,''),[])
const answered = [{_tag:'Exit',requestId:'1',exit:{_tag:'Success',value:{n:4}}}]
// Keep stdin open until the complete reply has actually left the process.
const child = spawn(process.env.DERP||'bin/derp',args,options('one'))
const closed = once(child,'close')
let text = ''
child.stderr.pipe(process.stderr)
child.stdout.on('data',bytes=>{
  text+=bytes
  if (/^\{.*\}\r?\n/m.test(text) && !child.stdin.writableEnded) child.stdin.end()
})
child.stdin.write(input[0])
assert.deepEqual(await closed,[0,null])
assert.match(text,/^PASS rpc_stdio$/m)
assert.deepEqual(text.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line)),answered)

// Leave stdout unread until its actual nonblocking descriptor is saturated.
const blocked = spawn(process.env.DERP||'bin/derp',args,options('blocked'))
const ended = once(blocked,'close')
blocked.stdout.pause()
let drained = ''
blocked.stdin.end('{"_tag":"Ping"}\n'.repeat(10))
const [marker] = await Promise.race([once(blocked.stderr,'data'),ended.then(()=>['early shutdown'])])
assert.match(marker.toString(),/stdout full/)
await delay(60)
assert.equal(blocked.exitCode,null)
// Attach the consumer only after the backpressure check. A paused stream
// with a data listener can still prefetch a buffer from the descriptor.
blocked.stdout.on('data',bytes=>{ drained+=bytes })
blocked.stdout.resume()
assert.deepEqual(await ended,[0,null])
assert.match(drained,/^PASS rpc_stdio$/m)
assert.deepEqual(drained.trimStart().split('\n').filter(line=>line.startsWith('{')).map(JSON.parse),
  Array.from({length:10},()=>({_tag:'Pong'})))

const full = openSync('/dev/full','w')
try {
  const writeError = spawnSync(process.env.DERP||'bin/derp',args,{
    ...options('empty'),input:'{"_tag":"Ping"}\n',stdio:['pipe',full,'pipe']
  })
  assert.ifError(writeError.error)
  assert.equal(writeError.signal,null)
  assert.notEqual(writeError.status,0)
  assert.match(writeError.stderr,/serve/)
} finally { closeSync(full) }
assert.deepEqual(run('interrupt',input[0]+JSON.stringify({...request('3',99),tag:'Numbers'})+'\n'),answered)
const invalid = {jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid Request'}}
const line = JSON.stringify({jsonrpc:'2.0',method:'Add',params:{x:2},id:1})
assert.deepEqual(run('lines',' \t\n42\n{"id":5}\n[]\n'+line+'\n'),[
  invalid,invalid,invalid,{jsonrpc:'2.0',id:1,result:{n:4}}
])
const batch=[{jsonrpc:'2.0',method:'Add',id:1,params:{x:2}},null,{jsonrpc:'2.0',id:2,method:'Add',params:{x:3}}]
const payload=JSON.stringify(batch)+'\n'
const errors=[]
const codec=R.ndJsonRpc({strict:true}).makeUnsafe({onDecodeError:e=>errors.push(e)})
const items=codec.decode(payload)
assert.equal(items.length,2)
assert.equal(errors.length,1)
const frames=run('jsonrpc',payload)
assert.equal(frames[0].error.code,-32600)
assert.deepEqual(frames[1].map(m=>m.result.n),items.map(i=>i.payload.x+2))
console.log('PASS stdio protocol, drain, interruption, decode recovery and JSON-RPC batch')
