import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Duration, Effect, Schema: S } = await import(req.resolve('effect'))
const { HttpClientRequest, HttpClientResponse } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiClient, HttpApiError,
  HttpApiMiddleware, HttpApiSchema: H, OpenApi } = await import(req.resolve('effect/http-api'))

const brand = value => Object.keys(value).find(k=>k.startsWith('~effect/http-api/HttpApiSchema/')) ?? ''
function buffered(schema) {
  const {_tag,contentType} = H.getResponseEncodingSchema(schema)
  const parts = H.getEncodeToWithHeadersParts(schema)
  const body = H.isWithHeaders(schema) ? schema.schema : parts?.body ?? schema
  return [_tag,contentType,H.isNoContent(body.ast),H.isWithHeaders(schema),!!parts,brand(schema)]
}
function payload(schema, method = 'POST') {
  const {_tag,contentType,mode,limits} = H.getPayloadEncoding(schema.ast,method)
  const detail = [_tag,contentType,H.isNoContentPayload(schema.ast)]
  if (mode) detail.push(mode,limits.maxParts,mode === 'stream' ? H.MultipartStreamTypeId : H.MultipartTypeId)
  return detail
}
function stream(schema) {
  const inner = H.isWithHeaders(schema) ? schema.schema : schema
  assert.ok(H.isStreamSchema(inner))
  assert.equal(H.isStreamNdjson(inner),inner.mode === 'ndjson')
  assert.equal(H.isStreamSse(inner),inner.mode === 'sse')
  assert.equal(H.isStreamUint8Array(inner),inner.mode === 'uint8array')
  return [brand(schema),inner._tag,inner.mode,inner.sseMode ?? '',inner.contentType,inner.contentTypes,
    Number(inner.maxBytes ?? 0),Number(inner.maxElementBytes ?? 0),
    inner.keepAlive ? Duration.toMillis(inner.keepAlive) : 0,H.isWithHeaders(schema)]
}

const number = S.Struct({n:S.Int})
const text = S.String.pipe(H.asText({contentType:'Text/Example; charset=utf-8'}))
const multipart = number.pipe(H.asMultipart({maxParts:3}))
assert.throws(() => H.getResponseEncoding(multipart.ast),/Multipart/)
const body = S.Struct({value:S.Int}).pipe(H.status('Created'),H.asJson({contentType:'application/vnd.counter+json'}))
const headers = {'x-feed': S.Int}
const count = S.Struct({total:S.Int}).pipe(H.encodeToWithHeaders({body,headers},{
  encode: ({total}) => ({body:{value:total-2},headers:{'x-feed':2}}),
  decode: ({body,headers}) => ({total:body.value+headers['x-feed']})
}))
const queued = S.Struct({pending:S.Boolean}).pipe(H.asNoContent({decode:()=>({pending:true})}),H.status('Accepted'))
class Tea extends S.Class('Tea')({retry:S.Boolean}) {}
const tea = Tea.pipe(H.status('ImATeapot'),H.asProblem({title:'Tea only',type:'urn:tea',decode:()=>new Tea({retry:false})}),H.status('ImATeapot'))
const value = Endpoint.post('value','/value',{payload:[S.Void,text,number], success:[count,queued,H.NoContent],error:tea})
const api = HttpApi.make('Test').add(HttpApiGroup.make('api').add(value))
const expected = {
  payloads: [
    ...Endpoint.getPayloadSchemas(value).map(s=>payload(s)),
    ...['GET','HEAD','OPTIONS','TRACE','POST','PATCH','PUT','DELETE','QUERY'].map(m=>payload(number,m)),
    payload(number.pipe(H.asFormUrlEncoded())),payload(S.Uint8Array.pipe(H.asUint8Array())),
    payload(multipart),payload(number.pipe(H.asMultipartStream({maxParts:5})))
  ]
}
expected.statuses = [H.getStatusSuccess(number.ast),H.getStatusError(number.ast),
  ...[H.Created,H.Accepted,H.NoContent].map(H.getStatusSuccessSchema)]
