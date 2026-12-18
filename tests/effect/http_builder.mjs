import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../http-builder.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Effect, Schema } from "effect"
  import { HttpRouter } from "effect/http"
  import { HttpApiEndpoint as E, HttpApiGroup as G, HttpApiMiddleware as M, HttpApiBuilder as B } from "effect/http-api"
  declare const payload: Schema.Codec<number,number,"read","add">
  declare const success: Schema.Codec<number,number,"subtract","offset">
  declare const error: Schema.Codec<number,number,"domain","reason">
  declare const denied: Schema.Codec<number,number,"guard","denial">
  class Authorize extends M.Service<Authorize, { requires: "seed", provides: "offset" }>()("Authorize", { error: denied }) {}
  const score = E.post("score", "/score", { payload, success, error }).middleware(Authorize)
  const raw = E.post("raw", "/raw", { payload: Schema.Int, success: Schema.String })
  const group = G.make("math").add(score, raw)
  type Routes = G.Endpoints<typeof group>
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Check<T extends true> = T
  type Pick = Check<Same<E.WithIdentifier<Routes,"score">,typeof score>>
  type Other = Check<Same<E.ExcludeIdentifier<Routes,"score">,typeof raw>>
  type Names = Check<Same<E.Identifier<Routes>,"score"|"raw">>
  type Output = Check<Same<E.SuccessWithIdentifier<Routes,"raw">,string>>
  type ProviderInput = Check<Same<E.MiddlewareServices<typeof score>,"seed">>
  type Server = Check<Same<E.ServerServicesWithIdentifier<Routes,"score">,"read"|"offset"|"reason"|"denial">>
  type Input = E.ServerServices<typeof score> | "multiplier" | HttpRouter.Provided
  type Required = Check<Same<E.ExcludeProvided<typeof score,Input>,"read"|"multiplier"|"reason"|"denial">>
  type Direct = Check<Same<E.ExcludeProvidedWithIdentifier<Routes,"raw",Input>,"read"|"multiplier"|"offset"|"reason"|"denial">>
  type Ordinary = Check<Same<E.ClientServices<typeof score>,"add"|"subtract"|"domain">>
  type Clients = Check<Same<G.ClientServices<typeof group>,"add"|"subtract"|"domain">>
  type Encoded = Check<Same<E.ErrorServicesEncode<typeof score>,"reason"|"denial">>
  type Decoded = Check<Same<E.ErrorServicesDecode<typeof score>,"domain"|"guard">>
  type GroupEncoder = Check<Same<G.ErrorServicesEncode<typeof group>,"reason"|"denial">>
  type GroupDecoder = Check<Same<G.ErrorServicesDecode<typeof group>,"domain"|"guard">>
  type Guards = Check<Same<M.ErrorServicesEncode<Authorize>,"denial">>
  type GuardClient = Check<Same<M.ErrorServicesDecode<Authorize>,"guard">>
  class SupplySeed extends M.Service<SupplySeed, { requires: "origin", provides: "seed" }>()("SupplySeed", { requiredForClient: true }) {}
  const projected = group.middleware(SupplySeed)
  type Projected = Check<Same<G.MiddlewareServices<typeof projected>,"origin">>
  type Published = Check<Same<G.MiddlewareProvides<typeof projected>,"seed"|"offset">>
  type ClientKey = Check<Same<G.MiddlewareClient<typeof projected>,M.ForClient<SupplySeed>>>
  declare const ping: Schema.Codec<number,number,never,"ping">
  const health = G.make("health", { topLevel:true }).add(E.post("ping","/ping",{payload:ping}))
  type AllClients = Check<Same<G.ClientServices<typeof projected | typeof health>,"add"|"subtract"|"domain"|"ping">>
  type AllErrors = Check<Same<G.ErrorServicesDecode<typeof projected | typeof health>,"guard"|"domain">>
  declare const plan: B.Handlers.FromGroup<typeof group>
  const handler: E.HandlerWithIdentifier<Routes,"score",never,never> = ({ payload }) => Effect.succeed(payload)
  const first = plan.handle("score",handler)
  type Done = Check<Same<typeof first["~HandledIdentifiers"],"score">>
  type Left = Check<Same<Exclude<keyof typeof first["~EndpointsByIdentifier"],typeof first["~HandledIdentifiers"]>,"raw">>
  // @ts-expect-error a second implementation cannot replace a bound handler
  first.handle("score",handler)
  const complete = first.handleRaw("raw", () => Effect.succeed("ok"))
  type Ready = Check<Same<B.Handlers.ValidateReturn<typeof complete>,typeof complete>>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Context, Effect: E, Schema: S, SchemaTransformation: T, Layer } = await import(req.resolve('effect'))
