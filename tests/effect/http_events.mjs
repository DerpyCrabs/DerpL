import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiSchema:H,OpenApi,HttpApiClient,HttpApiBuilder }=await import(req.resolve('effect/http-api'))
const { FetchHttpClient,HttpServer,HttpRouter }=await import(req.resolve('effect/http'))
const { Schema:S,Effect:E,Layer,Stream,Duration }=await import(req.resolve('effect'))
const events=S.Struct({id:S.optional(S.String),event:S.String,data:S.String.check(S.isPattern(/^(?:[0-9]+ watts)?$/))})
const response=H.StreamSse({events,error:S.Struct({reason:S.String}).annotate({identifier:'BookError'})})
const endpoint=HttpApiEndpoint.get('meter','/meter/:id',{params:{id:S.Int},success:response,error:H.Empty(404)})
const api=HttpApi.make('Test').add(HttpApiGroup.make('api').add(endpoint))
const frames=[
  'event: reading\ndata: 1 watts\n\nid: a\nevent: reading\ndata: 2 watts\n\nid: \nevent: reading\ndata: 3 watts\n\nretry: 25\n\n',
  'event: idle\n\nid: a\nretry: 15\nid: b\nretry: -8\nevent: reading\ndata: 5 watts\n\n',
  'event: reading\ndata: x watts\n\n',
  'id: 0\nevent: reading\ndata: 7 watts\n\nid: 1\nevent: reading\ndata: 8 watts\n\n'
]
const traces=await E.runPromise(E.scoped(E.gen(function*(){
  const client=yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
  const result=[]
  for(const id of [1,2,3]){
    const stream=yield* client.api.meter({params:{id},sseOptions:{dispatchEmptyNamedEvents:id===2}})
    let trace=''
    const error=yield* E.flip(Stream.runForEach(stream,item=>E.sync(()=>{
      trace+=Number(item.data.split(' ')[0])+'/'+(item.id??'-')+' '
    })))
    if(id===3) {
      assert.equal(error._tag,'SchemaError')
      result.push('invalid')
    } else {
      assert.equal(error._tag,'Retry')
      result.push(trace+'retry '+Duration.toMillis(error.duration)+'/'+(error.lastEventId??'-'))
    }
  }
  const stream=yield* client.api.meter({params:{id:4}})
  let sequence=''
  yield* Stream.runForEach(stream,item=>E.sync(()=>{
    assert.equal(item.event,'reading')
    sequence+=Number(item.data.split(' ')[0])+'/'+item.id+' '
  }))
  return [sequence+'end', ...result]
})).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,async url=>
  new Response(frames[Number(url.toString().at(-1))-1],{headers:{'Content-Type':'text/event-stream'}}))))
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_event_codec'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_event_codec'))
assert.deepEqual(log.filter(x=>traces.includes(x)),traces)
const doc=JSON.parse(log.find(line=>line.startsWith('{"openapi"')))
const media=d=>d.paths['/meter/{id}'].get.responses['200'].content['text/event-stream']
assert.deepEqual(media(doc),media(OpenApi.fromApi(api)))
console.log('PASS custom SSE events, empty named events, ID reset and retry',traces)
