// Compare the native Responses contract with installed OpenAI schemas and
// exercise the application-facing HTTP visitor, including malformed events.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dir = args.find(arg => arg !== '--miri') ?? 'target/effect-reference/node_modules'
const req = createRequire(resolve(dir, '../package.json'))
const load = name => import(req.resolve(name))
const { OpenAiSchema, OpenAiClient } = await load('@effect/ai-openai')
const { Effect, Stream, Schema, Redacted } = await load('effect')
const { FetchHttpClient } = await load('effect/http')

const keys = ['IncludeEnum', 'MessageStatus', 'InputContent', 'SummaryTextContent', 'Annotation', 'ReasoningItem', 'InputItem',
  'Tool', 'ToolChoice', 'TextResponseFormatConfiguration', 'CreateResponse', 'ResponseUsage', 'PromptCacheDiagnostics',
  'Response', 'ResponseStreamEvent', 'DecisionQuestion', 'DecisionInputContent', 'CreateDecisionsRequest',
  'DecisionAnswer', 'CreateDecisionsResponse', 'Embedding', 'CreateEmbeddingRequest', 'CreateEmbeddingResponse']
const cases = []
const add = (name, ...values) => {
  const schema = keys.indexOf(name)
  assert.ok(schema >= 0)
  for (const value of values) cases.push({ schema, value })
}
const includes = ['message.input_image.image_url', 'reasoning.encrypted_content', 'message.output_text.logprobs',
  'code_interpreter_call.outputs', 'web_search_call.action.sources']
add('IncludeEnum', ...includes, 'file_search_call.results', 'text', null)
add('MessageStatus', 'in_progress', 'completed', 'incomplete', 'failed', null)
const summary = { type: 'summary_text', text: 'summary' }
add('SummaryTextContent', summary, { ...summary, text: null }, { type: 'text', text: 'answer' })
const input = [{ type: 'input_image', detail: 'high', file_id: null, image_url: 'data:image/png;base64,QQ==' },
  { type: 'input_text', text: 'hello', prompt_cache_breakpoint: { mode: 'explicit' } }, { type: 'input_file', file_id: 'file' }]
add('InputContent', ...input, { ...input[0], detail: 'huge' }, { ...input[1], prompt_cache_breakpoint: { mode: 'implicit' } },
  { ...input[2], file_url: null }, { type: 'input_text' })
const reason = { type: 'reasoning', id: 'r', summary: [summary], content: [{ type: 'reasoning_text', text: 'trace' }], encrypted_content: null }
add('ReasoningItem', reason, { ...reason, summary: [] }, { ...reason, content: [summary] }, { ...reason, summary: null })
const notes = [{ type: 'file_path', index: 0, file_id: 'f' }, { type: 'file_citation', file_id: 'f', index: 1, filename: 'report' },
  { type: 'url_citation', start_index: 0, end_index: 1, url: 'https://example.test', title: 'source' },
  { type: 'container_file_citation', start_index: 1, end_index: 2, file_id: 'f', filename: 'report', container_id: 'c' }]
add('Annotation', ...notes, ...notes.map(note => ({ ...note, file_id: false, url: false })), { ...notes[0], index: 1.1 })
const message = { type: 'message', id: 'msg', role: 'assistant', status: 'completed', phase: 'final_answer',
  content: [{ type: 'output_text', annotations: notes, text: 'answer' }] }
const shared = [message, reason, { type: 'function_call', call_id: 'c', name: 'lookup', arguments: '{}' },
  { type: 'code_interpreter_call', id: 'ci', code: null, container_id: 'c', outputs: [], status: 'interpreting' },
  { type: 'file_search_call', id: 'fs', queries: ['a'] }, { type: 'image_generation_call', id: 'g', status: 'generating' },
  { type: 'web_search_call', id: 'w' }, { type: 'local_shell_call', call_id: 'call', action: null },
  { type: 'shell_call', call_id: 'call', action: {} }]
