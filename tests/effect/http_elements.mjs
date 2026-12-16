import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiSchema:H,OpenApi,HttpApiClient,HttpApiBuilder }=await import(req.resolve('effect/http-api'))
const { FetchHttpClient,HttpServer,HttpRouter }=await import(req.resolve('effect/http'))
const { Schema:S,Effect:E,Layer,Stream,Duration }=await import(req.resolve('effect'))
const route=(name,schema)=>HttpApiEndpoint.get(name,'/'+name+'/:id',{params:{id:S.Int},
  success:H.StreamNdjson({schema,maxElementBytes:24}),error:H.Empty(404)})
const api=HttpApi.make('Test').add(HttpApiGroup.make('api').add(
  route('strings',S.String),route('numbers',S.Int.check(S.isBetween({minimum:0,maximum:4294967295})))))
const responses=new Map([
  ['/strings/1', ['"abc"\n""\n"A\\n','B"\n']],
  ['/numbers/1',['3\n4\n5\n']],
  ['/numbers/0',['2\n','-1\n5\n']]
])
const trace=await E.runPromise(E.scoped(E.gen(function*(){
  const client=yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
  const result=[]
  const strings=yield* client.api.strings({params:{id:1}})
  yield* Stream.runForEach(strings,s=>E.sync(()=>result.push(s.length)))
  result.push('/')
  const numbers=yield* client.api.numbers({params:{id:1}})
  yield* Stream.runForEach(numbers,n=>E.sync(()=>result.push(n)))
  result.push('/')
  const invalid=yield* client.api.numbers({params:{id:0}})
  const failure=yield* E.flip(Stream.runForEach(invalid,n=>E.sync(()=>result.push(n))))
  assert.equal(failure._tag,'SchemaError')
  result.push('!')
  return result.join('')
})).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,async url=>
  new Response(new ReadableStream({start(controller){
    for(const chunk of responses.get(new URL(url).pathname))controller.enqueue(new TextEncoder().encode(chunk))
    controller.close()
  }}),{headers:{'Content-Type':'application/x-ndjson'}}))))
assert.equal(trace,'303/345/2!')
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_stream_elements'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_stream_elements'))
assert.ok(log.includes(trace))
const doc=JSON.parse(log.find(line=>line.startsWith('{"openapi"')))
for(const name of ['strings','numbers']) {
  const media=d=>d.paths['/'+name+'/{id}'].get.responses['200'].content
  assert.deepEqual(media(doc),media(OpenApi.fromApi(api)))
}
console.log('PASS typed NDJSON strings, integers, failure and OpenAPI',trace)
