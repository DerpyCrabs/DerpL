import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect:E, Schema:S, SchemaTransformation:T, Redacted, Stream } = await import(req.resolve('effect'))
const { HttpApi:A,HttpApiGroup:G,HttpApiEndpoint:D,HttpApiSchema:H,HttpApiClient:C,OpenApi } = await import(req.resolve('effect/http-api'))
const { Headers,UrlParams,HttpClient,HttpClientResponse } = await import(req.resolve('effect/http'))
const { Socket } = await import(req.resolve('effect/socket'))
const key = S.String.pipe(S.decodeTo(S.Int.check(S.isBetween({minimum:1,maximum:99})),T.transform({
  decode: raw => /^v\d+$/.test(raw) ? Number(raw.slice(1)) : NaN,
  encode: n => 'v' + n
})))
const pair = S.Tuple([key,key])
const requests = []
let parameters
for (const verb of ['post','put','patch','delete','query']) {
  const change = D[verb]('change','/stock/:id',{params:{id:key},query:{rev:pair},headers:{'x-key':key},
    payload:S.Struct({total:S.Int}),disableCodecs:true})
  const api = A.make('Store').add(G.make('store').add(change))
  const build = baseUrl => C.urlBuilder(api,{baseUrl}).store.change({params:{id:1},query:{rev:[2,3]}})
  const target = build()
  const params = S.decodeUnknownSync(change.params)({id:target.split('?')[0].split('/').at(-1)})
  const query = S.decodeUnknownSync(change.query)(UrlParams.toRecord(UrlParams.fromInput(new URLSearchParams(target.split('?')[1]))))
  const headers = S.encodeSync(change.headers)({'x-key':4})
  const decoded = S.decodeUnknownSync(change.headers)(headers)
  const payload = S.encodeSync(change.payload.get('application/json').schemas[0])({total:9})
  requests.push([change.method,target,build('https://example.test/'),headers['x-key'],payload,
    params.id+query.rev[0]+query.rev[1]+decoded['x-key']+payload.total])
  assert.throws(() => S.decodeUnknownSync(change.params)({id:'bad'}))
  assert.throws(() => S.decodeUnknownSync(change.query)({rev:['v2','bad']}))
  assert.throws(() => S.decodeUnknownSync(change.headers)({'x-key':'v0'}))
  assert.throws(() => S.encodeSync(change.headers)({'x-key':0}))
  if (verb === 'post') parameters = OpenApi.fromApi(api).paths['/stock/{id}'].post.parameters
}
const form = S.Struct({rev:pair,key:S.optionalKey(key)}).pipe(H.asFormUrlEncoded())
const edit = D.post('edit','/edit',{payload:form,disableCodecs:true})
assert.equal(C.urlBuilder(A.make('Store').add(G.make('store').add(edit))).store.edit(),'/edit')
const encode = value => UrlParams.toString(S.encodeSync(edit.payload.get('application/x-www-form-urlencoded').schemas[0])(value))
const override = H.WithHeaders(S.Struct({n:S.Int}),{'x-feed':S.Int}).pipe(H.asText({contentType:'text/custom'}))
const { _tag:encoding,contentType:media } = H.getResponseEncodingSchema(override)
const streams = [H.StreamNdjson({schema:S.Int}),H.StreamSse({data:S.Int,error:S.Int})].map(schema => {
  const source = Stream.concat(Stream.make(3,5),Stream.fail(13))
  assert.equal(schema.make(source),source)
  assert.equal(S.encodeSync(schema)(source),source)
  assert.equal(S.decodeUnknownSync(schema)(source),source)
  assert.throws(() => schema.make(9))
  assert.throws(() => S.decodeUnknownSync(schema)([3,5]))
  return schema['~effect/http-api/HttpApiSchema/Stream']
})
const secret = S.RedactedFromValue(S.Int)
const branch = S.Struct({children:S.Array(S.suspend(() => branch)),data:S.optionalKey(S.Struct({pin:secret}))})
const trees = D.get('trees','/tree',{query:{forest:S.Union([S.String,S.Array(branch),S.Tuple([S.Int,S.Struct({pin:secret})])]),page:S.Int}})
const treeGroup = G.make('trees').add(trees)
const forestNames = A.getEndpointRedactedNames(A.make('Tree').add(treeGroup),treeGroup,trees)
const forest = ['forest','forest[0][children]','page'].map(k => UrlParams.isRedactedName(k,forestNames.query))
const read = D.get('read','/:account/:item',{params:{account:secret,item:S.Int},
  query:{filter:S.Struct({pin:secret,page:S.Int}),key:S.Int,limit:S.Int},
  headers:{'x-code':S.Int,'x-mark':secret},success:S.Struct({total:S.Int})}).annotate(A.RedactedNames,{headers:['X-Code']})
const group = G.make('inventory').add(read).annotate(A.RedactedNames,{query:['KEY']}).prefix('/lookup/')
const api = A.make('Store').add(group).annotate(A.RedactedNames,{params:['item']}).prefix('/v1/')
const endpoint = api.groups.inventory.endpoints.read
const names = A.getEndpointRedactedNames(api,api.groups.inventory,endpoint)
const params = A.getEndpointRedactedParams(api,api.groups.inventory,endpoint)
const rules = [
  ...['account','item','ITEM','unknown'].map(k => params.names.includes(k)),
  ...['key','KEY[a]','keyX','filter','filter[page]','limit'].map(k => UrlParams.isRedactedName(k,names.query)),
  ...['X-CODE','x-mark','x-other'].map(k => Headers.isRedactedName(k,names.headers))
]
const input = {params:{account:Redacted.make(1),item:2},query:{filter:{pin:Redacted.make(3),page:4},key:5,limit:6},
  headers:{'x-code':7,'x-mark':Redacted.make(8)}}