const successes = Endpoint.getSuccessSchemas(value)
const [error] = Endpoint.getErrorSchemas(value)
const parts = H.getEncodeToWithHeadersParts(successes[0])
const annotation = H.getWithHeadersAnnotation(successes[0].ast)
assert.equal(parts.body,body)
assert.equal(parts.headers,annotation.headers)
expected.responses = [
  ...successes.flatMap(s=>[H.getStatusSuccessSchema(s),buffered(s)]),
  H.getStatusErrorSchema(error),buffered(error),buffered(H.WithHeaders(text,headers)),
  ...Object.keys(parts.headers.fields),...Object.keys(parts.body.fields)
]
const decode = HttpApiClient.decodeResponse(api,{group:'api',endpoint:'value'})
const response = (status, data, headers={}) => decode(HttpClientResponse.fromWeb(
  HttpClientRequest.post('http://localhost/value'),new Response(data,{status,headers})))
const created = await Effect.runPromise(response(201,'{"value":7}',{'X-Feed':'2'}))
const encoded = annotation.transformation.encode(created)
assert.deepEqual(S.encodeSync(annotation.headersCodec)(encoded.headers),{'x-feed':'2'})
assert.deepEqual(S.encodeSync(annotation.bodyCodec)(encoded.body),{value:7})
const accepted = await Effect.runPromise(response(202,null))
const refused = await Effect.runPromise(Effect.flip(response(418,'{"type":"urn:tea","status":410,"title":"Other"}')))
const valueWithHeaders = H.withHeaders(encoded)
assert.ok(H.isWithHeadersValue(valueWithHeaders) && !H.isWithHeadersValue(encoded))
const acceptedBodies = await Promise.all([null,' null\n','{}','false'].map(data=>
  Effect.runPromise(Effect.isSuccess(response(202,data)))))
expected.decoded = [created.total,encoded.body.value,encoded.headers['x-feed'],brand(valueWithHeaders),annotation.transformation.decode(encoded).total,...acceptedBodies,
  accepted.pending,refused.retry]

const aliases = ['application/x-ndjson','application/lines']
const lines = H.StreamNdjson({schema:S.Int,contentType:aliases,maxBytes:27})
const authorize = HttpApiMiddleware.Service()('Authorize',{error:HttpApiError.ForbiddenNoContent})
const batch = Endpoint.post('batch','/batch/:id',{params:{id:S.Int},success:[number,H.WithHeaders(lines,headers)],
  error:[number.pipe(H.status(409)),S.String.pipe(H.asText(),H.status(409)),HttpApiError.ConflictNoContent]}).middleware(authorize)
const groups = []
const statuses = map => Array.from(map,([status,schemas])=>[status,...schemas.map(buffered)])
HttpApi.reflect(HttpApi.make('Test').add(HttpApiGroup.make('api').add(batch)),{
  onGroup: ({group})=>groups.push(group.identifier),
  onEndpoint: ({endpoint,successes,errors})=>groups.push(endpoint.identifier,statuses(successes),statuses(errors),
    stream(Endpoint.getSuccessSchemas(endpoint)[1]))
})
expected.groups = groups
expected.streams = [
  stream(H.StreamUint8Array({maxBytes:99})),
  stream(H.StreamSse({data:number,error:number,keepAlive:75})),
  stream(H.StreamSse({events:S.Struct({event:S.String,data:S.String}),error:S.Int,keepAlive:75}))
]
for (const contentType of [[],['application/jsonl',' APPLICATION/JSONL ; q=1']]) {
  assert.throws(()=>H.StreamNdjson({schema:S.Int,contentType}))
}
const switched = H.rebuildUpgrade(H.Upgrade({protocol:'echo/1',headers}).protocol,S.Struct({'X-Id':S.String}))
assert.ok(H.isUpgrade(switched) && !H.isStreamSchema(switched))
expected.upgrade = brand(switched)
expected.protocol = switched.protocol
expected.switch = H.getStatusSuccessSchema(switched)

const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api']
const log = execFileSync(process.env.DERP || 'bin/derp',[...args,'--filter','http_schema_metadata'],{encoding:'utf8'})
assert.match(log,/PASS http_schema_metadata/)
const [doc,actual] = log.split('\n').filter(row=>row.startsWith('{')).map(row=>JSON.parse(row))
assert.deepEqual(actual,expected)
const operation = spec => {
  const {requestBody,responses} = spec.paths['/value'].post
  return [Object.keys(requestBody.content),requestBody.required,
    Object.entries(responses).map(([status,r])=>[status,Object.keys(r.content??{}),Object.keys(r.headers??{})])]
}
assert.deepEqual(operation(doc),operation(OpenApi.fromApi(api)))
console.log('PASS HTTP schema metadata, buffered status maps, stream options and mapped response decoding')
