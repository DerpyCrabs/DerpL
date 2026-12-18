// Run Effect's real HTTP client and server against the opposite DerpL peer.
// Both bind ephemeral IPv4 loopback ports. No external server is required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Stream, Layer, Context, Fiber } = await import(req.resolve('effect'))
const { Rpc, RpcSchema, RpcClient, RpcGroup, RpcMiddleware, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { HttpRouter, FetchHttpClient, HttpServer, Headers } = await import(req.resolve('effect/http'))
const contract = {
  payload: { x: Schema.Number }, success: Schema.Struct({ n: Schema.Number }),
  error: Schema.Union([Schema.Literal('Zero'), Schema.Struct({ Limit: Schema.Number })])
}
const checkStream = Rpc.make('Source', { ...contract, stream: true })
assert(Rpc.isRpc(checkStream) && !Rpc.isRpc(contract))
assert(RpcSchema.isStreamSchema(checkStream.successSchema))
const id = '~effect/rpc/RpcSchema/StreamSchema'
assert.equal(checkStream.successSchema[id], id)
const source = Stream.make({ n: 1 })
assert.equal(checkStream.successSchema.make(source),source)
assert.throws(()=>checkStream.successSchema.make(2))
for (const value of [undefined,null,{}]) assert.equal(checkStream.defectSchema.make(value),value)
assert.throws(()=>Schema.NumberFromString.make(undefined))
const Guard = RpcMiddleware.Service()("Guard", { error: contract.error, requiredForClient: true })
const Audit = RpcMiddleware.Service()("Audit")
const ServerOnly = RpcMiddleware.Service()("ServerOnly",{requiredForClient:false})
const clientSteps=[],serverSteps=[]
function wrap(steps,start,end,run) {
  return Effect.suspend(()=>{
    steps.push(start)
    return Effect.ensuring(run(),Effect.sync(()=>steps.push(end)))
  })
}
const clientAudit = RpcMiddleware.layerClient(Audit, ({ next, request }) => wrap(clientSteps,1,4,()=>next(request)))
const serverAudit = Layer.succeed(Audit, handler=>wrap(serverSteps,1,4,()=>handler))
const serverOnly = Layer.succeed(ServerOnly, handler=>handler)
const Offset = Context.Service("Offset")
const admitted = []
const exited = []
const serviceGuard = Layer.succeed(Guard, (handler, context) => wrap(serverSteps,2,3,()=>{
  const { headers, payload: { x } } = context
  assert.equal(context.rpc._tag, "Scoped")
  assert.equal(headers["x-example"], "demo")
  assert.equal(headers["x-offset"], "2")
  assert.equal(headers["x-removed"], undefined)
  if (x === 0) return Effect.fail({ Limit: 0 })
  admitted.push(x)
  return handler.pipe(
    Effect.provideService(Offset, Number(headers["x-offset"])),
    Effect.onExit(exit => Effect.sync(() => exited.push([x, exit._tag])))
  )
}))
const clientGuard = RpcMiddleware.layerClient(Guard, ({ next, request }) => wrap(clientSteps,2,3,()=>{
  assert.equal(request.headers["x-offset"],"1")
  if (request.payload.x === 5) return Effect.fail("local")
  const headers = Headers.set(Headers.remove(request.headers, "x-removed"), "x-offset", "2")
  return next({ ...request, headers })
}))
const numeric = Rpc.custom(()=>({success:Schema.NumberFromString,error:Schema.NumberFromString,defect:Schema.NumberFromString}))
const group = RpcGroup.make(Rpc.make('Ping'),numeric('Score',{payload:contract.payload}),
  numeric('Scores',{payload:contract.payload,stream:true}),
  Rpc.make('Both', { payload: Schema.Tuple([Schema.Boolean, Schema.Boolean]), success: Schema.Boolean }),
  Rpc.make('Scoped', { ...contract, stream: true }).middleware(Guard).middleware(ServerOnly).middleware(Audit).middleware(Guard),
  Rpc.make('Add', contract), Rpc.make('Numbers', { ...contract, stream: true }))
const handlers = group.toLayer({
  Scoped: ({ x }) => Stream.unwrap(Effect.map(Offset, n => {
    const values = Stream.fromIterable(Array.from({ length: x === 4 ? 2 : x }, (_, i) => ({ n: i + n })))
    return x === 4 ? Stream.concat(values, Stream.fail({ Limit: 2 })) : values
  })),
  Ping: () => Effect.void,
  Scores: ({x}) => Stream.concat(Stream.fromIterable(Array.from({length:x},(_,i)=>i+1)),Stream.fail(17)),
  Score: ({x}) => x===9 ? Effect.die(31) : x===0 ? Effect.fail(17) : Effect.succeed(x*2),
  Both: ([first, second]) => Effect.succeed(first && second),
  Add: ({ x }, context) => {
    assert.equal(context.headers['x-example'], 'demo')
    return x === 0 ? Effect.fail('Zero') : Effect.succeed({ n: x + 2 })
  },
  Numbers: ({ x }) => x === 4
    ? Stream.concat(Stream.make({ n: 1 }, { n: 2 }), Stream.fail({ Limit: 2 }))
    : Stream.fromIterable(Array.from({ length: x }, (_, i) => ({ n: i + 1 })))
})
const service = RpcServer.layerHttp({ group, disableFatalDefects:true, path: '/rpc', protocol: 'http', streamBufferSize: 1 })
  .pipe(Layer.provide([handlers, serverAudit, serverOnly, serviceGuard, RpcSerialization.layerNdjson, HttpServer.layerServices]))
const app = HttpRouter.toWebHandler(service, { disableLogger: true })
let peerChecked = false
const seen = []
async function peer(url) {
  const protocol = RpcClient.layerProtocolHttp({ url }).pipe(
    Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  const test = Effect.gen(function* () {
    const child = yield* Effect.forkChild(RpcClient.withHeaders(RpcClient.CurrentHeaders,{"X-OFFSET":"child"}))
    const inherited = yield* Fiber.join(child)
    assert.equal(inherited["x-example"],"demo")
    assert.equal(inherited["x-offset"],"child")
    assert.equal((yield* RpcClient.CurrentHeaders)["x-offset"],"0")
    const client = yield* RpcClient.make(group)
    assert.equal(yield* client.Ping(), undefined)
    assert.equal(yield* client.Both([true, true]), true)
    assert.equal(yield* client.Score({x:7}),14)
    assert.equal(yield* Effect.flip(client.Score({x:0})),17)
    assert.equal((yield* Effect.exit(client.Score({x:9}))).cause.reasons[0].defect,31)
    const scores=[]
    assert.equal(yield* Effect.flip(Stream.runForEach(client.Scores({x:2}),v=>Effect.sync(()=>scores.push(v)))),17)
    assert.deepEqual(scores,[1,2])
    assert.deepEqual(yield* client.Add({ x: 7 }), { n: 9 })
    assert.equal(yield* Effect.flip(client.Add({ x: 0 })), 'Zero')
    assert.deepEqual(Array.from(yield* Stream.runCollect(client.Numbers({ x: 3 }))), [{ n: 1 }, { n: 2 }, { n: 3 }])
    const partial = []
    const failure = yield* Effect.flip(Stream.runForEach(client.Numbers({ x: 4 }), v => Effect.sync(() => partial.push(v.n))))
    assert.deepEqual(partial, [1, 2])
    assert.deepEqual(failure, { Limit: 2 })
    assert.deepEqual(Array.from(yield* Stream.runCollect(client.Scoped({ x: 3 }, { headers: { "X-oFFSet": "1" } }))), [{ n: 2 }, { n: 3 }, { n: 4 }])
    assert.deepEqual(yield* Effect.flip(Stream.runCollect(client.Scoped({ x: 0 }, { headers: { "X-oFFSet": "1" } }))), { Limit: 0 })
    const scoped = []
    assert.deepEqual(yield* Effect.flip(Stream.runForEach(client.Scoped({ x: 4 }, { headers: { "X-oFFSet": "1" } }), v => Effect.sync(() => scoped.push(v.n)))), { Limit: 2 })
    assert.deepEqual(scoped, [2, 3])
    assert.equal(yield* Effect.flip(Stream.runCollect(client.Scoped({ x: 5 }, { headers: { "X-oFFSet": "1" } }))), 'local')
  })
  await Effect.runPromise(test.pipe(RpcClient.withHeaders({ 'x-example': 'demo', 'x-removed': 'old', 'x-offset': '0' }), Effect.scoped, Effect.provide([protocol, clientGuard, clientAudit]), Effect.timeout(5000)))
  peerChecked = true
}
let base
const server = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (request.url === '/peer') {
      assert.match(body, /^[1-9][0-9]{0,4}$/)
      await peer('http://127.0.0.1:' + body + '/rpc')
      response.end('ok')
      return
    }
    assert.equal(request.url, '/rpc')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers['content-type'], 'application/x-ndjson')
    seen.push(JSON.parse(body).tag)
    const result = await app.handler(new Request(base + request.url, {
      method: 'POST', headers: request.headers, body
    }))
    response.writeHead(result.status, Object.fromEntries(result.headers))
    for await (const bytes of result.body) {
      // Split NDJSON records across HTTP chunks.
      for (let i = 0; i < bytes.length; i += 13) response.write(bytes.slice(i, i + 13))
    }
    response.end()
  } catch (error) {
    console.error(error)
    response.statusCode = 500
    response.end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
base = 'http://127.0.0.1:' + server.address().port
try {
  const child = spawn(process.env.DERP || 'bin/derp', [...(process.argv.includes('--miri') ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']), '--filter', 'effect_rpc_stream'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_RPC: base }
  })
  let output = ''
  for (const pipe of [child.stdout, child.stderr]) {
    pipe.on('data', data => { output += data; process.stdout.write(data) })
  }
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
  if (!process.argv.includes('--miri')) assert.match(output, /^PASS effect_rpc_stream$/m)
  assert.ok(peerChecked)
  assert.equal(Guard.requiredForClient,true)
  assert.equal(Audit.requiredForClient,false)
  assert.deepEqual([...group.requests.get("Scoped").middlewares],[Guard,ServerOnly,Audit])
  assert.equal(clientSteps.join(""),"1234".repeat(4))
  assert.equal(serverSteps.join(""),"1234".repeat(3))
  assert.deepEqual(seen, ['Ping', 'Both', 'Score','Score','Score','Scores','Add', 'Add', 'Numbers', 'Numbers', 'Scoped', 'Scoped', 'Scoped'])
  assert.deepEqual(admitted, [3, 4])
  assert.deepEqual(exited, [[3, 'Success'], [4, 'Failure']])
  console.log('PASS HTTP NDJSON, Effect → DerpL and DerpL → Effect')
} finally {
  server.closeAllConnections()
  server.close()
  await app.dispose()
}
