import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const modules = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(modules, '../package.json'))
assert.equal(req('effect/package.json').version, '4.2.1')
const { Effect, Deferred, Layer, Schema, Stream, Tracer } = await import(req.resolve('effect'))
const { Rpc, RpcClient, RpcServer, RpcGroup, RpcSerialization } = await import(req.resolve('effect/rpc'))
const { HttpEffect, HttpRouter, FetchHttpClient, HttpServer, HttpClient, HttpClientRequest } = await import(req.resolve('effect/http'))
const spec = { payload: Schema.Int, success: Schema.Int, error: Schema.Int }
const group = RpcGroup.make(
  Rpc.make('sync', {payload: Schema.Struct({}), success: Schema.String}),
  Rpc.make('async', {payload: Schema.Struct({
    page: Schema.Finite.pipe(Schema.withDecodingDefaultType(Effect.as(Effect.yieldNow, 1)))
  }), success: Schema.String}),
  Rpc.make('Run', spec), Rpc.make('Items', { ...spec, stream: true }))
const gate = Deferred.makeUnsafe()
const handlers = group.toLayer({
  sync: (_, {headers}) => Effect.succeed(headers['x-a']),
  async: ({page}, {headers}) => page === 1 ? Effect.succeed(headers['x-a']) : Effect.die('page'),
  Run: (n, { headers }) => Effect.gen(function* () {
    if (n === 1) yield* Deferred.await(gate)
    if (n === 2) yield* Deferred.succeed(gate, undefined)
    if (n === 4 && headers.team !== 'outer, inner') return yield* Effect.fail(4)
    if (n === 5) return yield* Effect.fail(55)
    return n + 10
  }),
  Items: n => Stream.make(n, n + 1)
})
const service = (path, codec) => HttpRouter.toWebHandler(
  RpcServer.layerHttp({ group, path, protocol: 'http', streamBufferSize: 1 })
    .pipe(Layer.provide([handlers, codec, HttpServer.layerServices])), { disableLogger: true })
const app = service('/rpc', RpcSerialization.layerNdjson)
const strict = service('/strict', RpcSerialization.layerJsonRpc({ strict: true }))
const observed = []
const batchParents = []
const record = (id, payload, more = {}) => ({ _tag: 'Request', tag: 'Run', id, payload, headers: [], ...more })
const encode = rows => rows.map(row => JSON.stringify(row) + '\n').join('')
const decode = body => body.trim().split('\n').map(JSON.parse)
const headers = { 'content-type': 'application/x-ndjson', team: 'outer' }

async function compare(url, rows) {
  const options = { method: 'POST', headers, body: encode(rows) }
  const parse = async res => {
    assert.equal(res.status, 200)
    return decode(await res.text()).map(r => r._tag === 'Defect' ? ['Defect'] :
      [r.requestId, r.exit._tag, r.exit.value ?? r.exit.cause[0]._tag]).sort()
  }
  const expected = await parse(await app.handler(new Request(base + '/rpc', options)))
  const actual = await parse(await fetch(url, options))
  assert.deepEqual(actual, expected)
  return actual
}

async function abortBeforeOutput(url,headers,encode,decode) {
  const post = body => fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(6000) })
  const before = new AbortController()
  const pending = fetch(url,{method:'POST',headers,signal:before.signal,
    body:encode([record('before',11,{tag:'Items'})])}).then(r=>r.text())
  const entered = await post(encode([record('started',12)]))
  assert.equal(decode(await entered.text())[0].exit.value,22)
  before.abort()
  await assert.rejects(pending, {name:'AbortError'})
  const finalized = await post(encode([record('finished',7)]))
  assert.equal(decode(await finalized.text())[0].exit.value,17)
}

