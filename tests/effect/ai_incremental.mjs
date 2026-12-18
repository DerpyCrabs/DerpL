// Test the installed ResponseIdTracker through OpenAI Responses. Both clients
// share the exact same loopback server and deterministic stored response IDs.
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
import { identityTrace, providerTrace } from './ai_tracker.mjs'
const core = await load('effect')
const ai = await load('effect/ai')
const identities = await identityTrace(core,ai)
const providerHooks = await providerTrace(core,ai)
const { Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { Chat, Tool, Toolkit, ResponseIdTracker } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel, OpenAiTool } = await load('@effect/ai-openai')
const model = 'gpt-4.1'
const captures = { effect: [], derpl: [] }
const hosted = [
  { type: 'web_search_call', id: 'ws_1', status: 'completed',
    action: { type: 'search', query: 'published', sources: [{ type: 'url', url: 'https://example.org' }] } },
  { type: 'code_interpreter_call', id: 'ci_1', container_id: 'box_1', code: 'print("ok")\n',
    status: 'completed', outputs: [{ type: 'logs', logs: 'ok\n' }] },
  { type: 'file_search_call', id: 'fs_1', queries: ['source'], status: 'completed',
    results: [{ file_id: 'file-1', text: 'partial', score: 0.75 }] },
  { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: 'YWJj' },
]
const text = (m) => typeof m.content === 'string' ? m.content : m.content[0].text
const previous = {
  follow: 'seed', reject: 'follow', 'reject-stream': 'reject', fresh: 'reject-stream',
  'tool-answer': 'tool', repeat: 'tool-answer', auth: 'tool-answer',
  pre: 'clear', latest: 'pre', post: 'latest', cancel: 'foreign',
}
const eventRequests = { effect: [], derpl: [] }
const scenarios = ['begin', 'before', 'after', 'failure', 'absent', 'cancelled', 'malformed', 'continue']
function streamEvents(sdk, input, id, res) {
  const suffix = input.map(text)
  const prompt = suffix.at(-1)
  eventRequests[sdk].push([prompt, id, suffix])
  if (prompt === 'expired') {
    assert.equal(id, 'resp_remote')
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { code: 'previous_response_not_found', type: 'invalid_request_error',
      param: 'previous_response_id', message: 'Unknown response' } }))
  }
  const response = { id: 'resp_' + prompt, model, created_at: 1700000000, output: [] }
  const item = { type: 'message', id: 'msg_' + prompt, status: 'completed', role: 'assistant', content: [] }
  const error = { code: 'invalid_request_error', message: 'in-band', param: null, extra: 'discard' }
  const usage = { input_tokens: 7, output_tokens: 4, total_tokens: 11,
    input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1 } }
  const events = [{ type: 'response.created', response }]
  if (prompt === 'remote') {
    const call = { type: 'mcp_call', id: 'call', name: 'read', arguments: '{}', server_label: 'docs', output: 'yes' }
    events.push({ type: 'response.output_item.added', output_index: 0, item: call },
      { type: 'response.output_item.done', output_index: 0, item: call },
      { type: 'response.completed', response: { ...response, output: [call] } })
  } else {
    if (!['before', 'absent', 'malformed'].includes(prompt)) {
      events.push({ type: 'response.output_item.added', output_index: 0, item },
        { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'ok' })
    }
    if (['before', 'after'].includes(prompt)) events.push({ type: 'error', ...error })
    if (['failure', 'absent', 'cancelled'].includes(prompt)) {
      events.push({ type: 'response.failed', response: { ...response, usage, service_tier: 'priority',
        error: prompt === 'absent' ? null : error } })
    }
    if (prompt === 'malformed') events.push({ type: 'error', code: null, message: 'missing param' })
    if (prompt === 'continue') events.push({ type: 'error', status: 400, error, extra: true })
    if (['begin', 'continue'].includes(prompt)) events.push({ type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { ...response, usage } })
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(events.map((e, sequence_number) => 'data: ' + JSON.stringify({ ...e, sequence_number }) + '\n\n').join('') +
    (prompt === 'after' ? 'data: [DONE]\n\n' : ''))
}

