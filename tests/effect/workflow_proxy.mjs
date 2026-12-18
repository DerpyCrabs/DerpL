// Use the same generated Effect client against Effect's memory engine and
// the SQL worker. The second peer starts from independently committed runs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Schema, Layer, Cause, Exit, Context } = await import(req.resolve('effect'))
const { Workflow, WorkflowEngine, WorkflowProxy, WorkflowProxyServer } = await import(req.resolve('effect/workflow'))
const { HttpRouter, HttpServer, FetchHttpClient, HttpClient, HttpClientRequest } = await import(req.resolve('effect/http'))
const { HttpApi, HttpApiBuilder } = await import(req.resolve('effect/http-api'))
const { RpcClient, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))
const label = Context.Reference('summary', { defaultValue: () => undefined })
const flow = Workflow.make('ChargeCard', {
  payload: { id: Schema.String, n: Schema.Int }, success: Schema.Int, error: Schema.Int, idempotencyKey: p => p.id
}).annotate(label, 'Charge a saved card')
const stock = Workflow.make('Inventory', {
  payload: { id: Schema.Int }, success: Schema.Boolean, error: Schema.Int, idempotencyKey: p => String(p.id)
})
const workflows = [flow, stock]
const prefix = 'orders.'
const group = WorkflowProxy.toRpcGroup(workflows, { prefix })
const endpoints = WorkflowProxy.toHttpApiGroup('orders', workflows)
for (const suffix of ['', 'Discard', 'Resume']) {
  const name = 'ChargeCard' + suffix
  assert.equal(Context.get(group.requests.get(prefix + name).annotations,label),'Charge a saved card')
  assert.equal(Context.get(endpoints.endpoints[name].annotations,label),'Charge a saved card')
}
const api = HttpApi.make('proxy').add(endpoints)
const calls = []
const engine = Layer.merge(
  flow.toLayer(({ id, n }) => Effect.suspend(() => {
    calls.push(id)
    if (n === -5) return Effect.failCause(Cause.fromReasons([43,12,43].map(n => Cause.makeFailReason(n))))
    if (n === -3 || n === -4) {
      const first = Cause.makeDieReason(43)
      const second = n === -3 ? Cause.makeFailReason(12) : Cause.makeDieReason(9)
      return Effect.failCause(Cause.fromReasons([first, second, n === -3 ? second : first]))
    }
    if (n === -2) return Effect.die(71)
    return n < 0 ? Effect.fail(13) : Effect.succeed(n + 1)
  })),
  stock.toLayer(() => Effect.succeed(true))
).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))
const routes = Layer.mergeAll(HttpApiBuilder.layer(api),
  RpcServer.layerHttp({ group, path: '/exits', protocol: 'http', disableFatalDefects: true }),
  RpcServer.layerHttp({ group, path: '/rpc', protocol: 'http' })).pipe(
  Layer.provide([
    WorkflowProxyServer.layerHttpApi(api, 'orders', workflows),
    WorkflowProxyServer.layerRpcHandlers(workflows, { prefix }),
    RpcSerialization.layerNdjson, HttpServer.layerServices
  ]),
  Layer.provide(engine))
const app = HttpRouter.toWebHandler(routes, { disableLogger: true })

