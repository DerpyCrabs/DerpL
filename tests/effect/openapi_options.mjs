import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules','../package.json'))
const { Effect,Schema:S,SchemaTransformation:T,Redacted } = await import(req.resolve('effect'))
const { HttpEffect,HttpServerResponse:R,UrlParams } = await import(req.resolve('effect/http'))
const { HttpApi:A,HttpApiGroup:G,HttpApiEndpoint:D,HttpApiClient:C,HttpApiSchema:H,OpenApi,
  HttpApiSecurity:Security,HttpApiBuilder:B } = await import(req.resolve('effect/http-api'))

const leaf = () => S.Struct({ok:S.Boolean}).annotate({meta:{id:2},'x-hide':false,toCode:true})
const left = leaf()
const record = S.Struct({a:left,b:leaf(),c:left}).annotate({identifier:'Record'})
const api = A.make('records').add(G.make('g').add(D.post('store','/records',{
  payload:record,success:record,error:H.Empty(404)
})))
const calls = []
const options = {
  includeAnnotationKey: key => key === 'meta' || key === 'toCode',
  referencePolicy: ({ast,identifier,occurrences}) => {
    if (ast.annotations?.meta) {
      calls.push(occurrences)
      return 'Leaf'
    }
    return identifier
  }
}
const spec = OpenApi.fromApi(api,options)
options.includeAnnotationKey = undefined
assert.deepEqual(OpenApi.fromApi(api,options),spec)
assert.deepEqual(calls,[2,1])

const flags = S.Tuple([S.Boolean,S.Boolean]).pipe(S.decodeTo(S.Int,T.transform({
  decode: ([a,b]) => 2 * Number(a) + Number(b),
  encode: n => [n >= 2,n % 2 === 1]
})))
const item = S.Struct({enabled:S.Boolean})
const get = (name,query) => D.get(name,'/'+name,{query,success:H.NoContent,error:H.Empty(404)})
const find = get('find',{flags})
const list = get('list',{items:S.Tuple([item,item])})
const searches = A.make('search').add(G.make('g').add(find,list))
const parameters = OpenApi.fromApi(searches)
const propertyCalls = []
const selected = OpenApi.fromApi(searches,{
  referencePolicy: ({ast,occurrences}) => {
    if (ast._tag === 'Objects') {
      propertyCalls.push(occurrences)
      return 'Field'
    }
  }
})
assert.deepEqual(propertyCalls,[1,1,2])
assert.deepEqual(Object.keys(selected.components.schemas),['Field_2'])
const links = C.urlBuilder(searches).g
const mapped = links.find({query:{flags:2}})
const raw = links.list({query:{items:[{enabled:true},{enabled:false}]}})
const decode = (endpoint,url) => S.decodeUnknownSync(endpoint.query)(
  UrlParams.toRecord(UrlParams.fromInput(new URLSearchParams(url.split('?')[1]))))
assert.equal(decode(find,mapped).flags,2)
assert.throws(() => decode(find,'/find?flags=true&flags=bad'))
assert.throws(() => decode(list,raw))

const sid = Security.apiKey({key:'sid',in:'cookie'})
const defaults = {secure:true,httpOnly:true}
const handler = HttpEffect.toWebHandler(Effect.gen(function* () {
  const at = {domain:'.Example.COM',path:'/'}
  yield* B.securitySetCookie(sid,'old',at)
  yield* B.securitySetCookie(sid,'no path',{domain:'example.com'})
  yield* B.securitySetCookie(sid,'plain')
  yield* B.securitySetCookie(sid,'other',{domain:'other.com',path:'/'})
  yield* B.securitySetCookie(sid,Redacted.make('new+!'),{domain:'example.com',path:'/',partitioned:true,secure:false})
  return R.empty().pipe(
    R.setCookieUnsafe('sid','handler',{...defaults,...at}),
    R.setCookieUnsafe('SID','sensitive',defaults),
    R.setCookieUnsafe('sid','different',{...defaults,path:'/private'}))
}))
const cookies = (await handler(new Request('http://localhost/cookies/1'))).headers.getSetCookie()
assert.equal(cookies.length,6)
const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...libs,
  'libs/http_api/tests/openapi_options.derp','--filter','openapi_options_'],
  {encoding:'utf8',cwd:fileURLToPath(new URL('../..',import.meta.url))}).split('\n')
for (const name of ['owners','parameters','cookies']) assert(lines.includes('PASS openapi_options_'+name),lines.join('\n'))
const docs = lines.filter(x=>x.startsWith('{"openapi"')).map(x=>JSON.parse(x))
assert.deepEqual(docs.find(d=>d.paths['/records']),spec)
const searchesFound = docs.filter(d=>d.paths['/find'])
assert.equal(searchesFound.length,2)
for (const [i,expected] of [parameters,selected].entries()) {
  const query = searchesFound[i]
  for (const path of ['/find','/list']) assert.deepEqual(query.paths[path].get.parameters,expected.paths[path].get.parameters)
  assert.deepEqual(query.components.schemas,expected.components.schemas)
}
assert.deepEqual(lines.filter(x=>x.startsWith('/')),[mapped,raw])
assert.deepEqual(lines.filter(x=>/^sid=/i.test(x)),cookies)
console.log('PASS OpenAPI typed owners, annotation selection, mapped query parameters and pre-response cookies')