async function wholePeer(url) {
  const headers = { 'content-type': 'application/json' }
  await abortBeforeOutput(url,headers,JSON.stringify,JSON.parse)
  const response = await fetch(url,{method:'POST',headers,signal:AbortSignal.timeout(8000),
    body:JSON.stringify([record('whole',100,{tag:'Items'})])})
  assert.equal(response.status,200)
  const frames = await response.json()
  assert.equal(frames.length,101)
  assert.deepEqual(frames.slice(0,-1).map(row=>row.values),Array.from({length:100},(_,i)=>[100+i]))
  assert.deepEqual(frames.at(-1),{_tag:'Exit',requestId:'whole',exit:{_tag:'Success',value:null}})
  observed.push('whole-peer')
}

async function peer(url) {
  const post = body => fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(6000) })
  for (const tag of ['sync', 'async']) {
    for (const pairs of [[['X-A','b']], [{}], [[1,'b']]]) {
      const actual = await compare(url, [record('1', {}, {tag, headers: pairs})])
      assert.deepEqual(actual, [['1', ...(pairs[0][0] === 'X-A' ? ['Success','b'] : ['Failure','Die'])]])
    }
  }
  const empty = await post('')
  assert.equal(empty.status, 200)
  assert.equal(await empty.text(), '')
  const unknown = id => record(id, 1, { tag: 'Unknown' })
  const rejected = await post(encode([unknown(1), unknown(2)]))
  assert.equal(rejected.status, 200)
  const replies = decode(await rejected.text())
  assert.deepEqual(replies.map(r => [r.requestId, r.exit.cause[0]._tag]), [[1, 'Die'], [2, 'Die']])
  // Admission of the second handler releases the first. Headers from the
  // transport precede the per-call values and invalid siblings stay local.
  const mixed = await compare(url, [
    record(1, 1), record('1', 2), record('team', 4, { headers: [['Team', 'inner']] }),
    record('wrong', 'x'), record('bad', 8, { headers: [null] }),
    record('unknown', 8, { tag: 'Missing' }), record('silent', 'x', { isNotification: true }),
    record('ok', 8)
  ])
  assert.equal(mixed.length, 7)
  assert.equal(mixed.filter(row => row[2] === 'Die').length, 3)
  const invalid = await compare(url, [record('before', 8), record(false, 8), record('after', 9)])
  assert.equal(invalid.length, 3)
  assert(invalid.some(row => row[0] === 'Defect'))
  const broken = { method: 'POST', headers, body: encode([record(1, 8)]) + '{oops}\n' }
  const defect = async response => {
    assert.equal(response.status, 200)
    return decode(await response.text()).map(r => [r._tag, r.defect?.name])
  }
  const reference = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const handler = HttpEffect.toWebHandler(yield* RpcServer.toHttpEffect(group))
    return yield* Effect.promise(async () => defect(await handler(new Request(base + '/rpc', broken))))
  })).pipe(Effect.provide([handlers, RpcSerialization.layerNdjson, HttpServer.layerServices])))
  assert.deepEqual(await defect(await fetch(url, broken)), reference)
  assert.equal(reference.length, 1)
  assert.equal(reference[0][0], 'Defect')
  const spans = []
  let posts = 0
  const protocol = RpcClient.layerProtocolHttp({
    url, batch: { window: 30000, maxSize: 3 },
    transformClient: c => HttpClient.mapRequest(c, r => { posts++; return r })
  }).pipe(Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const baseTracer = yield* Effect.tracer
    const tracer = Tracer.make({ ...baseTracer, span(options) {
      const span = baseTracer.span(options)
      if (span.name === 'RpcClient.batch') spans.push(span)
      return span
    } })
    yield* Effect.gen(function* () {
      const rpc = yield* RpcClient.make(group)
      const [items, failed, success] = yield* Effect.all([
        Stream.runCollect(rpc.Items(3)), Effect.flip(rpc.Run(5)), rpc.Run(8)
      ], { concurrency: 'unbounded' })
      assert.deepEqual(Array.from(items), [3, 4])
      assert.equal(failed, 55)
      assert.equal(success, 18)
    }).pipe(Effect.withTracer(tracer))
  })).pipe(Effect.provide(protocol), Effect.timeout(10000)))
  assert.equal(posts, 1)
  assert.equal(spans.length, 1)
  assert.equal(spans[0].attributes.get('batchSize'), 3)
  assert.equal(spans[0].parent._tag, 'None')
  assert.equal(spans[0].links.length, 3)

  const ctrl = new AbortController()
  const hanging = await fetch(url, { method: 'POST', headers, signal: ctrl.signal,
    body: encode([record('cancel', 6, { tag: 'Items' })]) })
  const reader = hanging.body.getReader()
  let text = ''
  while (!text.includes('\n')) {
    const { done, value } = await reader.read()
    assert(!done)
    text += Buffer.from(value).toString()
  }
  assert.deepEqual(decode(text)[0].values, [6])
  ctrl.abort()
  const probe = await fetch(url, { method: 'POST', headers, body: encode([record('probe', 7)]) })
  assert.equal(decode(await probe.text())[0].exit.value, 17)
  await abortBeforeOutput(url,headers,encode,decode)

  const wait = record(100,11)
  const duplicate = await post(encode([unknown(1),unknown(2),wait,wait]))
  if (duplicate.ok) await assert.rejects(duplicate.text(), {name:'TypeError'})
  const after = await post(encode([record('after',7)]))
  assert.equal(decode(await after.text())[0].exit.value,17)
  observed.push('peer')
}

