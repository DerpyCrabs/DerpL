import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Layer } = await import(req.resolve('effect'))
const { HttpRouter, HttpServer, HttpServerResponse, FindMyWay } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiBuilder, HttpApiClient, OpenApi } = await import(req.resolve('effect/http-api'))
const n = Schema.NumberFromString
const read = HttpApiEndpoint.get('read','/item-:id(^\\d{2}$)-:rev(\\d+).json',{
  params:{version:n,tenant:n,id:n,rev:n},success:Schema.Struct({n:Schema.Number})
}).prefix('/files/')
const group = HttpApiGroup.make('g').add(read).prefix('/team-:tenant((?:7|9))/')
const api = HttpApi.make('routes').add(group).prefix('/v:version([0-9]{1,2})/')
assert.throws(() => api.prefix('/:unknown(\\d+)'), /missing path parameter/)
const link = HttpApiClient.urlBuilder(api).g.read({params:{version:2,tenant:7,id:42,rev:3}})
const expected = [api.groups.g.endpoints.read.path,link]
const handlers = HttpApiBuilder.group(api,'g',h => h.handle('read',({params:p}) => Effect.succeed({n:p.version+p.tenant+p.id+p.rev})))
const app = HttpRouter.toWebHandler(HttpApiBuilder.layer(api).pipe(Layer.provide([handlers,HttpServer.layerServices])),{disableLogger:true})
try {
  for (const path of [link,'/V2//team-7/files/item-%34%32-3.json/','/v2/team-7/files/item-4-3.json',
    '/v2/team-6/files/item-42-3.json','/v2/team-7/files/item-42-3.json/more']) {
    const result = await app.handler(new Request('http://localhost'+path))
    assert([200,404].includes(result.status))
    expected.push(result.status === 200 ? JSON.stringify(await result.json()) : 'missing')
  }
} finally { await app.dispose() }
const wildcard = HttpApiEndpoint.get('all','*').prefix('/api//')
expected.push(wildcard.path)
const router = FindMyWay.make()
for (const [path,id] of [[wildcard.path,1],['/api/:id',2],['/api/:id(\\d+)',3],['/api/12',4],['/asset/pre-:name.:ext',5]]) router.on('GET',path,id)
for (const path of ['/api/12','/api/34','/api/hi%2Fthere','/api/a/b%252Fc']) {
  const {handler,params} = router.find('GET',path)
  expected.push(handler+'|'+(params.id ?? params['*'] ?? ''))
}
// HttpRouter additionally registers the bare wildcard prefix.
const fallback = HttpRouter.toWebHandler(HttpRouter.add('GET',wildcard.path,Effect.succeed(HttpServerResponse.text('1|'))),{disableLogger:true})
try { expected.push(await (await fallback.handler(new Request('http://localhost/api'))).text()) }
finally { await fallback.dispose() }
const literal = HttpApiEndpoint.get('test','/pre:fixed/:id@x',{params:{id:n}})
const links = HttpApiClient.urlBuilder(HttpApi.make('literal').add(HttpApiGroup.make('g').add(literal)))
expected.push(links.g.test({params:{id:3}}))
const {name,ext} = router.find('GET','/asset/pre-A%2FB.png').params
expected.push(name,ext)
const dotted = router.find('GET','/asset/pre-archive.tar.gz').params
expected.push(dotted.name,dotted.ext)
router.on('GET','*',6)
for (const path of ['/unmatched/path','/']) expected.push(router.find('GET',path).params['*'])
const escaped = FindMyWay.make()
escaped.on('GET','/a::b/:id(\\d+)',1)
assert.equal(escaped.find('GET','/a%3Ab/41'),undefined)
assert.equal(escaped.find('GET','/a:b/41').params.id,'41')
const constraints = []
for (const [pattern, good, bad] of [
  ['(?=ab)[a-z]+', 'abc', 'aac'], ['[a-z]+(?<!xx)', 'aa', 'axx'],
  ['([a-z])\\2', 'aa', 'ab'], ['(?<p>[a-z])\\k<p>', 'bb', 'bc'],
  ['.{2}', '%F0%9F%94%A5', '%C3%A9'], ['(?!no$).+', 'now', 'no'],
  ['(?:a){35}', 'a'.repeat(35), 'a'], ['('.repeat(16) + 'hi' + ')'.repeat(16), 'hi', 'no']
]) {
  const match = FindMyWay.make()
  match.on('GET', '/p/:id(' + pattern + ')', 7)
  const capture = match.find('GET', '/p/' + good)?.params.id
  assert.equal(capture, decodeURIComponent(good))
  assert.equal(match.find('GET', '/p/' + bad), undefined)
  constraints.push(capture, 'unmatched')
}
const stdout = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',
  ...['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib=>['-I','libs/'+lib]),
  'libs/http_api/tests/path_patterns.derp','--filter','http_path_'
],{cwd:fileURLToPath(new URL('../..',import.meta.url)),encoding:'utf8',maxBuffer:32*1024*1024})
assert.match(stdout,/^PASS http_path_patterns$/m)
assert.match(stdout,/^PASS http_path_variants$/m)
const rows = stdout.trim().split(/\r?\n/)
const end = rows.indexOf('PASS http_path_assertions')
assert.ok(end >= constraints.length)
assert.deepEqual(rows.slice(end - constraints.length, end), constraints)
const spec = JSON.parse(rows.find(row=>row.startsWith('{"openapi"')))
assert.deepEqual(Object.keys(spec.paths),Object.keys(OpenApi.fromApi(api).paths))
assert.deepEqual(rows.filter(row=>/^(\/|[1-5]\||missing$|\{"n":|A\/B$|png$|archive\.tar$|gz$)/.test(row)),expected)
console.log('PASS prefixed regex and embedded paths, URLs, OpenAPI, HTTP dispatch and wildcard precedence')