const requestItems = [...shared, { type: 'item_reference', id: 'ref' }, { type: 'message', role: 'user', content: input },
  { role: 'developer', content: 'hello' }, { type: 'function_call_output', call_id: 'c', output: input, status: null, id: null },
  { type: 'local_shell_call_output', call_id: 'c', output: [] }, { type: 'shell_call_output', call_id: 'c', output: null },
  { type: 'apply_patch_call_output', call_id: 'c' }, { type: 'mcp_approval_response', approval_request_id: 'a', approve: false }]
const invalid = [{ ...message, phase: 'other' }, { ...message, content: [{ type: 'output_text', text: 'missing annotations' }] },
  { type: 'function_call', call_id: 'c', name: 'lookup', arguments: {} }, { type: 'file_search_call', id: 'f', queries: [null] },
  { type: 'shell_call', call_id: 'c' }, { type: 'image_generation_call', id: 'g', status: 'incomplete' }]
add('InputItem', ...requestItems, ...invalid, { type: 'not_message', role: 'user', content: 'hello' },
  { type: 'mcp_approval_response', approval_request_id: 'a', approve: 0 }, { type: 'function_call_output', call_id: 'c', output: [summary] })
const hosted = ['apply_patch', 'code_interpreter', 'file_search', 'image_generation', 'local_shell', 'mcp', 'shell', 'web_search',
  'web_search_preview'].map(type => ({ type, extra: true }))
const tools = [...hosted, { type: 'function', name: 'f', strict: null, parameters: {}, description: null },
  { type: 'custom', name: 'c', format: { type: 'text' } }]
add('Tool', ...tools, { type: 'function', name: 'f', parameters: [] }, { type: 'function' },
  { type: 'custom', name: 'f', description: null }, { type: 'search' })
const choice = { type: 'allowed_tools', tools: hosted, mode: 'auto' }
add('ToolChoice', 'none', 'auto', 'required', ...tools, choice, { ...choice, mode: 'none' }, { ...choice, tools: [[]] }, {}, 'any')
const format = { type: 'json_schema', schema: { type: 'object' }, name: 'response', strict: true }
add('TextResponseFormatConfiguration', format, { type: 'text' }, { type: 'json_object' }, { ...format, schema: [] }, { ...format, name: null })
const create = { input: requestItems, tools, tool_choice: choice, text: { format, verbosity: 'low' }, metadata: { trace: 'id' },
  reasoning: { effort: 'max', summary: 'concise' }, prompt_cache_options: { mode: 'explicit', ttl: '30m', comparison_response_id: null },
  prompt_cache_retention: '24h', stream: false, include: includes, modalities: ['audio', 'text'], temperature: 0.1, seed: -2 }
add('CreateResponse', create, {}, { input: 'hi' }, { input: [invalid[0]] }, { stream: 1 }, { modalities: [null] },
  { max_output_tokens: 0.1 }, { tools: [2] }, { text: { verbosity: 'auto' } }, { metadata: { x: 1 } }, { reasoning: { effort: 'extreme' } },
  { seed: Number.MAX_SAFE_INTEGER + 1 }, { prompt_cache_options: { ttl: '1h' } }, { include: ['unknown'] }, { temperature: null })
const usage = { input_tokens: 3, input_tokens_details: { cached_tokens: 1 }, output_tokens: 5, total_tokens: 8, future_cost: 0.1 }
add('ResponseUsage', usage, { ...usage, total_tokens: 1.5 }, { ...usage, input_tokens: null }, { input_tokens: 1 })
const miss = { type: 'cache_miss', reason: 'input_changed', cache_missed_tokens: 3 }
add('PromptCacheDiagnostics', ...['cache_hit', 'unavailable', 'comparison_response_not_found'].map(type => ({ type })),
  ...['model_changed', 'prompt_cache_key_changed', 'tools_changed', 'text_format_changed', 'reasoning_effort_changed',
    'verbosity_changed', 'context_compacted', 'input_changed', 'service_tier_changed'].map(reason => ({ ...miss, reason })),
  { ...miss, reason: 'unknown' }, { ...miss, comparison_reusable_tokens: 1.5 }, { type: 'cache_miss' })
