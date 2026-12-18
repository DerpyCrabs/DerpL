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
const { Chat, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { AnthropicTool, AnthropicClient, AnthropicLanguageModel, Generated } = await load('@effect/ai-anthropic')
const captures = { effect: [], derpl: [] }
const model = 'claude-sonnet-4-6'
const url = 'https://example.org/article'
const hosted = (id, name, input, content) => [
  { type: 'server_tool_use', id, name, input },
  { type: (name.startsWith('tool_search_tool_') ? 'tool_search' : name) + '_tool_result', tool_use_id: id, content },
]
const output = { type: 'code_execution_output', file_id: 'file_1' }
const shellFile = { type: 'bash_code_execution_output', file_id: 'file_2' }
const plain = { type: 'code_execution_result', return_code: 0, stdout: '42', stderr: '', content: [output] }
const encrypted = { type: 'encrypted_code_execution_result', return_code: 2, encrypted_stdout: 'sealed', stderr: 'error', content: [output] }
const shell = { ...plain, type: 'bash_code_execution_result', content: [shellFile] }
const view = { type: 'text_editor_code_execution_view_result', content: 'abc', file_type: 'pdf', num_lines: null, total_lines: null, start_line: null }
const created = { type: 'text_editor_code_execution_create_result', is_file_update: true }
const replaced = { type: 'text_editor_code_execution_str_replace_result', lines: ['after'], new_lines: 1, new_start: 2, old_lines: null, old_start: null }
const hit = { type: 'web_search_result', title: 'Search', url, encrypted_content: 'sealed', page_age: null }
const pdf = { type: 'document', title: null, citations: null, source: { type: 'base64', media_type: 'application/pdf', data: 'YWJj' } }
const fetched = { type: 'web_fetch_result', url, retrieved_at: 'today', content: pdf }
const ref = { type: 'tool_reference', tool_name: 'clock-_2' }
const editor = { type: 'text_editor_code_execution', path: 'report', command: 'create' }
const error = (name, error_code, extra) => ({ type: name + '_tool_result_error', error_code, ...extra })
const programError = error('code_execution', 'execution_time_exceeded')
const shellError = error('bash_code_execution', 'output_file_too_large')
const editorError = error('text_editor_code_execution', 'file_not_found', { error_message: 'missing' })
const searchError = error('tool_search', 'too_many_requests', { error_message: null })
const without = (obj, ...keys) => Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)))
const omissions = (obj) => Object.keys(obj).map((key) => without(obj, key))
const matrix = []
const inspect = (tool, schema, reference, values) => {
  const valid = Schema.is(reference)
  for (const value of values) matrix.push({ tool, schema, value, valid: valid(value) })
}
const tools = {
  may: AnthropicTool.CodeExecution_20250522({}), august: AnthropicTool.CodeExecution_20250825({}),
  regex: AnthropicTool.ToolSearchRegex_20251119({}), bm25: AnthropicTool.ToolSearchBM25_20251119({}),
  web: AnthropicTool.WebSearch_20250305({}), fetch: AnthropicTool.WebFetch_20250910({}),
}
const codes = ['invalid_tool_input', 'unavailable', 'too_many_requests', 'execution_time_exceeded',
  'file_not_found', 'output_file_too_large', 'max_uses_exceeded', 'query_too_long', 'request_too_large',
  'content_too_large', 'url_too_long', 'url_not_allowed', 'url_not_in_prior_context', 'url_not_accessible',
  'unsupported_content_type', 'unknown']