async function probe(url, fullPath) {
  const post = (path, payload) => Effect.promise(async () => {
    const response = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(3500) })
    const text = await response.text()
    return [response.status, text ? JSON.parse(text) : null]
  })
  const a = { id: 'a', n: 41 }
  const b = { id: 'b', n: -1 }
  const protocol = RpcClient.layerProtocolHttp({ url: url + '/rpc' }).pipe(
    Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  const full = RpcClient.layerProtocolHttp({
    url: url + fullPath,
    transformClient: client => HttpClient.mapRequest(client, HttpClientRequest.setHeader('x-test-exits', 'true'))
  }).pipe(
    Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  const script = Effect.gen(function* () {
    const client = yield* RpcClient.make(group)
    const [code, executionId] = yield* post('/chargecard/discard', a)
    assert.equal(code, 200)
    assert.match(executionId, /^[0-9a-f]{32}$/)
    const resume = yield* post('/chargecard/resume', { executionId })
    const result = yield* client['orders.ChargeCard'](a)
    const changed = { ...a, n: -1 }
    const id = yield* client['orders.ChargeCardDiscard'](changed)
    assert.equal(yield* client['orders.ChargeCard'](changed), result)
    assert.deepEqual(yield* post('/chargecard', changed), [200, result])
    assert.deepEqual(yield* post('/chargecard/discard', changed), [200, executionId])
    assert.equal(id, executionId)
    const rejected = yield* client['orders.ChargeCardDiscard'](b)
    yield* client['orders.ChargeCardResume']({ executionId: rejected })
    const failure = yield* Effect.flip(client['orders.ChargeCard'](b))
    const retry = { ...b, n: 41 }
    assert.equal(yield* Effect.flip(client['orders.ChargeCard'](retry)), failure)
    assert.deepEqual(yield* post('/chargecard', retry), [500, failure])
    const defect = yield* Effect.exit(client['orders.ChargeCard']({ id: 'defect', n: -2 }))
    assert(Exit.isFailure(defect) && Cause.hasDies(defect.cause))
    assert.equal(Cause.squash(defect.cause),71)
    const perRequest = yield* RpcClient.make(group).pipe(Effect.provide(full))
    for (const [id,n,expected] of [
      ['mixed', -3, [['Die',43],['Fail',12],['Fail',12]]],
      ['defects', -4, [['Die',43],['Die',9],['Die',43]]]
    ]) {
      const fatal = yield* Effect.exit(client['orders.ChargeCard']({ id,n }))
      assert(Exit.isFailure(fatal))
      assert.deepEqual(fatal.cause.reasons.map(r => [r._tag,r.defect]),[['Die',n === -3 ? 12 : 43]])
      const exit = yield* Effect.exit(perRequest['orders.ChargeCard']({ id,n }))
      assert(Exit.isFailure(exit))
      assert.deepEqual(exit.cause.reasons.map(r => [r._tag,r.error ?? r.defect]),expected)
      if (n === -3) assert.deepEqual(yield* post('/chargecard',{ id,n }),[500,null])
    }
    const errors = { id: 'errors', n: -5 }
    const failedMany = yield* Effect.exit(client['orders.ChargeCard'](errors))
    assert(Exit.isFailure(failedMany))
    assert.deepEqual(failedMany.cause.reasons.map(r => r.error),[43,12,43])
    assert.deepEqual(yield* post('/chargecard',errors),[500,43])
    const ok = yield* post('/chargecard', a)
    const failed = yield* post('/chargecard', b)
    const inventoryId = yield* client['orders.InventoryDiscard']({ id: 33 })
    const inventory = yield* post('/inventory/discard', { id: 33 })
    assert.deepEqual(inventory, [200, inventoryId])
    assert.deepEqual([resume, result, failure, ok, failed], [[204, null], 42, 13, [200, 42], [500, 13]])
    return { executionId, rejected, inventoryId, resume, result, failure, ok, failed }
  })
  return Effect.runPromise(script.pipe(Effect.scoped, Effect.provide(protocol), Effect.timeout(6000)))
}

let expected
let checked = false
let origin
const server = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (request.url === '/peer') {
      assert.match(body, /^[1-9][0-9]{0,4}$/)
      assert.deepEqual(await probe('http://127.0.0.1:' + body, '/rpc'), expected)
      checked = true
      response.end('ok')
      return
    }
    const result = await app.handler(new Request(origin + request.url, {
      method: 'POST', headers: request.headers, body
    }))
    response.writeHead(result.status, Object.fromEntries(result.headers))
    response.end(Buffer.from(await result.arrayBuffer()))
  } catch (error) {
    console.error(error)
    response.statusCode = 500
    response.end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
origin = 'http://127.0.0.1:' + server.address().port
try {
  expected = await probe(origin, "/exits")
  assert.deepEqual(calls, ['a', 'b', 'defect', 'mixed', 'defects', 'errors'])
  const args = process.argv.includes('--miri') ? ['miri', '--test', 'libs/workflow_proxy'] : ['test', 'libs/workflow_proxy', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, '--filter', 'workflow_proxy'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_EFFECT_WORKFLOW_PROXY: origin }
  })
  let output = ''
  child.stderr.pipe(process.stderr)
  child.stdout.on('data', data => { output += data; process.stdout.write(data) })
  const [code] = await once(child, 'close')
  assert.equal(code, 0)
  assert.match(output, /^PASS workflow_proxy$/m)
  assert.ok(checked)
} finally {
  server.close()
  server.closeAllConnections()
  await app.dispose()
}