// Two POSTs stay open while a third delivers the terminal messages.
// The second group puts the receiving stream behind a blocked visitor.
const pending = new Map()
const runs = []
let calls = []
function script(row, res) {
  const n = row.payload
  calls.push(n)
  res.setHeader('content-type', 'application/x-ndjson')
  const exit = value => ({ _tag: 'Exit', requestId: row.id, exit: { _tag: 'Success', value } })
  if (n <= 3) {
    pending.set(n, { row, res })
    if (pending.size < 3) return
    const selected = pending.get(2).row.id
    const failure = (message, requestIds) => ({
      _tag: 'ClientProtocolError', requestIds,
      error: { _tag: 'RpcClientError', reason: { _tag: 'RpcClientDefect', message, cause: message } }
    })
    pending.get(1).res.end(encode([
      failure('selected', [selected, selected, 'unknown', '0' + pending.get(3).row.id]),
      failure('remaining')
    ]))
    pending.clear()
  } else if (n === 4) {
    res.write(encode([40, 41].map(v => ({ _tag: 'Chunk', requestId: row.id, values: [v] }))))
  } else if (n === 5) {
    res.end(encode([{ _tag: 'Defect', defect: 'offline' }]))
  } else if (n === 6) {
    res.end(encode([exit(16)]))
  } else {
    assert.equal(n, 7)
    assert.equal(row.discard, true)
    runs.push(calls.slice().sort())
    calls = []
    res.write(encode([exit(null)]))
    // Native discard acknowledges admission. A later body error must
    // still reach the caller, even after an apparently successful Exit.
    setTimeout(() => res.end('{oops}\n'), 120)
  }
}

async function referenceFanout() {
  const protocol = RpcClient.layerProtocolHttp({
    url: base + '/fanout',
    transformClient: c => HttpClient.mapRequest(c, HttpClientRequest.setHeader('x-transform', 'wrapped'))
  }).pipe(Layer.provide([FetchHttpClient.layer, RpcSerialization.layerNdjson]))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    let next = 0
    const rpc = yield* RpcClient.make(group, { generateRequestId: () => String(++next) })
    const errors = yield* Effect.all([1, 2, 3].map(n => Effect.flip(rpc.Run(n))), { concurrency: 'unbounded' })
    assert.deepEqual(errors.map(e => e.reason.message), ['remaining', 'selected', 'remaining'])
    const ready = yield* Deferred.make()
    const release = yield* Deferred.make()
    const seen = []
    const results = yield* Effect.all([
      Effect.exit(Stream.runForEach(rpc.Items(4), value => Effect.gen(function* () {
        seen.push(value)
        yield* Deferred.succeed(ready, undefined)
        yield* Deferred.await(release)
      }))),
      Effect.gen(function* () {
        yield* Deferred.await(ready)
        const result = yield* Effect.exit(rpc.Run(5))
        yield* Deferred.succeed(release, undefined)
        return result
      })
    ], { concurrency: 'unbounded' })
    assert.deepEqual(seen, [40, 41])
    assert.deepEqual(results.map(r => r.cause.reasons[0].defect), ['offline', 'offline'])
    assert.equal(yield* rpc.Run(6), 16)
    const error = yield* Effect.flip(rpc.Run(7, { discard: true }))
    assert.equal(error.reason.message, 'Error decoding HTTP response')
  })).pipe(Effect.provide(protocol), Effect.timeout(10000)))
}

