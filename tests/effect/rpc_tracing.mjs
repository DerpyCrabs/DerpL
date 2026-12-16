import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema, Tracer, Stream }=await import(req.resolve('effect'))
const { Rpc, RpcTest, RpcGroup }=await import(req.resolve('effect/rpc'))
const modes=['both','server','client','none']
const group=RpcGroup.make(...modes.map(mode=>Rpc.make(mode,{success:Schema.Number,error:Schema.String})
  .annotate(Rpc.TracingEnabled,mode)),Rpc.make('stream',{stream:true,success:Schema.Number}))
const handlers=group.toLayer({
  both:()=>E.succeed(1),server:()=>E.succeed(2),client:()=>E.fail("declined"),none:()=>E.succeed(4),
  stream:()=>Stream.make(1,2)
})
const spans=[]
await E.runPromise(E.scoped(E.gen(function*(){
  const base=yield* E.tracer
  const tracer=Tracer.make({...base,span(options){
    const span=base.span(options)
    spans.push(span)
    return span
  }})
  yield* E.gen(function*(){
    const client=yield* RpcTest.makeClient(group,{spanPrefix:"test",spanAttributes:{zone:"a"}})
    for(const mode of modes) yield* E.exit(client[mode]())
    assert.deepEqual(Array.from(yield* Stream.runCollect(client.stream())),[1,2])
  }).pipe(E.withTracer(tracer), E.withSpan('outer'))
})).pipe(E.provide(handlers),E.timeout('3 seconds')))
const observed=spans.filter(s=>s.name.startsWith("test.")).map(s=>{
  assert.equal(s.attributes.get('rpc.system.name'),'effect_rpc')
  assert.equal(s.attributes.get('zone'),'a')
  assert.equal(s.name,'test.'+s.attributes.get('rpc.method'))
  return [s.name,s.kind,s.status.exit._tag].join('/')
})
assert.equal(spans[1].parent.value.spanId,spans[0].spanId)
assert.equal(spans[5].parent.value.spanId,spans[4].spanId)
for(const span of spans.filter(s=>s.kind==='server'))assert.equal(span.links.length,1)
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const output=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','rpc_tracing'],{
  cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
assert.match(output,/^PASS rpc_tracing$/m)
assert.deepEqual(output.split('\n').filter(l=>l.startsWith("test.")),observed)
console.log('PASS client and server trace selection, names, attributes, remote parents and links',observed)
