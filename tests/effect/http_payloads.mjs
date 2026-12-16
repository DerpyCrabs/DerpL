import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiSchema:H,OpenApi,HttpApiClient,HttpApiBuilder }=await import(req.resolve('effect/http-api'))
const { FetchHttpClient,HttpServer,HttpRouter }=await import(req.resolve('effect/http'))
const { Schema:S,Effect:E,Layer }=await import(req.resolve('effect'))
const left=S.Struct({left:S.String}).annotate({identifier:'LeftJson'})
const right=S.Struct({right:S.String}).annotate({identifier:'RightJson'})
const endpoint=HttpApiEndpoint.post('multi','/multi',{
  payload:[left,right,S.String.pipe(H.asText())],success:S.Struct({n:S.Number})})
const api=HttpApi.make('Test').add(HttpApiGroup.make('api').add(endpoint))
const run=({payload})=>E.succeed({n:typeof payload==='string'?payload.length+20:
  'left' in payload?payload.left.length:payload.right.length+10})
const handlers=HttpApiBuilder.group(api,'api',group=>group.handle('multi',run))
const app=HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
const received=[]
try {
  const values=await E.runPromise(E.gen(function*(){
    const client=yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
    const counts=[]
    for(const payload of [{left:'one'},{right:'one'},'one']){
      counts.push((yield* client.api.multi({payload})).n)
    }
    return counts
  }).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,async(url,init)=>{
    const req=new Request(url,init)
    received.push(req.headers.get('content-type').split(';')[0])
    return app.handler(req)
  })))
  assert.deepEqual(values,[3,13,23])
  assert.deepEqual(received,['application/json','application/json','text/plain'])
  for(const [type,code] of [['application/xml',415],['application/json',400]]) {
    const response=await app.handler(new Request('http://localhost/multi',{method:'POST',headers:{'Content-Type':type},body:'{}'}))
    assert.equal(response.status,code)
    await response.arrayBuffer()
  }
} finally { await app.dispose() }
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_payload_choices'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_payload_choices'))
const doc=JSON.parse(log.find(line=>line.startsWith('{"openapi"')))
assert.deepEqual(doc.paths['/multi'].post.requestBody,OpenApi.fromApi(api).paths['/multi'].post.requestBody)
console.log('PASS request alternatives, typed HTTP, 415/400 and OpenAPI',received)