async function referenceNotice() {
  return Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffect({ streamBufferSize: 1 })
    assert.equal(protocol.supportsNotifications, true)
    yield* Effect.forkScoped(protocol.run((id, message) => Effect.gen(function* () {
      if (message._tag === 'Eof') return yield* protocol.end(id)
      assert.deepEqual(Array.from(yield* protocol.clientIds), [id])
      yield* protocol.send(id, record(message.id, 42, { isNotification: true }))
      yield* protocol.send(id, { _tag: 'Exit', requestId: message.id, exit: { _tag: 'Success', value: 20 } })
    })), { startImmediately: true })
    const handle = HttpEffect.toWebHandler(httpEffect)
    const rows = yield* Effect.promise(async () => decode(await (await handle(new Request(base + '/rpc', {
      method: 'POST', headers, body: encode([record('1', 10)])
    }))).text()))
    assert.equal(rows.length, 2)
    assert.equal(rows[1].exit.value, 20)
    return rows[0]
  })).pipe(Effect.provide([RpcSerialization.layerNdjson, HttpServer.layerServices]), Effect.timeout(5000)))
}

let releaseMixed
const server = createServer(async (request, response) => {
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    if (request.url === '/peer' || request.url === '/whole-peer') {
      assert.match(body, /^[1-9][0-9]{0,4}$/)
      await (request.url === '/peer' ? peer : wholePeer)('http://127.0.0.1:' + body + '/rpc')
      response.end('ok')
      return
    }
    if (request.url === '/release') {
      assert.equal(typeof releaseMixed, 'function')
      releaseMixed()
      releaseMixed = undefined
      response.end('ok')
      return
    }
    if (request.url.startsWith('/empty-')) {
      const row = JSON.parse(body)
      assert.equal(row.tag, 'Run')
      observed.push(request.url)
      response.end(request.url === '/empty-json' ? '[]' : '')
      return
    }
    if (request.url.startsWith('/window-')) {
      const framed = request.url === '/window-lines'
      const entries = framed ? decode(body) : JSON.parse(body)
      assert.deepEqual(entries.map(row => row.payload).sort(), [1, 2])
      observed.push(request.url)
      const answers = entries.reverse().map(row => ({ _tag: 'Exit', requestId: row.id,
        exit: { _tag: 'Success', value: row.payload + 10 } }))
      response.end(framed ? encode(answers) : JSON.stringify(answers))
      return
    }
    if (request.url === '/mixed-strict') {
      const entries = JSON.parse(body)
      assert.equal(entries.length, 2)
      const call = entries.find(r => 'id' in r)
      assert.deepEqual(call, { jsonrpc: '2.0', method: 'Run', id: call.id, params: 1 })
      assert.deepEqual(entries.find(r => !('id' in r)), { jsonrpc: '2.0', method: 'Run', params: 2 })
      observed.push('mixed-strict')
      releaseMixed = () => response.end(JSON.stringify([{ jsonrpc: '2.0', id: call.id, result: 11 }]))
      response.writeHead(200).flushHeaders()
      return
    }
    if (request.url === '/reject-strict') {
      assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', method: 'Run', params: 9 })
      observed.push('rejected')
      response.writeHead(503).flushHeaders()
      return
    }
    const rows = decode(body)
    assert.equal(new Set(rows.map(r => r.id)).size, rows.length)
    if (request.url.replace(/\/$/, '') === '/fanout') {
      assert.equal(request.headers['x-transform'], 'wrapped')
      assert.equal(rows.length, 1)
      script(rows[0], response)
      return
    }
    if (request.url === '/slow') {
      const success = (row, value) => ({ _tag: 'Exit', requestId: row.id, exit: { _tag: 'Success', value } })
      if (rows[0].payload === 0) {
        assert.equal(rows.length, 1)
        response.write(encode([{ _tag: 'Chunk', requestId: rows[0].id, values: [6] }]))
        setTimeout(() => response.end(encode([success(rows[0], null)])), 850)
      } else {
        assert.deepEqual(rows.map(row => row.payload).sort(), [1, 2])
        observed.push('delayed')
        response.end(encode(rows.map(row => success(row, row.payload + 10))))
      }
      return
    }
    if (request.url === '/abort') {
      response.on('close', () => { if (!response.writableEnded) observed.push('cancel') })
      response.write(encode([{ _tag: 'Chunk', requestId: rows[0].id, values: [6] }]))
      return
    }
    if (request.url === '/partial') {
      assert.equal(rows.length, 3)
      const id = rows.find(row => row.payload === 1).id
      response.end(encode([{ _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value: 11 } }]))
      observed.push('partial')
      return
    }
    if (request.url === '/strict') {
      assert.equal(rows[0].jsonrpc, '2.0')
      assert.equal(rows[0].method, 'Run')
      if (!('id' in rows[0])) {
        response.on('close', () => { if (!response.writableEnded) observed.push('notification') })
        response.writeHead(202).flushHeaders()
        return
      }
      observed.push('strict')
    } else {
      assert.equal(request.url, '/rpc')
      assert.deepEqual(rows.map(r => r.payload).sort(), [3, 5, 8])
      const fresh = batchParents.length === 1
      assert.equal(new Set(rows.map(r => r.spanId)).size, fresh ? 3 : 2)
      assert.equal(rows.filter(r => r.sampled).length, fresh ? 3 : 1)
      assert.match(request.headers.traceparent, /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
      batchParents.push(request.headers.traceparent)
      observed.push('batch')
    }
    const result = await (request.url === '/rpc' ? app : strict).handler(
      new Request(base + request.url, { method: 'POST', headers: request.headers, body }))
    response.writeHead(result.status, Object.fromEntries(result.headers))
    for await (const chunk of result.body) {
      for (let i = 0; i < chunk.length; i += 13) response.write(chunk.slice(i, i + 13))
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
  await referenceFanout()
  const notice = await referenceNotice()
  const args = process.argv.includes('--miri') ? ['miri', '--test'] : ['test']
  const child = spawn(process.env.DERP || 'bin/derp', [...args, '-I', 'libs/http_api',
    '-I', 'libs/http_client', '-I', 'libs/http_server', 'libs/http_api/tests/rpc_http_protocol.derp',
    '--filter', 'effect_rpc_http_protocol'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)), stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, DERP_RPC_HTTP_PROTOCOL: base }
  })
  let stdout = ''
  child.stdout.on('data', data => { stdout += data })
  const [code] = await once(child, 'close')
  process.stdout.write(stdout)
  assert.equal(code, 0)
  assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('{"_tag":"Request"')).map(JSON.parse), [notice])
  assert.deepEqual(runs, [[1,2,3,4,5,6,7], [1,2,3,4,5,6,7]])
  assert.deepEqual(batchParents, stdout.split('\n').filter(line => line.startsWith('00-')))
  assert.deepEqual(observed.sort(), ['/empty-json','/empty-lines','/window-json','/window-lines','batch','batch','cancel','delayed','mixed-strict','notification','partial','peer','rejected','strict','whole-peer'])
  console.log('PASS scoped HTTP RPC batches, links, cancellation, partial rejection, transforms, fanout, discard and peer notifications')
} finally {
  server.close()
  server.closeAllConnections()
  await Promise.all([app.dispose(), strict.dispose()])
}
