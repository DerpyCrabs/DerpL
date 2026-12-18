// Real OpenAI Responses adapter, mixed hosted and local calls, restored prompt.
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
const { LanguageModel, Prompt, Tool, Toolkit } = await load('effect/ai')
const { FetchHttpClient } = await load('effect/http')
const { OpenAiClient, OpenAiLanguageModel, OpenAiTool } = await load('@effect/ai-openai')
// The Google 0.16 tool descriptors use Effect 3's schema implementation.
const googleDir = args.filter(s => s !== '--miri')[1] ?? 'target/effect-google-reference/node_modules'
const google = createRequire(resolve(googleDir, '../package.json'))
const { GoogleTool } = await import(google.resolve('@effect/ai-google'))
const { Schema: Schema3 } = await import(google.resolve('effect'))
const matrix = []
const projected = []
function compare(tool, schema, values, runtime = Schema) {
  const codec = tool[schema + 'Schema']
  const decode = runtime.decodeUnknownOption(codec)
  for (const value of values) {
    const result = decode(value)
    const valid = result._tag === 'Some'
    if (valid && tool.requiresHandler && schema === 'parameters' && value?.unused) projected.push(result.value)
    matrix.push({ id: tool.id, name: tool.name, provider: tool.providerName, handler: tool.requiresHandler,
      schema, value, valid })
  }
}
const policy = { type: 'allowlist', allowed_domains: ['example.org', 'example.com'],
  domain_secrets: [{ domain: 'example.org', name: 'fixture', value: 'placeholder' }] }
const codeTool = OpenAiTool.CodeInterpreter({})
const auto = extra => ({ container: { type: 'auto', ...extra } })
compare(codeTool, 'args', [{}, { container: 'box' }, { container: null }, { container: {} }, auto({}),
  ...['1g', '4g', '16g', '64g', null, '8g'].map(memory_limit => auto({ memory_limit })),
  ...[[], [2], Array(50).fill('f'), Array(51).fill('f')].map(file_ids => auto({ file_ids })),
  ...[policy, { type: 'disabled' }, { type: 'unknown' }, { type: 'allowlist' },
    { ...policy, allowed_domains: [] }, { ...policy, allowed_domains: [1] }, { ...policy, domain_secrets: [] },
    { ...policy, domain_secrets: [{ domain: 'a', name: '', value: 'v' }] },
    { ...policy, domain_secrets: [{ domain: 'a', name: 'k' }] }].map(network_policy => auto({ network_policy }))])
compare(codeTool, 'parameters', [{}, { container_id: 'c' }, { code: null }, { container_id: 'c', code: null },
  { container_id: 'c', code: 'text' }, { container_id: 'c', code: [] }])
