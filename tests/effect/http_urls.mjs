import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect, Schema: S } = await import(req.resolve('effect'))
const { HttpApi, HttpApiGroup, HttpApiClient, HttpApiEndpoint } = await import(req.resolve('effect/http-api'))
const { FetchHttpClient } = await import(req.resolve('effect/http'))
const book = HttpApiEndpoint.get('book','/books/:id',{
  params:{id:S.String},query:{q:S.optionalKey(S.String),tag:S.Array(S.Int)}
})
const params = {id:S.optionalKey(S.Int)}
const optional = HttpApiEndpoint.get('optional','/:id?',{params})
const literal = HttpApiEndpoint.get('literal','/x/../café/:id?',{params})
const api = HttpApi.make('Links').add(HttpApiGroup.make('links').add(book,optional,literal))
const urls = baseUrl => HttpApiClient.urlBuilder(api,{baseUrl}).links
const input = {params:{id:"A /!?%#~*'()雪"},query:{q:"one two+~*!'()&=雪",tag:[2,3]}}
const expected = [undefined,'HTTPS://ExAmPle.TEST:443/a b/../café//','http://%45xample.test:080/a/%2e/%2E./b',
  'https://[2001:0db8:0:0::1]:8443/root/','https://example.test/a?flag&&tag=1&x=a%20b+~',
  'https://example.test/path?x=%ff&x=2#frag ment','https://example.test/#view/'].map(base => urls(base).book(input))
expected.push(urls().book({...input,params:{id:''}}))
for (const base of [undefined,'https://example.test/root','https://example.test/root/','https://example.test/p?x=a%20b~#f']) {
  expected.push(urls(base).optional({params:{}}))
}
for (const base of [undefined,'https://EXAMPLE.test:443/root']) expected.push(urls(base).literal({params:{id:5}}))
expected.push(urls().book(input))
for (const id of ['.','..']) assert.throws(() => urls().book({...input,params:{id}}),/Invalid path parameter/)
const invalid = ['/api','//example.test','relative','http://bad host','https://example.test:70000']
for (const base of invalid) assert.throws(() => urls(base).book(input),TypeError)

const received = []
const server = createServer((request,response) => {
  received.push(request.url)
  response.writeHead(204).end()
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
try {
  const origin = 'HTTP://127.0.0.1:'+server.address().port
  const bases = ['/a/../v 1/','/x//','/api?tag=1&flag&query=old%20value','/api?tag=1#fragment','/api#view/']
  await Effect.runPromise(Effect.gen(function*() {
    for (const baseUrl of invalid) {
      const client = yield* HttpApiClient.make(api,{baseUrl})
      const failure = yield* Effect.flip(client.links.book(input))
      assert.equal(failure.reason._tag,'InvalidUrlError')
    }
    for (const suffix of bases) {
      const baseUrl = origin+suffix
      const client = yield* HttpApiClient.make(api,{baseUrl})
      expected.push(urls(baseUrl).book(input))
      yield* client.links.book(input)
    }
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  const reference = received.splice(0)
  assert.equal(reference.length,bases.length)
  const paths = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
  const child = spawn(process.env.DERP || 'bin/derp',['miri','--test',...paths,'libs/http_api/tests/client_urls.derp','--filter','http_client_urls'],
    {cwd:fileURLToPath(new URL('../..',import.meta.url)),timeout:120000,env:{...process.env,DERP_URL_ORIGIN:origin}})
  let output = ''
  for (const pipe of [child.stdout,child.stderr]) pipe.on('data',data => { output += data })
  const [code] = await once(child,'close')
  assert.equal(code,0,output)
  assert.match(output,/^PASS http_client_urls$/m)
  const lines = output.split(/\r?\n/)
  assert.deepEqual(JSON.parse(lines.find(line => line.startsWith('["'))),expected)
  assert.deepEqual(received,reference)
  const masked = urls().book({...input,params:{id:'REDACTED'}})
  assert.deepEqual(lines.filter(line => line.startsWith('/')),[masked,masked,'/REDACTED','/REDACTED','/REDACTED'])
  console.log('PASS HTTP API URLs',expected.length,'links and targets,',reference.length,'loopback requests per client')
} finally { server.close() }