const { HttpRouter, FetchHttpClient, HttpServer, HttpClientRequest, HttpServerRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint: Endpoint, HttpApiMiddleware: M,
  HttpApiSchema: H, HttpApiBuilder: B, HttpApiClient, HttpApiTest, HttpApiClientError } = await import(req.resolve('effect/http-api'))

const settings = { seed: 6, read: 5, multiplier: 3, reason: 20, denial: 50, add: 2, subtract: 1, domain: 4, guard: 7 }
const keys = Object.fromEntries([...Object.keys(settings),'offset'].map(name => [name, Context.Service(name)]))
const field = (send, receive) => S.Int.pipe(S.decodeTo(S.Int.check(S.isGreaterThanOrEqualTo(0)),
  T.transformEffect({
    encode: n => E.map(keys[send], value => n + value),
    decode: n => E.map(keys[receive], value => n - value)
  })))
const payload = S.Struct({ x: field('add','read') })
const success = S.Struct({ n: field('offset','subtract') })
const error = S.Struct({ code: field('reason','domain') }).pipe(H.status(422))
const denied = S.Struct({ denied: field('denial','guard') }).pipe(H.status(403))
const Authorize = M.Service()('Authorize', { error: denied })
const guarded = name => Endpoint.post(name, '/' + name, { payload, success, error }).middleware(Authorize)
const raw = Endpoint.post('raw','/raw',{ payload: S.Struct({ x: S.Int }), success: S.Struct({ n: S.Int }) })
const api = HttpApi.make('Test').add(HttpApiGroup.make('math').add(guarded('score'),raw,guarded('blocked')))
const events = []
const services = Layer.mergeAll(
  ...Object.entries(settings).map(([name,value]) => Layer.succeed(keys[name], value)),
  Layer.succeed(Authorize, (next, { endpoint }) => E.gen(function* () {
    events.push('open')
    if (endpoint.identifier === 'blocked') return yield* E.fail({ denied: 40 })
    return yield* E.provideService(next, keys.offset, (yield* keys.seed) + 1)
  }).pipe(E.ensuring(E.sync(() => events.push('close')))))
)
const compute = B.handler(api,'math','score', ({ payload: { x } }) =>
  x === 0 ? E.fail({ code: 17 }) : E.map(keys.multiplier, n => ({ n: x * n })))
const group = B.group(api, 'math', handlers => handlers.handle('score',compute).handle('blocked',compute)
  .handleRaw('raw', ({ request }) => E.gen(function* () {
    return { n: (yield* keys.seed) + (yield* request.text).length }
  })))
const app = HttpRouter.toWebHandler(B.layer(api).pipe(
  Layer.provide([group.pipe(Layer.provide(services)),services,HttpServer.layerServices])),{ disableLogger: true })
let expected
try {
  expected = await E.runPromise(E.scoped(E.gen(function* () {
    const { math } = yield* HttpApiClient.make(api,{ baseUrl: 'http://localhost' })
    const trace = ['builder']
    trace.push((yield* math.score({ payload: { x: 8 } })).n)
    trace.push((yield* E.flip(math.score({ payload: { x: 3 } }))).code)
    trace.push((yield* E.flip(math.blocked({ payload: { x: 8 } }))).denied)
    trace.push((yield* math.score({ payload: { x: 0 }, responseMode: 'response-only' })).status)
    trace.push((yield* math.score({ payload: { x: 9 } })).n)
    trace.push((yield* math.raw({ payload: { x: 9 } })).n)
    return trace.join('/')
  }).pipe(E.provide([services, FetchHttpClient.layer]),
    E.provideService(FetchHttpClient.Fetch, (url,init) => app.handler(new Request(url,init))))))
} finally { await app.dispose() }
assert.deepEqual(events, Array(5).fill(['open','close']).flat())
assert.equal(expected,'builder/21/33/83/400/24/13')
const seedLayer = M.Service()('SupplySeed',{ requiredForClient:true })
const origin = Context.Service('origin')
const ping = Context.Service('ping')
const math = HttpApiGroup.make('math').add(...['score','blocked'].map(name =>
  Endpoint.post(name,'/'+name,{payload,success,error}))).middleware(Authorize).middleware(Authorize).add(raw)
const pingInput = S.Int.pipe(S.decodeTo(S.Int,T.transformEffect({
  encode: n => E.map(ping, extra => n + extra), decode: E.succeed
})))
const health = HttpApiGroup.make('health',{ topLevel:true }).add(Endpoint.post('ping','/ping',{
  payload:S.Struct({x:pingInput}),success:S.Struct({n:S.Int})
}))
const combined = HttpApi.make('Combined').add(math).middleware(seedLayer).add(health).prefix('/v1')
const stack = []
HttpApi.reflect(combined,{ onGroup() {}, onEndpoint: ({endpoint,middleware}) =>
  stack.push([endpoint.path,...Array.from(middleware,layer => layer.key)]) })