const searchTool = OpenAiTool.FileSearch({})
const stores = { vector_store_ids: ['v'] }
const leaf = { type: 'in', key: 'tag', value: [1, 'two'] }
compare(searchTool, 'args', [{}, stores, { vector_store_ids: [] }, { vector_store_ids: [1] },
  ...[1.5, 0, 51, 2 ** 53].map(max_num_results => ({ ...stores, max_num_results })),
  ...[null, {}, { ranker: 'auto' }, { ranker: 'default-2024-11-15' }, { ranker: 'unknown' },
    { score_threshold: '0' }, { score_threshold: 1.5 }, { hybrid_search: { text_weight: 1 } },
    { hybrid_search: { text_weight: 1, embedding_weight: 2 } }].map(ranking_options => ({ ...stores, ranking_options })),
  ...[null, leaf, { ...leaf, extra: true }, { ...leaf, value: [true] }, { ...leaf, type: 'other' },
    { type: 'or', filters: [{ type: 'and', filters: [leaf] }] }, { type: 'and', filters: [null] },
    ...['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'nin'].map(type => ({ ...leaf, type, value: false }))]
    .map(filters => ({ ...stores, filters }))])
compare(searchTool, 'parameters', [{}, null, { args: [] }])
const imageTool = OpenAiTool.ImageGeneration({})
compare(imageTool, 'args', [{}, { model: 'test', size: 'auto', quality: 'max', output_format: 'webp',
  moderation: 'low', background: 'transparent', input_fidelity: 'high', input_image_mask: { file_id: 'file' } },
  { quality: 'xhigh', input_image_mask: { image_url: 'url' } }, { size: 2 }, { model: null }, { quality: 'invalid' },
  { output_format: 'jpg' }, { moderation: 'high' }, { background: null }, { input_fidelity: null },
  { input_fidelity: 'auto' }, { input_image_mask: null }, { input_image_mask: { file_id: 1 } },
  ...[-1, 0, 2.5, 3, 4].map(partial_images => ({ partial_images })),
  ...[-1, 0, 1.5, 100, 101].map(output_compression => ({ output_compression }))])
compare(imageTool, 'parameters', [{}, null, { args: [] }])
const statuses = ['completed', 'failed', 'searching', 'interpreting', 'generating', 'incomplete', 'in_progress', 'unknown']
const actions = [{}, { action: null }, { action: { type: 'open_page', url: null } },
  { action: { type: 'find_in_page', pattern: 'a' } }, { action: { type: 'find_in_page', url: null } },
  { action: { type: 'search', queries: [1] } }, { action: { type: 'search', sources: null } },
  ...[[{ type: 'url', url: 'u' }, { type: 'api', name: 'n' }], [{ type: 'api', url: 'u' }],
    [{ type: 'url' }], [{ type: 'other' }]].map(sources => ({ action: { type: 'search', query: 'x', sources } }))]
for (const tool of [OpenAiTool.WebSearch({}), OpenAiTool.WebSearchPreview({})]) {
  compare(tool, 'args', [{}, { filters: null }, { filters: { allowed_domains: [1] } },
    { filters: { allowed_domains: null } }, { search_context_size: 'medium' }, { search_context_size: 'max' },
    ...[null, {}, { country: 'GB' }, { type: 'approximate', city: null, timezone: 'UTC' },
      { type: 'exact' }, { type: 'approximate', country: 3 }].map(user_location => ({ user_location }))])
  compare(tool, 'parameters', actions)
  for (const schema of ['success', 'failure']) {
    const status = schema === 'success' ? 'completed' : 'failed'
    compare(tool, schema, [...statuses.map(status => ({ status })), ...actions.map(a => ({ ...a, status }))])
  }
}
for (const schema of ['success', 'failure']) {
  const status = schema === 'success' ? 'completed' : 'failed'
  compare(codeTool, schema, [{ status }, ...statuses.map(status => ({ status, outputs: null })),
    ...[[], [{ type: 'logs', logs: 'value' }, { type: 'image', url: 'url' }], [{}], [{ type: 'image' }],
      [{ type: 'logs', logs: 2 }], {}].map(outputs => ({ status, outputs }))])
  compare(searchTool, schema, [{ status, queries: [] }, { status, results: null }, { status, queries: [1], results: [] },
    ...statuses.map(status => ({ status, queries: [], results: null })),
    ...[[{}], [null], [{ score: null }], [{ file_id: 1 }], [{ text: 1 }], [{ filename: null }],
      [{ filename: 'f', file_id: 'f', text: 'a', score: 2, attributes: { x: 2, y: true, z: 'v' } }],
      ...[null, [], { nested: {} }, { key: null }, { ['😀'.repeat(64)]: '😀'.repeat(512) },
        { ['😀'.repeat(65)]: 'a' }, { key: 'x'.repeat(513) }].map(attributes => [{ attributes }])]
      .map(results => ({ status, queries: ['a'], results }))])
  compare(imageTool, schema, [{}, { result: null }, { result: 'YQ==' }, { status, result: 123 },
    ...statuses.map(status => ({ status, result: null }))])
}
const mcp = OpenAiTool.Mcp({})
const serverArgs = { server_label: 'docs' }
const filter = { read_only: true, tool_names: ['read'] }
compare(mcp, 'args', [{}, serverArgs, { server_label: null }, { ...serverArgs, authorization: null },
  { ...serverArgs, server_url: 1 }, { ...serverArgs, server_description: false },
  ...['dropbox', 'gmail', 'googlecalendar', 'googledrive', 'microsoftteams', 'outlookcalendar', 'outlookemail',
    'sharepoint', 'unknown'].map(suffix => ({ ...serverArgs, connector_id: 'connector_' + suffix })),
  ...[null, [], ['read'], [1], filter, { read_only: 1 }, { tool_names: [1] }].map(allowed_tools => ({ ...serverArgs, allowed_tools })),
  ...[null, 'always', 'never', 'other', { always: filter, never: {} }, { always: null }, { never: [1] }]
    .map(require_approval => ({ ...serverArgs, require_approval }))])
compare(mcp, 'parameters', [null, 1, 'x', [1], { x: 1 }])
const result = { ...serverArgs, type: 'mcp_call', name: 'read', arguments: '{}' }
for (const schema of ['success', 'failure']) {
  compare(mcp, schema, [result, { ...result, output: null }, { ...result, error: 'failed' },
    { ...result, error: {} }, { ...result, output: [], error: 'x' }, { ...result, arguments: {}, error: 'x' },
    { ...result, server_label: null, error: 'x' }, { ...result, type: 'other', error: 'x' }])
}
for (const [tool, params, reply] of [
  [OpenAiTool.ApplyPatch({}), { unused: 1, call_id: 'tc', operation: { type: 'delete_file', path: 'a', diff: 'ignored' } },
    { status: 'failed', output: null }],
  [OpenAiTool.LocalShell({}), { unused: 1, action: { type: 'exec', command: [], env: { custom: 'v' }, extra: 2 } }, { output: 'ok' }],
  [OpenAiTool.Shell({}), { unused: 1, action: { commands: [], timeout_ms: null, max_output_length: 1, extra: 2 } },
    { output: [{ stdout: '', stderr: '', outcome: { type: 'exit', exit_code: 1 } }] }],
]) {
  compare(tool, 'args', [{}, { x: 1 }])
  compare(tool, 'parameters', [params, {}])
  compare(tool, 'success', [reply, {}, { output: false }])
  compare(tool, 'failure', [reply, {}, { type: 'execution-denied', reason: 'denied' }])
}
for (const tool of [GoogleTool.GoogleSearch({}), GoogleTool.GoogleSearchRetrieval({}),
  GoogleTool.UrlContext({}), GoogleTool.CodeExecution({})]) {
  compare(tool, 'args', [{}, null, 2, [], { mode: null, dynamicThreshold: null },
    { mode: 'MODE_UNSPECIFIED' }, { mode: 'MODE_DYNAMIC', dynamicThreshold: 0.7 },
    { mode: 'OTHER' }, { dynamicThreshold: 2 }, { dynamicThreshold: '1' }], Schema3)
  compare(tool, 'parameters', [{}, { language: 'PYTHON', code: '' }, { language: 'LANGUAGE_UNSPECIFIED', code: 'x' },
    { language: 'OTHER', code: 'x' }, { language: 'PYTHON' }, { code: 'x' }], Schema3)
  compare(tool, 'success', [{}, { outcome: 'OUTCOME_OK' }, { outcome: 'OUTCOME_FAILED', output: 'error' },
    { outcome: 'OUTCOME_DEADLINE_EXCEEDED', output: null }, { outcome: 'OUTCOME_UNSPECIFIED' },
    { outcome: 'unknown' }, { outcome: 'OUTCOME_OK', output: 1 }], Schema3)
}
assert.equal(new Set(matrix.map(row => row.id)).size, 13)
assert.equal(projected.length, 3)

const captures = { effect: [], derpl: [] }
const model = 'gpt-4.1'
const files = { type: 'file_search_call', id: 'fs_1', queries: ['source'], status: 'failed',
  results: [{ file_id: 'file-1', text: 'partial', score: 0.75, attributes: { tag: 'guide', rank: 2, active: true } }] }
const code = { type: 'code_interpreter_call', id: 'ci_1', container_id: 'box_1',
  code: 'print("ok")\n', status: 'completed', outputs: [{ type: 'logs', logs: 'ok\n' }, { type: 'image', url: 'https://example.org/i' }] }
const local = { type: 'function_call', id: 'fc_1', call_id: 'tc_1',
  name: 'increment', arguments: '{"x":3}', status: 'completed' }
const web = { type: 'web_search_call', id: 'ws_1', status: 'completed',
  action: { type: 'search', query: 'published', sources: [{ type: 'url', url: 'https://example.org' }, { type: 'api', name: 'weather' }] } }
const final = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text: 'ok', annotations: [] }] }

