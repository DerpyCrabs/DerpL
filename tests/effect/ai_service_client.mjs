// Model-independent client lifetimes and actual requests in both Effect runtimes.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dirs = args.filter((arg) => arg !== '--miri')
const modules = (dir) => {
  const req = createRequire(resolve(dir, '../package.json'))
  return (name) => import(req.resolve(name))
}
const v4 = modules(dirs[0] ?? 'target/effect-reference/node_modules')
const v3 = modules(dirs[1] ?? 'target/effect-google-reference/node_modules')
const captures = { effect: [], derpl: [] }
const expected = []
const cases = {}
const modes = ['buffered', 'stream', 'take', 'bad', 'rate', 'eof', 'limit']
const fixtures = (provider, model) => {
  if (provider === 'openai') {
    const body = { id: 'resp', created_at: 21, model, ignored: true }
    return { body, frames: [{ type: 'response.future', model }, { type: 'response.incomplete', response: body }] }
  }
  if (provider === 'anthropic') {
    const body = { type: 'message', id: 'm', role: 'assistant', content: [], model, stop_reason: 'end_turn',
      stop_sequence: null, usage: { input_tokens: 4, output_tokens: 2 } }
    return { body, frames: [{ type: 'ping' }, { type: 'message_start', message: body }, { type: 'message_stop' }] }
  }
  const content = { role: 'model', parts: [{ text: 'sample' }] }
  const body = { candidates: [{ index: 0, content }, { index: 1, content, finishReason: 'STOP' }] }
  return { body, frames: [{ candidates: [{ index: 0, content }] }, body] }
}

// Keep the invalid document first on each failing stream so that collection
// and per-event pull both observe the same boundary.
const citation = { type: 'char_location', cited_text: 'a', start_char_index: 0, end_char_index: 1,
  document_index: 0, document_title: null, extra: true }
const blocks = [
  { type: 'text', text: 'answer', citations: [citation], extra: 1 },
  { type: 'thinking', thinking: 'reason', signature: 'sig' },
  { type: 'redacted_thinking', data: 'hidden' },
  { type: 'tool_use', id: 'tool_1', name: 'read', input: { arbitrary: [1, null] }, extra: true },
  { type: 'compaction', content: null, encrypted_content: 'cipher' }
]
const delta = (change) => ({ type: 'content_block_delta', index: 0, delta: change, extra: 1 })
const richClaude = { ...fixtures('anthropic', 'model').body, content: blocks, extra: true,
  usage: { input_tokens: 1, output_tokens: 3, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 1,
    web_fetch_requests: 2, extra: true }, extra: true } }
