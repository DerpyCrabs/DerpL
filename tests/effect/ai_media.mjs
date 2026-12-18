// Exercise the generated search codecs separately from the permissive Responses
// schema, then compare actual HTTP, multipart and WebSocket traffic over loopback.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [dir = 'target/effect-reference/node_modules', wdir = 'target/effect-ws-reference/node_modules'] =
  process.argv.slice(2).filter(arg => arg !== '--miri')
const req = createRequire(resolve(dir, '../package.json'))
const load = name => import(req.resolve(name))
const { WebSocket, WebSocketServer } = createRequire(resolve(wdir, '../package.json'))('ws')
const { Effect, Duration, Schema, Stream, Redacted } = await load('effect')
const Sse = await load('effect/encoding/Sse')
const { FetchHttpClient } = await load('effect/http')
const { Socket } = await load('effect/socket')
const { TranscriptionModel } = await load('effect/ai')
const { Generated, OpenAiSchema, OpenAiClient, OpenAiTranscriptionModel } = await load('@effect/ai-openai')

const codecs = [Generated.WebSearchToolCall, Generated.InputItem, OpenAiSchema.CreateResponse,
  OpenAiSchema.Response, OpenAiSchema.ResponseStreamEvent, OpenAiSchema.CreateEmbeddingResponse, OpenAiSchema.InputItem]
const cases = []
const expected = []
function check(schema, value, valid = true) {
  const decode = Schema.decodeUnknownSync(codecs[schema])
  if (valid) expected.push(decode(value))
  else {
    assert.throws(() => decode(value))
    expected.push(null)
  }
  cases.push({ schema, value, valid })
}

const search = action => ({ type: 'web_search_call', id: 'ws_123', status: 'completed', action })
const api = { type: 'api', name: 'oai-weather' }
for (const schema of [0, 1]) {
  check(schema, search({ type: 'search', sources: [api] }))
  check(schema, search({ type: 'search', query: 'weather', queries: ['rain'], extra: 1,
    sources: [{ ...api, url: 'strip' }, { type: 'url', url: 'https://example.com', name: 'strip' }] }))
  check(schema, search({ type: 'open_page', url: null, extra: true }))
  check(schema, search({ type: 'find_in_page', pattern: 'rain', url: 'https://example.com', extra: true }))
  for (const source of [{ type: 'url' }, { type: 'api' }, { type: 'api', name: null }, { ...api, type: 'unknown' }]) {
    check(schema, search({ type: 'search', sources: [source] }), false)
  }
  for (const action of [{ type: 'search', sources: null }, { type: 'search', queries: [1] },
    { type: 'find_in_page', url: null }, { type: 'other' }]) check(schema, search(action), false)
  check(schema, { ...search({ type: 'search' }), status: 'unknown' }, false)
}
check(1, { type: 'item_reference', id: 'msg_1' })
check(6, search({ type: 'search', sources: [{ type: 'future' }] }))
check(2, { reasoning: { effort: 'max' } })
check(2, { safety_identifier: 'user-hash-123', prompt_cache_retention: '24h' })
const response = (status = 'completed', output = []) => ({
  id: 'resp_123', object: 'response', model: 'gpt-4o-mini', status, created_at: 1, output
})
const summary = { type: 'summary_text', text: 'thinking' }
check(3, { ...response('completed', [
  { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [
    { type: 'output_text', text: 'hello', annotations: [
      { type: 'url_citation', url: 'https://example.com', start_index: 0, end_index: 5, title: 'example' }] },
    { type: 'refusal', refusal: 'cannot comply' }] },
  { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}', status: 'completed' },
  { id: 'reasoning_1', type: 'reasoning', summary: [summary] }
]), usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } })
for (const status of ['generating', 'failed']) {
  check(3, response('completed', [{ type: 'image_generation_call', id: 'image_1', status, result: null }]))
}

const item = { id: 'ap_1', type: 'apply_patch_call', call_id: 'call_ap',
  operation: { type: 'update_file', path: 'README.md', diff: '@@' } }