const failures = (operation) => codes.map((code) => error(operation, code, { error_message: null }))
for (const name of ['may', 'august']) {
  const tool = tools[name]
  inspect(name, 'params', tool.parametersSchema, [
    { code: 'x' }, { type: 'programmatic-tool-call', code: 'x' }, { type: 'programmatic-tool-call', code: false },
    { type: 'bash_code_execution', command: 'fixture' }, { type: 'bash_code_execution' }, { command: 'fixture' },
    editor, { ...editor, file_text: null }, { ...editor, file_text: '' }, { ...editor, file_text: 0 },
    { ...editor, command: 'view' }, { ...editor, command: 'insert' }, without(editor, 'path'),
    { ...editor, command: 'str_replace', old_str: 'a', new_str: 'b' }, { ...editor, command: 'str_replace', old_str: 'a' },
  ])
  inspect(name, 'success', tool.successSchema, [
    plain, encrypted, shell, view, created, replaced, ...[plain, encrypted, shell, view, created, replaced].flatMap(omissions),
    { ...plain, return_code: 1.5 }, { ...plain, return_code: 2 ** 53 }, { ...plain, content: [shellFile] },
    { ...encrypted, content: [{ ...output, file_id: 3 }] }, { ...shell, content: [output] },
    { ...view, num_lines: 2.5 }, { ...view, file_type: 'image' }, { ...view, file_type: 'other' },
    { ...replaced, lines: null }, { ...replaced, lines: ['a', 1] }, { ...replaced, old_start: false }, programError,
  ])
  inspect(name, 'failure', tool.failureSchema, [
    ...failures('code_execution'), ...failures('bash_code_execution'), ...failures('text_editor_code_execution'),
    editorError, without(editorError, 'error_message'), { ...editorError, error_message: 2 }, searchError, plain,
  ])
}
for (const name of ['regex', 'bm25']) {
  const tool = tools[name]
  const params = name === 'regex' ? { pattern: '^clock' } : { query: 'clock' }
  inspect(name, 'params', tool.parametersSchema, [{}, { query: 'clock' }, { pattern: 'x' },
    ...[1, 0, -1, 1.2, 2 ** 53, null, false].map((limit) => ({ ...params, limit }))])
  inspect(name, 'success', tool.successSchema, [
    [], [ref], [ref, ref], [...omissions(ref)], [null], {}, ...['', 'a b', 'é', 'x'.repeat(256), 'x'.repeat(257)].map((tool_name) => [{ ...ref, tool_name }]),
    ...[null, {}, { type: 'ephemeral' }, { type: 'ephemeral', ttl: '5m' }, { type: 'ephemeral', ttl: '1h' },
      { type: 'ephemeral', ttl: '2h' }].map((cache_control) => [{ ...ref, cache_control }]),
  ])
  inspect(name, 'failure', tool.failureSchema, [...failures('tool_search'), without(searchError, 'error_message'),
    { ...searchError, error_message: 'busy' }, { ...searchError, error_message: false }, editorError])
}
const webArgs = [{}, { maxUses: -1 }, { maxUses: 1.2 }, { allowedDomains: [], blockedDomains: ['x'] },
  { allowedDomains: [null] }, { blockedDomains: 'example.org' }, { maxUses: null }, null]
inspect('web', 'args', AnthropicTool.WebSearch_20250305_Args, [...webArgs,
  ...[{}, { type: 'approximate', city: 'Paris', region: 'IDF', timezone: 'Europe/Paris', country: 'FR' },
    { type: 'approximate', city: null }, { type: 'exact' }].map((userLocation) => ({ userLocation }))])
inspect('fetch', 'args', AnthropicTool.WebFetch_20250910_Args, [...webArgs, { citations: { enabled: false } },
  { citations: {} }, { citations: { enabled: 1 } }, { maxContentTokens: 0 }, { maxContentTokens: false }])
inspect('web', 'params', tools.web.parametersSchema, [{ query: '' }, { query: false }, {}])
inspect('fetch', 'params', tools.fetch.parametersSchema, [{ url }, { url: null }, {}])
inspect('web', 'success', tools.web.successSchema, [[], [hit], [hit, { ...hit, page_age: 'today' }], ...omissions(hit).map((v) => [v]), [{ ...hit, page_age: 1 }]])
inspect('fetch', 'success', tools.fetch.successSchema, [fetched, ...omissions(fetched), { ...fetched, retrieved_at: false },
  ...[...omissions(pdf), { ...pdf, citations: {} }, { ...pdf, citations: { enabled: true } }, without(pdf, 'citations'),
    { ...pdf, source: { ...pdf.source, type: 'text' } }].map((content) => ({ ...fetched, content }))])
inspect('web', 'failure', tools.web.failureSchema, failures('web_search'))
inspect('fetch', 'failure', tools.fetch.failureSchema, failures('web_fetch'))

// Use the very same blocks at the wire, value accessor and persisted chat boundaries.
const boundaries = []
const boundary = (key, operation, input, content, failed = false, caller) => {
  const tool = tools[key]
  const id = 'srvtoolu_example'
  const blocks = hosted(id, operation, input, content)
  if (caller !== undefined) blocks[0].caller = caller
  const sdkValue = content.type === 'tool_search_tool_search_result' ? content.tool_references : content
  const schema = failed ? 'failureSchema' : 'successSchema'
  const valid = Schema.is(Generated.BetaResponseServerToolUseBlock)(blocks[0]) && Schema.is(tool[schema])(sdkValue)
  const items = blocks.map((block, i) => ({ role: 'anthropic.hosted', id, name: tool.name, data: JSON.stringify(block),
    ...(i === 0 ? {} : { kind: failed ? 'failure' : 'result' }) }))
  const responses = [{ start: 0, at: 2, finish: 'stop', calls: 0, hosted: 1, has_input: false, has_output: false,
    input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, tool_input: 0 }]
  const snapshot = JSON.stringify({ version: 4, system: '', items, responses })
  const message = JSON.stringify({ type: 'message', stop_reason: 'end_turn', content: blocks })
  boundaries.push({ message, snapshot, name: tool.name, id, result: items[1].data, failed, valid,
    resultValid: Schema.is(tool[schema])(sdkValue), may: key === 'august' && Schema.is(tools.may[schema])(sdkValue) })
}
for (const value of [encrypted, { ...encrypted, content: [shellFile] }, { ...plain, return_code: 0.1 }])
  boundary('august', 'code_execution', { code: 'x' }, value)
