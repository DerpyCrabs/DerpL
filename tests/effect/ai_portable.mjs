// Portable history crossing SDK boundaries in both directions. Compare real
// adapter requests on loopback after restoring an Effect snapshot in DerpL.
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
const { Effect, Layer, Redacted, Stream, Schema } = await load('effect')
const { Chat, Prompt, LanguageModel, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const captures = { effect: [], derpl: [] }

const pair = (id, name, params, result, isFailure = false) => [
  Prompt.makePart('tool-call', { id, name, params, providerExecuted: true }),
  Prompt.makePart('tool-result', { id, name, result, providerExecuted: true, isFailure }),
]
const history = (content) => Prompt.fromMessages([
  ...Prompt.make('start').content, Prompt.makeMessage('assistant', { content }), ...Prompt.make('again').content,
])
const hosted = history([
  ...pair('ws', 'OpenAiWebSearch', { action: { type: 'search', query: 'example' } },
    { status: 'completed', action: { type: 'search', query: 'example' } }),
  ...pair('prev', 'OpenAiWebSearchPreview', {}, { status: 'failed' }, true),
  ...pair('fs', 'OpenAiFileSearch', {}, { status: 'completed', queries: ['one'], results: null }),
  ...pair('ci', 'OpenAiCodeInterpreter', { code: 'print(3)', container_id: 'sandbox' },
    { status: 'completed', outputs: [{ type: 'logs', logs: '3' }] }),
  ...pair('im', 'OpenAiImageGeneration', {}, { result: 'YQ==' }),
])
const breakpoint = { mode: 'explicit' }
const metadata = { 'third-party': { nested: [1, null, { ok: true }] }, unused: null }
const failures = [
  Prompt.makeMessage('assistant', { content: ['mask', 'hide'].map((id) =>
    Prompt.toolCallPart({ id, name: 'lookup', params: {}, providerExecuted: false })) }),
  ...['mask', 'hide'].map((id) => Prompt.makeMessage('tool', { options: { trace: { id } }, content: [
    Prompt.toolResultPart({ id, name: 'lookup', result: { privateMessage: 'hidden' }, isFailure: true,
      providerExecuted: false, modelOutput: id === 'mask' ? [Prompt.textPart({ text: 'failed' })] : [] }),
  ] })),
]
const openai = Prompt.fromMessages([
  Prompt.makeMessage('system', { content: 'rules', options: { openai: { promptCacheBreakpoint: breakpoint } } }),
  ...hosted.content,
  Prompt.makeMessage('user', { content: [], options: metadata }),
  Prompt.makeMessage('assistant', { content: [], options: metadata }),
  Prompt.makeMessage('tool', { content: [], options: metadata }),
  Prompt.makeMessage('user', { options: metadata, content: [
    Prompt.textPart({ text: 'inspect', options: { openai: { promptCacheBreakpoint: breakpoint } } }),
    Prompt.filePart({ mediaType: 'image/png', data: new Uint8Array([97]), options: {
      ...metadata, openai: { imageDetail: 'high', promptCacheBreakpoint: breakpoint },
    } }),
  ] }),
  Prompt.makeMessage('assistant', { options: metadata, content: [
    Prompt.reasoningPart({ text: '', options: { openai: { itemId: 'rs_7' }, anthropic: null } }),
    Prompt.reasoningPart({ text: 'thinking', options: { openai: { itemId: 'rs_7', encryptedContent: 'sealed' } } }),
    Prompt.textPart({ text: 'checking', options: { openai: { itemId: 'msg_7', status: 'incomplete' }, ...metadata } }),
    Prompt.reasoningPart({ text: 'next', options: { openai: { itemId: 'rs_7', encryptedContent: 'last' } } }),
    Prompt.textPart({ text: 'without id', options: { openai: null } }),
    Prompt.toolCallPart({ id: 'tc', name: 'lookup', params: { x: 7 }, providerExecuted: false,
      options: { openai: { itemId: 'fc_7', status: 'completed' }, ...metadata } }),
  ] }),
  Prompt.makeMessage('tool', { options: metadata, content: [
    Prompt.toolResultPart({ id: 'tc', name: 'lookup', result: 77, isFailure: false, providerExecuted: false,
      options: { openai: { status: 'in_progress' }, ...metadata }, modelOutput: [
        Prompt.textPart({ text: 'found', options: { openai: { promptCacheBreakpoint: breakpoint } } }),
        Prompt.filePart({ mediaType: 'image/png', data: new Uint8Array([98]), options: { openai: { imageDetail: 'low' } } }),
      ] }),
  ] }),
  ...failures,
])
const success = { return_code: 0, stdout: '1', stderr: '', content: [] }
const anthroHosted = history([
  ...pair('s', 'AnthropicWebSearch', { query: 'q' },
    [{ type: 'web_search_result', title: 'Search', url: 'https://example.org/', encrypted_content: 'sealed', page_age: null }]),
  ...pair('f', 'AnthropicWebFetch', { url: 'https://example.org/' }, { type: 'web_fetch_tool_result_error', error_code: 'unavailable' }, true),
  ...pair('t', 'AnthropicToolSearchBM25', { query: 'clock' }, [{ type: 'tool_reference', tool_name: 'clock' }]),
  ...pair('r', 'AnthropicToolSearchRegex', { pattern: '^clock' }, [{ type: 'tool_reference', tool_name: 'clock' }]),
  ...pair('p', 'AnthropicCodeExecution', { type: 'programmatic-tool-call', code: 'print(1)' }, { type: 'code_execution_result', ...success }),
  ...pair('b', 'AnthropicCodeExecution', { type: 'bash_code_execution', command: 'echo 1' }, { type: 'bash_code_execution_result', ...success }),
  ...pair('e', 'AnthropicCodeExecution', { type: 'text_editor_code_execution', command: 'create', path: 'report', file_text: 'text' },
    { type: 'text_editor_code_execution_create_result', is_file_update: false }),
])
const anthropic = Prompt.fromMessages([...anthroHosted.content, ...failures])
const typed = Prompt.fromMessages([
  Prompt.makeMessage('system', { content: 'instructions' }),
  Prompt.makeMessage('user', { options: { test: { seed: 2 } }, content: [
    Prompt.makePart('text', { text: 'read', options: { example: { focus: true } } }),
    Prompt.makePart('file', { mediaType: 'image/png', fileName: 'image.png', options: { openai: { imageDetail: 'low' } }, data: new Uint8Array([97, 98, 99]) }),
  ] }),
  Prompt.makeMessage('assistant', { content: [
    Prompt.makePart('reasoning', { text: 'plan', options: { anthropic: { extra: 3, info: { type: 'thinking', signature: 'signature' } } } }),
    Prompt.makePart('tool-call', { id: 'c', name: 'lookup', params: { x: 3 }, providerExecuted: false }),
    Prompt.makePart('tool-approval-request', { approvalId: 'a', toolCallId: 'c', options: metadata }),
  ] }),
  Prompt.makeMessage('tool', { content: [
    Prompt.makePart('tool-approval-response', { approvalId: 'a', approved: true, reason: 'approved', options: metadata }),
    Prompt.makePart('tool-result', { id: 'c', name: 'lookup', result: 4, isFailure: false, providerExecuted: false }),
  ] }),
])
const image = Prompt.fromMessages([Prompt.makeMessage('assistant', { content: pair('img', 'OpenAiImageGeneration', {}, { result: 'YQ==' }) })])
const encode = Schema.encodeSync(Prompt.Prompt)
async function exchange(prompt) {
  const chat = await Effect.runPromise(Chat.fromPrompt(prompt))
  return Effect.runPromise(chat.exportJson)
}
const exported = { DERP_AI_PORTABLE_OPENAI: await exchange(openai), DERP_AI_PORTABLE_ANTHROPIC: await exchange(anthropic) }
function frames(provider, model) {
  if (provider === 'anthropic') {
    return [
      { type: 'message_start', message: { id: 'm', type: 'message', model, role: 'assistant', content: [],
        usage: { input_tokens: 4, output_tokens: 1 }, stop_sequence: null, stop_reason: null } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]
  }
  return [{ type: 'response.completed', sequence_number: 0, response: {
    id: 'r', created_at: 1700000000, object: 'response', status: 'completed', model, output: [],
    usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  } }]
}
const server = createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const { model, input, system, messages, stream, include, top_logprobs, conversation } = JSON.parse(Buffer.concat(buffers))
  const [, sdk, provider] = req.url.split('/')
  assert.equal(stream, true)
  // Normalize only the two wire spellings of plain user text.
  for (const msg of input ?? messages) if (msg.role === 'user') {
    if (typeof msg.content === 'string') msg.content = [{ type: 'input_text', text: msg.content }]
  }
  const capture = { provider, model, input, system, messages }
  if (captures[sdk].length >= 2) Object.assign(capture, { include, top_logprobs, conversation })
  captures[sdk].push(capture)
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
try {
  for (const [provider, name, model, config] of [
    ['openai', 'OpenAi', 'gpt-4.1', { store: true, useItemReferences: false, max_output_tokens: 4096 }],
    ['anthropic', 'Anthropic', 'claude-sonnet-4-6', { max_tokens: 4096 }],
    ['openai', 'OpenAi', 'ft:gpt-5.3-chat-latest', { store: true, top_logprobs: 0 }],
    ['openai', 'OpenAi', 'gpt-5.2', { store: true, useItemReferences: false, top_logprobs: 4,
      include: ['message.input_image.image_url', 'message.input_image.image_url'] }],
    ['openai', 'OpenAi', 'gpt-4.1', { store: true, reasoningModel: true, conversation: 'conv_9' }],
    ['openai', 'OpenAi', 'other', { store: true, reasoningModel: false }],
    ['openai', 'OpenAi', 'o3', { store: true, conversation: 'conv_8' }],
  ]) {
    const sdk = await load('@effect/ai-' + provider)
    const client = sdk[name + 'Client'].layer({ apiUrl: origin + '/effect/' + provider, apiKey: Redacted.make('fixture') })
      .pipe(Layer.provide(FetchHttpClient.layer))
    const layer = sdk[name + 'LanguageModel'].layer({ model, config }).pipe(Layer.provide(client))
    const t = sdk.AnthropicTool
    const toolkit = provider === 'anthropic' ? Toolkit.make(
      t.WebSearch_20250305({}), t.WebFetch_20250910({}), t.CodeExecution_20250825({}),
      t.ToolSearchBM25_20251119({}), t.ToolSearchRegex_20251119({}),
    ) : Toolkit.make()
    const prompt = provider === 'anthropic' ? anthropic : openai
    await Effect.runPromise(Stream.runCollect(LanguageModel.streamText({ prompt, toolkit })).pipe(
      Effect.provide(layer), Effect.provide(toolkit.toLayer({}))))
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-portable-miri' : 'target/ai-portable-asan'
  const command = miri ? ['miri', '--test'] : ['test', '--sanitize', '--target-dir', target]
  const child = spawn(process.env.DERP || 'bin/derp', [
    ...command, 'libs/ai/tests/prompts.derp', '-I', 'libs/ai', '--filter', 'effect_ai_portable_',
  ], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, ...exported, DERP_AI_PORTABLE_HTTP: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  const lines = output.split('\n')
  assert.deepEqual(lines.filter((s) => s.startsWith('PASS ')),
    ['make', 'hosted', 'http', 'preview', 'options'].map((name) => 'PASS effect_ai_portable_' + name))
  const actual = lines.filter((s) => s.startsWith('{"content"'))
  assert.equal(actual.length, 5, output)
  for (const [index, expected] of [Prompt.make("simple"), typed, image, openai, anthropic].entries()) {
    const chat = await Effect.runPromise(Chat.fromJson(actual[index]))
    assert.deepEqual(JSON.parse(await Effect.runPromise(chat.exportJson)), encode(expected))
  }
  assert.equal(captures.effect.length, 7)
  assert.equal(captures.effect[0].input.filter((item) => item.type?.endsWith('_call')).length, 8)
  assert.equal(captures.effect[1].messages[1].content.length, 14)
  assert.ok(!JSON.stringify(captures.derpl).includes('privateMessage'))
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS Effect typed Prompt constructors, 12 hosted pairs, 5 chat imports and 7 HTTP requests per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
