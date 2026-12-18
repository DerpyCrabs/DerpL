import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv[2] ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../protocol-names.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Cause, Effect, Queue, Redacted, Schema as S, Scope, Stream } from "effect"
  import { HttpClientResponse as Response, HttpRouter } from "effect/http"
  import { HttpApiBuilder as B, HttpApiGroup as G, HttpApiEndpoint as E, HttpApiClient as C, HttpApiSecurity as Security } from "effect/http-api"
  import { Rpc, RpcClient as Client, RpcWorker } from "effect/rpc"
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  declare const payload: S.Codec<number,number,never,"encode">
  declare const success: S.Codec<number,number,"decode",never>
  const read = E.post("read","/read",{payload,success,error:S.String})
  const math = G.make("math").add(read)
  const health = G.make("health",{topLevel:true}).add(E.get("ping","/ping",{success:S.Int}))
  declare const plan: B.Handlers.FromGroup<typeof math>
  declare const work: Effect.Effect<number,never,"worker">
  const done = plan.handle("read",() => work)
  type Build = Effect.Effect<typeof done,91,"startup">
  type Pending = Check<Same<B.Handlers.ValidateReturn<typeof plan>,"Endpoint not handled: read">>
  type Valid = Check<Same<B.Handlers.ValidateReturn<Build>,Build>>
  type Error = Check<Same<B.Handlers.Error<Build>,91>>
  type NoError = Check<Same<B.Handlers.Error<typeof done>,never>>
  type Needs = Check<Same<B.Handlers.Context<Build>,B.Handlers.Context<typeof done>|"startup">>
  type Combined = Check<Same<B.Handlers.Context<Build>,HttpRouter.Request.From<"Requires","worker">|"startup">>
  type Group = C.Client.Group<typeof math,never,never>
  type Keys = Check<Same<Group,C.Client.GroupByEndpoint<typeof math,never,never>>>
  type Method = Check<Same<Group["read"],C.Client.Method<typeof read,never,never>>>
  type Top = Check<Same<keyof C.Client.TopLevelMethods<typeof math|typeof health,never,never>,"ping">>
  type Modes = Check<Same<C.Client.ResponseMode,"decoded-only"|"decoded-and-response"|"response-only">>
  type Pair = Check<Same<C.Client.Response<number,"decoded-and-response">,[number,Response.HttpClientResponse]>>
  type Raw = C.Client.MethodReturn<typeof read,never,"net","response-only",never>
  type Required = Check<Same<Effect.Services<Raw>,"net"|"encode">>
  type NoRemote = Check<Same<Extract<Effect.Error<Raw>,string>,never>>
  type Decoded = C.Client.MethodReturn<typeof read,91,"net","decoded-and-response","source">
  type BothServices = Check<Same<Effect.Services<Decoded>,"net"|"source"|"encode"|"decode">>
  type WithRemote = Check<Same<Extract<Effect.Error<Decoded>,string|number>,string|91>>
  type RawValue = Check<Same<Effect.Success<Raw>,Response.HttpClientResponse>>
  type DecodedValue = Check<Same<Effect.Success<Decoded>,[number,Response.HttpClientResponse]>>
  type Token = Check<Same<Security.HttpApiSecurity.Type<typeof Security.bearer>,Redacted.Redacted>>
  type User = Check<Same<Security.HttpApiSecurity.Type<typeof Security.basic>,Security.Credentials>>
  type Key = Check<Same<Security.HttpApiSecurity.Type<Security.ApiKey>,Redacted.Redacted>>
  const widened: Security.HttpApiSecurity.Proto<unknown> = Security.basic
  const proto: Security.HttpApiSecurity.Proto<Redacted.Redacted> = Security.apiKey({key:"x"})
  // @ts-expect-error a username and password are a distinct credential shape
  const wrong: typeof proto = Security.basic
  interface Swap extends Rpc.Custom { readonly out: Rpc.Custom.Out<this["error"],this["success"]> }
  type Out = Rpc.Custom.Kind<Swap,typeof S.Int,typeof S.String>
  type SwapSuccess = Check<Same<Out["success"],typeof S.String>>
  type SwapError = Check<Same<Out["error"],typeof S.Int>>
  type Fault = Check<Same<Out["defect"],Rpc.DefectSchema>>
  type Default = Check<Out extends Rpc.Custom.OutDefault ? true : false>
  const spec = { payload:S.Int,success:S.Int,error:S.String }
  const run = Rpc.make("Run",spec)
  const items = Rpc.make("Items",{...spec,stream:true})
  type Methods = typeof run|typeof items
  declare const object: Client.RpcClient.From<Methods>
  declare const flat: Client.RpcClient.Flat<Methods>
  const discard = object.Run(1,{discard:true})
  const options: Client.RpcClient.Options<typeof items,true,false> = {asQueue:true,streamBufferSize:1}
  const queued = flat("Items",1,options)
  type Discard = Check<Same<typeof discard,Effect.Effect<void>>>
  type DiscardNetwork = Check<Same<Client.RpcClient.Result<typeof run,91,false,true>,Effect.Effect<void,91>>>
  type QueueFailure = Check<Same<Client.RpcClient.Result<typeof items,91,true,false>,
    Effect.Effect<Queue.Dequeue<number,string|91|Cause.Done>,never,Scope.Scope>>>
  type QueueResult = Check<Same<typeof queued,Client.RpcClient.Result<typeof items,never,true,false>>>
  type Values = Check<Same<typeof queued,Effect.Effect<Queue.Dequeue<number,string|Cause.Done>,never,Scope.Scope>>>
  type Items = Check<Same<Client.RpcClient.Result<typeof items,never,false,false>,Stream.Stream<number,string>>>
  // @ts-expect-error unary methods cannot return a stream queue
  object.Run(1,{asQueue:true})
  // @ts-expect-error streams cannot be discarded
  flat("Items",1,{discard:true})
  type Wire = Check<Same<RpcWorker.InitialMessage.Encoded,{readonly _tag:"InitialMessage",readonly value:unknown}>>