for (const value of [shell, { ...shell, content: [output] }])
  boundary('august', 'bash_code_execution', { command: 'fixture' }, value)
for (const value of [view, without(view, 'start_line'), { ...view, file_type: 'html' }])
  boundary('august', 'text_editor_code_execution', { command: 'view', path: 'p' }, value)
for (const value of [editorError, without(editorError, 'error_message'), { ...editorError, error_code: 'unknown' }])
  boundary('august', 'text_editor_code_execution', { command: 'view', path: 'p' }, value, true)
for (const value of [ref, { ...ref, tool_name: 'a b' }])
  boundary('regex', 'tool_search_tool_regex', { pattern: 'x' }, { type: 'tool_search_tool_search_result', tool_references: [value] })
for (const value of [fetched, without(fetched, 'retrieved_at'), { ...fetched, content: { ...pdf, citations: {} } }])
  boundary('fetch', 'web_fetch', { url }, value)
for (const caller of [{ type: 'direct' }, { type: 'code_execution_20250825', tool_id: 'srvtoolu_1' },
  { type: 'code_execution_20260120', tool_id: 'bad' }, null])
  boundary('web', 'web_search', { query: 'q' }, [hit], false, caller)

const fixture = (modern) => [
  ...hosted('srvtoolu_1', 'web_search', { query: 'example' }, [{ type: 'web_search_result', title: 'Search', url, encrypted_content: 'sealed', page_age: 'yesterday' }]),
  ...hosted('srvtoolu_2', 'web_fetch', { url }, { type: 'web_fetch_result', url, retrieved_at: null,
    content: { type: 'document', title: modern ? 'Fetched' : null, citations: { enabled: true },
      source: { type: 'text', media_type: 'text/plain', data: 'hello world' } } }),
  ...hosted('srvtoolu_3', modern ? 'tool_search_tool_bm25' : 'tool_search_tool_regex',
    modern ? { query: 'clock', limit: 1 } : { pattern: '^clock' },
    { type: 'tool_search_tool_search_result', tool_references: [{ type: 'tool_reference', tool_name: 'clock' }] }),
  ...hosted('srvtoolu_4', 'code_execution', { code: 'print(42)' }, plain),
  ...hosted('srvtoolu_12', 'code_execution', { code: 'fixture' }, encrypted),
  ...hosted('srvtoolu_13', 'code_execution', { code: 'fixture' }, programError),
  ...(modern ? [
    ...hosted('srvtoolu_5', 'text_editor_code_execution', { command: 'view', path: 'report' },
      { type: 'text_editor_code_execution_view_result', content: 'hello', file_type: 'text', num_lines: 1, total_lines: 1, start_line: 1 }),
    ...hosted('srvtoolu_10', 'text_editor_code_execution', { command: 'create', path: 'report', file_text: 'hello' },
      { type: 'text_editor_code_execution_create_result', is_file_update: false }),
    ...hosted('srvtoolu_11', 'text_editor_code_execution', { command: 'str_replace', path: 'report', old_str: 'hello', new_str: 'world' },
      { type: 'text_editor_code_execution_str_replace_result', lines: ['world'], new_lines: 1, new_start: 1, old_lines: 1, old_start: 1 }),
    ...hosted('srvtoolu_6', 'bash_code_execution', { command: 'echo hello' },
      shell),
    ...hosted('srvtoolu_14', 'bash_code_execution', { command: 'fixture' }, shellError),
    ...hosted('srvtoolu_15', 'text_editor_code_execution', { command: 'create', path: 'report', file_text: null }, editorError),
    ...hosted('srvtoolu_16', 'text_editor_code_execution', { command: 'view', path: 'pdf' }, view),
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
    assert.equal(events.length, modern ? 32 : 18)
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
    env: { ...process.env, DERP_AI_CLAUDE: origin + '/derpl', DERP_TARGET_DIR: target,
      DERP_AI_CLAUDE_SCHEMA: JSON.stringify(matrix), DERP_AI_CLAUDE_BLOCKS: JSON.stringify(boundaries) },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_claude_http$/m)
  assert.match(output, /^PASS effect_ai_claude_validation$/m)
  assert.match(output, /^PASS effect_ai_claude_index$/m)
  assert.match(output, /^PASS effect_ai_claude_schemas$/m)
  assert.match(output, /^PASS effect_ai_claude_boundaries$/m)
  assert.ok(output.includes(`checked ${matrix.length} Anthropic schemas`))
  assert.ok(output.includes(`checked ${boundaries.length} hosted histories`))
  const actual = output.split('\n').filter((s) => s.startsWith('{"modern"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 8)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log(`PASS ${matrix.length} Anthropic schemas, ${boundaries.length} hosted histories, 8 HTTP exchanges per SDK, citations, failures and replay`)
} finally {
  server.closeAllConnections()
  server.close()
}