function frames(first) {
  const output = first ? [code, local, files, web] : [final]
  const added = (output_index, item) => ({ type: 'response.output_item.added', output_index,
    item: { ...item, status: 'in_progress' } })
  const done = (output_index) => ({ type: 'response.output_item.done', output_index, item: output[output_index] })
  const delta = (output_index, value) => ({ type: output_index === 0
    ? 'response.code_interpreter_call_code.delta' : 'response.function_call_arguments.delta',
    output_index, item_id: output[output_index].id, delta: value })
  const response = { object: 'response', status: 'completed', created_at: 1700000000, id: 'resp_1', model,
    output, usage: { input_tokens: 11, output_tokens: 8, total_tokens: 19,
      input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 3 } } }
  return [
    ...(first ? [
      added(0, { ...code, code: null, outputs: null }),
      added(1, { ...local, arguments: '' }),
      delta(1, '{"x":'), delta(0, 'print("'),
      added(2, { ...files, results: null }),
      delta(0, 'ok")\n'), delta(1, '3}'),
      { type: 'response.function_call_arguments.done', item_id: local.id, output_index: 1, arguments: local.arguments },
      { type: 'response.code_interpreter_call_code.done', item_id: code.id, output_index: 0, code: code.code },
      done(2), done(1), done(0), added(3, web), done(3),
    ] : [
      added(0, { ...final, content: [] }),
      { type: 'response.output_text.delta', item_id: final.id, content_index: 0, output_index: 0, delta: 'ok' },
      done(0),
    ]),
    { type: 'response.completed', response },
  ].map((e, sequence_number) => ({ ...e, sequence_number }))
}