const output = [...shared, { type: 'computer_call', id: 'cc' }, { type: 'mcp_call', id: 'mc', name: 'lookup', arguments: {} },
  { type: 'mcp_list_tools', id: 'list' }, { type: 'mcp_approval_request', id: 'ar', name: 'lookup', arguments: {} },
  { type: 'apply_patch_call', id: 'patch', call_id: 'p', operation: { type: 'update_file', path: 'example' } }]
add('InputItem', ...output.filter(item => item.type.startsWith('mcp_')))
const body = { id: 'resp', created_at: 20, model: 'gpt-4.1' }
const full = { ...body, output, usage, prompt_cache_diagnostics: miss }
add('Response', body, full, { ...body, output: null }, ...invalid.map(item => ({ ...body, output: [item] })),
  { ...body, usage: {} }, { ...body, incomplete_details: { reason: 'other' } }, { ...body, error: { code: 'error' } })
const idx = { item_id: 'msg', output_index: 0 }
const events = [
  ...['created', 'failed', 'completed', 'incomplete'].map(name => ({ type: 'response.' + name, response: body })),
  ...['added', 'done'].map(name => ({ type: 'response.output_item.' + name, item: message, output_index: 0 })),
  { type: 'response.output_text.delta', ...idx, content_index: 0, delta: 'ok', logprobs: [] },
  { type: 'response.output_text.annotation.added', ...idx, content_index: 0, annotation_index: 1, annotation: notes[0] },
  ...['added', 'done'].map(name => ({ type: 'response.reasoning_summary_part.' + name, ...idx, summary_index: 0, part: summary })),
  { type: 'response.reasoning_summary_text.delta', ...idx, summary_index: 0, delta: 'ok' },
  ...['function_call_arguments', 'code_interpreter_call_code', 'apply_patch_call_operation_diff'].flatMap((key, index) => [
    { type: 'response.' + key + '.delta', ...idx, delta: '{}' },
    { type: 'response.' + key + '.done', ...idx, [['arguments', 'code', 'delta'][index]]: '{}' }
  ]),
  { type: 'response.image_generation_call.partial_image', ...idx, partial_image_b64: 'QQ==' },
  { type: 'error', status: 400, error: { code: 'bad', message: 'detail', param: null } }
]
add('ResponseStreamEvent',
  { type: 'error', status: 401, error: { code: null, message: 'detail', param: null, ignored: true }, ignored: true },
  { type: 'error', code: 'bad', message: 'missing param' },
  { type: 'error', status: 401.5, error: { code: null, message: 'detail', param: null } },
  { type: 'response.failed', response: { ...body, error: null, usage } },
  { type: 'response.failed', response: { ...body, error: { code: 'bad', message: 'detail', param: 'removed' } } },
  { type: 'response.failed', response: { ...body, error: { code: null, message: 'detail' } } })
const future = { type: 'response.future', sequence_number: 'unknown', x: { y: 1 } }
add('ResponseStreamEvent', ...events, future, ...events.map(e => ({ ...e, sequence_number: 'bad' })),
  ...events.map(e => ({ type: e.type })), { type: 'error', code: null, message: 'broken', param: null }, { type: 1 })
// Exercise both closed structs and open records at each nesting depth.
const extra = value => ({ ...value, extra: { trace: 2 } })
const annotated = { ...message, content: [
  ...input.map(extra), extra({ type: 'text', text: 'plain' }), extra(summary), extra(reason.content[0]),
  extra({ type: 'refusal', refusal: 'no' }), extra({ type: 'computer_screenshot', image_url: null, file_id: null }),
  extra({ type: 'output_text', annotations: notes.map(extra), text: 'text', logprobs: [{ raw: true }] })
] }
const projected = extra({ ...full, output: [extra(annotated), ...output.slice(1).map(extra)],
  error: extra({ code: 'code', message: 'problem' }), incomplete_details: extra({ reason: 'max_output_tokens' }),
  prompt_cache_diagnostics: extra(miss), service_tier: 'default' })
