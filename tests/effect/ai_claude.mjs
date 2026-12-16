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
const { Effect, Layer, Redacted, Stream } = await load('effect')
const { Chat, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { AnthropicTool, AnthropicClient, AnthropicLanguageModel } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const url = 'https://example.org/article'
const hosted = (id, name, input, content) => [
  { type: 'server_tool_use', id, name, input },
  { type: (name.startsWith('tool_search_tool_') ? 'tool_search' : name) + '_tool_result', tool_use_id: id, content },
]
const fixture = (modern) => [
  ...hosted('srvtoolu_1', 'web_search', { query: 'example' }, [{ type: 'web_search_result', title: 'Search', url, encrypted_content: 'sealed', page_age: 'yesterday' }]),
  ...hosted('srvtoolu_2', 'web_fetch', { url }, { type: 'web_fetch_result', url, retrieved_at: null,
    content: { type: 'document', title: modern ? 'Fetched' : null, citations: { enabled: true },
      source: { type: 'text', media_type: 'text/plain', data: 'hello world' } } }),
  ...hosted('srvtoolu_3', modern ? 'tool_search_tool_bm25' : 'tool_search_tool_regex',
    modern ? { query: 'clock', limit: 1 } : { pattern: '^clock' },
    { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'clock' }] }),
  ...hosted('srvtoolu_4', 'code_execution', { code: 'print(42)' }, { type: 'code_execution_result', return_code: 0, stdout: '42', stderr: '', content: [] }),
  ...(modern ? [
    ...hosted('srvtoolu_5', 'text_editor_code_execution', { command: 'view', path: 'report' },
      { type: 'text_editor_code_execution_view_result', content: 'hello', file_type: 'text', num_lines: 1, total_lines: 1, start_line: 1 }),
    ...hosted('srvtoolu_10', 'text_editor_code_execution', { command: 'create', path: 'report', file_text: 'hello' },
      { type: 'text_editor_code_execution_create_result', is_file_update: false }),
    ...hosted('srvtoolu_11', 'text_editor_code_execution', { command: 'str_replace', path: 'report', old_str: 'hello', new_str: 'world' },
      { type: 'text_editor_code_execution_str_replace_result', lines: ['world'], new_lines: 1, new_start: 1, old_lines: 1, old_start: 1 }),
    ...hosted('srvtoolu_6', 'bash_code_execution', { command: 'echo hello' },
      { type: 'bash_code_execution_result', return_code: 0, stdout: 'hello', stderr: '', content: [] }),
  ] : []),
  ...hosted('srvtoolu_7', 'web_search', { query: 'offline' }, { type: 'web_search_tool_result_error', error_code: 'unavailable' }),
  ...hosted('srvtoolu_8', 'web_fetch', { url }, { type: 'web_fetch_tool_result_error', error_code: 'unavailable' }),
  ...hosted('srvtoolu_9', modern ? 'tool_search_tool_bm25' : 'tool_search_tool_regex',
    modern ? { query: 'test' } : { pattern: '^test', limit: 1 },
    { type: 'tool_search_tool_result_error', error_code: 'unavailable', error_message: null }),
  { type: 'text', text: 'answer', citations: [{ type: 'char_location', document_index: 0, document_title: null,
    start_char_index: 0, end_char_index: 5, cited_text: 'hello' }] },
]
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { messages, model, stream = false, tools } = JSON.parse(Buffer.concat(chunks))
  const [, sdk] = req.url.split('/')
  const modern = tools.some((tool) => tool.type === 'code_execution_20250825')
  const history = messages.flatMap((m) => Array.isArray(m.content)
    ? m.content.filter((part) => part.type === 'server_tool_use' || part.type.endsWith('_tool_result')) : [])
  captures[sdk].push({ model, stream, tools, history, beta: req.headers['anthropic-beta'] })
  const content = history.length === 0 ? fixture(modern) : [{ type: 'text', text: 'done' }]
  const usage = { input_tokens: 7, output_tokens: 4 }
  const message = { id: 'msg_1', role: 'assistant', type: 'message', content, model, usage,
    stop_reason: 'end_turn', stop_sequence: null }
  res.writeHead(200, { 'content-type': stream ? 'text/event-stream' : 'application/json' })
  if (!stream) return res.end(JSON.stringify(message))
  const send = (event) => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  send({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } })
  for (const [index, item] of content.entries()) {
    const call = item.type === 'server_tool_use'
    const text = item.type === 'text'
    send({ type: 'content_block_start', index, content_block: call ? { ...item, input: {} } : text ? { type: 'text', text: '' } : item })
    const delta = (delta) => send({ type: 'content_block_delta', index, delta })
    if (call) {
      const args = JSON.stringify(item.input)
      for (const partial_json of [args.slice(0, 7), args.slice(7)]) delta({ type: 'input_json_delta', partial_json })
    }
    if (text) {
      delta({ type: 'text_delta', text: item.text })
      for (const citation of item.citations ?? []) delta({ type: 'citations_delta', citation })
    }
    send({ type: 'content_block_stop', index })
  }
  send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } })
  send({ type: 'message_stop' })
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = AnthropicClient.layer({ apiUrl: origin + '/effect/anthropic', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const layer = AnthropicLanguageModel.layer({ model, config: { max_tokens: 4096 } }).pipe(Layer.provide(client))
  const expected = []
  for (const modern of [true, false]) for (const buffered of [true, false]) {
    const toolkit = Toolkit.make(
      AnthropicTool.WebSearch_20250305(modern ? { allowedDomains: ['example.org'], maxUses: 2,
        userLocation: { type: 'approximate', city: 'Paris', country: 'FR' } } : {}),
      AnthropicTool.WebFetch_20250910(modern ? { blockedDomains: ['example.com'], maxUses: 3,
        citations: { enabled: true }, maxContentTokens: 512 } : {}),
      modern ? AnthropicTool.ToolSearchBM25_20251119({}) : AnthropicTool.ToolSearchRegex_20251119({}),
      modern ? AnthropicTool.CodeExecution_20250825({}) : AnthropicTool.CodeExecution_20250522({}),
    )
    const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(toolkit.toLayer({}))))
    const chat = await run(Chat.empty)
    const options = { prompt: 'start', toolkit }
    const parts = buffered ? (await run(chat.generateText(options))).content
      : Array.from(await run(Stream.runCollect(chat.streamText(options))))
    const events = []
    for (const part of parts) {
      if (part.type === 'tool-call') {
        assert.equal(part.providerExecuted, true)
        events.push([part.id, part.name, part.params, false])
      }
      if (part.type === 'tool-result') events.push([part.id, part.name, part.encodedResult, part.isFailure])
    }
    const sources = parts.filter((p) => p.type === 'source').map((p, index) => {
      const a = p.metadata.anthropic
      return p.sourceType === 'url' ? [index + 1, p.title, 'url', String(p.url), 'search', a.pageAge]
        : [index + 1, p.title, 'document', p.mediaType, p.fileName ?? '', a.type, a.citedText, a.startCharIndex, a.endCharIndex]
    })
    assert.equal(sources.length, 2)
    assert.equal(events.length, modern ? 22 : 14)
    const restored = await run(Chat.fromJson(await run(chat.exportJson)))
    const answer = await run(restored.generateText({ prompt: 'again', toolkit }))
    assert.equal(answer.text, 'done')
    expected.push({ modern, events, sources, collected: sources, restored: sources, history: events })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-claude-miri' : 'target/ai-claude-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_claude']
    : ['test', 'libs/ai', '--filter', 'effect_ai_claude', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_CLAUDE: origin + '/derpl', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_claude_http$/m)
  assert.match(output, /^PASS effect_ai_claude_validation$/m)
  assert.match(output, /^PASS effect_ai_claude_index$/m)
  const actual = output.split('\n').filter((s) => s.startsWith('{"modern"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 8)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS 8 HTTP exchanges per SDK, hosted Claude search, fetch, execution, citations, failures and replay')
} finally {
  server.closeAllConnections()
  server.close()
}
