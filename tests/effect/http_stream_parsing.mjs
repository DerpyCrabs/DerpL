import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiSchema: H, HttpApiBuilder, HttpApiClient } =
  await import(req.resolve('effect/http-api'))
const { FetchHttpClient, HttpServer, HttpRouter } = await import(req.resolve('effect/http'))
const { Schema: S, Effect: E, Duration, Layer, Stream } = await import(req.resolve('effect'))

// Each entry is one read. Keep invalid UTF-8 and split scalars as bytes.
const bytes = (...parts) => Buffer.concat(parts.map(p => typeof p === 'number' ? Buffer.of(p) : Buffer.from(p)))
const nd = [
  [bytes(0xef),bytes(0xbb,0xbf,'"a"\r'),bytes('\n \t\r"',0xf0,0x9f),bytes(0x8c,0x8d,'"\r"b"')],
  [bytes('"a"\n"',0xff,'"\n')], ['"a"\r{'], ['"a"\n{\n"z"\n'], ['"a"\n"1234','5"\r'],
  ['\r\ufeff"a"\n'], ['\ufeff'], ['"a"\n1\n'], ['\ufeff"ab"\n']
]
const failure = 'event: effect/http-api/stream/failure\n'
const sse = [
  [7,bytes(0xef),bytes(0xbb,0xbf,'id: a\r'),bytes('\nevent: city\rdata: "',0xf0,0x9f),bytes(0x8c,0x8d,'"\r'),'\n\r','\nretry: 9'],
  [5,'data: "🌍"\n','\n'], [4,'data: "🌍"\n','\n'], [0,': long comment\ndata: "long text"\n\n'],
  [4,'data: "a"\n\nretry: 8\ndata: x\nabc'], [32,'data: "a"\n\ndata: invalid\n\n'],
  [32,'data: "a"\n\n','data: invalid\n\n'], [32,'id: a\nretry: 1\nid: b\nretry: 7\nid: c\0d\ndata: "b"\n\nid:\ndata: "c"\n\n'],
  [32,'data: "a"\n\n'+failure+'data: [{"_tag":"Fail","error":42}]\n\ndata: "z"\n\n'],
  [32,bytes('data: "',0xff,'"\n\ndata: "x"\n')], [6,'data: "x"\nda','t'], [4,'data: "x"\n','data: \n\n'],
  [32,failure+'data: {}\n\n'], [3,bytes('data: "a"\n\nabc',0xf0)]
]
const lines = H.StreamNdjson({schema:S.String,maxElementBytes:6})
const events = H.StreamSse({events:S.Struct({event:S.String,id:S.optional(S.String),data:S.fromJsonString(S.String)}),error:S.Int})
const params = {id:S.Int}
const api = HttpApi.make('Test').add(HttpApiGroup.make('api').add(
  Endpoint.get('n','/n/:id',{params,success:lines}),Endpoint.get('s','/s/:id',{params,success:events})))
const fetchFrames = async url => {
  const [,kind,id] = new URL(url).pathname.split('/')
  const chunks = kind === 'n' ? nd[id-1] : sse[id-1].slice(1)
  return new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(Buffer.from(chunk))
    controller.close()
  }}), {headers:{'Content-Type':kind === 'n' ? lines.contentType : events.contentType}})
}
const expected = await E.runPromise(E.scoped(E.gen(function*() {
  const client = yield* HttpApiClient.make(api,{baseUrl:'http://localhost'})
  const result = []
  for (const [kind,rows] of [['n',nd],['s',sse]]) {
    for (const [index,row] of rows.entries()) {
      let trace = kind === 'n' ? 'nd ' : 'sse '
      const stream = yield* client.api[kind]({params:{id:index+1},sseOptions:{maxEventSize:row[0]}})
      const run = Stream.runForEach(stream,item => E.sync(() => {
        trace += kind === 'n' ? item+'/' : item.event+'/'+(item.id ?? '-')+'/'+item.data+' '
      }))
      const end = yield* E.match(run,{onSuccess:() => 'end',onFailure:error => {
        if (typeof error === 'number') return 'fail '+error
        if (error._tag === 'SchemaError') {
          return kind === 'n' && error.issue._tag === 'InvalidValue' ? error.message : 'schema'
        }
        if (error._tag === 'HttpClientError') {
          assert.equal(error.reason._tag,'DecodeError')
          assert.match(error.reason.description,/maxElementBytes of 6 bytes/)
          return 'limit'
        }
        if (error._tag === 'Retry') return 'retry '+Duration.toMillis(error.duration)+'/'+error.lastEventId
        assert.equal(error.reason._tag,'EventTooLarge')
        return 'limit '+error.reason.maxEventSize
      }})
      result.push(trace+end)
    }
  }
  return result
})).pipe(E.provide(FetchHttpClient.layer),E.provideService(FetchHttpClient.Fetch,fetchFrames)))

const payload = H.StreamNdjson({schema:S.Struct({x:S.Int}),contentType:['application/x-ndjson','application/lines'],
  maxElementBytes:16,maxBytes:32})
const submit = Endpoint.post('submit','/submit/:id',{params,payload:[S.Struct({value:S.Int}),payload],success:S.Struct({n:S.Int})})
const alternatives = Endpoint.getPayloadSchemas(submit)
assert.deepEqual(alternatives.slice(1),[payload,payload])
assert.equal(alternatives.length,3)
assert.equal(alternatives[2].maxElementBytes,16n)
assert.equal(alternatives[2].maxBytes,32n)
const uploads = HttpApi.make('Test').add(HttpApiGroup.make('api').add(submit))
const handlers = HttpApiBuilder.group(uploads,'api',group => group.handle('submit',({payload}) =>
  Stream.isStream(payload) ? Stream.runFold(payload,() => 0,(a,b) => a+b.x).pipe(E.map(n => ({n}))) : E.succeed({n:payload.value})))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(uploads).pipe(
  Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
try {
  for (const [i,body] of ['{"value":8}', '\ufeff{"x":3}\r\n \t\r{"x":4}', '{"x":1,"y":2}\n',
    '{"x":5}\n{"x":false}\n','{"x":7}\n{',bytes('{"x":"',0xff,'"}\n'),' '.repeat(17)+'\n','{"x":1}',
    '{"x":1}\n{"x":2}\n{"x":3}\n{"x":4}\n{"x":5}\n'].entries()) {
    const type = i === 0 ? 'application/json' : i === 7 ? 'application/xml' :
      i === 1 ? 'Application/Lines; charset=UTF-8' : payload.contentType
    const response = await app.handler(new Request('http://localhost/submit/1',{method:'POST',body,headers:{'Content-Type':type}}))
    const text = await response.text()
    expected.push('post '+response.status+(response.ok ? ' '+text : ''))
  }
} finally { await app.dispose() }

const args = process.argv.includes('--miri') ? ['miri','--test','libs/http_api'] : ['test','libs/http_api','--sanitize']
const log = execFileSync(process.env.DERP || 'bin/derp',[...args,'--filter','http_stream_parsing'],{encoding:'utf8'}).split('\n')
assert.ok(log.includes('PASS http_stream_parsing'))
assert.deepEqual(log.filter(x => /^(nd|sse|post) /.test(x)),expected)
console.log('PASS HTTP streaming parser',expected.length,'response and upload traces')
