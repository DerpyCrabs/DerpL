import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Schema:S } = await import(req.resolve('effect'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiSchema:H, OpenApi } = await import(req.resolve('effect/http-api'))
const body=S.Struct({key:S.Int}).pipe(H.status(422))
const headers={'x-label':S.String}
const mapped=S.Struct({next:S.Int,message:S.String}).pipe(H.encodeToWithHeaders({body,headers},{
  encode:({next,message})=>({body:{key:next-1},headers:{'x-label':message}}),
  decode:({body,headers})=>{
    if(body.key>50)throw Error('rejected')
    return {next:body.key+1,message:headers['x-label']}
  }
}))
assert.equal(H.getEncodeToWithHeadersParts(H.WithHeaders(body,headers)),undefined)
const post = disableCodecs => HttpApiEndpoint.post('check','/check',{
  payload:S.Struct({x:S.Int}),success:S.Struct({n:S.Int}),error:mapped,disableCodecs})
for(const flag of [false,true]) {
  const [response]=HttpApiEndpoint.getErrorSchemas(post(flag))
  assert.equal(H.getStatusErrorSchema(response),422)
  const parts=H.getEncodeToWithHeadersParts(response)
  assert.equal(parts.body,body)
  assert.equal(parts.headers.fields['x-label'],S.String)
  assert.equal(H.getWithHeadersAnnotation(response.ast).headers,parts.headers)
}
const sample={next:9,message:'missing'}
const wire=S.encodeSync(mapped)(sample)
assert.deepEqual(S.decodeUnknownSync(mapped)(wire),sample)
assert.throws(()=>S.decodeUnknownSync(mapped)({...wire,body:{key:51}}))
const contract=HttpApi.make('Api').add(HttpApiGroup.make('tests').add(post(false)))
const shape=doc=> {
  const response=doc.paths['/check'].post.responses['422']
  const schema=response.content['application/json'].schema
  return [Object.keys(response.headers),Object.keys(schema.properties),schema.required]
}
const expected=shape(OpenApi.fromApi(contract))
const run=filter=>{
  const args=process.argv.includes('--miri')?['miri','--test','libs/http_api']:['test','libs/http_api','--sanitize']
  const text=execFileSync(process.env.DERP||'bin/derp',[...args,'--filter',filter],{
    cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8'})
  assert.ok(text.includes('PASS '+filter),text)
  return text.split('\n')
}
assert.deepEqual(shape(JSON.parse(run('mapped_schema').find(row=>row.startsWith('{')))),expected)
const result=run('typed_roundtrip')
assert.ok(result.includes(wire.headers['x-label']))
assert.deepEqual(JSON.parse(result.find(row=>row.startsWith('{'))),wire.body)
console.log('PASS mapped typed errors, headers, body and OpenAPI',expected)
