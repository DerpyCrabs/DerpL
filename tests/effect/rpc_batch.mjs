// Both directions use the actual Effect RPC protocol over an ephemeral HTTP listener.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const req = createRequire(resolve(process.argv[2] ?? 'target/effect-reference/node_modules', '../package.json'))
const { Effect, Schema, Stream, Layer } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcGroup, RpcServer, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { HttpRouter, FetchHttpClient, HttpServer, HttpClient } = await import(req.resolve('effect/http'))
const contract = {
  payload: { x: Schema.Number }, success: Schema.Struct({ n: Schema.Number }),
  error: Schema.Union([Schema.Literal('Zero'), Schema.Struct({ Limit: Schema.Number })])
}
const group = RpcGroup.make(Rpc.make('Add', contract), Rpc.make('Numbers', { ...contract, stream: true }))
const handlers = group.toLayer({
  Add: ({ x }) => x === 0 ? Effect.fail('Zero') : Effect.succeed({ n: x + 2 }),
  Numbers: ({ x }) => Stream.fromIterable(Array.from({ length: x }, (_, i) => ({ n: i + 1 })))
})
const service = RpcServer.layerHttp({ group, path: '/rpc', protocol: 'http', streamBufferSize: 1 })
  .pipe(Layer.provide([handlers, RpcSerialization.layerNdjson, HttpServer.layerServices]))
const app = HttpRouter.toWebHandler(service, { disableLogger: true })
const observed = []

async function peer(url) {
  let posts = 0
  const protocol = RpcClient.layerProtocolHttp({
    url, batch: { window: 100, maxSize: 3 },
    transformClient: client => HttpClient.mapRequest(client, request => { posts++; return request })
  }).pipe(Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  const run = Effect.gen(function* () {
    const client = yield* RpcClient.make(group)
    const [values, failure, success] = yield* Effect.all([
      Stream.runCollect(client.Numbers({ x: 3 })),
      Effect.flip(client.Add({ x: 0 })),
      client.Add({ x: 7 })
    ], { concurrency: 'unbounded' })
    assert.deepEqual(Array.from(values), [{ n: 1 }, { n: 2 }, { n: 3 }])
    assert.equal(failure, 'Zero')
    assert.deepEqual(success, { n: 9 })
  })
  await Effect.runPromise(run.pipe(Effect.scoped, Effect.provide(protocol), Effect.timeout(5000)))
  assert.equal(posts, 1)
  const record = (id, x) => JSON.stringify({ _tag: 'Request', tag: 'Add', id, headers: [], payload: { x } }) + '\n'
  const post = body => fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-ndjson' }, body })
  const duplicate = await post(record('9', 7) + record('9', 0))
  assert.equal(duplicate.status, 400)
  await duplicate.text()
  const distinct = await post(record('9', 7) + record(9, 0))
  assert.equal(distinct.status, 200)
  const replies = (await distinct.text()).trim().split('\n').map(JSON.parse)
  assert.deepEqual(replies.map(r => [r.requestId, r.exit._tag]), [['9', 'Success'], [9, 'Failure']])
  const malformed = await post(record('a', 'wrong') + record('b', 1).replace('"Add"', '"Unknown"') + record('c', 2))
  assert.equal(malformed.status, 200)
  const mixed = (await malformed.text()).trim().split('\n').map(JSON.parse)
  assert.deepEqual(mixed.map(r => [r.requestId, r.exit.cause?.[0]._tag ?? r.exit.value.n]),
    [['a', 'Die'], ['b', 'Die'], ['c', 4]])
  observed.push('peer')
}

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
    const records = body.trim().split('\n').map(JSON.parse)
    assert.equal(request.headers['content-type'], 'application/x-ndjson')
    assert.equal(new Set(records.map(r => r.id)).size, records.length)
    observed.push(request.url)
    if (request.url === '/missing') {
      assert.equal(records.length, 2)
      response.end(JSON.stringify({ _tag: 'Exit', requestId: records[0].id, exit: { _tag: 'Success', value: { n: 3 } } }) + '\n')
      return
    }
    assert.equal(request.url, '/rpc')
    assert.deepEqual(records.map(r => r.payload.x), [3, 0, 7, 6])
    const result = await app.handler(new Request(base + request.url, { method: 'POST', headers: request.headers, body }))
    response.writeHead(result.status, Object.fromEntries(result.headers))
    for await (const bytes of result.body) {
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
const base = 'http://127.0.0.1:' + server.address().port
try {
  const miri = process.argv.includes('--miri')
  const args = miri ? ['miri', '--test', 'libs/http_api'] : ['test', 'libs/http_api', '--sanitize']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, '--filter', 'effect_rpc_batch'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: 'inherit',
    env: { ...process.env, DERP_RPC_BATCH: base }
  })
  const [code] = await once(child, 'close')
  assert.equal(code, 0)
  assert.deepEqual(observed, ['/rpc', '/missing', 'peer'])
} finally {
  server.close()
  server.closeAllConnections()
  await app.dispose()
}