assert.deepEqual(stack,[['/v1/score','Authorize','SupplySeed'],['/v1/blocked','Authorize','SupplySeed'],
  ['/v1/raw','SupplySeed'],['/v1/ping']])
const environment = Layer.mergeAll(
  ...Object.entries(settings).filter(([name]) => name !== 'seed').map(([name,value]) => Layer.succeed(keys[name], value)),
  Layer.succeed(origin,5), Layer.succeed(ping,10),
  Layer.succeed(seedLayer,next => E.gen(function* () {
    assert.equal((yield* HttpServerRequest.HttpServerRequest).headers.authorization,'Bearer scoped')
    return yield* E.provideService(next,keys.seed,(yield* origin)+1)
  })),
  Layer.succeed(Authorize,(next,{endpoint}) => endpoint.identifier === 'blocked'
    ? E.fail({denied:40}) : E.flatMap(keys.seed,n => E.provideService(next,keys.offset,n+1)))
)
const clientLayer = M.layerClient(seedLayer,({request,next}) => next(HttpClientRequest.bearerToken(request,'scoped')))
const planned = B.group(combined,'math',routes => routes.handle('score',compute).handle('blocked',compute)
  .handleRaw('raw',({request}) => E.gen(function* () {
    return { n:(yield* keys.seed)+(yield* request.text).length }
  })))
const probes = B.group(combined,'health',routes => routes.handle('ping',({request,payload}) => {
  assert.equal(request.headers.authorization,undefined)
  return E.map(origin,n => ({n:n+payload.x}))
}))
const plans = await E.runPromise(E.scoped(E.gen(function* () {
  const view = yield* HttpApiTest.groups(combined,['math','health'])
  const input = x => ({ payload:{x} })
  const trace = ['plans',(yield* view.math.score(input(8))).n,(yield* E.flip(view.math.score(input(3)))).code,
    (yield* view.math.raw(input(9))).n,(yield* view.ping(input(1))).n]
  const refused = HttpApiClientError.wrap(view.math.blocked(input(8)))
  trace.push((yield* E.flip(E.provideService(refused,keys.guard,11))).denied)
  const bad = yield* E.flip(E.provideService(refused,keys.guard,100))
  assert.equal(bad.kind,'StatusCodeError')
  assert.equal(bad.status,403)
  trace.push(0,(yield* E.flip(refused)).denied)
  return trace.join('/')
}).pipe(E.provide([planned.pipe(Layer.provide(environment)),probes.pipe(Layer.provide(environment)),
  environment,clientLayer,HttpServer.layerServices]))))
assert.equal(plans,'plans/21/33/13/16/79/0/83')
const derp = process.env.DERP || 'bin/derp'
const libs = ['http_api','http_server','http_client','tls','compress','websocket'].flatMap(lib => ['-I','libs/' + lib])
const duplicate = spawnSync(derp,['check',...libs,'tests/fixtures/http_api/duplicate_handler.derp'],{ encoding: 'utf8' })
assert.equal(duplicate.status,1)
assert.match(duplicate.stdout + duplicate.stderr,/HTTP contract already has a handler/)
const missing = spawnSync(derp,['check',...libs,'libs/http_api/tests/invalid/missing_client_service.derp'],{ encoding:'utf8' })
assert.equal(missing.status,1,missing.stdout+missing.stderr)
assert.match(missing.stdout + missing.stderr,/Missing or incompatible HTTP codec service/)
assert.match(missing.stdout + missing.stderr,/failed \(1 error\(s\)\)/)
const unprojected = spawnSync(derp,['check',...libs,'libs/http_api/tests/invalid/unprojected_decoder.derp'],{ encoding:'utf8' })
assert.equal(unprojected.status,1,unprojected.stdout+unprojected.stderr)
assert.match(unprojected.stdout + unprojected.stderr,/HTTP middleware decoders require a client CodecServices projection/)
assert.match(unprojected.stdout + unprojected.stderr,/failed \(1 error\(s\)\)/)
const log = execFileSync(derp,['miri','--test',...libs,'libs/http_api/tests/builder.derp','--filter','http_builder_'],
  { encoding:'utf8' }).split('\n')
assert.ok(log.includes('PASS http_builder_slots'))
assert.equal(log.find(line => line.startsWith('builder/')),expected)
console.log('PASS HTTP handler selection, codec service sets, provider scope and release',expected)
assert.ok(log.includes('PASS http_builder_plans'))
assert.equal(log.find(line => line.startsWith('plans/')),plans)
console.log('PASS HTTP group and API provider composition, scoped client error services',plans)
