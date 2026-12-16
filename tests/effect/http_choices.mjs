import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiSchema:H,OpenApi,HttpApiClient }=await import(req.resolve('effect/http-api'))
const { FetchHttpClient }=await import(req.resolve('effect/http'))
const { Schema:S,Effect:E }=await import(req.resolve('effect'))
const a=S.Struct({left:S.String}).annotate({identifier:'LeftJson'})
const b=S.Struct({right:S.String}).annotate({identifier:'RightJson'})
const payload=S.Struct({x:S.Number})
const endpoint=HttpApiEndpoint.post('multi','/multi',{payload,success:[a,b,S.String.pipe(H.asText())]})
const plain=HttpApiEndpoint.post('json','/json',{payload,success:[a,b]})
const api=HttpApi.make('Test').add(HttpApiGroup.make('api').add(endpoint,plain))
const json='application/json',x='{"left":"X"}',y='{"right":"Y"}'
const inputs=[[json,x],['Application/JSON; charset=utf-8',y],['text/plain; charset=UTF-8','plain'],[json,'{}'],['text/html',x],['',x],[json,'not-json'],['text/html',y]]
let index=0
const result=await E.runPromise(E.gen(function*(){
  const client=yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
  const values=[]
  for (let i=0;i<7;i++) {
    const exit=yield* E.exit(client.api.multi({payload:{x:1}}))
    values.push(exit._tag==='Failure'?0:exit.value.left==='X'?1:exit.value.right==='Y'?2:exit.value==='plain'?3:9)
  }
  assert.deepEqual(yield* client.api.json({payload:{x:0}}),{right:'Y'})
  return values.join('')
}).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,async()=>{
  const [type,data]=inputs[index++]
  return new Response(new TextEncoder().encode(data),{headers:type?{'Content-Type':type}:{}})
})))
assert.equal(index,inputs.length)
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_response_choices'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_response_choices'))
assert.ok(log.includes(result),result)
const doc=JSON.parse(log.find(line=>line.startsWith('{"openapi"')))
assert.deepEqual(doc.paths['/multi'].post.responses['200'],OpenApi.fromApi(api).paths['/multi'].post.responses['200'])
console.log('PASS multiple representations, same-media fallback, malformed and unsupported responses',result)