function project({ type, id, delta, error, reason, usage, response, metadata }) {
  return { type, id, delta, error, reason, usage, status: response?.status, tier: metadata?.openai?.serviceTier }
}
async function errorParts(run) {
  const chat = await run(Chat.empty)
  const expected = []
  for (const prompt of scenarios) {
    const events = []
    const result = await run(Stream.runForEach(chat.streamText({ prompt }), part => {
      events.push(project(part))
      return prompt === 'cancelled' && part.type === 'error' ? Effect.fail('cancelled') : Effect.void
    }).pipe(Effect.result))
    const failure = result._tag === 'Failure' ? result.failure.reason?._tag ?? result.failure : undefined
    assert.equal(failure, prompt === 'malformed' ? 'InvalidResponseError' : prompt === 'cancelled' ? prompt : undefined)
    expected.push({ prompt, events, failure })
  }
  const history = (await run(chat.export)).content.map(m => [m.role, text(m)])
  const remote = await run(Chat.empty)
  const toolkit = Toolkit.make(OpenAiTool.Mcp({ server_label: 'docs', server_url: 'https://docs.invalid/mcp' }))
  const ask = prompt => remote.streamText({ prompt, toolkit, disableToolCallResolution: true }).pipe(Stream.runDrain)
  await run(ask('remote'))
  const rejection = await run(Effect.flip(ask('expired')))
  assert.equal(rejection.method, 'prepareMessages')
  assert.equal(rejection.reason._tag, 'InvalidRequestError')
  assert.match(rejection.reason.description, /OpenAiMcp/)
  return { expected, history }
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { model: requested, input, previous_response_id: id, store, stream } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  if (path === 'events') return streamEvents(sdk, input, id, res)
  assert.equal(path, 'responses')
  assert.equal(requested, model)
  assert.equal(store, true)
  const prompt = input.at(-1).type === 'function_call_output' ? 'tool-answer' : text(input.at(-1))
  if (prompt === 'tool-answer') assert.deepEqual(input, [{ type: 'function_call_output', call_id: 'tc_1', output: '4' }])
  const retry = captures[sdk].at(-1)?.prompt === prompt
  const prior = retry ? undefined : previous[prompt]
  assert.equal(id, prior && 'resp_' + prior, sdk + ' ' + prompt)
  if (id) assert.equal(input.length, 1)
  if (retry && prompt !== 'repeat') {
    assert.ok(['reject', 'reject-stream', 'pre'].includes(prompt))
    assert.ok(!input.some((m) => m.type === 'item_reference'))
    assert.deepEqual(input.filter((m) => m.type?.endsWith('_call')), hosted)
  }
  if (prompt === 'trimmed') {
    assert.equal(input.length, 3)
    assert.equal(text(input[0]), 'interrupted')
    assert.deepEqual(input[1], { type: 'item_reference', id: 'msg_interrupted' })
    assert.equal(text(input[2]), 'trimmed')
  }
  // Object references and inline assistant content are interchangeable on
  // non-retry requests. A fallback must reconstruct every hosted item inline.
  const history = input.map((item) => {
    if (item.role === 'user') return ['user', text(item)]
    if (retry) return item
    if (item.role === 'assistant' || item.id?.startsWith('msg_')) return ['assistant', 'ok']
    return item
  })
  captures[sdk].push({ prompt, history, id, stream: !!stream })
  if (prompt === 'auth') {
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'invalid_api_key', type: 'authentication_error', message: 'Denied' } }))
    return
  }
  if (prompt === 'repeat' || ((prompt === 'reject' || prompt === 'reject-stream') && id)) {
    if (prompt === 'repeat' && retry) assert.ok(input.some((m) => m.type === 'function_call' && m.call_id === 'tc_1'))
    res.writeHead(400, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'previous_response_not_found', type: 'invalid_request_error',
      param: 'previous_response_id', message: 'Unknown response' } }))
    return
  }
  const msg = { type: 'message', id: 'msg_' + prompt, status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
  const output = prompt === 'seed' ? [...hosted, msg] : prompt === 'tool'
    ? [{ type: 'function_call', name: 'inc', call_id: 'tc_1', arguments: '{"x":3}', status: 'completed', id: 'fc_1' }]
    : [msg]
  const response = {
    id: 'resp_' + prompt, created_at: 1700000000, object: 'response', status: 'completed', model, output,
    usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  }
  if (!stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response)); return }
  const partial = prompt === 'pre' && !retry
  const events = prompt === 'tool' ? [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0,
      item: { ...output[0], arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: output[0].arguments },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_1', arguments: output[0].arguments },
    { type: 'response.output_item.done', output_index: 0, item: output[0] },
    { type: 'response.completed', response },
  ] : [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress',
      id: partial ? 'resp_discard' : response.id } },
    ...(partial ? [] : [
      { type: 'response.output_item.added', output_index: 0, item: { ...msg, content: [], status: 'in_progress' } },
      { type: 'response.output_text.delta', item_id: msg.id, output_index: 0, content_index: 0, delta: 'ok' },
    ]),
    ...(partial || prompt === 'post'
      ? [{ type: 'error', code: 'invalid_request_error', message: 'Unknown response', param: 'previous_response_id' }]
      : [{ type: 'response.output_item.done', output_index: 0, item: msg }, { type: 'response.completed', response }]),
  ]
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [sequence_number, event] of events.entries()) {
    res.write('data: ' + JSON.stringify({ ...event, sequence_number }) + '\n\n')
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = OpenAiLanguageModel.layer({ model, config: { store: true, include: ['file_search_call.results'],
    max_output_tokens: 4096 } }).pipe(Layer.provide(client))
  const tracker = await Effect.runPromise(ResponseIdTracker.make)
  const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer),
    Effect.provideService(ResponseIdTracker.ResponseIdTracker, tracker)))
  const toolkit = Toolkit.make(OpenAiTool.WebSearch({}), OpenAiTool.CodeInterpreter({ container: 'box_1' }),
    OpenAiTool.FileSearch({ vector_store_ids: ['vs_1'] }), OpenAiTool.ImageGeneration({}))
  const round = async (chat, prompt, stream) => {
    const options = { toolkit, disableToolCallResolution: true, prompt }
    if (!stream) {
      const result = await run(chat.generateText(options))
      assert.equal(result.text, 'ok')
    } else {
      const parts = Array.from(await run(Stream.runCollect(chat.streamText(options))))
      assert.deepEqual(parts.filter((p) => p.type === 'text-delta').map((p) => p.delta), ['ok'])
    }
  }
  const chat = await run(Chat.empty)
  await round(chat, 'seed', false)
  await round(chat, 'follow', true)
  await round(chat, 'reject', false)
  await round(chat, 'reject-stream', true)
  await round(chat, 'fresh', false)
  tracker.clearUnsafe()
  await round(chat, 'clear', false)
  // Effect 4.2.1 rejected this mixed hosted fixture in Chat.exportJson
  // with a missing params field. Exercise identity loss on a text chat.
  const textChat = await run(Chat.empty)
  await round(textChat, 'snapshot', false)
  const restored = await run(Chat.fromJson(await run(textChat.exportJson)))
  await round(restored, 'restored', true)

  const inc = Tool.make('inc', { parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int })
  const local = Toolkit.make(inc)
  const handlers = local.toLayer({ inc: ({ x }) => Effect.succeed(x + 1) })
  const agentChat = await run(Chat.empty)
  const generate = (prompt) => run(agentChat.generateText({ prompt, toolkit: local, maxSteps: 2 })
    .pipe(Effect.provide(handlers)))
  const rounds = Array.from(await run(Stream.runCollect(agentChat.streamText({
    prompt: 'tool', toolkit: local, maxSteps: 2,
  })).pipe(Effect.provide(handlers))))
  assert.deepEqual(rounds.filter((p) => p.type === 'text-delta').map((p) => p.delta), ['ok'])
  await assert.rejects(() => generate('repeat'), (error) => error.reason._tag === 'InvalidRequestError')
  await assert.rejects(() => generate('auth'), (error) => error.reason._tag === 'AuthenticationError')

  const eventsClient = OpenAiClient.layer({ apiUrl: origin + '/effect/events', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const eventsLayer = OpenAiLanguageModel.layer({ model, config: { store: true } }).pipe(Layer.provide(eventsClient))
  const { expected, history } = await errorParts(effect => Effect.runPromise(effect.pipe(Effect.provide(eventsLayer),
    Effect.provideService(ResponseIdTracker.ResponseIdTracker, tracker))))
  assert.equal(eventRequests.effect.length, scenarios.length + 2)
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-incremental-miri' : 'target/ai-incremental-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_incremental']
    : ['test', 'libs/ai', '--filter', 'effect_ai_incremental', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_EVENTS: origin + '/derpl/events/responses', DERP_AI_INCREMENTAL: origin + '/derpl/responses', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['http', 'replay', 'identity', 'parts', 'errors']) assert.ok(output.includes('PASS effect_ai_incremental_' + test), output)
  const report = JSON.parse(output.split('\n').find(line => line.startsWith('{"streams":')))
  const actual = report.streams.map(row => ({ ...row, events: row.events.map(project) }))
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)))
  assert.deepEqual(eventRequests.derpl, eventRequests.effect)
  assert.deepEqual(report.history.content.map(m => [m.role, text(m)]), history)
  console.log('PASS 10 requests per SDK, error parts, failed finish, history, cancellation, schema and MCP fallback')
  const trace = output.split(/\r?\n/).filter((line) => /^(id-|tracker-|suffix-)/.test(line))
  assert.deepEqual(trace, [...identities, ...providerHooks])
  console.log('PASS prompt identity and custom provider traces', identities.length, providerHooks.length)
  assert.equal(captures.effect.length, 15)
  assert.deepEqual(captures.derpl.slice(0, 10), captures.effect.slice(0, 10))
  assert.deepEqual(captures.derpl.slice(10, 18).map((r) => r.prompt),
    ['pre', 'pre', 'latest', 'post', 'interrupted', 'trimmed', 'foreign', 'cancel'])
  assert.deepEqual(captures.derpl.slice(18, 20), captures.effect.slice(10, 12))
  const attempts = (rows) => rows.map(({ prompt, id, stream }) => [prompt, id, stream])
  assert.deepEqual(attempts(captures.derpl.slice(20)), attempts(captures.effect.slice(12)))
  console.log('PASS 15 HTTP requests per SDK, incremental Responses, full replay, clear, snapshot, agent and errors')
  console.log('PASS 8 extra DerpL HTTP requests, SSE errors, interrupted text, truncation, isolation and cancellation')
} finally {
  server.closeAllConnections()
  server.close()
}
