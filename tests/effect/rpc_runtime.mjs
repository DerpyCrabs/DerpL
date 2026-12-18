import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const ts = req('typescript')
const options = { strict:true, noEmit:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.NodeNext }
const host = ts.createCompilerHost(options)
const source = resolve(modules,'../rpc-runtime.mts')
const readFile = host.readFile
host.readFile = path => path !== source ? readFile(path) : `
  import { Schema as S, Effect, Stream } from "effect"
  import { Rpc } from "effect/rpc"
  const spec = { payload:{ bytes:S.Array(S.Int).pipe(S.withConstructorDefault(Effect.succeed([2,7]))) },
    success:S.Int,error:S.String }
  const run = Rpc.make("Run",spec)
  const items = Rpc.make("Items",{...spec,stream:true}).setError(S.Boolean)
  type Check<T extends true> = T
  type Same<A,B> = [A,B] extends [B,A] ? true : false
  const input: Rpc.PayloadConstructor<typeof run> = {}
  type Made = Check<Same<Rpc.Payload<typeof run>,{ readonly bytes: ReadonlyArray<number> }>>
  type Value = Check<Same<Rpc.Success<typeof run>,number>>
  type StreamValue = Check<Same<Rpc.Success<typeof items>,Stream.Stream<number,string>>>
  type Failure = Check<Same<Rpc.Error<typeof items>,boolean>>
  const stream: Rpc.ResultFrom<typeof items,never> = Stream.fail("item")
  const outer: Rpc.ResultFrom<typeof items,never> = Stream.fail(true)
`
const program = ts.createProgram([source],options,host)
assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => ts.flattenDiagnosticMessageText(d.messageText,'\n')),[])
const { Effect:E, Schema:S, Stream, Queue, Layer, Context, Sink, Stdio, Option, Deferred, Tracer } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcServer, RpcWorker, RpcGroup, RpcTest, RpcSerialization, RpcClientError, Utils } = await import(req.resolve('effect/rpc'))
const { Transferable } = await import(req.resolve('effect/workers'))
const { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } = await import(req.resolve('effect/http'))
const { Socket } = await import(req.resolve('effect/socket'))
const data = n => ({ bytes: [n,7] })
const schema = S.Struct({ bytes: Transferable.schema(S.Array(S.Int), ns => [Uint8Array.from(ns).buffer]) })
const spec = { payload: schema, success: schema, error: schema }
const run = Rpc.make('Run', spec)
const items = Rpc.make('Items', { ...spec, stream:true }).annotate(Rpc.TracingEnabled, 'client')
const updated = items.setError(S.Boolean)
assert.equal(updated.successSchema, items.successSchema)
assert.equal(updated.errorSchema, S.Boolean)
const group = RpcGroup.make(run,items)
const handlers = group.toLayer({
  Run: ({bytes:[n]}, {headers}) => n === 5 ? E.fail(data(55)) :
    n === 4 && headers.team !== 'outer, inner' ? E.fail(data(44)) : E.succeed(data(n + 10)),
  Items: ({bytes:[n]}) => Stream.make(data(n),data(n+1))
})
const expected = []
const record = (key,n) => expected.push('runtime/' + key + '/' + n)
const scoped = action => E.runPromise(action.pipe(E.scoped,E.provide(handlers),E.timeout('6 seconds')))
const call = (id, tag, payload, headers=[]) => ({_tag:'Request',id,tag,payload,headers})
const trace = []
await scoped(E.gen(function* () {
  const base = yield* E.tracer
  const tracer = Tracer.make({...base,span(options) {
    trace.push([options.name,options.kind])
    return base.span(options)
  }})
  yield* E.gen(function* () {
    const client = yield* RpcTest.makeClient(group)
    const constructor = Rpc.make('Construct',{payload:{bytes:S.Array(S.Int).pipe(S.withConstructorDefault(E.succeed([2,7])))}})
    const input = constructor.payloadSchema.make({})
    assert.deepEqual(input,run.payloadSchema.make(data(2)))
    record('answer',(yield* client.Run(input)).bytes[0])
    record('failure',(yield* E.flip(client.Run(data(5)))).bytes[0])
    for (const v of yield* Stream.runCollect(client.Items(input))) record('item',v.bytes[0])
    for (const v of yield* Stream.runCollect(Stream.take(client.Items(data(6)),1))) record('take',v.bytes[0])
    record('again',(yield* client.Run(data(1))).bytes[0])
  }).pipe(E.withTracer(tracer))
}))
assert.ok(trace.some(([name,kind]) => name.endsWith('Run') && kind === 'server'))
assert.ok(!trace.some(([name,kind]) => name.endsWith('Items') && kind === 'server'))

