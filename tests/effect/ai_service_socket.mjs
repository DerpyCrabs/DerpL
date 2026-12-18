// Exercise OpenAiSocket both directly and as a context override on a live HTTP client.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [dir = 'target/effect-reference/node_modules', wdir = 'target/effect-ws-reference/node_modules'] =
  process.argv.slice(2).filter(s => s !== '--miri')
const req = createRequire(resolve(dir, '../package.json'))
const load = name => import(req.resolve(name))
const { WebSocket, WebSocketServer } = createRequire(resolve(wdir, '../package.json'))('ws')
const { Effect, Redacted, Stream } = await load('effect')
const { Chat, LanguageModel } = await load('effect/ai')
const { Socket } = await load('effect/socket')
const { FetchHttpClient, HttpClient, HttpClientRequest } = await load('effect/http')
const { OpenAiClient, OpenAiConfig, OpenAiLanguageModel } = await load('@effect/ai-openai')
const captures = { effect: [], derpl: [] }
const connections = { effect: 0, derpl: 0 }
const expected = []
const failures = []
const diagnostics = []
const socketDetails = new Set(['usage', 'implicit', 'plan', 'nullCode', 'nullType', 'mapped', 'api'])
const labels = e => [e.module, e.method, e.reason._tag, e.isRetryable]
const model = 'gpt-4.1'
function record(request, body, connection) {
  const [, sdk, path] = request.url.split('/')
  const headers = request.headers
  assert.equal(headers.authorization, 'Bearer fixture')
  assert.equal(headers['openai-organization'], 'org')
  assert.equal(headers['openai-project'], 'team')
  assert.equal(headers['x-base'], 'base')
  captures[sdk].push({ path, connection, scope: headers['x-scope'], body })
}
const result = input => ({ id: 'resp_' + input, created_at: 1700000000, model, ignored: true })
const server = createServer(async (req, res) => {
  let text = ''
  for await (const chunk of req) text += chunk
  const body = JSON.parse(text)
  record(req, body, null)
  if (['bad', 'bad-embedding', 'malformed', 'usage-http'].includes(body.input)) {
    const malformed = body.input === 'malformed'
    const limited = body.input === 'usage-http'
    res.writeHead(malformed ? 200 : limited ? 429 : 400, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(malformed ? { invalid: 'response' } : { error: limited ? usage : { message: 'Bad request' } }))
  }
  if (body.input === 'oversized') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end('data: ' + 'x'.repeat(10 * 1024 * 1024 + 1))
  }
  if (body.input === 'failed-open') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: ' + JSON.stringify({ type: 'response.failed', sequence_number: 1, response: result(body.input) }) + '\n\n')
    return
  }
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"type":"response.future","http":true}\n\ndata: [DONE]\n\n')
  } else {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body.input === 'embed'
      ? { object: 'list', data: [{ object: 'embedding', embedding: [1, 0], index: 0 }], model: 'vectors' }
      : result(body.input)))
  }
})
const sockets = new WebSocketServer({ server })
const usage = { type: 'usage_limit_reached', message: 'Usage limit reached', resets_at: 1800000000,
  plan_type: 'pro', limit_window_minutes: 300 }