add('Response', projected, extra(body), { ...body, output: [{ ...message, content: [] }] },
  { ...body, error: null, incomplete_details: null, usage: null }, { ...body, output: [requestItems.at(-1)] })
add('InputContent', ...input.map(extra), { ...input[1], prompt_cache_breakpoint: extra({ mode: 'explicit' }) })
add('Annotation', ...notes.map(extra))
add('SummaryTextContent', extra(summary))
add('ReasoningItem', extra({ ...reason, summary: [extra(summary)], content: reason.content.map(extra) }))
add('InputItem', ...requestItems.map(extra), { ...message, content: [] }, { ...message, content: input }, annotated)
add('Tool', ...tools.map(extra))
add('ToolChoice', ...tools.map(extra), extra(choice))
add('PromptCacheDiagnostics', extra(miss), { ...miss, type: 'cache_hit' })
add('TextResponseFormatConfiguration', extra(format), { ...format, type: 'text' }, { ...format, type: 'json_object' })
add('CreateResponse', extra({ ...create, model: 'm', input: requestItems.map(extra), tools: tools.map(extra),
  text: extra({ format: extra(format) }), reasoning: extra(create.reasoning), prompt_cache_options: extra(create.prompt_cache_options),
  user: 'user', service_tier: 'auto', top_p: 1, prompt_cache_key: 'key', instructions: 'test', background: true, store: false,
  previous_response_id: 'p', safety_identifier: 'id', max_tool_calls: 2, max_output_tokens: 4, top_logprobs: 2,
  truncation: 'disabled', conversation: 'chat' }))
add('ResponseUsage', extra(usage), { ...usage, input_tokens_details: null, output_tokens_details: [1, {}] })
add('ResponseStreamEvent', ...events.map(e => extra({ ...e, sequence_number: -1 })),
  { ...events[1], response: projected }, { ...events[7], annotation: extra(notes[2]) },
  { ...events[8], part: extra(summary) }, { ...events.at(-1), message: false },
  { ...events.at(-1), message: 'outer', code: 'outer', param: null }, { type: '', item: null }, { type: null }, {})
const questions = [extra({ type: 'predicate', name: 'ok', instructions: 'ok?' }),
  extra({ type: 'choice', name: 'class', instructions: 'select', choices: [extra({ value: 'A', description: 'first' })] }),
  extra({ type: 'score', name: 'rank', instructions: 'rate', levels: [extra({ label: 'L', description: 'low' })] })]
const decisionContent = [extra({ type: 'input_text', text: 'sample' }), extra({ type: 'input_image', image_url: 'data:image/png;base64,QQ==' })]
const decision = extra({ model: 'gpt-6-luna', input: [extra({ role: 'user', content: decisionContent })], questions })
const answers = [extra({ type: 'predicate', name: 'ok', probability: 1.25 }), extra({ type: 'refusal', name: 'ok' }),
  extra({ type: 'choice', name: 'class', choice: 'A', probabilities: [extra({ value: 'A', probability: 0.99 })], confidence: 0.9 }),
  extra({ type: 'score', name: 'rank', score: 0.5, probabilities: [extra({ value: 0, label: 'L', probability: 1 })], confidence: 0.75 })]
const reply = extra({ answers, usage: extra({ input_tokens: 3, output_tokens: 1 }) })
const badAnswer = { ...answers[3], probabilities: [{ value: 0.5, label: 'L', probability: 1 }] }
add('DecisionQuestion', ...questions, ...questions.map(q => ({ ...q, instructions: null })), { ...questions[1], choices: [] },
  { ...questions[1], choices: [{ value: 'A' }] }, { ...questions[2], levels: questions[1].choices }, { ...questions[0], type: 'locate' })