const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { input, model: requested, stream, tools, include, store } = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(path, 'responses')
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.equal(requested, model)
  assert.equal(stream, true)
  const first = captures[sdk].length % 2 === 0
  const records = input.map((item) => {
    if (item.type === 'item_reference') return [item.type, item.id]
    if (item.type === 'function_call') return [item.type, item.call_id, item.name, JSON.parse(item.arguments)]
    if (item.type === 'function_call_output') return [item.type, item.call_id, JSON.parse(item.output)]
    assert.equal(item.role, 'user')
    return [item.role, typeof item.content === 'string' ? item.content : item.content.map((p) => p.text).join('')]
  })
  assert.equal(records.length, first ? 1 : store ? 7 : 4)
  captures[sdk].push({ records, store, include: include.sort(), tools: tools.filter((t) => t.type !== 'function') })
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of frames(first)) {
    const frame = 'data: ' + JSON.stringify(event) + '\n\n'
    res.write(frame.slice(0, 29))
    res.write(frame.slice(29))
  }
  res.end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
    .pipe(Layer.provide(FetchHttpClient.layer))
  const tools = (stored) => Toolkit.make(
    stored ? OpenAiTool.WebSearchPreview({ search_context_size: 'low',
      user_location: { type: 'approximate', country: 'GB', city: 'London' } }) : OpenAiTool.WebSearch({ filters: { allowed_domains: ['example.org', 'example.com'] },
      search_context_size: 'low', user_location: { type: 'approximate', country: 'GB', city: 'London' } }),
    OpenAiTool.CodeInterpreter({ container: stored ? 'box_1' : { type: 'auto', file_ids: ['file-1'], memory_limit: '4g', network_policy: policy } }),
    OpenAiTool.FileSearch({ vector_store_ids: ['vs_1', 'vs_2'], max_num_results: 4,
      filters: { type: 'and', filters: [
        { type: 'gte', key: 'year', value: 2024 }, { type: 'in', key: 'tag', value: ['a', 'b'] },
      ] },
      ranking_options: { score_threshold: 0.5, ranker: 'auto', hybrid_search: { embedding_weight: 0.25, text_weight: 0.75 } } }),
    Tool.make(local.name, { description: 'Add one', parameters: Schema.Struct({ x: Schema.Int }), success: Schema.Int }),
  )
  const names = { OpenAiCodeInterpreter: code.type, OpenAiFileSearch: files.type, OpenAiWebSearch: web.type, OpenAiWebSearchPreview: web.type }
  // The file search parameter schema maps its empty payload to JS undefined.
  // DerpL parameter records are JSON objects, so the same empty payload is {}.
  const params = (part) => {
    if (part.type === 'tool-call' && ['OpenAiFileSearch', 'OpenAiWebSearchPreview'].includes(part.name)) {
      assert.equal(part.params, undefined)
      return {}
    }
    return part.params
  }
  const expected = []
  for (const stored of [false, true]) {
    const toolkit = tools(stored)
    const handlers = toolkit.toLayer({ increment: ({ x }) => Effect.succeed(x + 1) })
    const layer = OpenAiLanguageModel.layer({ model, config: { store: stored,
      include: ['file_search_call.results'], max_output_tokens: 4096 } }).pipe(Layer.provide(client))
    const run = (prompt) => Effect.runPromise(Stream.runCollect(LanguageModel.streamText({
      prompt, toolkit, disableToolCallResolution: true,
    })).pipe(Effect.provide(layer), Effect.provide(handlers)))
    const parts = Array.from(await run('start'))
    const events = []
    const finish = parts.find((p) => p.type === 'finish')
    assert.equal(finish.reason, 'tool-calls')
    for (const part of parts) {
      const name = names[part.name] ?? part.name
      switch (part.type) {
        case 'tool-params-start': events.push(['start', part.id, name, part.providerExecuted ?? false]); break
        case 'tool-params-delta': events.push(['delta', part.id, part.delta]); break
        case 'tool-params-end': events.push(['end', part.id]); break
        case 'tool-call':
          events.push(part.providerExecuted
            ? ['hosted', part.id, name, params(part), false]
            : ['call', part.id, name, part.params, part.metadata.openai.itemId])
          break
        case 'tool-result': events.push(['result', part.id, name, part.encodedResult, part.isFailure]); break
      }
    }
    const reply = Prompt.fromResponseParts(parts)
    const history = reply.content[0].content.map((p) => [p.id, params(p) ?? p.result, p.isFailure ?? false])
    assert.equal(history.length, 7)
    const result = Prompt.fromMessages([Prompt.toolMessage({ content: [
      Prompt.toolResultPart({ id: local.call_id, name: local.name, result: 4, isFailure: false, providerExecuted: false }),
    ] })])
    const prompt = Prompt.concat(Prompt.concat(Prompt.concat(Prompt.make('start'), reply), result), 'again')
    const follow = Array.from(await run(prompt))
    assert.equal(follow.find((p) => p.type === 'finish').reason, 'stop')
    const u = finish.usage
    expected.push({ stored, events, history, input: u.inputTokens.total, output: u.outputTokens.total,
      cached: u.inputTokens.cacheRead, reasoning: u.outputTokens.reasoning })
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-hosted-miri' : 'target/ai-hosted-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_hosted']
    : ['test', 'libs/ai', '--filter', 'effect_ai_hosted', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_PROVIDER_CONTRACTS: JSON.stringify(matrix), DERP_EFFECT_AI_HOSTED: origin + '/derpl/responses', DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (bytes) => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  assert.match(output, /^PASS effect_ai_hosted_http$/m)
  assert.match(output, /^PASS effect_ai_hosted_validation$/m)
  for (const test of ['contracts', 'local_projection', 'boundaries']) assert.ok(output.includes('PASS effect_ai_hosted_' + test), output)
  assert.ok(output.includes('provider cases ' + matrix.length), output)
  assert.deepEqual(output.split('\n').filter(line => line.startsWith('projected ')).map(line => JSON.parse(line.slice(10))), projected)
  const actual = output.split('\n').filter((s) => s.startsWith('{"stored"')).map((s) => JSON.parse(s))
  assert.deepEqual(actual, expected)
  assert.equal(captures.effect.length, 4)
  assert.deepEqual(captures.derpl, captures.effect)
  console.log('PASS ' + matrix.length + ' OpenAI and Google schema cases, local projections, 4 HTTP exchanges per SDK, hosted options, interleaved calls, failures, streamed arguments and stored item references')
} finally {
  server.closeAllConnections()
  server.close()
}