const index = (item_id, output_index) => ({ item_id, output_index })
const msg = { ...index('msg_1', 0), content_index: 0 }
const reasoning = { ...index('reasoning_1', 1), summary_index: 0 }
const events = [
  ...['created', 'completed', 'incomplete', 'failed'].map(tag => ({
    type: 'response.' + tag, response: response(tag === 'created' ? 'in_progress' : tag) })),
  ...['added', 'done'].map(tag => ({ type: 'response.output_item.' + tag, item, output_index: 0 })),
  { type: 'response.output_text.delta', ...msg, delta: 'hel' },
  { type: 'response.output_text.annotation.added', ...msg, annotation_index: 0,
    annotation: { type: 'file_path', file_id: 'file_1', index: 0 } },
  ...['added', 'done'].map(tag => ({ type: 'response.reasoning_summary_part.' + tag, ...reasoning, part: summary })),
  { type: 'response.reasoning_summary_text.delta', ...reasoning, delta: '...' },
  { type: 'response.function_call_arguments.delta', ...index('fc_1', 2), delta: '{' },
  { type: 'response.function_call_arguments.done', ...index('fc_1', 2), arguments: '{}' },
  { type: 'response.code_interpreter_call_code.delta', ...index('code_1', 3), delta: 'print' },
  { type: 'response.code_interpreter_call_code.done', ...index('code_1', 3), code: "print('ok')" },
  ...['delta', 'done'].map(tag => ({ type: 'response.apply_patch_call_operation_diff.' + tag, ...index('ap_1', 4), delta: '@@' })),
  { type: 'response.image_generation_call.partial_image', ...index('img_1', 5), partial_image_b64: 'AQID' }
].map((event, i) => ({ ...event, sequence_number: i + 1 }))
for (const event of events) check(4, event)
const nested = { type: 'error', sequence_number: 2, error: {
  type: 'insufficient_quota', code: 'credit_balance_exhausted', message: 'You have no credits remaining.', param: null } }
check(4, { type: 'error', code: 'ERR', message: 'boom', param: null, sequence_number: 1 })
check(4, nested)
check(4, { type: 'error', sequence_number: 3, status: 429, error: { code: 'rate_limited', message: 'Too many requests.', param: null } })
check(4, { type: 'response.completed', sequence_number: 1 }, false)
for (const malformed of [{ type: 'error' }, { type: 'error', error: {}, sequence_number: 3 },
  { type: 'error', error: { code: 'x' }, sequence_number: 3 }]) check(4, malformed, false)
for (const embedding of [[0.1, 0.2], 'AQID']) {
  check(5, { object: 'list', model: 'text-embedding-3-small', data: [{ object: 'embedding', index: 0, embedding }],
    usage: { prompt_tokens: 2, total_tokens: 2 } })
}

const sse = values => values.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('')
const bodies = [
  sse([events[0], { type: 'keepalive', sequence_number: 2, heartbeat: true },
    { type: 'provider.future_event', sequence_number: 3, nested: { ok: true } }, { ...events[1], sequence_number: 4 }]),
  sse([events[0], nested]),
  sse([{ type: 'response.failed', sequence_number: 1, response: { ...response('failed'), id: 'resp_1',
    error: { code: 'server_error', message: 'provider exploded' } } }])
]
for (const body of bodies.slice(0, 2)) {
  const stream = Stream.make(body).pipe(Stream.pipeThroughChannel(Sse.decodeDataSchema(OpenAiSchema.ResponseStreamEvent)))
  const decoded = await Effect.runPromise(Stream.runCollect(stream))
  expected.push(...Array.from(decoded, event => event.data))
}
const verbose = {
  task: 'transcribe', language: 'english', duration: 8.470000267028809,
  text: 'The beach was a popular spot on a hot summer day. People were swimming in the ocean.',
  segments: [{ id: 0, seek: 0, start: 0, end: 3.319999933242798, text: ' The beach was a popular spot on a hot summer day.',
    tokens: [50364, 440, 7534, 390, 257, 3743, 4008, 322, 257, 2368, 4266, 786, 13, 50530],
    temperature: 0, avg_logprob: -0.2860786020755768, compression_ratio: 1.2363636493682861, no_speech_prob: 0.00985 }],
  usage: { type: 'duration', seconds: 9 }
}
const forms = { effect: [], derpl: [] }
let requests = 0
const server = createServer(async (req, res) => {
  const [, sdk, ...path] = req.url.split('/')
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  if (path.join('/') === 'responses') {
    assert.equal(sdk, 'derpl')
    assert.equal(JSON.parse(body).stream, true)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(bodies[requests++])
    return
  }
  assert.equal(path.join('/'), 'audio/transcriptions')
  const form = await new Request('http://localhost', { method: 'POST', headers: req.headers, body }).formData()
  const file = form.get('file')
  assert.equal(form.getAll('file').length, 1)
  form.delete('file')
  forms[sdk].push({ name: file.name, bytes: Array.from(await file.bytes()), fields: [...form] })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(verbose))
})