const errorCodec = S.toCodecJson(RpcClientError.RpcClientError)
const error = new RpcClientError.RpcClientError({reason: new RpcClientError.RpcClientDefect({
  message:'decode', cause:new Error('outer',{cause:new Error('inner')})
})})
const encoded = S.encodeSync(errorCodec)(error)

const Origin = Context.Service('runtime/Origin')
await scoped(E.gen(function* () {
  const layer = RpcWorker.layerInitialMessage(schema,E.map(Origin,data)).pipe(Layer.provide(Layer.succeed(Origin,9)))
  const [value,buffers] = yield* E.flatten(RpcWorker.InitialMessage).pipe(E.provide(layer))
  const [direct,list] = yield* RpcWorker.makeInitialMessage(schema,E.succeed(data(9)))
  assert.deepEqual([direct,list],[value,buffers])
  const read = initialMessage => RpcWorker.initialMessage(schema).pipe(E.provideService(RpcServer.Protocol,{initialMessage}))
  const decoded = yield* read(E.succeed(Option.some(value)))
  assert.equal((yield* E.flip(read(E.succeed(Option.none()))))._tag,'NoSuchElementError')
  record('initial',decoded.bytes[0])
  record('buffer',new Uint8Array(buffers[0])[0])
  for (const client of [true,false]) {
    const box = yield* (client ? Utils.withRunClient(write => E.succeed({write})) : Utils.withRun()(write => E.succeed({write})))
    const args = client ? [0] : []
    const write = n => box.write(...args,{}).pipe(E.provideService(Origin,n))
    const seen = yield* Deferred.make()
    const receive = () => E.gen(function* () {
      record('context',yield* Origin)
      yield* Deferred.succeed(seen,undefined)
    })
    yield* write(client ? 1 : 3)
    yield* E.forkScoped(box.run(...args,receive))
    yield* Deferred.await(seen)
    yield* E.yieldNow
    yield* write(client ? 2 : 4)
  }
  const disconnects = yield* Queue.make()
  let serverWrite,clientWrite
  const flags = { supportsAck:true, supportsTransferables:true, codecFor:RpcSerialization.json.codecFor }
  const forward = (write,id,msg,buffers) => E.suspend(() => {
    assert.equal(buffers.length,1)
    const [byte,tail] = new Uint8Array(buffers[0])
    assert.equal(tail,7)
    record('transfer',byte)
    return write(id,msg)
  })
  const server = yield* RpcServer.Protocol.make(write => {
    serverWrite = write
    return E.succeed({ ...flags, disconnects, supportsNotifications:true,supportsSpanPropagation:true,
      initialMessage:E.succeed(Option.some(value)),clientIds:E.succeed(new Set([0])),
      send:(id,msg,buffers) => forward(clientWrite,id,msg,buffers),end:() => E.void })
  })
  const protocol = yield* RpcClient.Protocol.make(write => {
    clientWrite = write
    return E.succeed({...flags,send:(id,msg,buffers) => forward(serverWrite,id,msg,buffers)})
  })
  yield* E.forkScoped(RpcServer.make(group).pipe(E.provideService(RpcServer.Protocol,server)))
  const client = yield* RpcClient.make(group).pipe(E.provideService(RpcClient.Protocol,protocol))
  assert.deepEqual(yield* client.Run(data(3)),data(13))
}))

