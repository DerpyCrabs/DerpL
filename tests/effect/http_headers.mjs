import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req=createRequire(resolve(process.argv[2]??'target/effect-reference/node_modules','../package.json'))
const { HttpApi,HttpApiGroup,HttpApiEndpoint,HttpApiSchema:H,OpenApi,HttpApiClient,HttpApiBuilder }=await import(req.resolve('effect/http-api'))
const { FetchHttpClient,HttpServer,HttpRouter }=await import(req.resolve('effect/http'))
const { Schema:S,Effect:E,Layer }=await import(req.resolve('effect'))
const model=(name,fields)=>S.Struct(fields).annotate({identifier:name})
const body=model('Sum',{n:S.Int})
const success=H.WithHeaders(body,{'x-feed':S.Int})
const denial=model('Denial',{key:S.Int}).pipe(H.status(422))
const error=H.rebuildWithHeaders(success,denial,S.Struct({'x-id':S.String}))
assert.equal(H.isWithHeaders(body),false)
assert.equal(H.isWithHeaders(error),true)
assert.throws(()=>H.WithHeaders(success,{}),/nested/)
assert.equal(H.isWithHeadersValue({headers:{},body:{}}),false)
const endpoint=HttpApiEndpoint.post('test','/add',{payload:model('Add',{x:S.Int}),success,error})
const api=HttpApi.make('Test').add(HttpApiGroup.make('api').add(endpoint))
const handlers=HttpApiBuilder.group(api,'api',group=>group.handle('test',({payload})=>payload.x===0?
  E.fail(H.withHeaders({headers:{'x-id':'missing'},body:{key:9}})):
  E.succeed(H.withHeaders({headers:{'x-feed':12},body:{n:payload.x}}))))
const app=HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
let values
try {
  values=await E.runPromise(E.gen(function*(){
    const client=yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
    const ok=yield* client.api.test({payload:{x:7}})
    const bad=yield* E.flip(client.api.test({payload:{x:0}}))
    assert.ok(H.isWithHeadersValue(ok)&&H.isWithHeadersValue(bad))
    assert.equal(bad.body.key,9)
    return [ok.body.n+'/'+ok.headers['x-feed'],bad.headers['x-id']]
  }).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,async(url,init)=>app.handler(new Request(url,init)))))
  assert.deepEqual(values,['7/12','missing'])
} finally { await app.dispose() }
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_header_product'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_header_product'))
assert.deepEqual(log.filter(x=>values.includes(x)),values)
const doc=JSON.parse(log.find(line=>line.startsWith('{"openapi"')))
assert.deepEqual(doc.paths['/add'].post.responses,OpenApi.fromApi(api).paths['/add'].post.responses)
console.log('PASS independent typed headers, body, error and OpenAPI',values)