const sockets = new WebSocketServer({ server })
const sent = { effect: [], derpl: [] }
const closed = []
const expired = []
const item_id = 'item_003'
const committed = { type: 'input_audio_buffer.committed', item_id, previous_item_id: null }
const cleared = { type: 'input_audio_buffer.cleared' }
const delta = delta => ({ type: 'conversation.item.input_audio_transcription.delta', item_id, content_index: 0, delta })
const completed = { type: 'conversation.item.input_audio_transcription.completed', item_id,
  content_index: 0, transcript: 'Hello, how are you?' }
sockets.on('connection', (ws, req) => {
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'realtime?intent=transcription')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  const frames = []
  const index = sent[sdk].push(frames) - 1
  const send = event => ws.send(JSON.stringify(event))
  ws.on('error', () => {})
  const guard = setTimeout(() => {
    expired.push({ sdk, index })
    ws.terminate()
  }, 4000)
  let timer, flushStart
  closed.push(new Promise(resolve => ws.once('close', () => {
    clearInterval(timer)
    clearTimeout(guard)
    resolve(flushStart === undefined ? undefined : performance.now() - flushStart)
  })))
  ws.on('message', raw => {
    const frame = JSON.parse(raw)
    frames.push(frame)
    if (index === 1 && frame.type === 'input_audio_buffer.append') ws.terminate()
    if (index === 3 && frame.type === 'input_audio_buffer.commit') {
      send({ type: 'error', error: { type: 'server_error', code: null, event_id: frame.event_id,
        message: 'The server had an error while processing your request.', param: null } })
    }
    if (frame.type !== 'input_audio_buffer.clear') return
    if (index === 0) {
      for (const event of [{ type: 'session.created' }, { type: 'session.updated' },
        { type: 'input_audio_buffer.speech_started', item_id, audio_start_ms: 320 },
        { type: 'input_audio_buffer.speech_stopped', item_id, audio_end_ms: 1840 },
        committed, delta('Hello,'), delta(' how are'),
        { type: 'error', error: { type: 'invalid_request_error', code: 'input_audio_buffer_commit_empty',
          event_id: 'effect_flush_commit', message: 'Error committing input audio buffer: buffer too small.', param: null } },
        cleared, completed]) send(event)
    } else if (index === 2) {
      send(cleared)
      setTimeout(() => send(committed), 25)
      setTimeout(() => send(completed), 125)
    } else if (index === 3) send(cleared)
    else if (index === 4) {
      flushStart = performance.now()
      send(committed)
      send(cleared)
      timer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) send(delta(' still'))
      }, 40)
    }
  })
})