const url = C.urlBuilder(api).inventory.read(input)
const masked = UrlParams.redactUrl(url.replace('/1/2','/REDACTED/REDACTED'),names.query)
const serverMask = target => E.runSync(E.gen(function*() {
  const local = yield* UrlParams.CurrentRedactedNames
  return UrlParams.redactUrl(target.replace('/1/2','/REDACTED/REDACTED'),[...local,...names.query])
}).pipe(E.updateService(UrlParams.CurrentRedactedNames, defaults => [...defaults,'limit'])))
const rejectedMask = serverMask('/v1/lookup/1/2?flag&limit=bad&key=23&bad%=x&%FF=y')
const [reply,status] = await E.runPromise(E.gen(function*() {
  const httpClient = HttpClient.make((req,target) => E.sync(() => {
    assert.equal(target.pathname+target.search,url)
    assert.equal(req.headers['x-code'],'7')
    assert.equal(req.headers['x-mark'],'8')
    return HttpClientResponse.fromWeb(req,Response.json({total:36}))
  }))
  const client = yield* C.makeWith(api,{baseUrl:'http://localhost:3000/',httpClient})
  const [result,response] = yield* client.inventory.read({...input,responseMode:'decoded-and-response'})
  return [result,response.status]
}))
const brand = C.UpgradedTypeId
const isUpgraded = [{[brand]:null},{socket:{}},null,[]].map(C.isUpgraded)
const upgrade = H.Upgrade({protocol:'echo/1',headers:{'x-id':S.String}})
const chat = A.make('Chat').add(G.make('chat').add(D.get('echo','/upgrade/:id',{
  params:{id:S.Int},success:[upgrade,H.NoContent],error:H.Empty(404)
})))
// Node owns the transport handoff. Effect builds the offer and decodes each
// status, including the typed headers and the live socket on 101.
async function peer(baseUrl) {
  let connection
  const httpClient = HttpClient.make((req,url) => E.promise(() => new Promise((resolve,reject) => {
    const call = request(url,{headers:req.headers,method:req.method,agent:false})
    call.on('error',reject)
    call.on('response',response => {
      response.resume()
      resolve(HttpClientResponse.fromWeb(req,new Response(null,{status:response.statusCode,headers:response.headers})))
    })
    call.on('upgrade',(response,channel,head) => {
      connection = channel
      const chunks = channel[Symbol.asyncIterator]()
      const socket = Socket.make({
        reader:E.succeed({pull:E.promise(async () => {
          if (head.length) { const first = head; head = Buffer.alloc(0); return [first] }
          const next = await chunks.next()
          assert.equal(next.done,false)
          return [next.value]
        })}),
        writer:E.succeed({write:data => E.sync(() => { channel.write(data) })})
      })
      const raw = HttpClientResponse.fromWeb(req,new Response(null,{headers:response.headers}))
      resolve(Object.create(raw,{status:{value:response.statusCode},upgrade:{value:E.succeed(socket)}}))
    })
    call.end()
  })))
  try {
    await E.runPromise(E.scoped(E.gen(function*() {
      const client = yield* C.makeWith(chat,{baseUrl,httpClient})
      const echo = id => client.chat.echo({params:{id}})
      assert.equal(C.isUpgraded(yield* echo(0)),false)
      assert.equal(yield* E.isFailure(echo(1)),true)
      const result = yield* echo(3)
      assert(C.isUpgraded(result))
      assert.equal(result[brand],brand)
      assert.equal(result.headers['x-id'],'session')
      const reader = yield* result.socket.reader
      const writer = yield* result.socket.writer
      yield* writer.write(Buffer.from('abc'))
      const data = []
      while (data.length < 5) for (const chunk of yield* reader.pull) data.push(...chunk)
      assert.equal(Buffer.from(data).toString(),'goabc')
    })))
  } finally { connection?.destroy() }
}
let failure, checked = false
const server = createServer(async (req,res) => {
  try {
    let origin = ''
    for await (const chunk of req) origin += chunk
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
    await peer(origin)
    checked = true
    res.writeHead(204).end()
  } catch (e) { failure = e; res.writeHead(500).end() }
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
try {
  const paths = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
  const child = spawn(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/http_properties.derp','--filter','http_properties'],
    {timeout:120000,env:{...process.env,DERP_PROPERTIES:'http://127.0.0.1:'+server.address().port+'/peer'}})
  let output = ''
  for (const pipe of [child.stdout,child.stderr]) pipe.on('data',data => { output += data })
  const [code] = await once(child,'close')
  if (failure) throw failure
  assert.equal(code,0,output)
  assert.match(output,/^PASS http_properties$/m)
  assert(checked)
  const lines = output.split(/\r?\n/)
  const doc = JSON.parse(lines.find(s => s.startsWith('{"openapi"')))
  assert.deepEqual(doc.paths['/stock/{id}'].post.parameters,parameters)
  assert.deepEqual(lines.filter(s => s.startsWith('/') || s === 'masked'),[masked,'masked',serverMask(url),'masked',serverMask(url),'masked',rejectedMask])
  assert.deepEqual(JSON.parse(lines.find(s => s.startsWith('{"requests"'))),{
    requests,form:encode({rev:[2,3],key:1}),omitted:encode({rev:[2,3]}),encoding,media,streams,forest,rules,url,status,reply,brand,isUpgraded
  })
  console.log('PASS HTTP property codecs, request projections, redaction, response modes, stream values and upgrade')
} finally { server.close() }
