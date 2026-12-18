// Compare the real OpenAI Responses WebSocket layer and DerpL over verified WSS.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:https'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const [dir = 'target/effect-reference/node_modules', wdir = 'target/effect-ws-reference/node_modules'] =
  args.filter((s) => s !== '--miri')
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { WebSocket, WebSocketServer } = createRequire(resolve(wdir, '../package.json'))('ws')
const { Effect, Redacted, Stream } = await load('effect')
const { Socket } = await load('effect/socket')
const { Chat, LanguageModel } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel } = await load('@effect/ai-openai')
const temp = mkdtempSync(resolve('target/ai-responses-ca-'))
const certPath = temp + '/loopback.pem'
const keyPath = temp + '/key.pem'
let buffered = 0
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  assert.equal(req.url, '/derpl/responses')
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { input: 'buffered', model })
  buffered++
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id: 'resp_buffered', created_at: 1700000000, model, output: [] }))
})
const sockets = new WebSocketServer({ server })
const captures = { derpl: [], effect: [] }
const connections = { derpl: 0, effect: 0 }
const model = 'gpt-4.1'
const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'thinking' }],
  encrypted_content: 'encrypted-reasoning' }
sockets.on('connection', (ws, req) => {
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.equal(req.headers['openai-organization'], 'org')
  assert.equal(req.headers['openai-project'], 'team')
  const connection = ++connections[sdk]
  ws.on('error', () => {})
  ws.on('message', (frame) => {
    const { type, model: requested, input, previous_response_id: previous, stream, store } = JSON.parse(frame)
    assert.equal(type, 'response.create')
    assert.equal(stream, undefined)
    const raw = typeof input === 'string'
    const prompt = raw ? input : typeof input.at(-1).content === 'string' ? input.at(-1).content : input.at(-1).content[0].text
    const recovery = prompt === 'think' || prompt === 'continue'
    assert.equal(requested, recovery ? 'o3-mini' : model)
    if (prompt === 'think') assert.deepEqual(JSON.parse(frame).include, ['reasoning.encrypted_content'])
    if (prompt === 'continue' && !previous) assert.deepEqual(input.find(item => item.type === 'reasoning'), reasoning)
    const history = raw ? [] : input
    captures[sdk].push({ prompt, history, previous, store, connection })
    const send = (payload, binary = false) => ws.send(JSON.stringify(payload), { binary })
    const missing = { type: 'error', status: 404, error: { code: 'previous_response_not_found', message: 'Expired' } }
    if (previous && prompt === 'missing') return send(missing)
    if (previous && prompt === 'continue') return send({ error: { type: 'api_error', message: 'gRPC error: Response with id=resp_1 not found' } })
    if (previous && prompt === 'legacy') return send({ error: { type: 'api_error', message: 'gRPC error: Response with id=resp_missing not found' } })
    if (prompt === 'rate') return send({ type: 'error', status: 429, error: { code: 'rate_limit_exceeded' } })
    if (prompt === 'quota') return send({ error: { type: 'insufficient_quota_error' } })
    if (prompt === 'auth') return send({ type: 'error', error: { type: 'invalid_api_key_error' } })
    if (prompt === 'service') return send({ error: { type: 'service_unavailable_error' } })
    if (prompt === 'malformed') return ws.send('{')
    if (prompt === 'stalled') {
      const interval = setInterval(() => { if (ws.readyState === WebSocket.OPEN) send({ type: 'response.future' }) }, 20)
      ws.once('close', () => clearInterval(interval))
      return
    }
    const item = { type: 'message', id: 'msg_' + prompt, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
    const response = { object: 'response', status: 'completed', id: prompt === 'think' ? 'resp_1' : 'resp_' + prompt, created_at: 1700000000,
      model: requested, output: [item], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } }
    send({ type: 'response.created', response: { ...response, output: [], status: 'in_progress' }, sequence_number: 0 })
    if (prompt === 'think') {
      send({ type: 'response.output_item.added', output_index: 0, item: { ...reasoning, summary: [], encrypted_content: null } })
      send({ type: 'response.reasoning_summary_text.delta', item_id: reasoning.id, output_index: 0, summary_index: 0, delta: 'thinking' })
      send({ type: 'response.output_item.done', output_index: 0, item: reasoning })
      return send({ type: 'response.completed', response: { ...response, output: [reasoning] } })
    }
    if (prompt === 'cancel') return
    send({ type: 'response.output_item.added', item: { ...item, content: [], status: 'in_progress' }, output_index: 0, sequence_number: 1 })
    send({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'ok', sequence_number: 2 }, true)
    if (prompt === 'late') return send(missing)
    send({ type: 'response.output_item.done', item, output_index: 0, sequence_number: 3 })
    send({ type: 'response.completed', response, sequence_number: 4 })
  })
})

