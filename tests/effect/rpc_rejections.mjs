import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema, Deferred, Stdio, Stream, Sink }=await import(req.resolve('effect'))
const { Rpc, RpcSerialization, RpcServer, RpcGroup }=await import(req.resolve('effect/rpc'))
const group=RpcGroup.make(Rpc.make('Add',{payload:{x:Schema.Number},success:Schema.Struct({n:Schema.Number})}))
const handlers=group.toLayer({Add:({x})=>E.succeed({n:x+2})})
const call=(id,fields={})=>({_tag:'Request',id,tag:'Add',payload:{x:1},headers:[],...fields})
const data=[call(null),call('2',{tag:'Unknown"'}),call('3',{payload:{x:'bad'}}),
  call('4',{headers:[null]}),call(undefined,{isNotification:true,tag:'Unknown'}),call('6')]
const input=data.map(item=>JSON.stringify(item)+'\n').join('')
const errors=[],trace=[]
const done=Deferred.makeUnsafe()
const server=RpcServer.make(group,{onInvalidRequest:issue=>E.sync(()=>{
  assert.equal(issue.clientId,0)
  assert.deepEqual(issue.request,JSON.parse(JSON.stringify(data[errors.length])))
  errors.push(issue.reason)
})}).pipe(E.provide(handlers),E.provide(RpcServer.layerProtocolStdio()),E.provide(RpcSerialization.layerNdjson),
 E.provide(Stdio.layerTest({
   stdin:Stream.make(new TextEncoder().encode(input)),
   stdout:()=>Sink.forEach(chunk=>E.gen(function*(){
     const msg=JSON.parse(typeof chunk==='string'?chunk:new TextDecoder().decode(chunk))
     trace.push(msg)
     if(msg.requestId==='6') yield* Deferred.succeed(done,undefined)
   }))
 })))
await E.runPromise(E.scoped(E.gen(function*(){
  yield* E.forkChild(server)
  yield* Deferred.await(done)
})).pipe(E.timeout('3 seconds')))
assert.deepEqual(errors,['InvalidId','UnknownTag','InvalidPayload','InvalidHeaders','UnknownTag'])
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const output=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','rpc_rejections'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),input,
  encoding:'utf8',env:{...process.env,DERP_RPC_REJECT:'1'},timeout:90000})
assert.match(output,/^PASS rpc_rejections$/m)
const actual=output.split('\n').filter(l=>l.startsWith('{')).map(l=>JSON.parse(l))
assert.equal(trace.length,5)
for (const msg of [trace[2],actual[2]]) {
  assert.equal(msg.exit.cause[0]._tag,'Die')
  assert.ok(msg.exit.cause[0].defect.length>0)
  msg.exit.cause[0].defect='schema error'
}
assert.deepEqual(actual,trace)
console.log('PASS invalid envelope, id, method, payload, headers and silent notification', errors)
