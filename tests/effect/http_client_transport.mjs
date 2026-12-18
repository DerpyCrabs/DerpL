import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../http-client-transport.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Effect, Schema } from "effect"
  import { HttpClient, HttpClientError } from "effect/http"
  import { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiClient } from "effect/http-api"
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Offline = { code: number }
  type Native = HttpClientError.HttpClientError
  declare const httpClient: HttpClient.HttpClient.With<Offline | Native, "seed">
  declare const success: Schema.Codec<number,number,"reply",never>
  const api = HttpApi.make("Catalog").add(HttpApiGroup.make("items").add(
    HttpApiEndpoint.get("read","/read",{success})))
  const built = HttpApiClient.makeWith(api,{httpClient})
  type Build = Check<Same<Effect.Services<typeof built>,never>>
  declare const client: Effect.Success<typeof built>
  const decoded = client.items.read({})
  const raw = client.items.read({responseMode:"response-only"})
  type Needs = Check<Same<Effect.Services<typeof decoded>,"seed"|"reply">>
  type RawNeeds = Check<Same<Effect.Services<typeof raw>,"seed">>
  type RawErrors = Check<Same<Effect.Error<typeof raw>,Offline|Native>>
  type Errors = Check<Same<Effect.Error<typeof decoded>,Offline|Native|Schema.SchemaError>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])

const { Context, Effect:E, Schema:S, Stream } = await import(req.resolve('effect'))
const { HttpClient, HttpClientError, HttpClientRequest:R, HttpClientResponse:P } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint:D, HttpApiSchema:H, HttpApiMiddleware:M, HttpApiClient } =
  await import(req.resolve('effect/http-api'))
const seed = Context.Service('Seed')
const guard = M.Service()('Guard',{requiredForClient:true})
const params = {id:S.Int}
const success = S.Struct({n:S.Int})
const body = H.StreamNdjson({schema:S.Int})
const api = HttpApi.make('Catalog').add(
  HttpApiGroup.make('items').add(D.get('read','/read/:id',{params,success,error:H.Empty(404)}).middleware(guard)),
  HttpApiGroup.make('root',{topLevel:true}).add(
    D.post('add','/add/:id',{params,success,payload:body}),D.get('feed','/feed/:id',{params,success:body})))
let releases = 0, sends = 0, maps = 0
const layer = M.layerClient(guard,E.acquireRelease(
  E.succeed(({request,next}) => request.url.endsWith('/0') ? E.fail('denied') : next(R.bearerToken(request,'scoped'))),
  () => E.sync(() => { releases++ })))
const service = HttpClient.make(request => {
  assert.equal(request.headers.authorization,'Bearer scoped')
  return E.succeed(P.fromWeb(request,Response.json({n:1})))
})
const httpClient = HttpClient.makeWith(pending => E.gen(function* () {
  const request = yield* pending
  const offset = yield* seed
  sends++
  let n = offset
  if (request.method === 'POST') {
    assert.equal(request.url,'http://example.test/v1/add/4')
    const bytes = yield* Stream.runCollect(request.body.stream)
    assert.equal(Buffer.concat(Array.from(bytes)).toString(),'3\n4\n')
    n += 7
  } else if (request.url.endsWith('/feed/4')) {
    return P.fromWeb(request,new Response('5\n6\n',{headers:{'content-type':'application/x-ndjson'}}))
  } else {
    assert.equal(request.headers.authorization,'Bearer scoped')
    if (request.url.endsWith('/1')) return yield* E.fail(new HttpClientError.HttpClientError({
      reason:new HttpClientError.TransportError({request,cause:'timeout'})
    }))
    if (request.url.endsWith('/2')) return yield* E.fail({code:offset+2})
    if (request.url.endsWith('/3')) return P.fromWeb(request,new Response(null,{status:404}))
    assert.equal(request.url,'http://example.test/v1/read/4')
    n += 4
  }
  return P.fromWeb(request,Response.json({n},{headers:{'x-source':'custom'}}))
}),E.succeed)
const input = id => ({params:{id}})
const config = {baseUrl:'http://example.test/v1/',transformResponse:effect => { maps++; return effect }}
const trace = await E.runPromise(E.scoped(E.gen(function* () {
  const original = yield* HttpApiClient.make(api,config)
  const first = yield* original.items.read(input(4))
  const client = yield* HttpApiClient.makeWith(api,{...config,httpClient})
  const [value,response] = yield* client.items.read({...input(4),responseMode:'decoded-and-response'})
  assert.equal(response.headers['x-source'],'custom')
  const raw = yield* client.items.read({...input(3),responseMode:'response-only'})
  assert.equal(yield* E.isFailure(client.items.read(input(3))),true)
  const failure = yield* E.flip(client.items.read(input((yield* seed)-6)))
  const native = yield* E.flip(client.items.read({...input(1),responseMode:'response-only'}))
  const denied = yield* E.flip(client.items.read(input(0)))
  const sum = yield* client.add({...input(4),payload:Stream.make(3,4)})
  const rows = yield* Stream.runCollect(yield* client.feed(input(4)))
  return ['transport',first.n,value.n,raw.status,'remote',failure.code,native.reason._tag,denied,sum.n,...rows]
}).pipe(E.provide(layer),E.provideService(HttpClient.HttpClient,service),E.provideService(seed,8))))
const expected = [...trace,sends,maps,releases].join('/')
const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const derp = process.env.DERP || 'bin/derp'
const invalid = spawnSync(derp,['check',...libs,'libs/http_api/tests/invalid/client_transport.derp'],{encoding:'utf8'})
const errors = invalid.stdout + invalid.stderr
assert.equal(invalid.status,1,errors)
assert.match(errors,/Missing or incompatible HTTP transport service/)
assert.match(errors,/Missing or ambiguous HTTP transport error in the client/)
assert.match(errors,/failed \(2 error\(s\)\)/)
const output = execFileSync(derp,['miri','--test',...libs,'libs/http_api/tests/client_transport.derp'],{encoding:'utf8'})
assert.match(output,/^PASS http_client_transport$/m)
assert.equal(output.split('\n')[0],expected)
console.log('PASS http_client_transport',expected)