const richGemini = {
  responseId: 'resp', modelVersion: null, extra: 1,
  candidates: [{ index: 0, finishReason: null, content: { role: 'model', extra: true, parts: [
    { text: 'reply', thought: false, extra: 1 }, { functionCall: { id: null, name: 'test', args: { x: 2 }, extra: 1 } },
    { functionResponse: { name: 'test', response: { y: true } } }, { inlineData: { mimeType: 'image/png', data: 'AQ==' } },
    { executableCode: { language: 'PYTHON', code: '1' } }, { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '1' } }
  ] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.test', title: 'source', extra: 1 } }] },
  safetyRatings: [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'LOW' }] }],
  usageMetadata: { totalTokenCount: 2, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 1 }], extra: 2 }
}
const documents = {
  openai: {
    valid: [], stream: [],
    invalid: [{ id: '1', created_at: 4, model: 'm', output: false }],
    errors: [{ type: 'response.completed', response: { id: null } }]
  },
  anthropic: {
    valid: [richClaude],
    stream: [{ type: 'message_start', message: richClaude }, { type: 'content_block_start', index: 0, content_block: blocks[3] },
      ...[{ type: 'text_delta', text: 'ok', extra: 1 }, { type: 'input_json_delta', partial_json: '{' },
        { type: 'thinking_delta', thinking: 'hmm', estimated_tokens: 1 }, { type: 'signature_delta', signature: 's' },
        { type: 'citations_delta', citation }, { type: 'compaction_delta', content: null }].map(delta),
      { type: 'content_block_stop', index: 0, extra: 2 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null, extra: 3 }, usage: { output_tokens: 3 } },
      { type: 'error', request_id: null, error: { type: 'api_error', message: 'oops', extra: 4 } },
      { type: 'message_stop', extra: 1 }],
    invalid: [{ ...richClaude, stop_sequence: undefined }, { ...richClaude, stop_reason: 'unknown' },
      { ...richClaude, usage: { input_tokens: -1, output_tokens: 1 } },
      ...[{ type: 'text', text: false }, { ...blocks[0], citations: [{ ...citation, document_index: 'bad' }] },
        { ...blocks[1], signature: undefined }, { ...blocks[3], input: [] }, { ...blocks[3], id: 'bad id' },
        { type: 'other' }].map(block => ({ ...richClaude, content: [block] }))],
    errors: [delta({ type: 'text_delta', text: 1 }), delta({ type: 'input_json_delta', partial_json: {} }),
      delta({ type: 'thinking_delta', thinking: 'x', estimated_tokens: false }), delta({ type: 'unknown' }),
      { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 1 } },
      { type: 'message_delta', delta: { stop_reason: null, stop_sequence: null }, usage: {} },
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use' } },
      { type: 'content_block_stop', index: 0.1 }, { type: 'error', request_id: 'r', error: { type: 'other', message: 'x' } }]
  },
  google: {
    valid: [richGemini, { candidates: null, promptFeedback: { blockReason: 'SAFETY', extra: 1 } }],
    stream: [richGemini, { candidates: [{ finishReason: 'STOP' }] }],
    invalid: [{ candidates: [{ index: 1.1 }] }, { candidates: [{ content: { parts: [{ text: 1 }] } }] },
      { candidates: [{ safetyRatings: [{ category: 'bad', probability: 'LOW' }] }] },
      { usageMetadata: { totalTokenCount: '2' } }, { usageMetadata: { promptTokensDetails: [{ modality: 'INVALID' }] } },
      { promptFeedback: { blockReason: 'bad' } }, { candidates: [{ groundingMetadata: { groundingChunks: [{ web: false }] } }] }],
    errors: [{ candidates: [{ finishReason: 'bad' }] }, { candidates: [{ finishReason: 'STOP' }, { index: 'bad' }] },
      ...[{ functionCall: { name: 'f', args: [] } }, { functionResponse: { name: 'f' } }, { fileData: {} },
        { executableCode: { language: 'bad', code: 'abc' } }, { inlineData: { data: false } },
        { thought: 1 }].map(part => ({ candidates: [{ content: { parts: [part] } }] }))]
  }
}
const samples = (provider) => {
  const { valid, stream, invalid, errors } = documents[provider]
  return [
    ...valid.map(body => ({ body, buffered: true })),
    ...(stream.length ? [{ frames: stream }] : []),
    ...invalid.map(body => ({ body, buffered: true, invalid: true })),
    ...errors.map(frame => ({ frames: [frame], invalid: true }))
  ]
}

