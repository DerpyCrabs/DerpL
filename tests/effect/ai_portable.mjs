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
const openai = history([
  ...pair('ws', 'OpenAiWebSearch', { action: { type: 'search', query: 'example' } },
    { status: 'completed', action: { type: 'search', query: 'example' } }),
  ...pair('prev', 'OpenAiWebSearchPreview', {}, { status: 'failed' }, true),
  ...pair('fs', 'OpenAiFileSearch', {}, { status: 'completed', queries: ['one'], results: null }),
  ...pair('ci', 'OpenAiCodeInterpreter', { code: 'print(3)', container_id: 'sandbox' },
    { status: 'completed', outputs: [{ type: 'logs', logs: '3' }] }),
  ...pair('im', 'OpenAiImageGeneration', {}, { result: 'YQ==' }),
])
const success = { return_code: 0, stdout: '1', stderr: '', content: [] }
const anthropic = history([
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
const typed = Prompt.fromMessages([
  Prompt.makeMessage('system', { content: 'instructions' }),
  Prompt.makeMessage('user', { options: { test: { seed: 2 } }, content: [
    Prompt.makePart('text', { text: 'read' }),
    Prompt.makePart('file', { mediaType: 'image/png', fileName: 'image.png', data: new Uint8Array([97, 98, 99]) }),
  ] }),
  Prompt.makeMessage('assistant', { content: [
    Prompt.makePart('reasoning', { text: 'plan', options: { anthropic: { info: { type: 'thinking', signature: 'signature' } } } }),
    Prompt.makePart('tool-call', { id: 'c', name: 'lookup', params: { x: 3 }, providerExecuted: false }),
    Prompt.makePart('tool-approval-request', { approvalId: 'a', toolCallId: 'c' }),
  ] }),
  Prompt.makeMessage('tool', { content: [
    Prompt.makePart('tool-approval-response', { approvalId: 'a', approved: true, reason: 'approved' }),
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
  const { model, input, system, messages, stream } = JSON.parse(Buffer.concat(buffers))
  const [, sdk, provider] = req.url.split('/')
  assert.equal(stream, true)
  // Normalize only the two wire spellings of plain user text.
  for (const msg of input ?? messages) if (msg.role === 'user') {
    if (typeof msg.content === 'string') msg.content = [{ type: 'input_text', text: msg.content }]
  }
  const capture = { provider, model, input, system, messages }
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
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_portable']
    : ['test', 'libs/ai', '--filter', 'effect_ai_portable', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, ...exported, DERP_AI_PORTABLE_HTTP: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const name of ['make', 'hosted', 'http', 'preview']) assert.ok(output.includes('PASS effect_ai_portable_' + name), output)
  const actual = output.split('\n').filter((s) => s.startsWith('{"content"'))
  assert.equal(actual.length, 5, output)
  for (const [index, expected] of [Prompt.make("simple"), typed, image, openai, anthropic].entries()) {
    const chat = await Effect.runPromise(Chat.fromJson(actual[index]))
    assert.deepEqual(JSON.parse(await Effect.runPromise(chat.exportJson)), encode(expected))
  }
  assert.equal(captures.effect.length, 2)
  assert.equal(captures.effect[0].input.filter((item) => item.type?.endsWith('_call')).length, 5)
  assert.equal(captures.effect[1].messages[1].content.length, 14)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS Effect typed Prompt constructors, 12 hosted pairs, 5 chat imports and 2 HTTP adapters')
} finally {
  server.closeAllConnections()
  server.close()
}
