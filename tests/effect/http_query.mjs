import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Schema:S } = await import(req.resolve('effect'))
const { HttpApiSchema, OpenApi, HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiClient } = await import(req.resolve('effect/http-api'))
const { UrlParams } = await import(req.resolve('effect/http'))
const unsigned=S.Number.check(S.isInt(),S.isBetween({minimum:0,maximum:4294967295}))
const endpoint=HttpApiEndpoint.get('find','/find',{query:{
  tags:S.Array(S.String),ids:S.Array(unsigned),flags:S.optionalKey(S.Tuple([S.Boolean,S.Boolean])),limit:S.optionalKey(unsigned)
}})
const api=HttpApi.make('Search').add(HttpApiGroup.make('search').add(endpoint))
const build=HttpApiClient.urlBuilder(api).search.find
const decode=S.decodeUnknownSync(S.toCodecArrayFromSingle(endpoint.query))
const parse=query=>decode(UrlParams.toRecord(UrlParams.fromInput(new URLSearchParams(query))))
const valid=['tags=one+two&ids=1&%74ags=a%2Bb&flags=true&ids=2&flags=false&limit=5','tags=&ids=9']
const urls=valid.map(raw=>build({query:parse(raw)}))
for(const input of ['tags=x&ids=1&ids=x','tags=x&ids=1&limit=1&limit=2','tags=x&ids=2&flags=true','ids=1','tags=x&ids=4294967296']) {
  assert.throws(()=>parse(input))
}
const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
const log=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter','http_query_'],{encoding:'utf8'})
assert.match(log,/^PASS http_query_arrays$/m)
assert.deepEqual(log.split('\n').filter(line=>line.startsWith('/find')),urls)
const openapi=JSON.parse(log.split('\n').find(row=>row.startsWith('{"openapi"')))
assert.deepEqual(openapi.paths['/find'].get.parameters,OpenApi.fromApi(api).paths['/find'].get.parameters)
console.log('PASS repeated query parameters',urls)
const form=S.Struct({tags:S.Array(S.String),code:S.String}).pipe(HttpApiSchema.asFormUrlEncoded())
const submit=HttpApiEndpoint.post('submit','/submit',{payload:form,success:form,disableCodecs:true})
const forms=submit.payload.get('application/x-www-form-urlencoded').schemas
assert.equal(forms[0],form)
assert.equal(submit.prefix('/api').disableCodecs,true)
const codec=S.toCodecArrayFromSingle(forms[0])
const encoded=['tags=one+two&tags=a%2Bb&code=007','tags=one&code=0'].map(raw=>{
  const parsed=S.decodeUnknownSync(codec)(UrlParams.toRecord(UrlParams.fromInput(new URLSearchParams(raw))))
  return UrlParams.toString(S.encodeSync(codec)(parsed))
})
assert.match(log,/^PASS http_query_explicit$/m)
assert.deepEqual(log.split('\n').filter(line=>line.startsWith('tags=')),encoded)
console.log('PASS explicit form properties',encoded)