add('DecisionInputContent', ...decisionContent, { type: 'input_image', file_id: 'file' }, { type: 'input_text', text: 0 }, input[2])
add('CreateDecisionsRequest', decision, { ...decision, input: 'text', model: 'other' }, { ...decision, input: [], questions: [] },
  { ...decision, model: null }, { ...decision, input: [{ role: 'assistant', content: [] }] },
  { ...decision, input: [{ role: 'user', content: 'text' }] }, { ...decision, questions: [{}] })
add('DecisionAnswer', ...answers, ...answers.map(a => ({ ...a, name: null })), badAnswer,
  { ...answers[0], probability: null }, { ...answers[2], probabilities: answers[3].probabilities },
  { ...answers[2], confidence: null }, { ...answers[3], probabilities: [{ value: Number.MAX_SAFE_INTEGER + 1, label: 'x', probability: 1 }] })
add('CreateDecisionsResponse', reply, { answers: [] }, { answers, usage: {} }, { answers, usage: { output_tokens: -1 } },
  { answers, usage: null }, { answers, usage: { input_tokens: 0.25 } }, { answers: [...answers, badAnswer] }, { answers: {} })
const vector = { index: -1, embedding: [1, -2.5], object: 'embedding', extra: 1 }
const usageTokens = { prompt_tokens: -1, total_tokens: 4, extra: 1 }
const payload = { data: [vector], usage: usageTokens, model: 'm', object: 'list', extra: 1 }
add('Embedding', vector, { index: 0, embedding: 'AA==' }, { index: 1, embedding: [] },
  ...[null, {}, false, ['2'], [[2]], [null]].map(embedding => ({ ...vector, embedding })),
  ...[0, 0.1, null, false, '1', 2 ** 53, Number.MAX_SAFE_INTEGER].map(index => ({ ...vector, index })),
  { ...vector, object: null }, { embedding: [] }, { index: 1 }, null)
add('CreateEmbeddingRequest', ...['x', '', [], ['a', ''], [-1, 0, 2], [[], [2]], [[]],
  null, [null], ['a', 1], [[1], 2], [['1']], [2 ** 53], [1.25]].map(input => ({ input, model: 'm', extra: true })),
  ...['float', 'base64', 'other', null, 2].map(encoding_format => ({ input: 'a', model: 'm', encoding_format })),
  ...[-1, 0, 1.5, '1', null].map(dimensions => ({ input: 'a', model: 'm', user: '', dimensions })),
  { input: 'a' }, { model: 'm' }, { model: 'm', input: [], user: null })
add('CreateEmbeddingResponse', payload, { data: [], model: '' },
  ...[null, {}, { ...usageTokens, total_tokens: 1.25 }, { prompt_tokens: 2 }].map(usage => ({ ...payload, usage })),
  ...[null, {}, [vector, vector], [[vector]], [{ ...vector, embedding: 'base64' }], [{ ...vector, index: 1.5 }]].map(data => ({ ...payload, data })),
  { ...payload, model: null }, { ...payload, object: 'invalid' }, { ...payload, object: null })
const expected = [Schema.decodeUnknownSync, Schema.encodeUnknownSync].flatMap(codec => cases.map(({ schema, value }) => {
  const convert = codec(OpenAiSchema[keys[schema]])
  try { return { value: JSON.parse(JSON.stringify(convert(value))) } } catch (e) {
    if (e._tag !== 'SchemaError') throw e
    return {}
  }
}))

const calls = ['body', 'stream', 'failed', 'incomplete', 'done', 'eof', 'bad-body', 'bad-stream']
const decisions = [decision, { ...decision, input: 'empty' }, { ...decision, input: 'bad' }]
const captures = { effect: [], derpl: [] }
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const payload = JSON.parse(Buffer.concat(chunks))
  const [, sdk, path] = req.url.split('/')
  assert.equal(req.method, 'POST')
  assert.equal(req.headers.authorization, 'Bearer fixture')
  assert.equal(req.headers.accept, 'application/json')
  captures[sdk].push({ path, payload })
  if (path === 'decisions') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(payload.input === 'bad' ? { answers: [...answers, badAnswer] } :
      payload.input === 'empty' ? { answers: [] } : reply))
  }
  assert.equal(path, 'responses')
  const bad = payload.input.startsWith('bad')
  if (!payload.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(bad ? { ...body, output: [invalid[1]] } : projected))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const stream = bad ? [{ ...events[7], annotation: { type: 'file_path' } }] :
    payload.input === 'failed' ? [events[1]] : payload.input === 'incomplete' ? [events[3]] :
    payload.input === 'eof' || payload.input === 'done' ? [future] :
    [extra(events[0]), future, ...events.slice(4).map(extra), extra(events[2])]
  for (const event of stream) res.write('data: ' + JSON.stringify(event) + '\n\n')
  if (payload.input === 'eof') return res.end()
  if (payload.input === 'done') res.write('data: [DONE]\n\n')
  res.end('data: {"type":"ignored"}\n\n')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
