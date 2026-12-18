// DerpL uses the live OTLP exporter. The reference annotations come from
// the real Effect provider spans, observed by CurrentSpanTransformer.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find((s) => s !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = (name) => import(req.resolve(name))
const { Effect, Layer, Redacted, Schema, Stream, String: Strings } = await load('effect')
const { LanguageModel, Telemetry, Tool, Toolkit, ResponseIdTracker, Prompt } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const expected = new Map()
const requests = { effect: [], derpl: [] }
const traces = []
const extension = Telemetry.addSpanAttributes('custom', Strings.camelToSnake)
const fieldsOf = span => Object.fromEntries([...span.attributes].filter(([key]) =>
  /^(gen_ai|effect\.ai|openai|custom)\./.test(key)))
function capture({ span, response }) {
  if (span.name === 'LanguageModel.generateObject') {
    expected.set('object', fieldsOf(span))
    return
  }
  const size = response.filter((part) => part.type === 'text-delta').reduce((n, part) => n + part.delta.length, 0)
  assert.equal(size, 5)
  if (span.attributes.get('gen_ai.provider.name') === 'openai') extension(span, { textBytes: size, ignored: null })
  const fields = fieldsOf(span)
  expected.set(fields['gen_ai.provider.name'], fields)
}

function frames(name, model) {
  if (name === 'anthropic') {
    return [
      { type: 'message_start', message: { id: 'm', type: 'message', model, role: 'assistant', content: [],
        usage: { input_tokens: 4, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
        stop_sequence: null, stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]
  }
  const item = { type: 'message', id: 'm', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: 'hello', annotations: [] }] }
  const response = { object: 'response', service_tier: 'priority', status: 'completed', created_at: 1700000000, id: 'resp', model,
    output: [item], usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7,
      input_tokens_details: { cached_tokens: 1 }, output_tokens_details: { reasoning_tokens: 0 } } }
  return [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: item.id, content_index: 0, output_index: 0, delta: 'hello' },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const data = Buffer.concat(chunks).toString()
  const body = JSON.parse(data)
  const [, sdk, provider] = req.url.split('/')
  if (provider === 'v1') {
    assert.equal(req.url, '/derpl/v1/traces')
    assert.doesNotMatch(data, /sensitive|Bearer|fixture|hello/)
    traces.push(...body.resourceSpans[0].scopeSpans[0].spans)
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end('{}')
  }
  if (provider === 'embeddings') {
    assert.equal(body.encoding_format, 'float')
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 4 } }))
  }
  const { model, stream, temperature, top_p, top_k, max_tokens, max_output_tokens, stop_sequences, thinking, service_tier } = body
  requests[sdk].push({ model, stream, temperature, top_p, top_k, max_tokens, max_output_tokens, stop_sequences, thinking, service_tier })
  if (body.text?.format?.type === 'json_schema') {
    const reply = frames(provider, model).at(-1).response
    reply.output[0].content[0].text = '{"x":4}'
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(reply))
  }
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    if (provider === 'anthropic') {
      const first = frames(provider, model)[0].message
      return res.end(JSON.stringify({ ...first, content: [{ type: 'text', text: 'hello' }], stop_reason: 'stop_sequence',
        stop_sequence: 'halt', usage: { ...first.usage, output_tokens: 3 } }))
    }
    const last = frames(provider, model).at(-1).response
    return res.end(JSON.stringify({ ...last, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(provider, model)) {
    if (provider === 'anthropic') res.write('event: ' + event.type + '\n')
    res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
function attrs(span) {
  assert.equal(span.kind, 3)
  assert.equal(span.droppedAttributesCount ?? 0, 0)
  return Object.fromEntries(span.attributes.map(({ key, value }) => [key, 'intValue' in value
    ? Number(value.intValue) : 'arrayValue' in value ? value.arrayValue.values.map((v) => v.stringValue)
    : value.stringValue ?? value.doubleValue ?? value.boolValue]))
}
try {
  for (const [provider, name, model, config] of [
    ['openai', 'OpenAi', 'gpt-4.1', { store: false, service_tier: 'auto', max_output_tokens: 512, temperature: 0 }],
    ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 512, top_k: 12, stop_sequences: ['halt', 'end'] }],
  ]) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config })
      .pipe(Layer.provide(client))
    await Effect.runPromise(Stream.runCollect(LanguageModel.streamText({ prompt: 'sensitive' })).pipe(
      Effect.provide(layer), Effect.provideService(Telemetry.CurrentSpanTransformer, capture)))
    if (provider === 'openai') {
      const schema = Schema.Struct({ x: Schema.Int })
      await Effect.runPromise(LanguageModel.generateObject({ prompt: 'sensitive', schema, objectName: 'result' }).pipe(
        Effect.provide(layer), Effect.provideService(Telemetry.CurrentSpanTransformer, capture)))
    }
    const thinking = { type: 'enabled', budget_tokens: 1024 }
    const buffered = provider === 'anthropic' ? sdk.AnthropicLanguageModel.layer({ model, config: { max_tokens: 2048, thinking } })
      .pipe(Layer.provide(client)) : layer
    await Effect.runPromise(LanguageModel.generateText({ prompt: 'sensitive' }).pipe(
      Effect.provide(buffered), Effect.provideService(Telemetry.CurrentSpanTransformer, ({ span }) => {
        if (provider === 'openai') {
          sdk.OpenAiTelemetry.addGenAIAnnotations(span, { openai: { response: { systemFingerprint: 'fp-local' } } })
        } else {
          sdk.AnthropicTelemetry.addGenAIAnnotations(span, { anthropic: {
            response: { stopReason: 'stop_sequence' },
          } })
        }
        expected.set(provider + '-buffered', fieldsOf(span))
      })))
  }
  assert.equal(expected.size, 5)
  const manual = await manualFields()
  const native = await nativeTrace()
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-telemetry-miri' : 'target/ai-telemetry-asan'
  const test = ['tests/effect/ai_telemetry.derp', '-I', 'libs/ai', '-I', 'libs/http_client', '-I', 'libs/websocket',
    '-I', 'libs/tls', '-I', 'libs/compress', '-I', 'libs/opentelemetry',
    ...['persistence', 'sql', 'postgres', 'sqlite'].flatMap(name => ['-I', 'libs/' + name]),
    '-lpq', '-lsqlite3', '-lcurl', '-lssl', '-lcrypto', '-lz', '-ldeflate']
  const child = spawn(process.env.DERP || 'bin/derp', miri ? ['miri', '--test', ...test]
    : ['test', ...test, '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_TELEMETRY: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_telemetry_http$/m)
  for (const line of output.split(/\r?\n/)) if (line.startsWith('PASS ')) console.log(line)
  assert.deepEqual(requests.derpl, [requests.effect[0], requests.effect[0], requests.effect[0], ...requests.effect.slice(1)])
  assert.equal(traces.length, 30)
  const [openai, generated, cancelled, object, short, anthropic, thinking, embeddings] = traces
  assert.deepEqual(attrs(short), expected.get('openai-buffered'))
  assert.deepEqual(attrs(thinking), expected.get('anthropic-buffered'))
  assert.deepEqual(attrs(short)['gen_ai.response.finish_reasons'], ['max_output_tokens'])
  assert.deepEqual(attrs(thinking)['gen_ai.response.finish_reasons'], ['stop_sequence'])
  assert.equal(attrs(openai)['openai.request.service_tier'], 'auto')
  assert.equal(attrs(openai)['openai.response.service_tier'], 'priority')
  assert.equal(attrs(cancelled)['openai.response.service_tier'], undefined)
  assert.equal(object.name, 'LanguageModel.generateObject')
  assert.deepEqual(attrs(object), expected.get('object'))
  for (const [span, provider] of [[openai, 'openai'], [anthropic, 'anthropic']]) {
    assert.equal(span.name, 'LanguageModel.streamText')
    assert.deepEqual(attrs(span), expected.get(provider))
  }
  assert.equal(generated.name, 'LanguageModel.generateText')
  assert.deepEqual(attrs(generated), expected.get('openai'))
  assert.equal(cancelled.status.code, 2)
  assert.equal(attrs(cancelled)['gen_ai.response.id'], 'resp')
  assert.equal(attrs(cancelled)['gen_ai.usage.input_tokens'], undefined)
  const embedding = {}
  Telemetry.addGenAIAnnotations({ attribute: (name, value) => { embedding[name] = value } }, {
    provider: { name: 'openai' }, request: { model: 'text-embedding-3-small', encodingFormats: ['float'] },
    operation: { name: 'embeddings' }, usage: { inputTokens: 4, outputTokens: null },
  })
  assert.equal(embeddings.name, 'EmbeddingModel.embedMany')
  assert.deepEqual(attrs(embeddings), embedding)
  assert.deepEqual(traces.slice(8, 11).map(attrs), manual)
  assert.deepEqual(traces.slice(11, 14).map(span => [span.name, attrs(span)]), native)
  const names = ['anthropic', 'aws.bedrock', 'azure.ai.inference', 'azure.ai.openai', 'cohere',
    'deepseek', 'gcp.gemini', 'gcp.gen_ai', 'gcp.vertex_ai', 'groq', 'ibm.watsonx.ai',
    'mistral_ai', 'moonshot_ai', 'openai', 'perplexity', 'x_ai']
  const formats = ['text', 'json', 'image', 'speech']
  assert.deepEqual(traces.slice(14).map(attrs), names.map((name, i) => {
    const values = {}
    Telemetry.addGenAIAnnotations({ attribute: (key, value) => { values[key] = value } },
      { provider: { name }, output: { type: formats[i % formats.length] } })
    return values
  }))
  console.log('PASS 30 AI spans, provider and native request options, incremental transforms, OTLP extensions, cancellation, embeddings', output.match(/sizes: .+/)?.[0])
} finally {
  server.closeAllConnections()
  server.close()
}

async function manualFields() {
  const request = {}
  const extra = {}
  const write = target => ({ attribute: (name, value) => { target[name] = value } })
  Telemetry.addGenAIAnnotations({
    provider: { name: 'custom' }, operation: { name: 'text_completion' }, output: { type: 'speech' },
    request: { model: 'request-model', temperature: 0, topK: 0, topP: 0.5, maxTokens: 0,
      frequencyPenalty: -1, presencePenalty: 0, seed: 0, stopSequences: ['', 'END'], encodingFormats: [] },
    response: { id: 'id', model: 'actual', finishReasons: ['stop', 'length'] },
  })(write(request))
  const span = write(extra)
  const { AnthropicTelemetry } = await load('@effect/ai-anthropic')
  AnthropicTelemetry.addGenAIAnnotations(span, {
    usage: { inputTokens: 0, outputTokens: 0 },
    anthropic: { request: { extendedThinking: true, thinkingBudgetTokens: 1024 } },
  })
  const custom = Telemetry.addSpanAttributes('extra', key => 'raw_' + key)
  custom(span, { flagValue: false, absent: null, empty: '', count: 9 })
  custom(span, { count: 0, skipped: undefined })
  Telemetry.addSpanAttributes('extra', Strings.camelToSnake)(span, { phaseID: 4 })
  Telemetry.addSpanAttributes('', Strings.camelToSnake)(span, { '': false })
  const empty = {}
  const target = write(empty)
  Telemetry.addGenAIAnnotations(target, { response: { id: 'initial' }, provider: { name: 'before' } })
  const { OpenAiTelemetry } = await load('@effect/ai-openai')
  OpenAiTelemetry.addGenAIAnnotations({
    provider: { name: '' }, operation: { name: '' }, output: { type: '' },
    request: { model: '' }, response: { id: null, model: '' },
    openai: { request: { serviceTier: '' }, response: { serviceTier: 'future', systemFingerprint: '' } }
  })(target)
  AnthropicTelemetry.addGenAIAnnotations(target, { anthropic: {
    request: { extendedThinking: false, thinkingBudgetTokens: 0 }, response: { stopReason: 'vendor_stop' }
  } })
  return [request, extra, empty]
}

async function nativeTrace() {
  const rows = []
  const meta = { type: 'response-metadata', id: 'original', modelId: 'native' }
  const finish = { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 2 } } }
  function open({ span, responseFormat }) {
    assert.equal(span.attributes.get('gen_ai.output.type'), responseFormat.type)
    span.attribute('custom.open', true)
    Telemetry.addGenAIAnnotations(span, {
      response: { id: meta.id, model: meta.modelId, finishReasons: [finish.reason] },
      usage: { inputTokens: 1, outputTokens: 2 },
    })
  }
  const model = await Effect.runPromise(LanguageModel.make({
    generateText: request => {
      open(request)
      const text = request.responseFormat.type === 'json' ? '{"x":4}' : 'answer'
      return Effect.succeed([meta, { type: 'text', text }, finish])
    },
    streamText: request => {
      open(request)
      return Stream.make(meta, { type: 'text-start', id: 'a' }, { type: 'text-delta', id: 'a', delta: 'answer' },
        { type: 'text-end', id: 'a' }, finish)
    },
  }))
  const tracker = await Effect.runPromise(ResponseIdTracker.make)
  const capture = ({ span, toolChoice, tools, incrementalPrompt, previousResponseId }) => {
    span.attribute('custom.active', span.status._tag === 'Started')
    span.attribute('custom.disabled', toolChoice === 'none')
    span.attribute('custom.tools', tools.length)
    if (incrementalPrompt) {
      span.attribute('custom.suffix', incrementalPrompt.content.length)
      span.attribute('custom.previous', previousResponseId === meta.id)
    }
    Telemetry.addGenAIAnnotations(span, { response: { id: 'overwritten' } })
    rows.push([span.name, fieldsOf(span)])
  }
  const run = task => Effect.runPromise(task.pipe(
    Effect.provideService(ResponseIdTracker.ResponseIdTracker, tracker),
    Effect.provideService(Telemetry.CurrentSpanTransformer, capture)))
  const seed = Prompt.make('start')
  await run(model.generateText({ prompt: seed }))
  const prompt = Prompt.fromMessages([...seed.content, Prompt.makeMessage('assistant', {
    content: [Prompt.makePart('text', { text: 'answer' })],
  }), ...Prompt.make('follow').content])
  const toolkit = Toolkit.make(Tool.make('ping'), Tool.make('hidden'))
  const handlers = toolkit.toLayer({ ping: () => Effect.void, hidden: () => Effect.void })
  await run(Stream.runDrain(model.streamText({ prompt, toolkit, toolChoice: { mode: 'auto', oneOf: ['ping'] },
    disableToolCallResolution: true, concurrency: 2 })).pipe(Effect.provide(handlers)))
  await run(model.generateObject({ prompt, objectName: 'result', toolChoice: 'none', schema: Schema.Struct({ x: Schema.Int }) }))
  assert.equal(rows[1][1]['custom.tools'], 1)
  assert.equal(rows[1][1]['custom.suffix'], 1)
  assert.equal(rows[2][1]['custom.previous'], true)
  return rows
}