const errors = {
  stale: { type: 'error', status: 404, error: { code: 'previous_response_not_found' } },
  legacy: { error: { type: 'api_error', code: null, message: 'gRPC error: Response with id=resp_1 not found' } },
  flat: { type: 'error', code: 'rate_limit_error', param: null, message: 'slow down' },
  null: { error: { type: 'invalid_api_key_error', code: null } },
  empty: { error: { type: 'invalid_api_key_error', code: '' } },
  permission: { status: 403, error: { type: 'rate_limit_error', code: 'denied' } },
  unknown: { type: 'error', status: 409, error: { code: 'conflict' } },
  usage: { type: 'error', status: 429, error: usage },
  implicit: { type: 'error', error: usage },
  plan: { type: 'error', status: 429, error: { type: 'usage_limit_reached', plan_type: 'pro' } },
  nullCode: { type: 'error', status: 429, error: { ...usage, code: null } },
  nullType: { type: 'error', status: 429, error: { ...usage, type: null } },
  mapped: { type: 'error', error: { ...usage, type: 'rate_limit_error' } },
  api: { type: 'error', error: { type: 'api_error' } },
  invalid: { type: 'error', code: 'invalid_request_error', message: 'bad', param: null },
  refused: { error: { type: 'api_error', message: 'gRPC error: permission denied' } },
  rejected: { error: { type: 'invalid_request_error', message: 'bad request' } }
}
sockets.on('connection', (ws, req) => {
  const sdk = req.url.split('/')[1]
  const connection = ++connections[sdk]
  ws.on('error', () => {})
  ws.on('message', raw => {
    const body = JSON.parse(raw)
    assert.equal(body.type, 'response.create')
    assert.equal(body.stream, undefined)
    const send = (payload, binary = false) => ws.send(JSON.stringify(payload), { binary })
    if (Array.isArray(body.input)) {
      const history = body.input.map(item => [item.role, typeof item.content === 'string' ? item.content : item.content[0].text])
      record(req, { model: body.model, history, previous: body.previous_response_id, store: body.store }, connection)
      const input = history.at(-1)[1]
      if (input === 'missing' && body.previous_response_id) return send(errors.stale)
      const item = { type: 'message', id: 'msg_' + input, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
      const response = { ...result(input), output: [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
      send({ type: 'response.created', response: { ...response, output: [] } })
      send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } })
      send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'ok' })
      send({ type: 'response.output_item.done', output_index: 0, item })
      return send({ type: 'response.completed', response })
    }
    record(req, body, connection)
    const input = body.input ?? 'empty-request'
    if (Object.hasOwn(errors, input)) return send(errors[input])
    if (input === 'broken') return ws.close(1011, 'provider disconnected')
    if (input === 'noise') {
      ws.send('{')
      send({ type: 'response.completed', response: {} })
      send({ type: 'error', error: { code: 42 } })
      send({ error: { code: 'rate_limit_error' }, status: '429' })
    }
    send({ type: 'response.future', input, nested: { flag: true } }, true)
    if (input === 'partial' || input === 'limited') return
    const type = input === 'failed' ? 'response.failed' : input === 'second' ? 'response.incomplete' : 'response.completed'
    send({ type, response: result(input), ignored: true })
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const header = (name, value) => client => HttpClient.mapRequest(client, HttpClientRequest.setHeader(name, value))
  const client = await Effect.runPromise(OpenAiClient.make({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture'),
    organizationId: Redacted.make('org'), projectId: Redacted.make('team'), transformClient: header('x-base', 'base')
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  const language = await Effect.runPromise(OpenAiLanguageModel.make({ model, config: { store: true, max_output_tokens: 4096 } })
    .pipe(Effect.provideService(OpenAiClient.OpenAiClient, client)))
  const collect = ([response, stream], take = false) => Effect.gen(function* () {
    assert.equal(response.status, 200)
    expected.push(...Array.from(yield* Stream.runCollect(take ? Stream.take(stream, 1) : stream)))
  })
  const run = program => Effect.runPromise(program.pipe(
    Effect.provideService(LanguageModel.LanguageModel, language),
    Effect.provideService(OpenAiClient.OpenAiClient, client),
    Effect.provideService(Socket.WebSocketConstructor, (url, opts) => new WebSocket(url, { headers: opts.headers })),
    Effect.timeout('10 seconds')))
  const program = Effect.gen(function* () {
    yield* client.createResponseStream({ input: 'never' })
    const later = yield* client.createResponseStream({ model: 'two', input: 'second' })
    yield* collect(yield* client.createResponseStream({ model: 'one', input: 'noise', extension: 7 }))
    yield* collect(later)
    yield* collect(yield* client.createResponseStream({}))
    yield* collect(yield* client.createResponseStream({ input: 'failed' }))
    expected.push((yield* client.createResponse({ model: 'three', input: 'buffered' }))[0])
    expected.push(yield* client.createEmbedding({ input: 'embed', model: 'vectors' }))
    for (const input of [...Object.keys(errors), 'broken']) {
      const [, stream] = yield* client.createResponseStream({ input })
      const error = yield* Effect.flip(Stream.runCollect(stream))
      const row = { failure: error.reason._tag, retry: error.isRetryable }
      if (input !== 'broken') {
        row.code = error.reason.metadata.code ?? ''
        row.kind = error.reason.metadata.type ?? ''
      }
      if (socketDetails.has(input)) {
        const { metadata, http } = error.reason
        assert.deepEqual(metadata, errors[input].error)
        assert.deepEqual(JSON.parse(http.body), metadata)
        diagnostics.push({ labels: labels(error), metadata, body: JSON.parse(http.body) })
      }
      failures.push(row)
    }
    yield* collect(yield* client.createResponseStream({ input: 'partial' }), true)
    yield* collect(yield* client.createResponseStream({ input: 'resumed' }))
    const chat = yield* Chat.empty
    for (const prompt of ['seed', 'missing', 'again']) {
      const parts = Array.from(yield* Stream.runCollect(chat.streamText({ prompt })))
      assert.deepEqual(parts.filter(p => p.type === 'text-delta').map(p => p.delta), ['ok'])
    }
  })
  await run(program.pipe(OpenAiClient.withWebSocketMode, OpenAiConfig.withClientTransform(header('x-scope', 'active'))))
  await run(Effect.gen(function* () {
    for (const op of [client.createResponse({ input: 'bad' }), client.createResponse({ input: 'malformed' }),
      client.createResponseStream({ input: 'usage-http' }), client.createEmbedding({ input: 'bad-embedding', model: 'invalid-model' })]) {
      const error = yield* Effect.flip(op)
      const row = { labels: labels(error) }
      if (error.reason._tag === 'RateLimitError') {
        row.body = JSON.parse(error.reason.http.body)
        assert.deepEqual(row.body, { error: usage })
      }
      diagnostics.push(row)
    }
    const [, oversized] = yield* client.createResponseStream({ input: 'oversized' })
    const invalid = yield* Effect.flip(Stream.runDrain(oversized))
    assert.equal(invalid.reason._tag, 'InvalidResponseError')
    assert.equal(invalid.isRetryable, false)
    diagnostics.push({ labels: labels(invalid) })
    yield* collect(yield* client.createResponseStream({ input: 'failed-open' }))
    yield* collect(yield* client.createResponseStream({ input: 'restored' }))
  }).pipe(Effect.scoped))
  await run(Effect.gen(function* () {
    const socket = yield* OpenAiClient.OpenAiSocket
    yield* collect(yield* socket.createResponseStream({ input: 'layer' }))
  }).pipe(Effect.provide(OpenAiClient.layerWebSocketMode)))
  assert.equal(captures.effect.length, 38)
  assert.deepEqual(captures.effect.filter(c => c.body.history).map(c => c.body.previous),
    [undefined, 'resp_seed', undefined, 'resp_missing'])
  assert.ok(captures.effect.slice(0, -8).every(c => c.scope === 'active'))
  const child = spawn(process.env.DERP || 'bin/derp', ['miri', '--test', 'libs/ai/tests/service_client.derp',
    ...['ai', 'http_client', 'websocket', 'tls', 'compress', 'persistence'].flatMap(lib => ['-I', 'libs/' + lib]),
    '--filter', 'effect_ai_service_socket'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_SERVICE_SOCKET: origin + '/derpl', DERP_TARGET_DIR: 'target/ai-service-socket-miri' }
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  assert.ok(output.includes('PASS effect_ai_service_socket'), output)
  assert.equal(captures.derpl.at(-1).body.input, 'limited')
  assert.deepEqual(captures.derpl.slice(0, -1), captures.effect)
  const replaced = captures.derpl.filter(c => ['invalid', 'refused', 'rejected', 'broken'].includes(c.body.input))
  assert.equal(new Set(replaced.map(c => c.connection)).size, 4)
  const details = output.split('\n').filter(line => line.startsWith('{"diagnostic":')).map(line => JSON.parse(line))
  assert.equal(details.length, Object.keys(errors).length + 5)
  const observed = []
  for (const [i, { diagnostic: error, retry }] of details.entries()) {
    const { reason, method } = error
    const row = { labels: [error.module, method, reason._tag, retry] }
    if (i < Object.keys(errors).length) {
      if (!socketDetails.has(Object.keys(errors)[i])) continue
      row.metadata = reason.metadata
      row.body = JSON.parse(reason.http.body)
    } else {
      assert.doesNotMatch(JSON.stringify(error), /fixture|"org"|"team"/)
      if (reason._tag === 'RateLimitError') row.body = JSON.parse(reason.http.body)
    }
    observed.push(row)
  }
  assert.deepEqual(observed, diagnostics)
  const rows = output.split('\n').filter(line => /^\{"(document|failure)"/.test(line)).map(line => JSON.parse(line))
  assert.deepEqual(rows.filter(r => r.failure), failures)
  assert.deepEqual(rows.filter(r => r.document).map(r => r.document), JSON.parse(JSON.stringify(expected)))
  console.log('PASS 29 socket turns and 9 HTTP calls per SDK, ' + expected.length + ' documents, ' + failures.length + ' failures')
} finally {
  for (const socket of sockets.clients) socket.terminate()
  sockets.close()
  server.close()
}
