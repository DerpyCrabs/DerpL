import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
const run=(mode,bytes)=>{
  const args=process.argv.includes('--miri')?['miri','--test','libs/http_api','--filter','rpc_stdio']:
    ['test','libs/http_api','--sanitize','--filter','rpc_stdio']
  const output=execFileSync(process.env.DERP||'bin/derp',args,{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),input:bytes,encoding:'utf8',
    env:{...process.env,DERP_RPC_STDIO:mode},timeout:120000})
  assert.match(output,/^PASS rpc_stdio$/m)
  return output.split('\n').filter(line=>/^[{[]/.test(line)).map(line=>JSON.parse(line))
}
const reply=run('drain',input.join(''))
const successful=responses=>responses.filter(msg=>msg._tag==='Exit')
assert.deepEqual(successful(reply),successful(sent))
assert.equal(reply.filter(msg=>msg._tag==='Defect').length,1)
assert.equal(sent.filter(msg=>msg._tag==='Defect').length,1)
assert.deepEqual(run('interrupt',JSON.stringify({...request('3',99),tag:'Numbers'})+'\n'),[])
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