try {
  const client = OpenAiClient.layer({ apiUrl: origin + '/effect', apiKey: Redacted.make('fixture') })
  const frames = []
  for (const input of calls) {
    const call = Effect.gen(function*() {
      const c = yield* OpenAiClient.OpenAiClient
      const request = { input, model: body.model }
      if (input.endsWith('body')) return [(yield* c.createResponse(request))[0]]
      return Array.from(yield* Stream.runCollect((yield* c.createResponseStream(request))[1]))
    })
    const bad = input.startsWith('bad')
    const result = await Effect.runPromise((bad ? Effect.flip(call) : call).pipe(Effect.provide(client), Effect.provide(FetchHttpClient.layer)))
    if (bad) assert.equal(result.reason._tag, 'InvalidResponseError')
    else frames.push(...result)
  }
  for (const request of decisions) {
    const call = Effect.flatMap(OpenAiClient.OpenAiClient, c => c.createDecisions(request))
    const bad = request.input === 'bad'
    const result = await Effect.runPromise((bad ? Effect.flip(call) : call).pipe(Effect.provide(client), Effect.provide(FetchHttpClient.layer)))
    if (bad) assert.equal(result.reason._tag, 'InvalidResponseError')
    else frames.push(result)
  }
  const miri = args.includes('--miri')
  const target = miri ? 'target/ai-schema-miri' : 'target/ai-schema-asan'
  const child = spawn(process.env.DERP || 'bin/derp', miri
    ? ['miri', '--test', 'libs/ai/derp.toml', '--filter', 'effect_ai_schema_']
    : ['test', 'libs/ai', '--filter', 'effect_ai_schema_', '--sanitize', '--target-dir', target], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    env: { ...process.env, DERP_AI_SCHEMA_BASE: origin + '/derpl', DERP_AI_SCHEMA: JSON.stringify(cases),
      DERP_AI_DECISIONS: JSON.stringify(decisions.map(d => JSON.stringify(d))), DERP_TARGET_DIR: target },
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output += bytes })
  const [status] = await once(child, 'close')
  assert.equal(status, 0, output)
  for (const test of ['http', 'values']) assert.ok(output.includes('PASS effect_ai_schema_' + test), output)
  const results = output.split('\n').filter(line => line.startsWith('Codec:')).map(line => JSON.parse(line.slice(6)))
  assert.equal(results.length, expected.length)
  for (const [i, result] of results.entries()) {
    const {schema, value} = cases[i % cases.length]
    assert.deepEqual(result, expected[i], (i < cases.length ? 'decode ' : 'encode ') + keys[schema] + ' ' + JSON.stringify(value))
  }
  assert.equal(captures.effect.length, calls.length + decisions.length)
  assert.deepEqual(captures.derpl, captures.effect)
  const actual = output.split('\n').filter(line => line.startsWith('{"frame"')).map(line => JSON.parse(line).frame)
  assert.deepEqual(actual, JSON.parse(JSON.stringify(frames)))
  console.log('PASS', expected.length, 'schema conversions across', keys.length, 'schemas,', events.length, 'known stream variants,',
    frames.length, 'decoded envelopes and', captures.effect.length, 'HTTP exchanges per SDK')
} finally {
  server.closeAllConnections()
  server.close()
}