const rows = [call('1','Run',data(4),[['team','inner']]),call('2','Items',data(1))]
await scoped(E.gen(function* () {
  const { protocol,httpEffect } = yield* RpcServer.makeProtocolWithHttpEffect({streamBufferSize:1})
  assert.equal(protocol.supportsNotifications,false)
  yield* E.forkScoped(protocol.run((id,msg) => E.gen(function* () {
    if (msg._tag === 'Eof') return yield* protocol.end(id)
    yield* protocol.send(id,{...msg,isNotification:true,payload:data(8)})
    yield* protocol.send(id,{_tag:'Exit',requestId:msg.id,exit:{_tag:'Success',value:data(14)}})
  })),{startImmediately:true})
  const handle = HttpEffect.toWebHandler(httpEffect)
  const replies = yield* E.promise(async () => (await handle(new Request('http://localhost/rpc',{
    method:'POST',body:JSON.stringify(rows[0]),headers:{'content-type':'application/json'}
  }))).json())
  assert.deepEqual(replies.map(m => m._tag),['Exit'])
}).pipe(E.provide([RpcSerialization.layerJson,HttpServer.layerServices])))

const web = HttpRouter.toWebHandler(RpcServer.layerHttp({group,path:'/rpc',protocol:'http',streamBufferSize:1})
  .pipe(Layer.provide([handlers,RpcSerialization.layerJson,HttpServer.layerServices])),{disableLogger:true})
try {
  for (const row of rows) {
    const res = await web.handler(new Request('http://localhost/rpc',{method:'POST',
      headers:{'content-type':'application/json',team:'outer'},body:JSON.stringify(row)}))
    assert.equal(res.status,200)
    for (const m of await res.json()) {
      if (m._tag === 'Chunk') for (const v of m.values) record('post-item',v.bytes[0])
      else if (row.id === '1') record('post',m.exit.value.bytes[0])
      else assert.equal(m.exit._tag,'Success')
    }
  }
} finally { await web.dispose() }

await scoped(E.gen(function* () {
  const paths = []
  const router = { add:(method,path,handler) => E.sync(() => paths.push([method,path,handler])) }
  yield* Layer.build(RpcServer.layerHttp({ group,path:'/ws' })).pipe(E.provideService(HttpRouter.HttpRouter,router))
  assert.deepEqual(paths.map(([m,p]) => [m,p]),[['GET','/ws']])
  const direct = yield* RpcServer.toHttpEffectWebsocket(group)
  for (const handler of [paths[0][2],direct]) {
    const incoming = yield* Queue.make()
    const outgoing = yield* Queue.make()
    const socket = Socket.make({
      reader:E.succeed({pull:Queue.take(incoming)}),
      writer:E.succeed({write:chunk => Queue.offer(outgoing,JSON.parse(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)))})
    })
    const request = { upgrade:E.succeed(socket),headers:{team:'outer'} }
    yield* E.forkScoped(handler.pipe(E.provideService(HttpServerRequest.HttpServerRequest,request)))
    const send = msg => Queue.offer(incoming,[new TextEncoder().encode(JSON.stringify(msg))])
    const values = []
    for (const row of rows) {
      yield* send(row)
      while (true) {
        const msg = yield* Queue.take(outgoing)
        assert.equal(msg.requestId,row.id)
        if (msg._tag === 'Exit') {
          assert.equal(msg.exit._tag,'Success')
          if (row.id === '1') values.push(msg.exit.value.bytes[0])
          break
        }
        for (const v of msg.values) values.push(v.bytes[0])
        yield* send({_tag:'Ack',requestId:row.id})
      }
    }
    assert.deepEqual(values,[14,1,2])
    if (handler === direct) values.forEach((v,i) => record(i ? 'ws-item' : 'ws',v))
  }
}).pipe(E.provide(RpcSerialization.layerJson)))