try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=loopback', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' })
  const cert = readFileSync(certPath)
  server.setSecureContext({ cert, key: readFileSync(keyPath) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'https://127.0.0.1:' + server.address().port
  const client = await Effect.runPromise(OpenAiClient.make({ apiUrl: origin + '/effect',
    apiKey: Redacted.make('fixture'), organizationId: Redacted.make('org'), projectId: Redacted.make('team') })
    .pipe(Effect.provide(FetchHttpClient.layer)))
  const language = await Effect.runPromise(OpenAiLanguageModel.make({ model, config: { store: true, max_output_tokens: 4096 } })
    .pipe(Effect.provideService(OpenAiClient.OpenAiClient, client)))
  const program = Effect.gen(function* () {
    const chat = yield* Chat.empty
    const round = (prompt) => Effect.gen(function* () {
      const parts = Array.from(yield* Stream.runCollect(chat.streamText({ prompt })))
      assert.deepEqual(parts.filter((p) => p.type === 'text-delta').map((p) => p.delta), ['ok'])
    })
    for (const prompt of ['seed', 'follow', 'missing', 'legacy', 'after']) yield* round(prompt)
    const raw = (input) => Effect.gen(function* () {
      const [response, events] = yield* client.createResponseStream({ model, input })
      assert.equal(response.status, 200)
      return Array.from(yield* Stream.runCollect(input === 'cancel' ? Stream.take(events, 1) : events))
    })
    assert.equal((yield* raw('raw')).length, 5)
    for (const [input, tag] of [['rate', 'RateLimitError'], ['quota', 'RateLimitError'], ['auth', 'AuthenticationError'], ['service', 'InternalProviderError']])
      assert.equal((yield* Effect.flip(raw(input))).reason._tag, tag)
    assert.equal((yield* raw('cancel')).length, 1)
    yield* round('reopen')
  })
  await Effect.runPromise(program.pipe(Effect.provideService(LanguageModel.LanguageModel, language),
    OpenAiClient.withWebSocketMode, Effect.provideService(OpenAiClient.OpenAiClient, client),
    Effect.provideService(Socket.WebSocketConstructor, (url, opts) => new WebSocket(url, { headers: opts.headers, ca: cert })),
    Effect.timeout('10 seconds')))
  const scoped = Effect.gen(function* () {
    const socket = yield* OpenAiClient.OpenAiSocket
    const [, stream] = yield* socket.createResponseStream({ model, input: 'layer' })
    assert.equal(Array.from(yield* Stream.runCollect(stream)).length, 5)
  })
  await Effect.runPromise(scoped.pipe(Effect.provide(OpenAiClient.layerWebSocketMode),
    Effect.provideService(OpenAiClient.OpenAiClient, client),
    Effect.provideService(Socket.WebSocketConstructor, (url, opts) => new WebSocket(url, { headers: opts.headers, ca: cert })),
    Effect.timeout('10 seconds')))
  await Effect.runPromise(Effect.gen(function* () {
    const chat = yield* Chat.empty
    yield* Stream.runDrain(chat.streamText({ prompt: 'think' }))
    yield* Stream.runDrain(chat.streamText({ prompt: 'continue' }))
  }).pipe(OpenAiClient.withWebSocketMode, Effect.provide(OpenAiLanguageModel.model('o3-mini', { store: true })),
    Effect.provideService(OpenAiClient.OpenAiClient, client),
    Effect.provideService(Socket.WebSocketConstructor, (url, opts) => new WebSocket(url, { headers: opts.headers, ca: cert })),
    Effect.timeout('10 seconds')))
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-socket-miri' : 'target/ai-socket-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_socket']
    : ['test', 'libs/ai', '--filter', 'effect_ai_socket', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, SSL_CERT_FILE: certPath, DERP_AI_SOCKET: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const test of ['wss', 'validation']) assert.ok(output.includes('PASS effect_ai_socket_' + test), output)
  assert.equal(buffered, 1)
  assert.equal(captures.effect.length, 18)
  assert.deepEqual(captures.derpl.slice(0, 18), captures.effect)
  assert.deepEqual(captures.derpl.slice(18).map((r) => r.prompt), ['late', 'stalled', 'malformed', 'last'])
  assert.deepEqual(captures.derpl.slice(0, 7).map((r) => r.previous),
    [undefined, 'resp_seed', 'resp_follow', undefined, 'resp_missing', undefined, 'resp_legacy'])
  const user = text => ({ role: 'user', content: [{ type: 'input_text', text }] })
  const assistant = prompt => ({ type: 'message', id: 'msg_' + prompt, status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: 'ok', annotations: [], logprobs: [] }] })
  assert.deepEqual(captures.derpl.slice(4, 7).map(r => r.history), [
    [user('legacy')],
    [user('seed'), assistant('seed'), user('follow'), assistant('follow'), user('missing'), assistant('missing'), user('legacy')],
    [user('after')]
  ])
  assert.equal(captures.derpl[13].previous, undefined)
  assert.deepEqual(captures.derpl.slice(15, 18).map(r => r.previous), [undefined, 'resp_1', undefined])
  console.log('PASS 18 WSS turns per SDK, encrypted reasoning replay, response ID reuse and recovery, error statuses, cancellation and reconnection, plus 4 DerpL edge cases')
} finally {
  for (const socket of sockets.clients) socket.terminate()
  sockets.close()
  server.close()
  rmSync(temp, { recursive: true, force: true })
}