const server = createServer(async (req, res) => {
  const [, sdk, provider, ...parts] = req.url.split('/')
  const path = '/' + parts.join('/')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const headers = {}
  for (const key of ['authorization', 'x-goog-api-key', 'x-api-key', 'anthropic-version', 'anthropic-beta',
    'openai-organization', 'openai-project', 'x-scoped', 'x-client', 'accept', 'x-wire']) headers[key] = req.headers[key]
  let body
  if (path === '/audio/transcriptions') {
    const form = await new Request('http://localhost', { method: 'POST', headers: req.headers, body: raw }).formData()
    body = []
    for (const [key, value] of form) {
      body.push([key, typeof value === 'string' ? value : [value.name, value.type, [...new Uint8Array(await value.arrayBuffer())]]])
    }
    body.sort(([a], [b]) => a.localeCompare(b))
  } else body = raw.length ? JSON.parse(raw) : null
  captures[sdk].push({ provider, method: req.method, path, headers, body })
  const json = (data, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'trace-1', 'x-tenant-key': 'sensitive' })
    res.end(JSON.stringify(data))
  }
  if (path === '/embeddings') {
    const rows = body.model === 'invalid' ? [{ index: 0, embedding: [false] }] :
      [{ index: 3, embedding: body.encoding_format === 'base64' ? 'AQI=' : [1.5, 2], ignored: 1 }]
    return json({ object: 'list', model: body.model, data: rows, usage: { prompt_tokens: 1, total_tokens: 2, extra: true }, ignored: 9 })
  }
  if (path === '/decisions') return json({ answers: [], usage: { input_tokens: 7 }, extra: true })
  if (path === '/audio/transcriptions') return json({ text: 'note', extra: 2, usage: { type: 'duration', seconds: 1.5, extra: true },
    segments: [{ id: 's1', text: 'note', start: 0, end: 1.5, extra: 2 }] })
  if (path.startsWith('/record/')) return json({ method: req.method })
  if (path.endsWith(':countTokens')) return json({ totalTokens: 7 })
  if (path === '/v1/messages/count_tokens') return json({ input_tokens: 8 })
  if (path === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('id: 42\nevent: probe\ndata: {\n')
    return res.end('data: "x":1}\n\ndata: {"x":2}\n\ndata: {"x":false}\n\n')
  }
  const mode = body.input ?? body.messages?.[0].content ?? body.contents[0].parts[0].text
  if (mode === 'rate') return json({ error: { type: 'rate_limit_error', message: 'busy' } }, 429)
  const sample = mode.startsWith('sample-') ? samples(provider)[Number(mode.slice(7))] : undefined
  const { body: reply, frames } = sample ?? fixtures(provider, body.model ?? 'default-model')
  if (mode === 'buffered' || sample?.buffered) return json(reply)
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'trace-1', 'x-tenant-key': 'sensitive' })
  if (mode === 'bad') return res.end('data: {\n\n')
  const sse = (row) => 'data: ' + JSON.stringify(row) + '\n\n'
  if (mode === 'eof') return res.end(frames.slice(0, -1).map(sse).join(''))
  res.end((sample?.invalid ? frames : [...frames, frames.at(-1)]).map(sse).join(''))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  for (const [provider, prefix] of [['openai', 'OpenAi'], ['anthropic', 'Anthropic'], ['google', 'Google']]) {
    const openai = provider === 'openai'
    const google = provider === 'google'
    const load = google ? v3 : v4
    const { Effect, Stream, Redacted, Config, Schema } = await load('effect')
    const { HttpClient, HttpClientRequest: Request, FetchHttpClient } = await load(google ? '@effect/platform' : 'effect/http')
    const sdk = await load('@effect/ai-' + provider)
    const Client = sdk[prefix + 'Client']
    const Service = Client[prefix + 'Client']
    const Settings = sdk[prefix + 'Config']
    const apiUrl = origin + '/effect/' + provider
    let model = 'base'
    const rewrite = (req, scoped) => {
      if (req.body._tag !== 'Uint8Array') return req
      const value = JSON.parse(new TextDecoder().decode(req.body.body))
      if (scoped) assert.equal(value.trace, 'base')
      const json = google ? Request.bodyUnsafeJson : Request.bodyJsonUnsafe
      return json(req, { ...value, trace: scoped ? 'base+scope' : 'base' })
    }
    const base = (client) => HttpClient.mapRequest(client, (req) => Request.setHeader(rewrite(req, false), 'x-client', model))
    const scoped = (client) => HttpClient.mapRequest(client, (req) => Request.setHeader(rewrite(req, true), 'x-scoped', 'yes'))
    const config = { apiUrl, apiKey: Redacted.make('fixture'), transformClient: base,
      ...(openai ? { organizationId: Redacted.make('org'), projectId: Redacted.make('team') } : {}),
      ...(provider === 'anthropic' ? { apiVersion: '2023-10-12' } : {}) }
    const rows = []
    cases[provider] = { url: origin + '/derpl/' + provider, cases: rows }
    const injected = Effect.map(HttpClient.HttpClient, client =>
      HttpClient.mapRequest(client, Request.setHeader('x-wire', 'injected')))
    const run = (effect, layer) => Effect.runPromise(effect.pipe(Effect.provide(layer),
      Effect.provideServiceEffect(HttpClient.HttpClient, injected), Effect.provide(FetchHttpClient.layer)))
    const exercise = Effect.gen(function*() {
      const client = yield* Service
      const extra = samples(provider).map((sample, i) => ({ mode: 'sample-' + i, ...sample }))
      const standard = modes.map(mode => ({ mode, buffered: mode === 'buffered' || mode === 'rate', invalid: mode === 'bad' }))
      for (const { mode, buffered = false, invalid = false } of [...standard, ...extra]) {
        model = mode === 'buffered' && openai ? 'base' : provider + '-' + mode
        const payload = openai ? { input: mode, ...(model === 'base' ? {} : { model }) }
          : google ? { model, contents: [{ parts: [{ text: mode }], role: 'user' }] }
          : { model, max_tokens: 10, messages: [{ role: 'user', content: mode }] }
        rows.push({ mode, buffered, invalid, payload: JSON.stringify(payload) })
        const input = openai || google ? payload : { payload, params: { 'anthropic-beta': 'probe-2026' } }
        const read = Effect.gen(function*() {
          if (buffered) {
            if (google) return [yield* client.generateContent(input)]
            const [item, response] = yield* (openai ? client.createResponse(input) : client.createMessage(input))
            assert.equal(response.status, 200)
            return [item]
          }
          const stream = google ? client.generateContentStream(input)
            : (yield* (openai ? client.createResponseStream(input) : client.createMessageStream(input)))[1]
          return Array.from(yield* Stream.runCollect(mode === 'take' ? Stream.take(stream, 1) : stream))
        }).pipe(Settings.withClientTransform(scoped))
        if (invalid || mode === 'rate') assert.ok(yield* Effect.flip(read))
        else {
          const docs = yield* read
          if (mode !== 'limit') expected.push(...docs)
          else assert.ok(docs.length > 0) // The tiny event limit belongs to the DerpL case.
        }
        assert.equal(captures.effect.at(-1).headers['x-scoped'], openai || buffered ? 'yes' : undefined)
      }
      if (openai) {
        for (const payload of [{ model: 'emb-a', input: 'text' }, { model: 'emb-b', input: [[3], [1, 2]], encoding_format: 'base64' },
          { model: 'emb-c', input: [1, 2] }, { model: 'emb-d', input: ['x', 'y'], dimensions: 2 }, { model: 'invalid', input: 'test' }, { model: 'wire', input: [1, 'mixed'] }]) {
          model = payload.model
          const read = client.createEmbedding(payload).pipe(Settings.withClientTransform(scoped))
          if (model === 'invalid') assert.ok(yield* Effect.flip(read))
          else expected.push(yield* read)
        }
        model = 'decide'
        expected.push(yield* client.createDecisions({ model, input: 'test', questions: [] }).pipe(Settings.withClientTransform(scoped)))
        expected.push(yield* client.createDecisions({ model, input: 'native', extra: true }).pipe(Settings.withClientTransform(scoped)))
        model = 'transcribe'
        for (const fields of [
          {"model": "transcribe", "timestamp_granularities": ["word", "segment"], "language": "en", "chunking_strategy": {"type": "server_vad", "threshold": 0.5}},
          {"model": "transcribe", "include": ["logprobs", "logprobs"], "temperature": 0, "prompt": "", "known_speaker_names": ["a", "b"], "chunking_strategy": {"type": "server_vad", "threshold": 0, "prefix_padding_ms": -3, "silence_duration_ms": 0}},
          {"model": "transcribe", "language": null, "known_speaker_references": ["data:audio/wav;base64,YQ=="], "extension": {"nested": {"flag": false, "items": [null, "a", [2, 3], {}]}}, "prompt": "A\nB\rC\r\nD"}
        ]) {
          expected.push(yield* client.createTranscription({ ...fields, file: new Blob(['a\0b'], { type: 'audio/wav' }), fileName: 'note.wav' })
            .pipe(Settings.withClientTransform(scoped)))
        }
      }
      model = 'base'
      if (openai) {
        for (const request of [Request.bodyJsonUnsafe(Request.patch('/record/42?dry=true'), { x: 1 }),
          Request.bodyJsonUnsafe(Request.put('/record/42'), { x: 2 }), Request.delete('/record/42')]) {
          const response = yield* client.client.execute(request).pipe(Settings.withClientTransform(scoped))
          expected.push(yield* response.json)
        }
      } else if (google) expected.push(yield* client.client.CountTokens('gemini', { contents: [] }))
      else expected.push(yield* client.client.messagesCountTokensPost({ payload: { model: 'claude', messages: [] } }))
    })
    await run(exercise, Client.layer(config))
    const layer = Client.layerConfig({ apiUrl: Config.succeed(apiUrl), apiKey: Config.succeed(Redacted.make('configured')) })
    if (openai) {
      expected.push(await run(Effect.gen(function*() {
        const client = yield* Service
        const response = yield* client.client.execute(Request.get('/record/config'))
        return yield* response.json
      }), layer))
      continue
    }
    const data = Schema.Struct({ x: Schema.Int })
    const codec = google ? data : Schema.Struct({ event: Schema.String, id: Schema.optional(Schema.String), data: Schema.fromJsonString(data) })
    const error = await run(Effect.flip(Effect.gen(function*() {
      const client = yield* Service
      const request = Request.get('/events')
      const events = google ? client.streamRequest(request, codec) : client.streamRequest(codec)(request)
      return yield* Stream.runCollect(events)
    })), layer)
    assert.equal(error._tag, google ? 'MalformedOutput' : 'SchemaError')
  }
  const count = 40 + Object.keys(documents).reduce((n, p) => n + samples(p).length, 0)
  assert.equal(captures.effect.length, count)
  assert.ok(captures.effect.every(row => row.headers['x-wire'] === 'injected'))
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-service-client-miri' : 'target/ai-service-client'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_service_client']
    : ['test', 'libs/ai', '--filter', 'effect_ai_service_client', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_SERVICE_CASES: JSON.stringify(cases), DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output + JSON.stringify(captures.derpl.at(-1)))
  for (const name of ['preflight', 'http']) assert.ok(output.includes('PASS effect_ai_service_client_' + name), output)
  assert.deepEqual(captures.derpl, captures.effect)
  const actual = output.split('\n').filter((s) => s.startsWith('{"document"')).map((line) => JSON.parse(line).document)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  console.log('PASS', count, 'HTTP exchanges per SDK,', actual.length, 'owned documents, injected client, rewrites, native schemas, auxiliary endpoints')
} finally {
  server.closeAllConnections()
  server.close()
}