const input = [call('3','Run',{bytes:[1,'x']}),call('4','Run',{}),call('5','Run',data(6))]
  .map(row => JSON.stringify(row)+'\n').join('')
const sent = [], issues = []
await scoped(E.gen(function* () {
  const ready = yield* Deferred.make()
  const server = RpcServer.make(group,{onInvalidRequest:issue => E.sync(() => issues.push(issue.message))}).pipe(
    E.provide(RpcServer.layerProtocolStdio()),E.provide(RpcSerialization.layerNdjson),
    E.provide(Stdio.layerTest({stdin:Stream.make(new TextEncoder().encode(input)),
      stdout:() => Sink.forEach(chunk => E.gen(function* () {
        sent.push(JSON.parse(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk)))
        if (sent.length === 3) yield* Deferred.succeed(ready,undefined)
      }))})))
  yield* E.forkScoped(server)
  yield* Deferred.await(ready)
}))
assert.deepEqual(issues,sent.slice(0,2).map(row => row.exit.cause[0].defect))

for (const layer of [RpcSerialization.layerJson,RpcSerialization.layerSchemaBinary()]) {
  const format = E.runSync(E.scoped(E.map(Layer.build(layer),ctx => Context.get(ctx,RpcSerialization.RpcSerialization))))
  const codec = format.codecFor(S.Int)
  const bytes = S.encodeSync(codec)(-43)
  assert.equal(S.decodeUnknownSync(codec)(bytes),-43)
  for (const byte of typeof bytes === 'number' ? Buffer.from(JSON.stringify(bytes)) : bytes) record('codec',byte)
}

const runDerp = (input,mode,filter) => spawnSync(process.env.DERP || 'bin/derp',[
  'miri','--test',...['http_api','http_client','http_server','tls','compress','websocket'].flatMap(lib=>['-I','libs/'+lib]),
  'libs/http_api/tests/rpc_runtime.derp','--filter',filter
],{cwd:fileURLToPath(new URL('../..',import.meta.url)),input,encoding:'utf8',timeout:120000,
  env:{...process.env,DERP_RPC_RUNTIME_STDIN:mode}})
const child = runDerp(input,'1','rpc_runtime_')
if (child.error) throw child.error
if (child.status !== 0) throw new Error(child.stdout+'\n'+child.stderr)
const lines = child.stdout.split('\n')
for (const name of ['decoded','packets','mounted','stdio','codecs']) assert.ok(lines.includes('PASS rpc_runtime_'+name),child.stdout)
assert.deepEqual(lines.filter(line => line.startsWith('runtime/')),expected)
assert.ok(lines.includes(error.message))
const [wire,...replies] = lines.filter(line => line.startsWith('{')).map(JSON.parse)
assert.deepEqual(wire,encoded)
assert.deepEqual(replies,sent)
const notice = {jsonrpc:'2.0',method:'Run',params:{bytes:[20,7]}}
const notices = runDerp([notice,notice,{...notice,method:'Missing'},{...notice,params:{bytes:'invalid'}},
  {...notice,headers:[{}]},{...notice,id:7,params:{bytes:[2,7]}}].map(row=>JSON.stringify(row)+'\n').join(''),
  'notifications','rpc_runtime_stdio')
assert.ifError(notices.error)
assert.equal(notices.status,0,notices.stdout+notices.stderr)
assert.deepEqual(notices.stdout.split('\n').filter(line=>line.startsWith('{')).map(JSON.parse),
  [{jsonrpc:'2.0',id:7,result:{bytes:[12,7]}}])
console.log('PASS RPC decoded client, transfer lists, scoped protocols, POST, WebSocket and stdio',expected.length,'observations')
