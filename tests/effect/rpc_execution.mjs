import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Cause, Schema, Context, Deferred, Stream }=await import(req.resolve('effect'))
const { Rpc, RpcServer, RpcGroup, RpcSchema }=await import(req.resolve('effect/rpc'))
const contract={payload:{x:Schema.Number},success:Schema.Struct({n:Schema.Number})}
const group=RpcGroup.make(Rpc.make('Add',contract),Rpc.make('Numbers',{...contract,stream:true}))
const ordinal=Context.Service('test/ordinal')
const gate=Deferred.makeUnsafe()
const seen=[]
const start=({client})=>{
  assert.equal(client.id,12)
  const n=Context.getOrElse(client.annotations,ordinal,()=>0)+1
  client.annotate(ordinal,n)
  seen.push(n)
  return n
}
const handlers=group.toLayer({
  Add:({x},meta)=>{
    const n=start(meta)
    const value=E.gen(function*(){
      if(n===1) yield* Deferred.await(gate)
      return {n:x+2}
    })
    const nested=Rpc.wrap({fork:true,uninterruptible:n===1})(value)
    const handler=Rpc.wrapMap(Rpc.wrap({fork:n===4})(nested),v=>v)
    assert.equal(Rpc.unwrap(handler),value)
    assert.equal(handler.uninterruptible,n===1)
    return handler
  },
  Numbers:(_,meta)=>{start(meta);return Stream.make({n:1},{n:2})}
})
const request=(id,x,tag='Add')=>({_tag:'Request',id:String(id),tag,payload:{x},headers:[]})
const interrupt=id=>({_tag:'Interrupt',requestId:String(id)})
const messages=[request(1,11),request(2,12),request(3,13),interrupt(3),interrupt(1),request(4,14),request(5,2,'Numbers'),{_tag:'Eof'}]
const trace=[]
await E.runPromise(E.scoped(E.gen(function*(){
  const done=yield* Deferred.make()
  const server=yield* RpcServer.makeNoSerialization(group,{
    concurrency:1,disableClientAcks:true,disableTracing:true,
    onFromServer:msg=>E.gen(function*(){
      assert.equal(msg.clientId,12)
      if(msg._tag==='ClientEnd') {yield* Deferred.succeed(done,undefined);return}
      trace.push(msg)
      if(msg.requestId==='4') yield* Deferred.succeed(gate,undefined)
    })
  })
  for(const msg of messages){
    yield* server.write(12,{...msg,headers:{}})
    yield* E.yieldNow
  }
  yield* Deferred.await(done)
})).pipe(E.provide(handlers),E.timeout('3 seconds')))
assert.deepEqual(seen,[1,2,3,4,5])
// The sender annotation is local to the interrupted handler. The wire exit
// is a fresh interruption with no client-provided diagnostic information.
const abort=RpcSchema.ClientAbort.annotation
assert.equal(Context.get(abort,RpcSchema.ClientAbort),true)
const sender=Context.get(abort,Cause.StackTrace)
assert.equal(sender.name,"ClientAbort")
assert.equal(sender.stack(),undefined)
assert.equal(sender.parent,undefined)
assert.equal(trace.find(m=>m.requestId==='3').exit.cause.reasons[0].annotations.size,0)
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const output=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','rpc_execution'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),input:messages.map(x=>JSON.stringify(x)+'\n').join(''),
  encoding:'utf8',env:{...process.env,DERP_RPC_EXECUTION:'1'},timeout:90000})
assert.match(output,/^PASS rpc_execution$/m)
const actual=output.split('\n').filter(l=>l.startsWith('{')).map(l=>JSON.parse(l))
const observations=events=>events.map(e=>[e._tag,e.requestId,e.values??e.exit.value??e.exit._tag])
assert.deepEqual(observations(actual),observations(trace))
console.log('PASS execution permit, queued abort, protected handler, fork, annotations and no-ack stream',observations(actual))