const nanos = d => d === undefined ? undefined : Number(Duration.toNanosUnsafe(d))
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  await Effect.runPromise(Effect.gen(function* () {
    const client = yield* OpenAiClient.make({ apiUrl: base + '/effect', apiKey: Redacted.make('fixture') })
    const provide = (effect, layer) => effect.pipe(Effect.provide(layer),
      Effect.provideService(OpenAiClient.OpenAiClient, client),
      Effect.provideService(Socket.WebSocketConstructor, (url, opts) => new WebSocket(url, { headers: opts.headers })))
    const model = OpenAiTranscriptionModel.layer({ model: 'whisper-1',
      config: { response_format: 'verbose_json', timestamp_granularities: ['segment'] } })
    for (const audio of [{ mediaType: 'audio/mpeg', data: Uint8Array.of(1, 2, 3) },
      { mediaType: 'audio/webm;codecs=opus', data: 'AQID' }]) {
      const t = yield* provide(TranscriptionModel.transcribe({ audio, language: 'en' }), model)
      const [segment] = t.segments
      expected.push({ text: t.text, language: t.language, duration: nanos(t.duration), billed: nanos(t.usage.audioDuration),
        segment: segment.text, start: nanos(segment.start), end: nanos(segment.end),
        noSpeech: t.metadata.openai.segments[0].no_speech_prob })
    }
    const format = { encoding: 'pcm16', sampleRate: 24000, channels: 1 }
    for (let i = 0; i < 5; i++) {
      const config = i === 0 ? { prompt: 'Effect' } : i === 4 ? { realtime: { flushTimeout: '350 millis' } } : {}
      const layer = OpenAiTranscriptionModel.layerRealtime({ model: 'gpt-4o-transcribe', config })
      const first = Stream.make(Uint8Array.of(1, 2))
      const audio = i === 0 ? Stream.concat(first, Stream.make(Uint8Array.of(3, 4))) :
        i === 1 ? Stream.concat(first, Stream.never) : first
      const run = provide(TranscriptionModel.transcribeLive({ audio, format, language: i === 0 ? 'en' : undefined })
        .pipe(Stream.runCollect), layer)
      if (i === 0 || i === 2) {
        const updates = Array.from(yield* run, ({ id, text, final, start, end }) => ({
          id, text, final, start: nanos(start), end: nanos(end) }))
        assert.equal(updates.length, i === 0 ? 3 : 1)
        assert.equal(updates.at(-1).text, completed.transcript)
        expected.push({ updates })
      } else {
        const e = yield* Effect.flip(run)
        assert.equal(e.reason._tag, i === 3 ? 'InternalProviderError' : 'NetworkError')
        if (i !== 3) assert.equal(e.isRetryable, true)
        expected.push({ updates: [], error: e.reason._tag })
      }
    }
  }).pipe(Effect.provide(FetchHttpClient.layer)))
  assert.deepEqual(forms.effect.map(f => f.name), ['audio.mp3', 'audio.webm'])
  assert.deepEqual(forms.effect[0].fields, [['model', 'whisper-1'], ['response_format', 'verbose_json'],
    ['timestamp_granularities[]', 'segment'], ['language', 'en']])
  const child = spawn(process.env.DERP || 'bin/derp',
    ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'upstream_media_'], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: { ...process.env, DERP_MEDIA_CASES: JSON.stringify(cases), DERP_MEDIA_BASE: base + '/derpl',
        DERP_TARGET_DIR: 'target/ai-media-miri' }
    })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^12 passed, 0 failed$/m)
  assert.match(output, /^PASS upstream_media_wire_schema$/m)
  assert.match(output, /^PASS upstream_media_wire_provider$/m)
  const actual = output.split('\n').filter(line => line.startsWith('{') || line === 'null').map(line => JSON.parse(line))
  assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)))
  assert.equal(requests, 3)
  assert.deepEqual(forms.derpl, forms.effect)
  assert.equal(sent.effect.length, 5)
  assert.deepEqual(sent.derpl, sent.effect)
  const deadlines = (await Promise.all(closed)).filter(ms => ms !== undefined)
  assert.deepEqual(expired, [])
  assert.equal(deadlines.length, 2)
  for (const ms of deadlines) assert.ok(ms >= 250 && ms < 1500, 'flush deadline under continuous traffic: ' + ms)

  console.log('PASS 12 native tests,', cases.length, 'schema cases, 3 SSE streams, 2 multipart recordings and 5 realtime sessions per SDK')
} finally {
  for (const ws of sockets.clients) ws.terminate()
  sockets.close()
  server.closeAllConnections()
  server.close()
}