`
const program = ts.createProgram([source], options, host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => [d.file?.getLineAndCharacterOfPosition(d.start).line,
  ts.flattenDiagnosticMessageText(d.messageText, '\n')]), [])

const { Cause, Context, Effect: E, Layer, Queue, Redacted, Schema: S, SchemaTransformation: T, Stream } =
  await import(req.resolve('effect'))
const { HttpServer, HttpServerRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiGroup, HttpApiEndpoint, HttpApiBuilder, HttpApiSchema, HttpApiSecurity, HttpApiTest } =
  await import(req.resolve('effect/http-api'))
const { Rpc, RpcClient, RpcGroup, RpcMiddleware, RpcTest, RpcWorker } = await import(req.resolve('effect/rpc'))
const { Worker } = await import(req.resolve('effect/workers'))

const seed = Context.Service('startup')
const workerOffset = Context.Service('worker')
const encode = Context.Service('encode')
const decode = Context.Service('decode')
const payload = S.Struct({ x: S.Int.pipe(S.decodeTo(S.Int, T.transformEffect({
  encode: n => E.map(encode, shift => n * shift), decode: E.succeed
}))) })
const success = S.Struct({ n: S.Int.pipe(S.decodeTo(S.Int, T.transformEffect({
  encode: E.succeed, decode: n => E.map(decode, bonus => n + bonus)
}))) })
const feed = HttpApiEndpoint.post('feed','/feed',{payload,success:HttpApiSchema.StreamNdjson({schema:success})})
const math = HttpApiGroup.make('math').add(feed,HttpApiEndpoint.post('read','/read',{
  payload, success, error: HttpApiSchema.Empty(404)
}))
const health = HttpApiGroup.make('health',{ topLevel:true }).add(HttpApiEndpoint.post('ping','/ping',{
  payload:S.Struct({x:S.Int}),success:S.Struct({n:S.Int})
}))
const api = HttpApi.make('Test').add(math,health)
const group = HttpApiBuilder.group(api,'math',handlers => E.gen(function* () {
  const offset = yield* seed
  if (offset === 0) return yield* E.fail(91)
  return handlers.handle('read',({payload}) => payload.x === 0 ? E.fail(undefined) : E.map(workerOffset,k => ({n:payload.x+offset+k})))
    .handle('feed',() => E.map(workerOffset,k => Stream.make({n:offset+k},{n:offset+k+1})))
}))
const failed = await E.runPromise(E.scoped(E.flip(Layer.build(group))).pipe(E.provideService(seed,0)))
const ping = HttpApiBuilder.group(api,'health',handlers =>
  handlers.handle('ping',({payload}) => E.succeed({n:payload.x+1})))
const http = await E.runPromise(E.scoped(E.gen(function* () {
  const client = yield* HttpApiTest.groups(api,['math','health'])
  const read = (x,responseMode) => client.math.read({payload:{x},responseMode})
  const raw = yield* read(0,'response-only')
  const one = yield* E.provideService(read(4),decode,3)
  const [two,response] = yield* E.provideService(read(5,'decoded-and-response'),decode,3)
  assert.equal(yield* E.isFailure(E.provideService(read(0,'decoded-and-response'),decode,3)),true)
  const pong = yield* client.ping({payload:{x:8}})
  const [values,head] = yield* E.provideService(client.math.feed({payload:{x:1},responseMode:'decoded-and-response'}),decode,3)
  const rows = yield* E.provideService(Stream.runCollect(values),decode,3)
  return ['http',one.n,two.n+response.status,pong.n,head.status,...rows.map(v => v.n),raw.status].join('/')
}).pipe(E.provide([group.pipe(Layer.provide(Layer.merge(Layer.succeed(seed,5),Layer.succeed(workerOffset,2)))),ping,HttpServer.layerServices]),
  E.provideService(encode,2))))

const label = Context.Service('label')
const annotated = HttpApiSecurity.annotate(HttpApiSecurity.bearer,label,17)
assert.equal(Context.getOption(HttpApiSecurity.bearer.annotations,label)._tag,'None')
const brand = '~effect/http-api/HttpApiSecurity'
const security = [annotated[brand],Context.get(annotated.annotations,label)]
for (const [scheme,headers] of [
  [HttpApiSecurity.basic,{authorization:'Basic dTpwOnM='}],
  [annotated,{authorization:'Bearer abc'}],
  [HttpApiSecurity.apiKey({key:'X-Key'}),{'x-key':'xyz'}],
  [HttpApiSecurity.basic,{}]
]) {
  assert.equal(scheme[brand],brand)
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/',{headers}))
  const value = await E.runPromise(E.provideService(HttpApiBuilder.securityDecode(scheme),
    HttpServerRequest.HttpServerRequest,request))
  if (scheme._tag === 'Basic') security.push('basic',String(value.username.length)+Redacted.value(value.password).length)
  else security.push('token',Redacted.value(value).length)
}

const scores = Rpc.custom(({success,error,defect}) => ({
  success:success.pipe(S.decodeTo(S.NumberFromString)),
  error:error.pipe(S.decodeTo(S.NumberFromString)),
  defect
}))('Score',{success:S.String,error:S.String,defect:S.NumberFromString})
const custom = ['custom',...[scores.successSchema,scores.errorSchema,scores.defectSchema]
  .map((schema,i) => S.decodeUnknownSync(schema)(['42','13','5'][i]))].join('/')

const initial = await E.runPromise(E.scoped(E.gen(function* () {
  const packets = yield* Queue.make()
  const worker = Worker.makeUnsafe({
    send: packet => Queue.offer(packets,structuredClone(packet)),
    run: handle => E.andThen(handle([0]), E.never)
  })
  yield* RpcClient.makeProtocolWorker({size:1}).pipe(
    E.provideService(Worker.WorkerPlatform,{ spawn: () => E.succeed(worker) }),
    E.provide(RpcWorker.layerInitialMessage(S.Struct({x:S.Int}),E.succeed({x:7}))))
  return yield* Queue.take(packets)
})).pipe(E.timeout('5 seconds')))
assert.deepEqual(initial,{_tag:'InitialMessage',value:{x:7}})

const spec = {payload:S.Int,success:S.Int,error:S.Int}
const words = Rpc.make('Words',{...spec,success:S.String,stream:true})
const rpcs = RpcGroup.make(words,Rpc.make('Run',spec),Rpc.make('Items',{...spec,stream:true}))
const handlers = rpcs.toLayer({
  Words: () => Stream.make('alpha','beta'),
  Run: (n,{headers}) => {
    assert.equal(headers.team,'blue')
    return E.succeed(n+1)
  },
  Items: n => {
    const values = Stream.make(n,n+1)
    return n === 9 ? Stream.concat(values,Stream.fail(81)) : values
  }
})
const rpc = await E.runPromise(E.scoped(E.gen(function* () {
  const object = yield* RpcTest.makeClient(rpcs)
  const flat = yield* RpcTest.makeClient(rpcs,{flatten:true})
  const headers = {Team:'blue'}
  const trace = ['rpc',yield* object.Run(initial.value.x,{headers}),
    (yield* object.Run(initial.value.x,{headers,discard:true})) ?? 0]
  for (const n of [4,9,12,15]) yield* E.scoped(E.gen(function* () {
    const queue = yield* flat('Items',n,{asQueue:true,streamBufferSize:1})
    trace.push(yield* Queue.take(queue))
    if (n === 12) return
    trace.push(yield* Queue.take(queue))
    const end = yield* E.flip(Queue.take(queue))
    if (n === 9) trace.push('fail'+end)
    else assert.ok(Cause.isDone(end))
  }))
  trace.push(...yield* Stream.runCollect(object.Items(20)))
  const owned = yield* object.Words(1,{asQueue:true,streamBufferSize:1})
  trace.push(yield* Queue.take(owned),yield* Queue.take(owned))
  assert.ok(Cause.isDone(yield* E.flip(Queue.take(owned))))
  const local = Context.Service('local')
  const {client} = yield* RpcClient.makeNoSerialization(rpcs,{onFromClient: ({message,context}) => {
    assert.equal(message.headers.team,'blue')
    return E.fail(Context.get(context,local))
  }})
  const context = Context.make(local,'timeout')
  trace.push(yield* E.flip(client.Run(1,{context,headers,discard:true})))
  const failedQueue = yield* client.Items(1,{context,headers,asQueue:true})
  trace.push(yield* E.flip(Queue.take(failedQueue)))
  const reject = RpcMiddleware.Service()('Reject',{requiredForClient:true})
  const guarded = RpcGroup.make(Rpc.make('Guarded',{...spec,stream:true}).middleware(reject))
  let submitted = 0
  const checked = yield* RpcClient.makeNoSerialization(guarded,{
    onFromClient: ({message}) => E.sync(() => { if (message._tag === 'Request') submitted++ })
  }).pipe(E.provide(RpcMiddleware.layerClient(reject,({request,next}) => E.gen(function* () {
    if (request.payload) yield* next(request)
    return yield* E.fail(72+request.payload)
  }))))
  for (const n of [0,1]) {
    const queue = yield* checked.client.Guarded(n,{asQueue:true})
    trace.push(yield* E.flip(Queue.take(queue)))
  }
  assert.equal(submitted,1)
  return trace.join('/')
})).pipe(E.provide(handlers),E.timeout('5 seconds')))
const expected = ['http/build/'+failed,http,security.join('/'),custom,JSON.stringify(initial),rpc]
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const lines = execFileSync(process.env.DERP || 'bin/derp',['miri','--test',...paths,
  'libs/http_api/tests/protocol_names.derp','--filter','protocol_names_'],
  { cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:120000 }).split('\n')
for (const name of ['http','security','custom','rpc']) assert.ok(lines.includes('PASS protocol_names_'+name),lines.join('\n'))
assert.ok(lines.includes('4 passed, 0 failed'))
assert.deepEqual(lines.filter(line => line && !line.startsWith('PASS ') && line !== '4 passed, 0 failed').sort(),expected.sort())
console.log('PASS HTTP handler plans, client modes, credentials, RPC custom schemas, queue and worker',expected)
