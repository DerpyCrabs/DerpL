import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const modules = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) ?? 'target/effect-reference/node_modules')
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const options = { strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules, '../rpc-services.mts')
const read = host.readFile
host.readFile = path => path !== source ? read(path) : `
  import { Schema } from "effect"
  import { Rpc, RpcMiddleware as M } from "effect/rpc"
  declare const payload: Schema.Codec<number,number,"read","add">
  declare const success: Schema.Codec<number,number,"subtract","offset">
  declare const error: Schema.Codec<number,number,"domain","reason">
  declare const denied: Schema.Codec<number,number,"guard","denial">
  class Policy extends M.Service<Policy>()("Policy", { error: denied, requiredForClient: true }) {}
  class Supply extends M.Service<Supply,{ provides: "factor" }>()("Supply") {}
  const method = Rpc.make("Items",{payload,success,error,stream:true}).middleware(Policy).middleware(Supply)
  const unary = Rpc.make("Read",{payload,success,error}).middleware(Policy)
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  type Client = "add" | "subtract" | "domain" | "guard"
  type Server = "read" | "offset" | "reason" | "denial"
  type Clients = Check<Same<Rpc.ServicesClient<typeof method>,Client>>
  type Servers = Check<Same<Rpc.ServicesServer<typeof method>,Server>>
  type Both = Check<Same<Rpc.Services<typeof method>,Client|Server>>
  type Unary = Check<Same<Rpc.Services<typeof unary>,Client|Server>>
  type StreamDecode = Check<Same<typeof method.successSchema.DecodingServices,"subtract"|"domain">>
  type StreamEncode = Check<Same<typeof method.successSchema.EncodingServices,"offset"|"reason">>
  type GuardDecode = Check<Same<M.ErrorServicesDecode<Policy>,"guard">>
  type GuardEncode = Check<Same<M.ErrorServicesEncode<Policy>,"denial">>
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [])

const { Effect:E, Schema:S, SchemaTransformation:T, Context, Layer, Stream, Queue, Option, Cause } = await import(req.resolve('effect'))
const { Rpc, RpcGroup, RpcMiddleware:M, RpcServer, RpcClient, RpcSerialization } = await import(req.resolve('effect/rpc'))
const server = { read:5, offset:11, reason:20, denial:50, factor:2 }
const client = { add:2, subtract:1, domain:4, guard:7 }
const keys = Object.fromEntries([...Object.keys(server),...Object.keys(client)].map(name => [name,Context.Service(name)]))
const layers = obj => Object.entries(obj).map(([name,value]) => Layer.succeed(keys[name],value))
const field = (send,receive) => S.Int.pipe(S.decodeTo(S.Int.check(S.isGreaterThanOrEqualTo(0)),T.transformEffect({
  encode:n => E.map(keys[send],x => n+x),
  decode:n => E.map(keys[receive],x => n-x)
})))
const spec = { payload:S.Struct({x:field('add','read')}), success:S.Struct({n:field('offset','subtract')}),
  error:S.Struct({code:field('reason','domain')}) }
const Policy = M.Service()('Policy',{requiredForClient:true,error:S.Struct({denied:field('denial','guard')})})
const Supply = M.Service()('Supply')
const group = RpcGroup.make(...['Read','Blocked','Items'].map(tag => Rpc.make(tag,{...spec,stream:tag==='Items'}).middleware(Policy)))
  .middleware(Supply).middleware(Policy).prefix('v.')
  .add(Rpc.make('Batch',{payload:S.Int,success:field('offset','subtract'),stream:true}))
const handlers = group.toLayer({
  'v.Read':({x}) => x === 0 ? E.fail({code:17}) : E.map(keys.factor,f => ({n:x*f})),
  'v.Blocked':() => E.die('unexpected entry'),
  'v.Items':({x}) => Stream.unwrap(E.map(keys.factor,f =>
    Stream.concat(Stream.make({n:x*f},{n:x*f+1}),Stream.fail({code:17})))),
  Batch:n => Stream.fromArrays([n+1,n+2],[n+3,0])
}).pipe(Layer.provide(layers(server)))
const admitted = []
const middlewares = [
  M.layerClient(Policy,({request,next}) => request.payload.x === 0 ? E.fail(-7)
    : next({...request,payload:{x:request.payload.x+1}})),
  Layer.succeed(Policy,(run,{rpc,payload}) => E.suspend(() => {
    admitted.push(payload.x)
    return rpc._tag === 'v.Blocked' ? E.fail({denied:42}) : run
  })),
  Layer.succeed(Supply,run => E.provide(run,layers({read:100,offset:100,reason:100,denial:100,factor:3})))
]
const flags = {supportsAck:false,supportsTransferables:false,codecFor:RpcSerialization.ndjson.codecFor}
const expected = await E.runPromise(E.scoped(E.gen(function* () {
  const disconnects = yield* Queue.make()
  let toServer, toClient
  const serverProtocol = yield* RpcServer.Protocol.make(write => {
    toServer = write
    return E.succeed({...flags,disconnects,supportsNotifications:true,supportsSpanPropagation:false,
      initialMessage:E.succeed(Option.none()),clientIds:E.succeed(new Set([0])),end:() => E.void,
      send:(id,message) => toClient(id,message)})
  })
  const clientProtocol = yield* RpcClient.Protocol.make(write => {
    toClient = write
    return E.succeed({...flags,send:(id,message) => toServer(id,message)})
  })
  yield* E.provideService(Layer.build(RpcServer.layer(group)),RpcServer.Protocol,serverProtocol)
  const api = yield* E.provideService(RpcClient.make(group),RpcClient.Protocol,clientProtocol)
  const trace = ['codecs']
  for (const add of [2,6,2]) trace.push((yield* E.provideService(api['v.Read']({x:4}),keys.add,add)).n)
  trace.push((yield* E.flip(api['v.Read']({x:2}))).code)
  trace.push(-(yield* E.flip(api['v.Read']({x:0}))))
  trace.push((yield* E.flip(api['v.Blocked']({x:4}))).denied)
  const bad = yield* E.exit(E.provideService(api['v.Blocked']({x:4}),keys.guard,200))
  assert.ok(bad._tag === 'Failure' && Cause.hasDies(bad.cause))
  trace.push(99)
  const end = yield* E.flip(Stream.runForEach(api['v.Items']({x:4}),v => E.sync(() => trace.push(v.n))))
  trace.push(end.code)
  // The receiving client rejects the last value of the second chunk.
  const batch = yield* E.exit(E.provideService(Stream.runForEach(api.Batch(8),v => E.sync(() => trace.push(v))),keys.subtract,12))
  assert.ok(batch._tag === 'Failure' && Cause.hasDies(batch.cause))
  trace.push('invalid')
  return trace.join(' ')
})).pipe(E.provide([handlers,...middlewares,...layers(client)]),E.timeout('6 seconds')))
assert.deepEqual(admitted,[2,6,2,0,2,2,2])
assert.equal(expected,'codecs 16 28 16 33 7 85 99 16 17 33 8 9 invalid')

const derp = process.env.DERP || 'bin/derp'
const paths = ['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib => ['-I','libs/'+lib])
const run = {cwd:new URL('../..',import.meta.url),encoding:'utf8',timeout:60000}
const missing = spawnSync(derp,['check',...paths,'libs/http_api/tests/invalid/rpc_decoder.derp'],run)
assert.equal(missing.status,1)
assert.match(missing.stdout + missing.stderr,/Missing or incompatible RPC codec service/)
const log = execFileSync(derp,['miri','--test',...paths,'libs/http_api/tests/rpc_services.derp','--filter','rpc_service_routes'],run).split('\n')
assert.ok(log.includes('PASS rpc_service_routes'),log.join('\n'))
assert.deepEqual(log.filter(line => line.startsWith('codecs ')),[expected])
console.log('PASS Effect 4.2.1 RPC registered service codecs and middleware',expected)
